//! Session checks, permission preflight and dispatch on the active macOS desktop.
mod capture;
mod clipboard;
mod display;
mod events;
mod focus;
mod input;
mod overlay;
mod quartz;
mod window;
pub(super) use events::listen;
pub use overlay::overlay;

use super::unix;
use crate::protocol::{Action, Request, Window};
use anyhow::{Context, Result, ensure};
use display::{cursor_json, monitors};
use objc2::rc::autoreleasepool;
use objc2_core_foundation::{CFBoolean, CFDictionary, CFNumber, CFRetained, CFString, CFType};
use objc2_core_graphics::{
    CGPreflightListenEventAccess, CGPreflightPostEventAccess, CGPreflightScreenCaptureAccess,
    CGSessionCopyCurrentDictionary,
};
use serde_json::{Value, json};
use std::{
    cell::Cell,
    path::PathBuf,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};
use window::{check_window, windows};

type Dict = CFDictionary<CFString, CFType>;
fn number(dict: &Dict, key: &CFString) -> Option<i32> {
    dict.get(key)?.downcast_ref::<CFNumber>()?.as_i32()
}

fn session() -> Result<()> {
    ensure!(
        objc2::available!(macos = 14.0),
        "The Rust helper requires macOS 14 or later"
    );
    let info = CGSessionCopyCurrentDictionary().context("No macOS graphical session")?;
    // Quartz returns CFString keys and CF objects; check each value's type.
    let info: CFRetained<Dict> = unsafe { CFRetained::cast_unchecked(info) };
    let flag = |key, missing| -> Result<bool> {
        let Some(value) = info.get(&CFString::from_str(key)) else {
            return Ok(missing);
        };
        if let Some(flag) = value.downcast_ref::<CFBoolean>() {
            return Ok(flag.as_bool());
        }
        match value.downcast_ref::<CFNumber>().and_then(CFNumber::as_i32) {
            Some(0) => Ok(false),
            Some(1) => Ok(true),
            _ => anyhow::bail!("Unknown macOS session state"),
        }
    };
    let uid = number(&info, &CFString::from_str("kCGSSessionUserIDKey"));
    ensure!(
        flag("kCGSSessionOnConsoleKey", false)?
            && flag("kCGSSessionLoginDoneKey", false)?
            && !flag("CGSSessionScreenIsLocked", false)?
            && uid == Some(rustix::process::geteuid().as_raw() as i32),
        "macOS desktop unavailable: use the active, unlocked graphical session of the same user"
    );
    Ok(())
}
struct Desktop<'a> {
    cancelled: &'a AtomicBool,
    lease: Option<PathBuf>,
    watch_pipe: bool,
    checked: Cell<Instant>,
}
impl Desktop<'_> {
    fn prepare_keyboard(&self, w: &Window, allowed: bool) -> Result<()> {
        ensure!(
            focus::trusted() && CGPreflightPostEventAccess(),
            "Accessibility permission required"
        );
        crate::plan::activate(
            allowed,
            || {
                self.live()?;
                window::live_window(w)?;
                Ok(focus::read().is_ok_and(|f| f.window == *w))
            },
            || {
                focus::manage(
                    self,
                    &window::live_window(w)?,
                    &crate::protocol::WindowOp::Activate,
                )
                .map(|_| true)
            },
        )
        .map(drop)
    }
    fn live(&self) -> Result<()> {
        unix::check_access(self.cancelled, self.watch_pipe, self.lease.as_deref())?;
        if self.checked.get().elapsed() >= Duration::from_millis(50) {
            session()?;
            self.checked.set(Instant::now());
        }
        Ok(())
    }
}
fn status(action: &Action) -> Result<Value> {
    // Preflight only. Never ask the OS to present a permission dialog.
    let capture = CGPreflightScreenCaptureAccess();
    let input = CGPreflightPostEventAccess();
    let ax = focus::trusted();
    let mut result = json!({"monitors":monitors()?,"cursor":cursor_json()?,"capture":capture,
        "platform":"darwin", "inputMonitoring": CGPreflightListenEventAccess(),
        "mouse":input,"keyboard":input && ax,"focusAvailable":ax,"listWindows":true,"uia":false,"controls":ax.then_some("ax"),"nativeText":ax});
    if matches!(action, Action::Windows) {
        if ax {
            result["minimized"] = json!(focus::minimized()?);
        }
        let visible = windows()?;
        result["windowsTruncated"] = (visible.len() > 150).into();
        result["windows"] = json!(
            visible
                .into_iter()
                .take(150)
                .map(|(_, w)| w)
                .collect::<Vec<_>>()
        );
    } else if matches!(action, Action::Focus) && ax {
        let focused = focus::read()?;
        result["focused"] = json!(focused);
        result["focused"]["textInput"] = focused.can_type().into();
        result["focused"]["nativeInsert"] = focused.native_insert().into();
    }
    Ok(result)
}

pub(super) fn execute(
    req: Request,
    cancelled: &AtomicBool,
    serve: bool,
    frames: &crate::pixels::Store,
) -> Result<Vec<u8>> {
    autoreleasepool(|_| {
        let d = Desktop {
            cancelled,
            lease: req.lease.as_deref().map(unix::lease_dir).transpose()?,
            watch_pipe: serve,
            checked: Cell::new(Instant::now()),
        };
        // Reject a revoked lease before even querying the graphical session.
        d.live()?;
        session()?;
        let mut value = match &req.action {
            Action::Status | Action::Windows | Action::Focus => status(&req.action)?,
            Action::PrepareKeyboard { auto_activate } => {
                let w = req.guard.as_ref().context("Missing keyboard window")?;
                d.prepare_keyboard(w, *auto_activate)?;
                let result = status(&Action::Focus)?;
                ensure!(
                    result["focused"]["window"]["id"] == w.id,
                    "Focus changed. Run focus again."
                );
                result
            }
            Action::Screenshot(area) => {
                check_window(req.guard.as_ref(), None)?;
                ensure!(
                    CGPreflightScreenCaptureAccess(),
                    "Screen Recording permission required"
                );
                let bytes = frames.capture(&req, *area, req.pixels.as_ref(), |raw| {
                    capture::capture(&d, *area, req.guard.as_ref(), raw)
                })?;
                d.live()?;
                return Ok(bytes);
            }
            Action::Window { op } => {
                focus::manage(&d, req.guard.as_ref().context("Missing window")?, op)?
            }
            Action::Clipboard { op } => clipboard::run(&d, op)?,
            Action::Browser(input) => {
                let w = req.guard.as_ref().context("Select a window")?;
                crate::browser::act(input, w, cancelled, || {
                    d.live()?;
                    ensure!(
                        focus::read()?.window.same_snapshot(w),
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
                ensure!(!verify_text, "Exact AX verification is unavailable");
                focus::insert(&d, text, focus_id)?;
                json!({"sent":true,"typeMethod":"replaceSelection"})
            }
            Action::ElementBounds { element } => json!(focus::element_bounds(
                &d,
                req.guard.as_ref().context("Select an AX window")?,
                element,
            )?),
            Action::Inspect | Action::Uia { .. } => focus::controls(&d, &req)?,
            Action::Input(_) | Action::Sequence { .. } => input::run(&d, &req)?,
        };
        crate::receiver::after(&req.action, &mut value, || {
            crate::receiver::settle(|| d.live(), focus::hint, PartialEq::eq)
        })?;
        d.live()?;
        Ok(serde_json::to_vec(&value)?)
    })
}
