//! X11 owns an authenticated connection per request, not a portal grant.
mod accessibility;
mod capture;
mod clipboard;
mod input;
mod overlay;
mod window;
pub use overlay::overlay;

use crate::platform::unix;
use crate::protocol::{Action, Rect, Request};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::PathBuf, sync::atomic::AtomicBool};
use x11rb::{
    connection::Connection,
    protocol::{
        randr,
        xproto::{self as x, AtomEnum},
        xtest,
    },
    rust_connection::RustConnection,
};

struct Desktop<'a> {
    conn: RustConnection,
    screen: usize,
    root: u32,
    lease: Option<PathBuf>,
    cancelled: &'a AtomicBool,
    watch_pipe: bool,
}

pub(super) fn execute(
    req: Request,
    cancelled: &AtomicBool,
    serve: bool,
    frames: &crate::pixels::Store,
) -> Result<Vec<u8>> {
    ensure!(
        req.accessible_window.is_none(),
        "X11 requires a native window guard"
    );
    super::check_x11_display(req.remote)?;
    let lease = req.lease.as_deref().map(unix::lease_dir).transpose()?;
    // Each request owns its X resources. Closing this connection also frees any
    // server-side pictures and named pixmaps if a window vanished mid-capture.
    let mut desktop = Desktop::connect(cancelled)?;
    desktop.lease = lease;
    desktop.watch_pipe = serve
        && !matches!(
            req.action,
            Action::Status | Action::Windows | Action::Focus | Action::Screenshot(_)
        );
    desktop.live()?;
    let mut result = match &req.action {
        Action::Status | Action::Windows | Action::Focus => desktop.status(&req.action)?,
        Action::WaylandStart { .. } => bail!("Not a Wayland desktop"),
        Action::PrepareKeyboard { auto_activate } => {
            let w = req.guard.as_ref().context("Missing keyboard window")?;
            desktop.prepare_keyboard(w, *auto_activate)?;
            let status = desktop.status(&Action::Focus)?;
            ensure!(
                status["focused"]["window"]["id"] == w.id && desktop.focus()?.0 == *w,
                "Focus changed. Run focus again."
            );
            status
        }
        Action::Screenshot(area) => {
            desktop.check_window(req.guard.as_ref())?;
            let bytes = frames.capture(&req, *area, req.pixels.as_ref(), |raw| {
                desktop.capture(*area, raw)
            })?;
            desktop.live()?;
            return Ok(bytes);
        }
        Action::Window { op } => {
            desktop.manage(req.guard.as_ref().context("Missing window")?, op)?
        }
        Action::Clipboard { op } => clipboard::run(&desktop, op, serve)?,
        Action::Browser(input) => {
            let w = req.guard.as_ref().context("Select a window")?;
            crate::browser::act(input, w, cancelled, || {
                desktop.live()?;
                ensure!(
                    desktop.focus()?.0.same_snapshot(w),
                    "Select the foreground window"
                );
                Ok(())
            })?
        }
        Action::ElementBounds { element } => json!(
            desktop.element_bounds(req.guard.as_ref().context("Select an X11 window")?, element,)?
        ),
        Action::Inspect | Action::Uia { .. } => desktop.controls(&req)?,
        Action::Insert {
            text,
            focus_id,
            verify_text,
        } => desktop.insert(text, focus_id, *verify_text)?,
        Action::Input(_) | Action::Sequence { .. } => desktop.input(&req)?,
    };
    crate::receiver::after(&req.action, &mut result, || {
        let Some((w, base)) =
            crate::receiver::settle(|| desktop.live(), || desktop.focus().ok(), PartialEq::eq)?
        else {
            return Ok(None);
        };
        let hint = desktop.focus_hint(&w, &base).ok();
        desktop.live()?;
        Ok(hint)
    })?;
    Ok(serde_json::to_vec(&result)?)
}

impl<'a> Desktop<'a> {
    fn connect(cancelled: &'a AtomicBool) -> Result<Self> {
        let (conn, screen) =
            x11rb::connect(None).context("Cannot open authenticated X11 display")?;
        let root = conn.setup().roots[screen].root;
        Ok(Self {
            conn,
            screen,
            root,
            cancelled,
            lease: None,
            watch_pipe: false,
        })
    }

    fn live(&self) -> Result<()> {
        unix::check_access(self.cancelled, self.watch_pipe, self.lease.as_deref())
    }

    fn cursor(&self) -> Result<(i16, i16)> {
        let p = x::query_pointer(&self.conn, self.root)?.reply()?;
        ensure!(p.same_screen, "Pointer is on another X11 screen");
        Ok((p.root_x, p.root_y))
    }

    fn atom(&self, name: &[u8]) -> Result<u32> {
        Ok(x::intern_atom(&self.conn, true, name)?.reply()?.atom)
    }

    fn property(&self, window: u32, atom: u32, kind: AtomEnum, length: u32) -> Result<Vec<u32>> {
        if atom == 0 {
            return Ok(vec![]);
        }
        let prop = x::get_property(&self.conn, false, window, atom, kind, 0, length)?.reply()?;
        if prop.type_ != u32::from(kind) {
            return Ok(vec![]);
        }
        Ok(prop.value32().into_iter().flatten().collect())
    }

    fn monitors(&self) -> Result<Vec<randr::MonitorInfo>> {
        let c = &self.conn;
        let version = randr::query_version(c, 1, 5)?
            .reply()
            .context("XRandR unavailable")?;
        ensure!(
            (version.major_version, version.minor_version) >= (1, 5),
            "XRandR 1.5 is required"
        );
        let monitors = randr::get_monitors(c, self.root, true)?.reply()?.monitors;
        ensure!(!monitors.is_empty(), "XRandR found no active monitors");
        Ok(monitors)
    }

    fn status(&self, action: &Action) -> Result<Value> {
        let c = &self.conn;
        let monitors = self.monitors()?;
        let has_primary = monitors.iter().any(|m| m.primary);
        let monitors: Vec<_> = monitors
            .iter()
            .enumerate()
            .map(|(i, m)| {
                json!({
                    "id":i.to_string(), "primary":m.primary || (!has_primary && i == 0),
                    "x":m.x, "y":m.y, "width":m.width, "height":m.height
                })
            })
            .collect();
        let (x, y) = self.cursor()?;
        let xtest = xtest::get_version(c, 2, 2).is_ok_and(|cookie| cookie.reply().is_ok());
        let mut result = json!({"monitors":monitors,"cursor":{"x":x,"y":y},"platform":"x11",
            "capture":true,"mouse":xtest,"keyboard":xtest,"focusAvailable":true,"listWindows":true,"uia":false,"controls":"atspi","nativeText":true});
        // In particular, status never reads titles, focus metadata or pixels.
        match action {
            Action::Windows => {
                let (visible, truncated) = self.windows()?;
                result["windows"] = json!(visible);
                result["windowsTruncated"] = truncated.into();
                result["minimized"] = json!(self.minimized()?);
            }
            Action::Focus => {
                let (window, mut id) = self.focus()?;
                let field = self.check_editable(&window).ok();
                let mut focused =
                    json!({"window":window,"textInput":field.is_some(),"nativeInsert":false});
                if let Some(field) = field {
                    id = field.identity(&id);
                    focused["nativeInsert"] = field.native_insert().unwrap_or(false).into();
                    if let Ok(role) = field.role_name() {
                        focused["element"] = json!({"role":role});
                    }
                }
                self.live()?;
                focused["focusId"] = id.into();
                result["focused"] = focused;
            }
            _ => {}
        }
        Ok(result)
    }
}
