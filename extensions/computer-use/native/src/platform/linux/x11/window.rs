//! EWMH requests go through the user's window manager; never kill a client.
use super::Desktop;
use crate::protocol::{Rect, Window, WindowOp};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use x11rb::protocol::xproto::{self as x, AtomEnum, MapState};

impl Desktop<'_> {
    pub(super) fn manage(&self, guard: &Window, op: &WindowOp) -> Result<Value> {
        let id = window_id(guard)?;
        let atom = |name: &[u8]| -> Result<u32> {
            let atom = self.atom(name)?;
            ensure!(atom != 0, "Window manager does not support this operation");
            Ok(atom)
        };
        let (kind, data) = match *op {
            WindowOp::Activate => (atom(b"_NET_ACTIVE_WINDOW")?, [2, 0, 0, 0, 0]),
            WindowOp::Close => (atom(b"_NET_CLOSE_WINDOW")?, [0, 2, 0, 0, 0]),
            WindowOp::Minimize => (atom(b"WM_CHANGE_STATE")?, [3, 0, 0, 0, 0]),
            WindowOp::Restore if self.minimized()?.contains(guard) => {
                (atom(b"_NET_ACTIVE_WINDOW")?, [2, 0, 0, 0, 0])
            }
            WindowOp::Maximize | WindowOp::Restore => (
                atom(b"_NET_WM_STATE")?,
                [
                    u32::from(matches!(op, WindowOp::Maximize)),
                    atom(b"_NET_WM_STATE_MAXIMIZED_HORZ")?,
                    atom(b"_NET_WM_STATE_MAXIMIZED_VERT")?,
                    2,
                    0,
                ],
            ),
            WindowOp::Move { x, y } => (
                atom(b"_NET_MOVERESIZE_WINDOW")?,
                [0x230a, x as u32, y as u32, 0, 0],
            ),
            WindowOp::Resize { width, height } => (
                atom(b"_NET_MOVERESIZE_WINDOW")?,
                [0x2c00, 0, 0, width.into(), height.into()],
            ),
        };
        if matches!(op, WindowOp::Move { .. } | WindowOp::Resize { .. }) {
            let monitors = self
                .monitors()?
                .iter()
                .map(|m| Rect {
                    x: m.x,
                    y: m.y,
                    width: m.width,
                    height: m.height,
                })
                .collect::<Vec<_>>();
            op.validate(&monitors)?;
        }
        let clients = self.property(
            self.root,
            atom(b"_NET_CLIENT_LIST")?,
            AtomEnum::WINDOW,
            65536,
        )?;
        ensure!(
            clients.contains(&id)
                && (self.window(id).is_ok_and(|w| w.same_frame(guard))
                    || matches!(op, WindowOp::Activate | WindowOp::Restore)
                        && self.minimized()?.contains(guard)),
            "Managed window changed. Observe again."
        );
        let event = x::ClientMessageEvent::new(32, id, kind, data);
        self.live()?;
        x::send_event(
            &self.conn,
            false,
            self.root,
            x::EventMask::SUBSTRUCTURE_REDIRECT | x::EventMask::SUBSTRUCTURE_NOTIFY,
            event,
        )?
        .check()?;
        Ok(json!({"sent":true}))
    }
    pub(super) fn minimized(&self) -> Result<Vec<Window>> {
        let state = self.atom(b"WM_STATE")?;
        if state == 0 {
            return Ok(vec![]);
        }
        let mut result = Vec::new();
        for id in self.property(
            self.root,
            self.atom(b"_NET_CLIENT_LIST")?,
            AtomEnum::WINDOW,
            150,
        )? {
            let Ok(p) = x::get_property(&self.conn, false, id, state, state, 0, 2)?.reply() else {
                continue;
            };
            if p.value32().and_then(|mut v| v.next()) == Some(3)
                && let Ok(w) = self.window_details(id)
            {
                result.push(w);
            }
        }
        Ok(result)
    }
}

pub(super) fn window_id(guard: &Window) -> Result<u32> {
    let hex = guard
        .id
        .strip_prefix("0x")
        .context("Invalid X11 window ID")?;
    u32::from_str_radix(hex, 16).context("Invalid X11 window ID")
}

impl Desktop<'_> {
    fn window(&self, id: u32) -> Result<Window> {
        let c = &self.conn;
        let attr = x::get_window_attributes(c, id)?.reply()?;
        ensure!(
            attr.map_state == MapState::VIEWABLE,
            "Window is no longer visible"
        );
        self.window_details(id)
    }
    fn window_details(&self, id: u32) -> Result<Window> {
        let c = &self.conn;
        let geom = x::get_geometry(c, id)?.reply()?;
        let pos = x::translate_coordinates(c, id, self.root, 0, 0)?.reply()?;
        let mut title = String::new();
        for atom in [self.atom(b"_NET_WM_NAME")?, AtomEnum::WM_NAME.into()] {
            if atom == 0 {
                continue;
            }
            let value = x::get_property(c, false, id, atom, AtomEnum::ANY, 0, 240)?.reply()?;
            if value.format == 8 && !value.value.is_empty() {
                title = String::from_utf8_lossy(&value.value)
                    .chars()
                    .take(240)
                    .collect();
                break;
            }
        }
        Ok(Window {
            id: format!("{id:#x}"),
            // Optional client metadata. A change (including disappearance)
            // invalidates the guard even if the server reused the same XID.
            pid: self
                .property(id, self.atom(b"_NET_WM_PID")?, AtomEnum::CARDINAL, 1)?
                .first()
                .copied()
                .unwrap_or_default(),
            title,
            bounds: Rect {
                x: pos.dst_x,
                y: pos.dst_y,
                width: geom.width,
                height: geom.height,
            },
        })
    }

    pub(super) fn live_window(&self, guard: &Window) -> Result<Window> {
        self.window(window_id(guard)?)
            .ok()
            .filter(|w| w == guard)
            .context("Window changed. Observe again.")
    }
    pub(super) fn check_window(&self, guard: Option<&Window>) -> Result<()> {
        if let Some(guard) = guard {
            ensure!(
                self.live_window(guard)?.bounds == guard.bounds,
                "Window moved or resized after planning. Observe again."
            );
        }
        Ok(())
    }

    pub(super) fn windows(&self) -> Result<(Vec<Window>, bool)> {
        let mut ids = self.property(
            self.root,
            self.atom(b"_NET_CLIENT_LIST_STACKING")?,
            AtomEnum::WINDOW,
            65536,
        )?;
        let fallback = ids.is_empty();
        if fallback {
            ids = x::query_tree(&self.conn, self.root)?.reply()?.children;
        }
        // The cap applies before discarding unmapped clients. An incomplete
        // list can contain fewer than 150 entries and cannot prove absence.
        let truncated = ids.len() > 150;
        let visible = ids
            .into_iter()
            .rev()
            .take(150)
            .filter_map(|id| self.window(id).ok())
            .filter(|w| w.title != "Pi Computer Use HUD" && (!fallback || !w.title.is_empty()))
            .collect();
        Ok((visible, truncated))
    }

    pub(super) fn prepare_keyboard(&self, w: &Window, allowed: bool) -> Result<()> {
        crate::plan::activate(
            allowed,
            || {
                self.live()?;
                self.live_window(w)?;
                Ok(self.focus().is_ok_and(|(active, _)| active == *w))
            },
            || {
                self.manage(&self.live_window(w)?, &WindowOp::Activate)
                    .map(|_| true)
            },
        )
        .map(drop)
    }

    pub(super) fn focus(&self) -> Result<(Window, String)> {
        let child = x::get_input_focus(&self.conn)?.reply()?.focus;
        let mut owner = child;
        // As in xdotool, associate child controls with their WM_CLASS owner.
        for _ in 0..64 {
            ensure!(owner > 1 && owner != self.root, "No focused X11 window");
            let class = x::get_property(
                &self.conn,
                false,
                owner,
                AtomEnum::WM_CLASS,
                AtomEnum::ANY,
                0,
                1,
            )?
            .reply()?;
            let parent = x::query_tree(&self.conn, owner)?.reply()?.parent;
            if class.type_ != 0 || parent == self.root {
                return Ok((self.window(owner)?, format!("x11:{owner:#x}:{child:x}")));
            }
            owner = parent;
        }
        bail!("Cannot resolve X11 focus owner")
    }
}
