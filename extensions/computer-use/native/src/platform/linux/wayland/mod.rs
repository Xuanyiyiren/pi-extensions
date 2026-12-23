//! One transient system-portal grant per PI2 worker. Never use DISPLAY, an
//! unscoped PipeWire socket, or a compositor-private remote-control service.
mod accessibility;
mod capture;
mod focus;
mod input;
mod portal;

use crate::protocol::{Action, Rect, Request};
use anyhow::{Context, Result, bail, ensure};
use portal::Portal;
use serde_json::{Value, json};
use std::{env, os::unix::fs::FileTypeExt, path::PathBuf, sync::atomic::AtomicBool};

pub(super) fn detected() -> bool {
    env::var("XDG_SESSION_TYPE").as_deref() == Ok("wayland")
        || env::var_os("WAYLAND_DISPLAY").is_some_and(|s| !s.is_empty())
}

// Checking status must not start D-Bus services, request permissions, read
// pixels or invent a monitor size before the user chooses what to share.
fn pending() -> Result<Value> {
    let runtime = env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from);
    let name = env::var_os("WAYLAND_DISPLAY")
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "wayland-0".into());
    let socket = |path: &std::path::Path| {
        path.is_absolute() && path.metadata().is_ok_and(|m| m.file_type().is_socket())
    };
    ensure!(
        socket(&runtime.clone().unwrap_or_default().join(name)),
        "Wayland display unavailable. Use the target desktop's WAYLAND_DISPLAY and XDG_RUNTIME_DIR."
    );
    ensure!(
        match env::var("DBUS_SESSION_BUS_ADDRESS") {
            Ok(address) => address.starts_with("unix:") && !address.contains(';'),
            Err(_) => runtime.is_some_and(|p| socket(&p.join("bus"))),
        },
        "Wayland needs the target desktop's local session bus"
    );
    Ok(
        json!({"platform":"wayland", "portal":"pending", "monitors":[], "capture":false,
        "mouse":false,"keyboard":false,"focusAvailable":false,"listWindows":false,"uia":false}),
    )
}

pub(super) struct Wayland(std::sync::OnceLock<Portal>);
impl Wayland {
    pub(super) fn detect() -> Option<Self> {
        detected().then(|| Self(Default::default()))
    }

    pub(super) fn check_session(&self, cancelled: &AtomicBool) -> Result<()> {
        if let Some(portal) = self.0.get() {
            portal.live(cancelled)?;
        }
        Ok(())
    }

    pub(super) fn check_listener(&self, action: &Action, cancelled: &AtomicBool) -> Result<()> {
        let portal = self
            .0
            .get()
            .context("Wayland portal stopped. Start a new session.")?;
        portal.live(cancelled)?;
        if matches!(action, Action::Focus) {
            ensure!(portal.keyboard, "Wayland focus requires a keyboard grant");
        } else {
            ensure!(
                portal.accessibility.is_some(),
                "Wayland accessibility unavailable"
            );
        }
        Ok(())
    }

    pub(super) fn execute(
        &self,
        req: Request,
        cancelled: &AtomicBool,
        serve: bool,
        frames: &crate::pixels::Store,
    ) -> Result<Vec<u8>> {
        ensure!(
            req.lease.is_none(),
            "Wayland uses the system sharing indicator"
        );
        ensure!(
            req.guard.is_none(),
            "Wayland cannot use a geometric window guard"
        );
        ensure!(
            req.accessible_window.is_none()
                || matches!(req.action, Action::Inspect | Action::Uia { .. }),
            "Wayland window IDs are only for accessibility"
        );
        if let Action::WaylandStart {
            pointer,
            keyboard,
            controls,
        } = req.action
        {
            ensure!(
                serve,
                "Wayland requires a persistent desktop worker (duplex SSH)"
            );
            ensure!(self.0.get().is_none(), "Wayland session already started");
            pending()?;
            let mut portal = Portal::open(pointer, keyboard, cancelled)?;
            if controls {
                // The same AT-SPI connection supplies windows and controls.
                // Missing accessibility must not prevent screen capture.
                portal.live(cancelled)?;
                portal.accessibility = accessibility::Access::open().ok();
            }
            ensure!(
                self.0.set(portal).is_ok(),
                "Wayland session already started"
            );
        }
        let Some(portal) = self.0.get() else {
            ensure!(
                matches!(req.action, Action::Status),
                "Wayland portal stopped. Start a new session."
            );
            return Ok(serde_json::to_vec(&pending()?)?);
        };
        portal.live(cancelled)?;
        let access = portal.accessibility.as_ref();
        let mut result = match &req.action {
            Action::WaylandStart { .. } | Action::Status => portal.status(),
            Action::Windows => {
                let mut status = portal.status();
                access
                    .context("Wayland accessibility unavailable")?
                    .list(&mut status, || portal.live(cancelled))?;
                status
            }
            Action::Inspect | Action::Uia { .. } => access
                .context("Wayland accessibility unavailable")?
                .controls(&req, portal.pointer, || portal.live(cancelled))?,
            Action::Focus => {
                ensure!(portal.keyboard, "Wayland focus requires a keyboard grant");
                let mut status = portal.status();
                let receiver = focus::Receiver::current(|| portal.live(cancelled))?;
                status["focused"] = receiver.summary(access)?;
                status
            }
            Action::Screenshot(area) => {
                let bytes = frames.capture(&req, *area, req.pixels.as_ref(), |raw| {
                    portal.capture(*area, cancelled, raw)
                })?;
                portal.live(cancelled)?;
                return Ok(bytes);
            }
            Action::Input(_) | Action::Sequence { .. } => portal.input(&req, cancelled)?,
            Action::Insert {
                text,
                focus_id,
                verify_text,
            } => {
                ensure!(
                    portal.keyboard,
                    "Keyboard was not granted by the Wayland portal"
                );
                crate::protocol::check_text(text, false)?;
                let live = || portal.live(cancelled);
                let receiver = focus::Receiver::current(live)?;
                receiver.check(Some(focus_id), true)?;
                receiver.insert(text, *verify_text, live)?
            }
            _ => bail!(
                "This operation is unavailable through the Wayland portal. Use a screen capture and screen coordinates."
            ),
        };
        crate::receiver::after(&req.action, &mut result, || {
            if !portal.keyboard {
                return Ok(None);
            }
            // Never use an old receiver across a click or a modal transition.
            // A missing AT-SPI hint is not a failed input; revoked access is.
            let live = || portal.live(cancelled);
            crate::receiver::settle(
                live,
                || {
                    focus::Receiver::current(live)
                        .and_then(|r| r.hint(access))
                        .ok()
                },
                PartialEq::eq,
            )
        })?;
        portal.live(cancelled)?;
        Ok(serde_json::to_vec(&result)?)
    }
}

impl Portal {
    fn status(&self) -> Value {
        let Rect { width, height, .. } = self.screen;
        let mut status = json!({"platform":"wayland", "portal":"active", "capture":true, "mouse":self.pointer,
            "keyboard":self.keyboard,"focusAvailable":self.keyboard,"nativeText":self.keyboard,
            "listWindows":self.accessibility.is_some(), "uia":false,
            "monitors":[{"id":"0", "primary":true, "x":0, "y":0, "width":width, "height":height}]});
        if self.accessibility.is_some() {
            status["controls"] = json!("atspi");
        }
        status
    }

    fn capture(&self, area: Rect, cancelled: &AtomicBool, raw: bool) -> Result<Vec<u8>> {
        capture::check_area(self.screen, area)?;
        let png = self.frame(cancelled)?;
        ensure!(
            capture::dimensions(&png)? == self.screen,
            "Wayland portal stopped: stream size changed. Observe again after restarting."
        );
        let image = capture::crop(png, self.screen, area, raw).context("Invalid Wayland frame")?;
        self.live(cancelled)?;
        Ok(image)
    }
}
