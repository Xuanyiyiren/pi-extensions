//! The controls feature covers session-wide AT-SPI windows and their trees.
//! They are not part of the selected PipeWire stream; never infer screen extents.
use crate::platform::linux::atspi::{self, Ref, state};
use crate::protocol::Request;
use anyhow::{Context, Result, ensure};
use atspi_common::{State, StateSet};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, Proxy};

const LIMIT: usize = 150;

pub(super) struct Access {
    bus: Connection,
    scope: String,
}

fn visible(s: StateSet) -> bool {
    s.contains(State::Showing)
        && s.contains(State::Visible)
        && !s.contains(State::Iconified)
        && !s.contains(State::Defunct)
}

fn window_id(scope: &str, top: &Ref) -> String {
    let hash = Sha256::digest(format!("{scope}:{}:{}", top.0, top.1));
    format!("wl:{:.24}", format!("{hash:x}"))
}

fn description(id: &str, title: &str) -> Value {
    let end = title.char_indices().nth(240).map(|(i, _)| i);
    let mut info = json!({"id":id,"title":&title[..end.unwrap_or(title.len())],"provider":"atspi"});
    if end.is_some() {
        info["titleTruncated"] = json!(true);
    }
    info
}

impl Access {
    pub(super) fn open() -> Result<Self> {
        let bus = atspi::bus(Duration::from_millis(900))?;
        // The bus never reuses a unique name. A fresh grant or replacement
        // bus therefore invalidates all prior window and element references.
        let scope = format!(
            "{}:{}",
            bus.server_guid(),
            bus.unique_name()
                .context("Missing AT-SPI client identity")?
        );
        ensure!(
            atspi::registry_available(&bus)?,
            "AT-SPI registry unavailable"
        );
        Ok(Self { bus, scope })
    }

    pub(super) fn window_for_focus(&self, bus: &Connection, top: &Ref) -> Option<String> {
        (bus.server_guid() == self.bus.server_guid()).then(|| window_id(&self.scope, top))
    }

    pub(super) fn describe(node: &Proxy, id: &str) -> Result<Value> {
        let title: String = node.get_property("Name")?;
        Ok(description(id, &title))
    }

    pub(super) fn list(&self, status: &mut Value, live: impl Fn() -> Result<()>) -> Result<()> {
        let deadline = Instant::now() + Duration::from_secs(3);
        let mut seen = HashSet::new();
        let mut items = Vec::new();
        let mut active = Vec::new();
        let check = || {
            live()?;
            ensure!(
                Instant::now() < deadline,
                "AT-SPI window discovery timed out"
            );
            Ok(())
        };
        atspi::visit_windows(&self.bus, None, check, |top, node| {
            let s = state(node)?;
            let id = window_id(&self.scope, top);
            // Hidden/defunct claimants still count against uniqueness, just
            // as they do in the keyboard receiver's stricter focus check.
            if s.contains(State::Active) {
                active.push(id.clone());
            }
            if visible(s) {
                ensure!(seen.insert(id.clone()), "Ambiguous AT-SPI window");
                if items.len() < LIMIT {
                    items.push(Self::describe(node, &id)?);
                }
            }
            Ok(())
        })?;
        if let [id] = active.as_slice()
            && items.iter().any(|w| w["id"] == *id)
        {
            status["activeWindow"] = json!(id);
        }
        status["windowsTruncated"] = json!(seen.len() > items.len());
        status["windows"] = Value::Array(items);
        Ok(())
    }

    fn resolve(&self, id: &str, check: impl Fn() -> Result<()>) -> Result<Ref> {
        let mut found = None;
        atspi::visit_windows(&self.bus, None, check, |top, node| {
            if window_id(&self.scope, top) == id {
                ensure!(
                    found.is_none() && visible(state(node)?),
                    "Ambiguous or hidden AT-SPI window"
                );
                found = Some(top.clone());
            }
            Ok(())
        })?;
        found.context("Stale Wayland window. Run windows again.")
    }

    pub(super) fn controls(
        &self,
        req: &Request,
        input: bool,
        live: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        let id = req
            .accessible_window
            .as_deref()
            .context("Select a Wayland accessibility window")?;
        let deadline = Instant::now() + Duration::from_secs(12);
        let check = || {
            live()?;
            ensure!(Instant::now() < deadline, "AT-SPI control lookup timed out");
            Ok(())
        };
        let root = self.resolve(id, check)?;
        let pid = atspi::process_id(&self.bus, &root.0)?;
        atspi::Binding {
            bus: &self.bus,
            root: &root,
            window: id,
            pid,
            screen_bounds: None,
            input,
            virtualized: Default::default(),
            check_live: &check,
        }
        .controls(req, || {
            // Recheck visibility, sender and top-level membership after traversal.
            ensure!(
                self.resolve(id, check)? == root && atspi::process_id(&self.bus, &root.0)? == pid,
                "AT-SPI window changed"
            );
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accessible_window_is_bound_to_grant_sender_and_object_not_title_or_geometry() {
        let top: Ref = (":1.4".into(), "/fixture/1".try_into().unwrap());
        let id = window_id("bus:client", &top);
        assert!(id.starts_with("wl:") && id.len() == 27);
        assert_eq!(id, window_id("bus:client", &top));
        assert_ne!(id, window_id("bus:other", &top));
        assert_ne!(id, window_id("bus:client", &(":1.5".into(), top.1.clone())));
        assert_ne!(
            id,
            window_id("bus:client", &(top.0, "/fixture/2".try_into().unwrap()))
        );
    }

    #[test]
    fn window_titles_are_bounded_without_splitting_characters_or_hiding_truncation() {
        let full = "窗".repeat(240);
        let short = description("id", &full);
        assert_eq!(short["title"], full);
        assert!(short.get("titleTruncated").is_none());
        let long = description("id", &format!("{full}😀"));
        assert_eq!(long["title"], full);
        assert_eq!(long["titleTruncated"], true);
    }

    #[test]
    fn active_alone_cannot_establish_visibility() {
        let mut states = StateSet::new(State::Visible | State::Showing);
        assert!(visible(states));
        for state in [State::Iconified, State::Defunct] {
            states.insert(state);
            assert!(!visible(states));
            states.remove(state);
        }
        assert!(!visible(StateSet::new(State::Active | State::Visible)));
        assert!(!visible(StateSet::new(State::Active | State::Showing)));
    }
}
