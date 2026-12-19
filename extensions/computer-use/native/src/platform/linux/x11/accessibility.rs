//! Bind an AT-SPI tree to a managed X11 window by process ID and geometry.
use super::{Desktop, window::window_id};
use crate::platform::linux::atspi::{self, ACCESS, COMPONENT, EDIT, Ref, TEXT, proxy};
use crate::protocol::{Request, Window};
use anyhow::{Context, Result, ensure};
use serde_json::Value;
use std::time::{Duration, Instant};
use x11rb::protocol::xproto::AtomEnum;
use zbus::blocking::Connection as Bus;

struct View<'a> {
    d: &'a Desktop<'a>,
    w: &'a Window,
    bus: Bus,
    pid: i32,
    root: Ref,
    deadline: Instant,
}

impl<'a> View<'a> {
    fn open(d: &'a Desktop, w: &'a Window, budget: Duration) -> Result<Self> {
        let deadline = Instant::now() + budget;
        d.check_window(Some(w))?;
        let props = d.property(
            window_id(w)?,
            d.atom(b"_NET_WM_PID")?,
            AtomEnum::CARDINAL,
            1,
        )?;
        let pid = *props
            .first()
            .context("Window does not expose a process ID")?;
        ensure!(pid > 0 && pid <= i32::MAX as u32, "Invalid process ID");
        let pid = pid as i32;
        let bus = atspi::bus(budget.min(Duration::from_secs(2)))
            .context("AT-SPI unavailable. Use an accessible X11 session.")?;
        let mut found = None;
        atspi::visit_windows(
            &bus,
            Some(pid),
            || {
                ensure!(Instant::now() < deadline, "AT-SPI timed out");
                d.live()
            },
            |top, acc| {
                let Ok(area) = atspi::extent(proxy(&bus, top, COMPONENT)?) else {
                    return Ok(());
                };
                // Some toolkits report the WM frame rather than the client.
                let b = w.bounds;
                if area == b
                    || (area.x.abs_diff(b.x) <= 16
                        && area.y.abs_diff(b.y) <= 64
                        && area.width.abs_diff(b.width) <= 32
                        && area.height.abs_diff(b.height) <= 96
                        && acc.get_property::<String>("Name")? == w.title)
                {
                    ensure!(found.is_none(), "Ambiguous AT-SPI window");
                    found = Some(top.clone());
                }
                Ok(())
            },
        )?;
        let root =
            found.context("No matching AT-SPI window. Enable accessibility in the application.")?;
        Ok(Self {
            d,
            w,
            pid,
            bus,
            root,
            deadline,
        })
    }
    fn live(&self) -> Result<()> {
        ensure!(Instant::now() < self.deadline, "AT-SPI timed out");
        self.d.live()
    }
    fn field(self) -> Result<Option<Editable<'a>>> {
        let Some((field, _)) =
            atspi::focused(&self.bus, &self.root, atspi::FocusKind::Editable, || {
                self.live()
            })?
        else {
            return Ok(None);
        };
        let editable = Editable(self, field);
        editable.check()?;
        Ok(Some(editable))
    }
}

pub(super) struct Editable<'a>(View<'a>, Ref);
impl Editable<'_> {
    // The same X focus window commonly hosts multiple application fields.
    // Bind the AT-SPI sender and object path as well, including across chunks.
    pub(super) fn identity(&self, base: &str) -> String {
        use sha2::{Digest, Sha256};
        let (sender, path) = &self.1;
        let id = Sha256::digest(format!("{sender}:{path}"));
        format!("{base}:atspi:{:.24}", format!("{id:x}"))
    }
    pub(super) fn role_name(&self) -> Result<String> {
        Ok(format!(
            "{:?}",
            atspi::role(&proxy(&self.0.bus, &self.1, ACCESS)?)?
        ))
    }
    pub(super) fn native_insert(&self) -> Result<bool> {
        atspi::native_insert(&self.0.bus, &self.1)
    }
    pub(super) fn check(&self) -> Result<()> {
        let Editable(view, field) = self;
        view.d.live()?;
        let node = proxy(&view.bus, field, ACCESS)?;
        ensure!(
            atspi::writable(atspi::role(&node)?, atspi::state(&node)?)
                && view.d.focus()?.0.id == view.w.id,
            "Focus changed or cannot confirm a non-password editable field"
        );
        view.d.live()
    }
}
impl Desktop<'_> {
    pub(super) fn check_editable<'a>(&'a self, w: &'a Window) -> Result<Editable<'a>> {
        View::open(self, w, Duration::from_secs(12))?
            .field()?
            .context("Cannot confirm non-password editable focus with AT-SPI")
    }

    // Chromium can expose hundreds of nodes under a single X focus window.
    // Search once, then recheck that exact object rather than doing a second
    // traversal or treating a timed-out search as a window-only identity.
    pub(super) fn focus_hint(&self, w: &Window, base: &str) -> Result<crate::receiver::Hint> {
        let mut hint = crate::receiver::Hint {
            window: Some(w.id.clone()),
            focus_id: base.to_owned(),
            role: None,
            text_input: false,
            native_insert: false,
        };
        let budget = Duration::from_millis(1500);
        let start = Instant::now();
        if let Ok(view) = View::open(self, w, budget)
            && let Some(field) = view.field()?
        {
            std::thread::sleep(Duration::from_millis(30));
            hint.native_insert = field.native_insert().unwrap_or(false);
            hint.role = field.role_name().ok();
            field.check()?;
            hint.text_input = true;
            hint.focus_id = field.identity(base);
        }
        let (current, id) = self.focus()?;
        ensure!(
            start.elapsed() < budget && current == *w && id == base,
            "Focus changed or lookup timed out"
        );
        Ok(hint)
    }
    pub(super) fn insert(&self, text: &str, id: &str, verify: bool) -> Result<Value> {
        crate::protocol::check_text(text, false)?;
        let (w, focus) = self.focus()?;
        let field = self.check_editable(&w)?;
        ensure!(
            field.identity(&focus) == id,
            "Focus changed. Run focus again."
        );
        atspi::insert_at_caret(
            proxy(&field.0.bus, &field.1, TEXT)?,
            proxy(&field.0.bus, &field.1, EDIT)?,
            text,
            verify,
            || field.check(),
        )
    }

    fn with_controls<T>(
        &self,
        w: &Window,
        run: impl FnOnce(atspi::Binding<'_>) -> Result<T>,
    ) -> Result<T> {
        let view = View::open(self, w, Duration::from_secs(12))?;
        run(atspi::Binding {
            bus: &view.bus,
            root: &view.root,
            window: &w.id,
            pid: view.pid,
            screen_bounds: Some(w.bounds),
            input: true,
            virtualized: Default::default(),
            check_live: &|| view.live(),
        })
    }

    pub(super) fn element_bounds(
        &self,
        w: &Window,
        element: &str,
    ) -> Result<crate::protocol::Rect> {
        let bounds = self.with_controls(w, |tree| tree.element_bounds(w, element))?;
        self.check_window(Some(w))?;
        self.live()?;
        Ok(bounds)
    }

    pub(super) fn controls(&self, req: &Request) -> Result<Value> {
        let w = req.guard.as_ref().context("Select an X11 window")?;
        self.with_controls(w, |tree| tree.controls(req, || self.check_window(Some(w))))
    }
}
