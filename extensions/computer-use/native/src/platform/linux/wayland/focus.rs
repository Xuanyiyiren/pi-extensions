//! Wayland does not expose a global foreground window. AT-SPI can identify
//! a unique active top level and a focused object without reading any values.
use crate::platform::linux::atspi::{self, ACCESS, EDIT, Ref, TEXT, proxy, role, state};
use anyhow::{Context, Result, ensure};
use atspi_common::{Role, State};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use zbus::blocking::{Connection, Proxy};

pub(super) struct Receiver {
    bus: Connection,
    top: Ref,
    field: Ref,
    role: Role,
    id: String,
}

fn children(node: &Proxy, limit: usize) -> Result<Vec<Ref>> {
    atspi::children(node, limit, "Cannot verify a large Wayland focus tree")
}

impl Receiver {
    pub(super) fn current(live: impl Fn() -> Result<()>) -> Result<Self> {
        let until = Instant::now() + Duration::from_secs(3);
        let check = || {
            live()?;
            ensure!(Instant::now() < until, "Wayland AT-SPI focus timed out");
            Ok::<_, anyhow::Error>(())
        };
        let bus = atspi::bus(Duration::from_millis(900))
            .context("Wayland keyboard requires AT-SPI on the target desktop")?;
        let mut active = None;
        for app in atspi::applications(&bus)? {
            check()?;
            if !app.0.starts_with(':') {
                continue;
            }
            for top in children(&proxy(&bus, &app, ACCESS)?, 150)? {
                check()?;
                if top.0 != app.0 {
                    continue;
                }
                let node = proxy(&bus, &top, ACCESS)?;
                if state(&node)?.contains(State::Active) && atspi::top_level(role(&node)?) {
                    ensure!(active.is_none(), "Ambiguous active Wayland window");
                    drop(node);
                    active = Some(top);
                }
            }
        }
        let top = active.context("No active Wayland window exposed by AT-SPI")?;
        let mut stack = vec![top.clone()];
        let mut found = None;
        let mut remaining = 512;
        while let Some(field) = stack.pop() {
            check()?;
            ensure!(
                field.0 == top.0 && remaining > 0,
                "Cannot verify Wayland focus across an embedded or oversized tree"
            );
            remaining -= 1;
            let node = proxy(&bus, &field, ACCESS)?;
            let kind = role(&node)?;
            let protected = atspi::protected(kind);
            if state(&node)?.contains(State::Focused) {
                ensure!(
                    !protected && found.is_none(),
                    "Protected or ambiguous Wayland focus"
                );
                drop(node);
                found = Some((field, kind));
            } else if !protected {
                stack.extend(children(&node, remaining)?);
            }
        }
        let (field, role) = found.context("No unambiguous Wayland focus exposed by AT-SPI")?;
        let hash = Sha256::digest(format!("{}:{}:{}", top.0, top.1, field.1));
        let receiver = Self {
            bus,
            top,
            field,
            role,
            id: format!("wayland:{:.24}", format!("{hash:x}")),
        };
        receiver.check(None, false)?;
        check()?;
        Ok(receiver)
    }

    pub(super) fn check(&self, pin: Option<&str>, text: bool) -> Result<bool> {
        ensure!(
            pin.is_none_or(|id| id == self.id),
            "Focus changed. Run focus again."
        );
        let node = proxy(&self.bus, &self.field, ACCESS)?;
        let s = state(&node)?;
        ensure!(
            s.contains(State::Focused)
                && !s.contains(State::Defunct)
                && role(&node)? == self.role
                && state(&proxy(&self.bus, &self.top, ACCESS)?)?.contains(State::Active),
            "Focus changed. Run focus again."
        );
        let editable = atspi::writable(self.role, s);
        ensure!(
            !text || editable,
            "No verified writable Wayland field. No text sent."
        );
        Ok(editable)
    }

    pub(super) fn summary(&self) -> Result<Value> {
        let writable = self.check(None, false)?;
        let direct = writable && atspi::native_insert(&self.bus, &self.field)?;
        Ok(
            json!({"focusId":self.id,"nativeInsert":direct,"textInput":writable,"element":{"role":format!("{:?}",self.role)}}),
        )
    }

    pub(super) fn insert(
        &self,
        text: &str,
        verify: bool,
        live: impl Fn() -> Result<()>,
    ) -> Result<Value> {
        atspi::insert_at_caret(
            proxy(&self.bus, &self.field, TEXT)?,
            proxy(&self.bus, &self.field, EDIT)?,
            text,
            verify,
            || {
                self.check(None, true)?;
                live()
            },
        )
    }
}
