//! Top-level window identity, hit testing and management.
use super::{
    Desktop,
    display::{monitors, rect},
    wide,
};
use crate::protocol::{Window, WindowOp};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::ptr::null_mut;
use windows_sys::Win32::{
    Foundation::{GetLastError, HWND, POINT, RECT, SetLastError},
    UI::{Input::KeyboardAndMouse::IsWindowEnabled, WindowsAndMessaging::*},
};

// Explicit activation needs the exact HWND. Keyboard preparation can also
// recognize an owned panel, subject to a final Focus::matches UIA check.
pub(super) fn activate(d: &Desktop, w: &Window, keyboard: bool) -> Result<bool> {
    let hwnd = w.id.parse::<isize>()? as HWND;
    ensure!(!hwnd.is_null(), "Invalid window ID");
    crate::plan::activate(
        true,
        || {
            d.live()?;
            live_window(w)?;
            ensure!(
                unsafe { IsWindowEnabled(hwnd) } != 0,
                "Window disabled. Select the active dialog."
            );
            let active = unsafe { GetForegroundWindow() };
            Ok(active == hwnd
                || keyboard && describe(active).is_some_and(|panel| owned_panel(w, &panel)))
        },
        // Do not attach thread queues, send Alt or click to bypass the OS.
        || Ok(unsafe { SetForegroundWindow(hwnd) } != 0),
    )
}

pub(super) fn manage(d: &Desktop, w: &Window, op: &WindowOp) -> Result<Value> {
    let hwnd = w.id.parse::<isize>()? as HWND;
    if matches!(op, WindowOp::Move { .. } | WindowOp::Resize { .. }) {
        op.validate(&monitors()?.iter().map(|m| m.area).collect::<Vec<_>>())?;
    }
    ensure!(
        !hwnd.is_null()
            && unsafe { GetAncestor(hwnd, GA_ROOT) } == hwnd
            && describe_any(hwnd).is_some_and(|current| current.same_frame(w)),
        "Managed window changed. Observe again."
    );
    let minimized = unsafe { IsIconic(hwnd) != 0 };
    ensure!(
        !minimized || matches!(op, WindowOp::Activate | WindowOp::Restore),
        "Restore the window first"
    );
    d.live()?;
    let flags = SWP_ASYNCWINDOWPOS | SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER;
    // Respect foreground restrictions. Do not attach queues, synthesize Alt,
    // force termination or synchronously block on an unresponsive process.
    let sent = unsafe {
        match *op {
            WindowOp::Activate => {
                ensure!(!minimized, "Restore the minimized window before activation");
                let sent = activate(d, w, false)?;
                return Ok(json!({"sent":sent,"foreground":true}));
            }
            WindowOp::Minimize => ShowWindowAsync(hwnd, SW_MINIMIZE),
            WindowOp::Maximize => ShowWindowAsync(hwnd, SW_MAXIMIZE),
            WindowOp::Restore => ShowWindowAsync(hwnd, SW_RESTORE),
            WindowOp::Close => PostMessageW(hwnd, WM_CLOSE, 0, 0),
            WindowOp::Move { x, y } => SetWindowPos(
                hwnd,
                null_mut(),
                x.into(),
                y.into(),
                0,
                0,
                flags | SWP_NOSIZE,
            ),
            WindowOp::Resize { width, height } => SetWindowPos(
                hwnd,
                null_mut(),
                0,
                0,
                width.into(),
                height.into(),
                flags | SWP_NOMOVE,
            ),
        }
    };
    ensure!(
        sent != 0,
        "Window request not confirmed. Observe before retrying."
    );
    Ok(json!({"sent":true}))
}

pub(super) fn describe(h: HWND) -> Option<Window> {
    if unsafe { IsIconic(h) } != 0 {
        return None;
    }
    describe_any(h)
}
pub(super) fn process(h: HWND) -> Option<u32> {
    let mut pid = 0;
    (unsafe { GetWindowThreadProcessId(h, &mut pid) } != 0 && pid != 0).then_some(pid)
}
fn describe_any(h: HWND) -> Option<Window> {
    describe_window(h).ok()
}
// Focus requests need to distinguish a non-targetable foreground surface
// from a failed activation. Never expose a title or accept an unknown HWND.
pub(super) fn describe_window(h: HWND) -> Result<Window> {
    let mut title = [0; 241];
    let mut bounds = RECT::default();
    let pid = process(h)
        .context("Foreground window is gone or its process is unavailable. Check windows.")?;
    // A floating command line can be its own top-level HWND with no title.
    // Record only a direct, same-process relationship to a visible root;
    // neither sharing a PID nor sharing a distant ancestor is sufficient.
    let owner = unsafe {
        ensure!(
            IsWindowVisible(h) != 0 && GetAncestor(h, GA_ROOT) == h,
            "Foreground surface is not a visible top-level window. Check windows."
        );
        ensure!(
            GetWindowRect(h, &mut bounds) != 0,
            "Cannot read foreground window bounds. Check windows."
        );
        let parent = GetWindow(h, GW_OWNER);
        let owner = (!parent.is_null()
            && parent != h
            && GetAncestor(h, GA_ROOTOWNER) == parent
            && IsWindowVisible(parent) != 0
            && process(parent) == Some(pid))
        .then(|| (parent as isize).to_string());
        SetLastError(0);
        if GetWindowTextW(h, title.as_mut_ptr(), title.len() as i32) <= 0 {
            ensure!(
                GetLastError() == 0,
                "Cannot read the foreground window title. Check windows."
            );
            ensure!(
                owner.is_some(),
                "Foreground surface is untitled with no verified owner. Check windows or bring the target forward manually."
            );
        }
        owner
    };
    Ok(Window {
        id: (h as isize).to_string(),
        title: wide(&title),
        pid,
        owner,
        bounds: rect(bounds).context("Invalid foreground window bounds. Check windows.")?,
    })
}

// Named popups and modal dialogs require their own ID. An untitled palette
// may stand in for its enabled owner, never the reverse or for a sibling.
pub(super) fn owned_panel(w: &Window, panel: &Window) -> bool {
    if panel.owner.as_ref() != Some(&w.id) || !panel.title.is_empty() || panel.pid != w.pid {
        return false;
    }
    let (Ok(owner), Ok(hwnd)) = (w.id.parse::<isize>(), panel.id.parse::<isize>()) else {
        return false;
    };
    let mut class = [0; 128];
    unsafe {
        IsWindowEnabled(owner as HWND) != 0
            && IsWindowEnabled(hwnd as HWND) != 0
            && GetClassNameW(hwnd as HWND, class.as_mut_ptr(), class.len() as i32) > 0
            && wide(&class) != "#32770"
    }
}
pub(super) fn windows() -> Result<Vec<Window>> {
    unsafe extern "system" fn visit(h: HWND, ctx: isize) -> i32 {
        // EnumWindows calls synchronously and never retains this pointer.
        let found = unsafe { &mut *(ctx as *mut Vec<Window>) };
        if let Some(w) = describe_any(h) {
            found.push(w);
        }
        (found.len() < 150) as i32
    }
    let mut all = vec![];
    ensure!(
        unsafe { EnumWindows(Some(visit), std::ptr::from_mut(&mut all) as isize) } != 0
            || all.len() == 150,
        "Cannot enumerate windows"
    );
    Ok(all)
}
pub(super) fn check_point(guard: &Window, point: POINT) -> Result<()> {
    let root = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
    ensure!(
        describe(root).is_some_and(|hit| hit.same_frame(guard) || owned_panel(guard, &hit)),
        "Target window is covered. Observe again."
    );
    Ok(())
}
pub(super) fn live_window(expected: &Window) -> Result<Window> {
    let h = expected.id.parse::<isize>()? as HWND;
    describe(h)
        .filter(|w| w == expected)
        .context("Window changed. Observe again.")
}
pub(super) fn check_window(guard: Option<&Window>) -> Result<()> {
    if let Some(expected) = guard {
        ensure!(
            live_window(expected)?.bounds == expected.bounds,
            "Window moved or resized after planning. Observe again."
        );
    }
    Ok(())
}
