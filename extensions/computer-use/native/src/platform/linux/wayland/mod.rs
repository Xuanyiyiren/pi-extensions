//! One transient system-portal grant per PI1 worker. Never use DISPLAY, an
//! unscoped PipeWire socket, or a compositor-private remote-control service.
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

pub(super) struct Wayland(Option<Portal>);
impl Wayland {
    pub(super) fn detect() -> Option<Self> {
        detected().then_some(Self(None))
    }

    pub(super) fn check_session(&self, cancelled: &AtomicBool) -> Result<()> {
        if let Some(portal) = &self.0 {
            portal.live(cancelled)?;
        }
        Ok(())
    }

    pub(super) fn execute(
        &mut self,
        req: Request,
        cancelled: &AtomicBool,
        serve: bool,
    ) -> Result<Vec<u8>> {
        ensure!(
            req.lease.is_none(),
            "Wayland uses the system sharing indicator"
        );
        if let Action::WaylandStart { pointer, keyboard } = req.action {
            ensure!(
                serve,
                "Wayland requires a persistent desktop worker (duplex SSH)"
            );
            ensure!(self.0.is_none(), "Wayland session already started");
            pending()?;
            self.0 = Some(Portal::open(pointer, keyboard, cancelled)?);
        }
        let Some(portal) = &self.0 else {
            ensure!(
                matches!(req.action, Action::Status),
                "Wayland portal stopped. Start a new session."
            );
            return Ok(serde_json::to_vec(&pending()?)?);
        };
        portal.live(cancelled)?;
        ensure!(
            req.guard.is_none(),
            "Window targeting is unavailable through the Wayland portal"
        );
        let result = match &req.action {
            Action::WaylandStart { .. } | Action::Status => portal.status(),
            Action::Focus => {
                ensure!(portal.keyboard, "Wayland focus requires a keyboard grant");
                let mut status = portal.status();
                let receiver = focus::Receiver::current(|| portal.live(cancelled))?;
                status["focused"] = receiver.summary()?;
                status
            }
            Action::Screenshot(area) => return portal.capture(*area, cancelled),
            Action::Input(_) | Action::Sequence { .. } => {
                req.targets(|_| bail!("Wayland cannot guard a window"))?;
                let (steps, sequence) = req.input_steps()?;
                portal.input(steps, &req.monitors, sequence, cancelled)?
            }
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
        portal.live(cancelled)?;
        Ok(serde_json::to_vec(&result)?)
    }
}

impl Portal {
    fn status(&self) -> Value {
        let Rect { width, height, .. } = self.screen;
        json!({"platform":"wayland", "portal":"active", "capture":true, "mouse":self.pointer,
            "keyboard":self.keyboard,"focusAvailable":self.keyboard,"nativeText":self.keyboard,
            "listWindows":false, "uia":false,
            "monitors":[{"id":"0", "primary":true, "x":0, "y":0, "width":width, "height":height}]})
    }

    fn capture(&self, area: Rect, cancelled: &AtomicBool) -> Result<Vec<u8>> {
        capture::check_area(self.screen, area)?;
        let png = self.frame(cancelled)?;
        ensure!(
            capture::dimensions(&png)? == self.screen,
            "Wayland portal stopped: stream size changed. Observe again after restarting."
        );
        let image = capture::crop(png, self.screen, area).context("Invalid Wayland frame")?;
        self.live(cancelled)?;
        Ok(image)
    }
}
