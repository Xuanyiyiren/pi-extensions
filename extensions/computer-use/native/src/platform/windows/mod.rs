//! Win32 session, action dispatch and ordered post-input observations.
mod capture;
mod clipboard;
mod display;
mod editor;
mod events;
mod focus;
mod input;
mod keys;
mod lease;
mod overlay;
mod paste;
mod session;
mod uia;
mod window;

use crate::protocol::{Action, Request};
use anyhow::{Context, Result, ensure};
use display::{cursor_json, layout, monitors};
use lease::Lease;
pub use overlay::overlay;
use serde_json::{Value, json};
use session::Session;
use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use window::{check_window, describe, windows};
use windows_sys::Win32::{
    Foundation::HWND,
    UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic},
};

pub(super) fn execute(
    req: Request,
    cancelled: &Arc<AtomicBool>,
    watch: Option<&crate::pipe::Subscription>,
    frames: &crate::pixels::Store,
) -> Result<Vec<u8>> {
    let session = Session::begin(req.session)?;
    let desktop = Desktop {
        session,
        lease: req.lease.as_deref().map(Lease::open).transpose()?,
        cancelled: Arc::clone(cancelled),
    };
    desktop.live()?;
    if let Some(sub) = watch {
        return events::listen(&desktop, &req, sub);
    }
    if let Some(after) = &req.after {
        ensure!(req.action.is_input(), "Invalid capture request");
        ensure!(after.settle_ms <= 1000, "Invalid settle delay");
        layout(&after.monitors)?;
        capture::check_area(after.area)?;
        if let Some(plan) = &after.pixels {
            frames.check_inline(&req, after.area, plan)?;
        }
        desktop.live()?;
    }
    let mut result = match &req.action {
        Action::Status | Action::Windows | Action::Focus => desktop.status(&req.action)?,
        Action::PrepareKeyboard { auto_activate } => {
            let w = req.guard.as_ref().context("Missing keyboard window")?;
            let focused = desktop.keyboard_target(Some(w), *auto_activate)?;
            let mut result = desktop.status(&Action::Status)?;
            result["focused"] = focused.snapshot();
            result
        }
        Action::Screenshot(area) => {
            check_window(req.guard.as_ref())?;
            let bytes = frames.capture(&req, *area, req.pixels.as_ref(), |raw| {
                desktop.capture(*area, vec![], raw)
            })?;
            desktop.live()?;
            return Ok(bytes);
        }
        Action::ElementBounds { element } => json!(uia::element_bounds(
            &desktop,
            req.guard.as_ref().context("Select a UIA window")?,
            element,
        )?),
        Action::Inspect => uia::inspect(
            &desktop,
            req.guard.as_ref().context("Select a UIA window")?,
            req.control.as_ref(),
        )?,
        Action::Input(_) | Action::Sequence { .. } => desktop.input(&req)?,
        Action::Uia { element, operation } => uia::act(
            &desktop,
            req.guard.as_ref().context("Select a UIA window")?,
            element,
            *operation,
        )?,
        Action::Window { op } => {
            window::manage(&desktop, req.guard.as_ref().context("Missing window")?, op)?
        }
        Action::Clipboard { op } => clipboard::run(&desktop, op)?,
        Action::Browser(input) => {
            let w = req.guard.as_ref().context("Select a window")?;
            crate::browser::act(input, w, cancelled, || {
                desktop.live()?;
                ensure!(
                    describe(unsafe { GetForegroundWindow() })
                        .is_some_and(|actual| actual.same_snapshot(w)),
                    "Select the foreground window"
                );
                Ok(())
            })?
        }
        Action::Insert {
            text,
            focus_id,
            verify_text,
        } => {
            crate::protocol::check_text(text, false)?;
            let target = focus::read()?;
            ensure!(
                target.focus_id == *focus_id && target.accepts_text(),
                "Focus changed or no verified text field. No text sent."
            );
            ensure!(
                editor::insert(&desktop, &target, text, *verify_text)?,
                "Direct insertion requires a supported multiline editor"
            );
            json!({"sent":true,"typeMethod":"replaceSelection","verified":verify_text})
        }
    };
    crate::receiver::after(&req.action, &mut result, || {
        crate::receiver::settle(|| desktop.live(), focus::hint, PartialEq::eq)
    })?;
    if result.get("focusAfter").is_some_and(Value::is_null)
        && let Some(w) = describe(unsafe { GetForegroundWindow() })
    {
        // Foreground alone is not proof of a stable keyboard receiver.
        result["foregroundWindow"] = w.id.into();
    }
    if let Some(after) = &req.after {
        // Keep a confirmed dispatch separate from a failed observation. A
        // broken pipe is still ambiguous and never reaches this reply.
        let captured = (|| -> Result<_> {
            desktop.wait(after.settle_ms)?;
            layout(&after.monitors)?;
            result["cursor"] = cursor_json()?;
            let mut prefix = serde_json::to_vec(&result)?;
            prefix.push(b'\n');
            if let Some(plan) = &after.pixels {
                let bytes = frames.capture(&req, after.area, Some(plan), |raw| {
                    desktop.capture(after.area, vec![], raw)
                })?;
                desktop.live()?;
                prefix.extend(bytes);
                Ok(prefix)
            } else {
                desktop.capture(after.area, prefix, false)
            }
        })();
        return captured.or_else(|error| {
            result["captureError"] = error.to_string().into();
            let mut prefix = serde_json::to_vec(&result)?;
            prefix.push(b'\n');
            Ok(prefix)
        });
    }
    desktop.live()?;
    Ok(serde_json::to_vec(&result)?)
}

struct Desktop {
    session: Session,
    lease: Option<Lease>,
    cancelled: Arc<AtomicBool>,
}
impl Desktop {
    fn live(&self) -> Result<()> {
        self.session.check()?;
        if let Some(lease) = &self.lease {
            lease.check()?;
        }
        // The PI2 reader owns stdin and signals EOF independently of input.
        ensure!(
            !self.cancelled.load(Ordering::Acquire),
            "Computer input cancelled: worker disconnected"
        );
        Ok(())
    }
    fn until(&self, end: Instant) -> Result<()> {
        super::wait_until(end, 20, || self.live())
    }
    fn wait(&self, ms: u16) -> Result<()> {
        self.until(Instant::now() + Duration::from_millis(ms.into()))
    }

    fn status(&self, action: &Action) -> Result<Value> {
        let uia = focus::available();
        let mut result = json!({
            "windowsSessionId": self.session.id, "monitors": monitors()?, "cursor": cursor_json()?,
            "mouse": true, "keyboard": true, "focusAvailable": true, "capture": true,
            "platform": "win32", "listWindows": true, "controls":uia.then_some("uia"), "nativeText":uia, "uia": uia, "uiaActions": uia, "nativeEvents": true
        });
        match action {
            Action::Windows => {
                let (visible, minimized): (Vec<_>, Vec<_>) =
                    windows()?.into_iter().partition(|w| unsafe {
                        IsIconic(w.id.parse::<isize>().unwrap_or_default() as HWND) == 0
                    });
                let active = (unsafe { GetForegroundWindow() } as isize).to_string();
                if visible.iter().any(|w| w.id == active) {
                    result["activeWindow"] = active.into();
                }
                result["windowsTruncated"] = (visible.len() + minimized.len() >= 150).into();
                result["windows"] = json!(visible);
                result["minimized"] = json!(minimized);
            }
            Action::Focus => match focus::read() {
                Ok(focused) => {
                    result["focused"] = focused.snapshot();
                    result["focused"]["imeMode"] = focused.ime_mode().into();
                }
                // A foreground transition need not have a keyboard receiver yet.
                Err(error) => result["focusError"] = error.to_string().into(),
            },
            _ => (),
        }
        Ok(result)
    }
}

fn wide(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|&unit| unit == 0).unwrap_or(buf.len())])
}
