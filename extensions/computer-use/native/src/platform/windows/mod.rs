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
pub use events::EventWait;
use lease::Lease;
pub use overlay::overlay;
use serde_json::{Value, json};
use session::Session;
use std::{
    ptr::null_mut,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};
use window::{check_window, describe, windows};
use windows_sys::Win32::{
    Foundation::HWND,
    System::{
        Console::{GetStdHandle, STD_INPUT_HANDLE},
        Pipes::PeekNamedPipe,
    },
    UI::WindowsAndMessaging::{GetForegroundWindow, IsIconic},
};

pub(super) fn execute(req: Request, cancelled: &AtomicBool, serve: bool) -> Result<Vec<u8>> {
    let session = Session::begin(req.session)?;
    let desktop = Desktop {
        session,
        lease: req.lease.as_deref().map(Lease::open).transpose()?,
        watch_pipe: serve
            && matches!(
                req.action,
                Action::Input(_)
                    | Action::PrepareKeyboard { .. }
                    | Action::Sequence { .. }
                    | Action::WaitUntil
                    | Action::Inspect
                    | Action::ElementBounds { .. }
                    | Action::Browser(_)
                    | Action::Uia { .. }
                    | Action::Window { .. }
                    | Action::Clipboard { .. }
                    | Action::Insert { .. }
            ),
    };
    desktop.live()?;
    let input = matches!(
        req.action,
        Action::Input(_)
            | Action::Browser(_)
            | Action::Sequence { .. }
            | Action::Uia { .. }
            | Action::Window { .. }
            | Action::Insert { .. }
            | Action::Clipboard {
                op: crate::protocol::ClipboardOp::Paste { .. }
                    | crate::protocol::ClipboardOp::Copy { .. }
                    | crate::protocol::ClipboardOp::PasteCurrent { .. }
            }
    );
    ensure!(input || req.after.is_none(), "Invalid capture request");
    ensure!(
        input || req.event_wait.is_none() || matches!(req.action, Action::WaitUntil),
        "Unexpected event wait"
    );
    let mut result = match &req.action {
        Action::Status | Action::Windows | Action::Focus => desktop.status(&req.action)?,
        Action::PrepareKeyboard { auto_activate } => {
            let w = req.guard.as_ref().context("Missing keyboard window")?;
            let focused = desktop.keyboard_target(
                Some(w),
                *auto_activate,
                crate::receiver::Transition::Initial,
            )?;
            let mut result = desktop.status(&Action::Status)?;
            result["focused"] = focused.snapshot();
            result
        }
        Action::Screenshot(area) => {
            check_window(req.guard.as_ref())?;
            return desktop.capture(*area, vec![]);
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
        Action::WaitUntil => {
            let spec = req.event_wait.as_ref().context("Missing desktop event")?;
            events::Listener::subscribe(&desktop, spec, false)?.wait(&desktop)?
        }
        Action::Input(_)
        | Action::Browser(_)
        | Action::Sequence { .. }
        | Action::Uia { .. }
        | Action::Window { .. }
        | Action::Insert { .. }
        | Action::Clipboard { .. } => {
            if let Some(after) = &req.after {
                ensure!(after.settle_ms <= 1000, "Invalid settle delay");
                layout(&after.monitors)?;
                capture::check_area(after.area)?;
            }
            let listener = req
                .event_wait
                .as_ref()
                .map(|spec| events::Listener::subscribe(&desktop, spec, true))
                .transpose()?;
            desktop.live()?;
            let mut value = match &req.action {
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
                            describe(unsafe { GetForegroundWindow() }).as_ref() == Some(w),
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
                _ => desktop.input(&req)?,
            };
            if let Some(listener) = listener {
                value["waitFor"] = listener.wait(&desktop).map_err(|e| {
                    anyhow::anyhow!(
                        "Input dispatched but event wait failed. Observe before retrying: {e}"
                    )
                })?;
            }
            value
        }
    };
    crate::receiver::after(&req.action, &mut result, || {
        crate::receiver::settle(|| desktop.live(), focus::hint, PartialEq::eq)
    })?;
    if let Some(after) = req.after {
        return (|| -> Result<_> {
            desktop.wait(after.settle_ms)?;
            layout(&after.monitors)?;
            result["cursor"] = cursor_json()?;
            let mut prefix = serde_json::to_vec(&result)?;
            prefix.push(b'\n');
            desktop.capture(after.area, prefix)
        })()
        .map_err(|e| {
            anyhow::anyhow!("Action completed but capture failed. Observe before retrying: {e}")
        });
    }
    desktop.live()?;
    Ok(serde_json::to_vec(&result)?)
}

struct Desktop {
    session: Session,
    lease: Option<Lease>,
    watch_pipe: bool,
}
impl Desktop {
    fn live(&self) -> Result<()> {
        self.session.check()?;
        if let Some(lease) = &self.lease {
            lease.check()?;
        }
        if self.watch_pipe {
            // A closed SSH or parent pipe revokes a running gesture. In once
            // mode the end of stdin is normal and not a cancellation signal.
            ensure!(
                unsafe {
                    PeekNamedPipe(
                        GetStdHandle(STD_INPUT_HANDLE),
                        null_mut(),
                        0,
                        null_mut(),
                        null_mut(),
                        null_mut(),
                    )
                } != 0,
                "Computer input cancelled: worker disconnected"
            );
        }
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
                result["windows"] = json!(visible);
                result["minimized"] = json!(minimized);
            }
            Action::Focus => {
                let focused = focus::read()?;
                result["focused"] = focused.snapshot();
                result["focused"]["imeMode"] = focused.ime_mode().into();
            }
            _ => (),
        }
        Ok(result)
    }
}

fn wide(buf: &[u16]) -> String {
    String::from_utf16_lossy(&buf[..buf.iter().position(|&unit| unit == 0).unwrap_or(buf.len())])
}
