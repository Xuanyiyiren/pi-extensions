use super::{Rect, accessibility::Access, capture};
use crate::platform::unix::check_pipe;
use anyhow::{Context, Result, bail, ensure};
use ashpd::{
    desktop::{
        Session,
        remote_desktop::{Axis, DeviceType, KeyState, RemoteDesktop, SelectDevicesOptions},
        screencast::{Screencast, SelectSourcesOptions, SourceType, Stream},
    },
    enumflags2::BitFlags,
};
use async_io::Timer;
use futures_lite::{
    StreamExt,
    future::{block_on, or, poll_once},
};
use std::{
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use zbus::{MatchRule, MessageStream, connection::Builder, message::Type};

enum Grant {
    View(Session<Screencast>),
    Control(RemoteDesktop, Session<RemoteDesktop>),
}

pub(super) struct Portal {
    grant: Grant,
    cast: Screencast,
    revocations: Mutex<[MessageStream; 2]>,
    stopped: AtomicBool,
    node: u32,
    logical: Option<(i32, i32)>,
    pub(super) accessibility: Option<Access>,
    pub(super) screen: Rect,
    pub(super) pointer: bool,
    pub(super) keyboard: bool,
}

pub(super) enum Event {
    Position(i16, i16),
    Button(i32, KeyState),
    Scroll(i32),
    Symbol(u32, KeyState),
}

fn single(streams: &[Stream]) -> Result<Stream> {
    let [stream] = streams else {
        bail!("Select exactly one Wayland monitor")
    };
    ensure!(
        stream
            .source_type()
            .is_none_or(|s| s == SourceType::Monitor),
        "Only monitor sharing is supported"
    );
    Ok(stream.clone())
}

fn scaled((x, y): (i16, i16), rect: Rect, (width, height): (i32, i32)) -> (f64, f64) {
    // Portal absolute motion is local to the selected node in compositor units,
    // not physical pixels or the monitor's offset in the global desktop.
    (
        f64::from(x) * f64::from(width) / f64::from(rect.width),
        f64::from(y) * f64::from(height) / f64::from(rect.height),
    )
}

impl Portal {
    pub(super) fn open(pointer: bool, keyboard: bool, cancelled: &AtomicBool) -> Result<Self> {
        let mut requested = BitFlags::empty();
        if pointer {
            requested |= DeviceType::Pointer;
        }
        if keyboard {
            requested |= DeviceType::Keyboard;
        }
        let mut session = block_on(or(Self::authorize(requested), async {
            let until = Instant::now() + Duration::from_secs(60);
            loop {
                check_pipe(cancelled, true)?;
                ensure!(Instant::now() < until, "Wayland sharing approval timed out");
                Timer::after(Duration::from_millis(40)).await;
            }
        }))
        .map_err(|e| anyhow::anyhow!("Wayland portal authorization failed: {e}"))?;
        let frame = session.frame(cancelled)?;
        session.screen = capture::dimensions(&frame)?;
        Ok(session)
    }

    async fn authorize(requested: BitFlags<DeviceType>) -> Result<Self> {
        let conn = Builder::session()?
            .method_timeout(Duration::from_secs(3))
            .build()
            .await?;
        let cast = Screencast::with_connection(conn.clone())
            .await
            .context("ScreenCast portal unavailable")?;
        // Dedicated bus connection, one session only. Subscribe before CreateSession
        // so revocation during the chooser or a non-input request is never missed.
        let client = conn
            .unique_name()
            .context("Missing portal bus identity")?
            .trim_start_matches(':')
            .replace('.', "_");
        let rule = MatchRule::builder()
            .msg_type(Type::Signal)
            .interface("org.freedesktop.portal.Session")?
            .member("Closed")?
            .path_namespace(format!("/org/freedesktop/portal/desktop/session/{client}"))?
            .build();
        let closed = MessageStream::for_match_rule(rule, &conn, Some(2)).await?;
        // A crashed portal cannot emit Session.Closed. In particular, AT-SPI
        // insertion must not survive loss or replacement of the grant owner.
        let owner = MatchRule::builder()
            .msg_type(Type::Signal)
            .sender("org.freedesktop.DBus")?
            .interface("org.freedesktop.DBus")?
            .member("NameOwnerChanged")?
            .arg(0, "org.freedesktop.portal.Desktop")?
            .build();
        let changed = MessageStream::for_match_rule(owner, &conn, Some(2)).await?;
        let sources = SelectSourcesOptions::default()
            .set_multiple(false)
            .set_sources(BitFlags::from_flag(SourceType::Monitor));
        let (grant, stream, devices) = if requested.is_empty() {
            let session = cast.create_session(Default::default()).await?;
            cast.select_sources(&session, sources).await?.response()?;
            let selection = cast
                .start(&session, None, Default::default())
                .await?
                .response()?;
            (
                Grant::View(session),
                single(selection.streams())?,
                BitFlags::empty(),
            )
        } else {
            let remote = RemoteDesktop::with_connection(conn)
                .await
                .context("RemoteDesktop portal unavailable; try /computer view for capture only")?;
            let session = remote.create_session(Default::default()).await?;
            remote
                .select_devices(
                    &session,
                    SelectDevicesOptions::default().set_devices(requested),
                )
                .await?
                .response()?;
            cast.select_sources(&session, sources).await?.response()?;
            let selection = remote
                .start(&session, None, Default::default())
                .await?
                .response()?;
            (
                Grant::Control(remote, session),
                single(selection.streams())?,
                selection.devices() & requested,
            )
        };
        let logical = stream.size().filter(|&(w, h)| w > 0 && h > 0);
        Ok(Self {
            grant,
            cast,
            revocations: Mutex::new([closed, changed]),
            stopped: AtomicBool::new(false),
            node: stream.pipe_wire_node_id(),
            logical,
            screen: Rect {
                x: 0,
                y: 0,
                width: 0,
                height: 0,
            },
            accessibility: None,
            pointer: devices.contains(DeviceType::Pointer) && logical.is_some(),
            keyboard: devices.contains(DeviceType::Keyboard),
        })
    }

    pub(super) fn live(&self, cancelled: &AtomicBool) -> Result<()> {
        check_pipe(cancelled, true)?;
        let mut revocations = self.revocations.lock().unwrap();
        if revocations
            .iter_mut()
            .any(|stream| block_on(poll_once(stream.next())).is_some())
        {
            self.stopped.store(true, Ordering::Release);
        }
        ensure!(
            !self.stopped.load(Ordering::Acquire),
            "Wayland portal stopped: sharing ended or the session bus disconnected"
        );
        Ok(())
    }

    fn checked<T>(&self, reply: ashpd::Result<T>) -> Result<T> {
        reply.map_err(|e| {
            self.stopped.store(true, Ordering::Release);
            anyhow::anyhow!("Wayland portal stopped: {e}")
        })
    }

    pub(super) fn frame(&self, cancelled: &AtomicBool) -> Result<Vec<u8>> {
        self.live(cancelled)?;
        let fd = self.checked(block_on(async {
            match &self.grant {
                Grant::View(s) => self.cast.open_pipe_wire_remote(s, Default::default()).await,
                Grant::Control(_, s) => {
                    self.cast.open_pipe_wire_remote(s, Default::default()).await
                }
            }
        }))?;
        capture::frame(fd, self.node, || self.live(cancelled))
    }

    pub(super) fn notify(&self, event: Event) -> Result<()> {
        let Grant::Control(remote, session) = &self.grant else {
            bail!("Wayland view-only session")
        };
        self.checked(block_on(async {
            match event {
                Event::Position(x, y) => {
                    let (x, y) = scaled(
                        (x, y),
                        self.screen,
                        self.logical
                            .expect("preflight requires pointer coordinates"),
                    );
                    remote
                        .notify_pointer_motion_absolute(
                            session,
                            self.node,
                            x,
                            y,
                            Default::default(),
                        )
                        .await
                }
                Event::Button(code, state) => {
                    remote
                        .notify_pointer_button(session, code, state, Default::default())
                        .await
                }
                Event::Scroll(steps) => {
                    remote
                        .notify_pointer_axis_discrete(
                            session,
                            Axis::Vertical,
                            steps,
                            Default::default(),
                        )
                        .await
                }
                Event::Symbol(key, state) => {
                    remote
                        .notify_keyboard_keysym(session, key as i32, state, Default::default())
                        .await
                }
            }
        }))
    }
}

impl Drop for Portal {
    fn drop(&mut self) {
        // Do not auto-start a replacement portal just to close a dead grant.
        if self.stopped.load(Ordering::Acquire) {
            return;
        }
        block_on(or(
            async {
                let _ = match &self.grant {
                    Grant::View(s) => s.close().await,
                    Grant::Control(_, s) => s.close().await,
                };
            },
            async {
                Timer::after(Duration::from_millis(350)).await;
            },
        ));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_one_stream_including_older_portals_without_source_type() {
        let stream: Stream = serde_json::from_str("[42,{}]").unwrap();
        assert!(single(&[]).is_err());
        assert_eq!(
            single(std::slice::from_ref(&stream))
                .unwrap()
                .pipe_wire_node_id(),
            42
        );
        assert!(single(&[stream.clone(), stream]).is_err());
    }

    #[test]
    fn absolute_motion_is_stream_local_and_preserves_fractional_scaling() {
        let screen = Rect {
            x: 0,
            y: 0,
            width: 3200,
            height: 1800,
        };
        let logical = (2560, 1440);
        assert_eq!(scaled((0, 0), screen, logical), (0., 0.));
        assert_eq!(scaled((1600, 900), screen, logical), (1280., 720.));
        assert_eq!(scaled((3199, 1799), screen, logical), (2559.2, 1439.2));
    }
}
