//! Callbacks invalidate an observation. Like X11 and AX, they never decide
//! whether a condition matched or forward the OS event payload.
use super::{Desktop, uia::Watch};
use crate::{
    pipe::Subscription,
    protocol::{Action, Request},
};
use anyhow::{Context, Result, ensure};
use std::{
    cell::Cell,
    ptr::{null, null_mut},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{HWND, WAIT_FAILED},
    UI::{Accessibility::*, WindowsAndMessaging::*},
};

// Out-of-context hooks run on the registering thread's message pump.
thread_local! { static DIRTY: Cell<bool> = const { Cell::new(false) }; }
unsafe extern "system" fn notify(
    _: HWINEVENTHOOK,
    _: u32,
    _: HWND,
    _: i32,
    _: i32,
    _: u32,
    _: u32,
) {
    DIRTY.set(true);
}

// Limit each drain so a flood of events cannot starve lease or Esc checks.
pub(super) fn pump() -> Result<()> {
    let mut msg = MSG::default();
    for _ in 0..64 {
        unsafe {
            if PeekMessageW(&mut msg, null_mut(), 0, 0, PM_REMOVE) == 0 {
                break;
            }
            ensure!(msg.message != WM_QUIT, "Desktop helper stopped");
            TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}

struct Hooks(Vec<HWINEVENTHOOK>);
impl Drop for Hooks {
    fn drop(&mut self) {
        for hook in self.0.drain(..) {
            unsafe {
                UnhookWinEvent(hook);
            }
        }
    }
}

pub(super) fn listen(d: &Desktop, req: &Request, sub: &Subscription) -> Result<Vec<u8>> {
    if matches!(req.action, Action::Inspect) {
        let watch = Watch::subscribe(req.watch_window.as_deref().context("Missing UIA window")?)?;
        d.live()?;
        sub.ready("uia")?;
        while sub.live() {
            d.live()?;
            if watch.wait(Duration::from_millis(20))? {
                sub.pulse()?;
            }
        }
        return Ok(vec![]);
    }

    pump()?;
    let mut hooks = Hooks(Vec::new());
    for (first, last) in [
        (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
        (EVENT_OBJECT_CREATE, EVENT_OBJECT_HIDE),
        (EVENT_OBJECT_FOCUS, EVENT_OBJECT_FOCUS),
        (EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_NAMECHANGE),
        (EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND),
    ] {
        let hook = unsafe {
            SetWinEventHook(
                first,
                last,
                null_mut(),
                Some(notify),
                0,
                0,
                WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
            )
        };
        ensure!(
            !hook.is_null(),
            "Cannot subscribe to Windows desktop events"
        );
        hooks.0.push(hook);
    }
    d.live()?;
    sub.ready("winEvent")?;
    while sub.live() {
        d.live()?;
        ensure!(
            unsafe { MsgWaitForMultipleObjectsEx(0, null(), 20, QS_ALLINPUT, MWMO_INPUTAVAILABLE) }
                != WAIT_FAILED,
            "Desktop event wait failed"
        );
        pump()?;
        if DIRTY.replace(false) {
            sub.pulse()?;
        }
    }
    Ok(vec![])
}
