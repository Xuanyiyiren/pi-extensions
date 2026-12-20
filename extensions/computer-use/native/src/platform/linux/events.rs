//! Notifications are invalidations, never evidence of a match. No event body,
//! keys, text or foreign control metadata crosses the desktop pipe.
use super::{atspi, check_x11_display, wayland::Wayland};
use crate::{
    pipe::Subscription,
    platform::unix,
    protocol::{Action, Request},
};
use anyhow::{Context, Result, ensure};
use async_io::{Async, Timer};
use futures_lite::{
    StreamExt,
    future::{block_on, or, pending},
    stream,
};
use std::{os::fd::AsFd, sync::atomic::AtomicBool, time::Duration};
use x11rb::{
    connection::Connection,
    protocol::{
        Event,
        xproto::{self as x, AtomEnum, EventMask},
    },
    rust_connection::RustConnection,
};
use zbus::{
    MatchRule, MessageStream,
    blocking::{Connection as Bus, Proxy},
    message::Type,
};

struct XEvents {
    conn: RustConnection,
    root: u32,
    clients: u32,
    active: u32,
    title: u32,
}
impl XEvents {
    fn open() -> Result<Self> {
        let (conn, screen) = x11rb::connect(None)?;
        let root = conn.setup().roots[screen].root;
        let mask = EventMask::SUBSTRUCTURE_NOTIFY | EventMask::PROPERTY_CHANGE;
        x::change_window_attributes(
            &conn,
            root,
            &x::ChangeWindowAttributesAux::new().event_mask(mask),
        )?
        .check()?;
        let atom = |s| -> Result<u32> { Ok(x::intern_atom(&conn, false, s)?.reply()?.atom) };
        let events = Self {
            root,
            clients: atom(b"_NET_CLIENT_LIST")?,
            active: atom(b"_NET_ACTIVE_WINDOW")?,
            title: atom(b"_NET_WM_NAME")?,
            conn,
        };
        events.track_clients()?;
        Ok(events)
    }
    fn track_clients(&self) -> Result<()> {
        let list = x::get_property(
            &self.conn,
            false,
            self.root,
            self.clients,
            AtomEnum::WINDOW,
            0,
            150,
        )?
        .reply()?;
        let mask =
            EventMask::PROPERTY_CHANGE | EventMask::FOCUS_CHANGE | EventMask::STRUCTURE_NOTIFY;
        for id in list.value32().into_iter().flatten() {
            // A client can vanish between reading the WM list and subscribing.
            x::change_window_attributes(
                &self.conn,
                id,
                &x::ChangeWindowAttributesAux::new().event_mask(mask),
            )?
            .ignore_error();
        }
        x::get_input_focus(&self.conn)?.reply()?;
        Ok(())
    }
    fn drain(&self, sub: &Subscription) -> Result<bool> {
        for _ in 0..64 {
            let Some(event) = self.conn.poll_for_event()? else {
                return Ok(false);
            };
            match event {
                Event::PropertyNotify(p) if p.window == self.root && p.atom == self.clients => {
                    self.track_clients()?
                }
                Event::PropertyNotify(p)
                    if [self.active, self.title, AtomEnum::WM_NAME.into()].contains(&p.atom) => {}
                Event::MapNotify(_)
                | Event::UnmapNotify(_)
                | Event::DestroyNotify(_)
                | Event::FocusIn(_)
                | Event::FocusOut(_) => (),
                _ => continue,
            }
            sub.pulse()?;
        }
        Ok(true)
    }
}

// Use a private subscription connection: closing it unregisters the listener
// without removing another watch's identical Registry registration.
fn accessibility(
    action: &Action,
) -> Result<(
    Bus,
    impl futures_lite::Stream<Item = zbus::Result<zbus::Message>> + Unpin,
)> {
    let bus = atspi::bus(Duration::from_millis(900))?;
    let registry = Proxy::new(
        &bus,
        "org.a11y.atspi.Registry",
        "/org/a11y/atspi/registry",
        "org.a11y.atspi.Registry",
    )?;
    let mut events = stream::empty().boxed();
    let mut add = |kind: &str, interface: &'static str, members: &[&'static str]| -> Result<()> {
        for member in members {
            let rule = MatchRule::builder()
                .msg_type(Type::Signal)
                .interface(interface)?
                .member(*member)?
                .build();
            let next = block_on(MessageStream::for_match_rule(rule, bus.inner(), Some(32)))?;
            events = std::mem::replace(&mut events, stream::empty().boxed())
                .or(next)
                .boxed();
        }
        registry.call::<_, _, ()>("RegisterEvent", &(kind, Vec::<String>::new(), ""))?;
        Ok(())
    };
    const OBJECT: &str = "org.a11y.atspi.Event.Object";
    if matches!(action, Action::Windows | Action::Focus) {
        add(
            "window",
            "org.a11y.atspi.Event.Window",
            &[
                "Create",
                "Destroy",
                "Activate",
                "Deactivate",
                "Minimize",
                "Restore",
            ],
        )?;
    }
    if matches!(action, Action::Focus) {
        add("object:state-changed:focused", OBJECT, &["StateChanged"])?;
    } else {
        add("object:state-changed", OBJECT, &["StateChanged"])?;
        add("object:children-changed", OBJECT, &["ChildrenChanged"])?;
        add(
            "object:property-change:accessible-name",
            OBJECT,
            &["PropertyChange"],
        )?;
        if matches!(action, Action::Inspect) {
            add("object:selection-changed", OBJECT, &["SelectionChanged"])?;
        }
    }
    Ok((bus, events))
}

pub(super) fn listen(
    req: &Request,
    cancelled: &AtomicBool,
    wayland: Option<&Wayland>,
    sub: &Subscription,
) -> Result<Vec<u8>> {
    let lease = req.lease.as_deref().map(unix::lease_dir).transpose()?;
    let live = || match wayland {
        Some(session) => session.check_listener(&req.action, cancelled),
        None => unix::check_access(cancelled, true, lease.as_deref()),
    };
    if wayland.is_none() {
        check_x11_display(req.remote)?;
    }
    live()?;
    let x = (wayland.is_none() && !matches!(req.action, Action::Inspect))
        .then(XEvents::open)
        .transpose()?;
    let fd = x
        .as_ref()
        .map(|x| Async::new_nonblocking(x.conn.stream().as_fd()))
        .transpose()?;
    let mut bus = if wayland.is_some() || matches!(req.action, Action::Inspect) {
        Some(accessibility(&req.action).context("AT-SPI event subscription unavailable")?)
    } else if matches!(req.action, Action::Focus) {
        accessibility(&req.action).ok()
    } else {
        None
    };
    live()?;
    sub.ready(if bus.is_some() { "atspi" } else { "x11" })?;
    while sub.live() {
        live()?;
        if let Some(x) = &x
            && x.drain(sub)?
        {
            continue;
        }
        // The timer only checks stop/lease, never samples desktop state.
        let wait_x = async {
            if let Some(fd) = &fd {
                fd.readable().await?;
                Ok(())
            } else {
                pending().await
            }
        };
        let wait_bus = async {
            let Some((_, events)) = &mut bus else {
                return pending().await;
            };
            events
                .next()
                .await
                .context("AT-SPI event stream closed")??;
            ensure!(sub.live(), "Desktop subscription cancelled");
            sub.pulse()
        };
        block_on(or(or(wait_x, wait_bus), async {
            Timer::after(Duration::from_millis(100)).await;
            Ok(())
        }))?;
    }
    Ok(vec![])
}
