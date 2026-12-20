//! AX observers are tied to the registering thread's CFRunLoop. The callback
//! only sets a bit. Never dereference a callback's element or user data.
use super::{focus, session, unix, windows};
use crate::{
    pipe::Subscription,
    protocol::{Action, Request},
};
use anyhow::{Context, Result};
use objc2_core_foundation::{
    CFRetained, CFRunLoop, CFRunLoopSource, CFString, CFType, kCFRunLoopDefaultMode,
};
use std::{
    cell::Cell,
    collections::BTreeSet,
    ffi::c_void,
    ptr::{NonNull, null_mut},
    sync::atomic::AtomicBool,
};

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *mut CFType;
    fn AXObserverCreate(
        pid: i32,
        callback: extern "C" fn(*const CFType, *const CFType, *const CFString, *mut c_void),
        observer: *mut *mut CFType,
    ) -> i32;
    fn AXObserverAddNotification(
        observer: &CFType,
        app: &CFType,
        key: &CFString,
        context: *mut c_void,
    ) -> i32;
    fn AXObserverGetRunLoopSource(observer: &CFType) -> *const CFRunLoopSource;
}
thread_local! {static DIRTY: Cell<bool> = const {Cell::new(false)};}
extern "C" fn changed(_: *const CFType, _: *const CFType, _: *const CFString, _: *mut c_void) {
    DIRTY.set(true);
}
struct Observer {
    observer: CFRetained<CFType>,
    _app: CFRetained<CFType>,
    run_loop: CFRetained<CFRunLoop>,
}
impl Observer {
    fn open(pid: i32, names: &[&str]) -> Option<Self> {
        // Creation transfers ownership. The run-loop source is borrowed
        // from the retained observer; remove it before releasing either.
        unsafe {
            let app = CFRetained::from_raw(NonNull::new(AXUIElementCreateApplication(pid))?);
            let mut raw = null_mut();
            if AXObserverCreate(pid, changed, &mut raw) != 0 {
                return None;
            }
            let observer = CFRetained::from_raw(NonNull::new(raw)?);
            let mut registered = false;
            for name in names {
                registered |= AXObserverAddNotification(
                    &observer,
                    &app,
                    &CFString::from_str(name),
                    null_mut(),
                ) == 0;
            }
            if !registered {
                return None;
            }
            let run_loop = CFRunLoop::current()?;
            let source = AXObserverGetRunLoopSource(&observer).as_ref()?;
            run_loop.add_source(Some(source), kCFRunLoopDefaultMode);
            Some(Self {
                observer,
                _app: app,
                run_loop,
            })
        }
    }
}
impl Drop for Observer {
    fn drop(&mut self) {
        unsafe {
            self.run_loop.remove_source(
                AXObserverGetRunLoopSource(&self.observer).as_ref(),
                kCFRunLoopDefaultMode,
            );
        }
    }
}

pub(in crate::platform) fn listen(
    req: &Request,
    cancelled: &AtomicBool,
    sub: &Subscription,
) -> Result<Vec<u8>> {
    let lease = req.lease.as_deref().map(unix::lease_dir).transpose()?;
    let live = || {
        unix::check_access(cancelled, true, lease.as_deref())?;
        session()
    };
    live()?;
    let names: &[&str] = match req.action {
        Action::Focus => &[
            "AXFocusedUIElementChanged",
            "AXFocusedWindowChanged",
            "AXApplicationActivated",
            "AXApplicationDeactivated",
        ],
        Action::Inspect => &[
            "AXCreated",
            "AXUIElementDestroyed",
            "AXValueChanged",
            "AXSelectedChildrenChanged",
            "AXTitleChanged",
            "AXLayoutChanged",
        ],
        _ => &[
            "AXWindowCreated",
            "AXUIElementDestroyed",
            "AXTitleChanged",
            "AXApplicationActivated",
            "AXApplicationDeactivated",
            "AXFocusedWindowChanged",
            "AXWindowMiniaturized",
            "AXWindowDeminiaturized",
        ],
    };
    let mut observers = Vec::new();
    if focus::trusted() {
        let pids: BTreeSet<_> = windows()?
            .into_iter()
            .filter(|(_, w)| req.watch_window.as_ref().is_none_or(|id| id == &w.id))
            .map(|(pid, _)| pid)
            .collect();
        for pid in pids.into_iter().take(32) {
            live()?;
            if let Some(observer) = Observer::open(pid, names) {
                observers.push(observer);
            }
        }
    }
    live()?;
    if observers.is_empty() {
        // No AX provider (e.g. a view-only Quartz session). Let the host
        // report a bounded sampling fallback rather than pretend AX is live.
        sub.ready("sample")?;
        return Ok(vec![]);
    }
    let mode = unsafe { kCFRunLoopDefaultMode }.context("Missing AX run loop")?;
    sub.ready("ax")?;
    while sub.live() {
        live()?;
        CFRunLoop::run_in_mode(Some(mode), 0.1, true);
        if DIRTY.replace(false) {
            sub.pulse()?;
        }
    }
    Ok(vec![])
}
