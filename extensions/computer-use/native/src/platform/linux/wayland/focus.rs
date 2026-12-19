//! Wayland does not expose a global foreground window. AT-SPI can identify
//! a unique active top level and a focused object without reading any values.
use super::accessibility::Access;
use crate::platform::linux::atspi::{self, ACCESS, EDIT, Ref, TEXT, proxy, role, state};
use anyhow::{Context, Result, ensure};
use atspi_common::{Role, State};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use zbus::blocking::Connection;

pub(super) struct Receiver {
    bus: Connection,
    top: Ref,
    field: Ref,
    role: Role,
    id: String,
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
        atspi::visit_windows(&bus, None, check, |top, node| {
            if state(node)?.contains(State::Active) {
                ensure!(active.is_none(), "Ambiguous active Wayland window");
                active = Some(top.clone());
            }
            Ok(())
        })?;
        let top = active.context("No active Wayland window exposed by AT-SPI")?;
        let (field, role) = atspi::focused(&bus, &top, atspi::FocusKind::Any, check)?
            .context("No unambiguous Wayland focus exposed by AT-SPI")?;
        let hash = Sha256::digest(format!(
            "{}:{}:{}:{}",
            bus.server_guid(),
            top.0,
            top.1,
            field.1
        ));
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

    pub(super) fn hint(&self, access: Option<&Access>) -> Result<crate::receiver::Hint> {
        let text_input = self.check(None, false)?;
        Ok(crate::receiver::Hint {
            window: access.and_then(|a| a.window_for_focus(&self.bus, &self.top)),
            focus_id: self.id.clone(),
            role: Some(format!("{:?}", self.role)),
            text_input,
            native_insert: text_input && atspi::native_insert(&self.bus, &self.field)?,
        })
    }

    pub(super) fn summary(&self, access: Option<&Access>) -> Result<Value> {
        let hint = self.hint(access)?;
        let mut result = json!({"focusId":hint.focus_id,"nativeInsert":hint.native_insert,
            "textInput":hint.text_input,"element":{"role":hint.role}});
        if let Some(id) = hint.window {
            result["window"] = Access::describe(&proxy(&self.bus, &self.top, ACCESS)?, &id)?;
        }
        Ok(result)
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
