//! Unix cancellation and HUD watchdog. A private datagram endpoint proves
//! a live owner even when the files in its directory outlive the process.
use crate::{
    hud::{Frame, Point},
    protocol::Rect,
};
use anyhow::{Result, ensure};
use rustix::{
    event::{PollFd, PollFlags, poll},
    process::geteuid,
    time::{ClockId, clock_gettime},
};
use serde::Deserialize;
use signal_hook::{
    consts::{SIGHUP, SIGINT, SIGTERM},
    flag,
};
use std::{
    fs,
    io::ErrorKind,
    os::unix::{
        fs::{DirBuilderExt, MetadataExt},
        net::UnixDatagram,
    },
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

pub const LIFETIME: Duration = Duration::from_secs(35);
pub const PREVIEW: Duration = Duration::from_secs(12);
pub const PULSE: Duration = Duration::from_millis(250);
pub const TICK: Duration = Duration::from_millis(8);

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum Indicator {
    Renew {
        lease: String,
    },
    Dismiss {
        lease: String,
    },
    Overlay {
        lease: String,
        #[cfg(target_os = "linux")]
        remote: bool,
        monitors: Vec<Rect>,
        preview: bool,
        #[serde(default)]
        path: Vec<Frame>,
    },
}

pub fn watch_signals(cancelled: Arc<AtomicBool>) -> Result<()> {
    for sig in [SIGHUP, SIGTERM, SIGINT] {
        flag::register(sig, cancelled.clone())?;
    }
    Ok(())
}

// A non-PTY SSH disconnect can close stdin without sending SIGHUP. In once
// mode stdin EOF is part of normal request framing.
pub fn check_pipe(cancelled: &AtomicBool, watch_pipe: bool) -> Result<()> {
    ensure!(
        !cancelled.load(Ordering::Relaxed),
        "Computer input cancelled"
    );
    if watch_pipe {
        let stdin = std::io::stdin();
        #[cfg(target_os = "linux")]
        let flags = PollFlags::RDHUP;
        #[cfg(target_os = "macos")]
        let flags = PollFlags::empty();
        let mut fds = [PollFd::new(&stdin, flags)];
        ensure!(
            poll(&mut fds, Some(&Default::default()))? == 0,
            "Desktop input pipe closed"
        );
    }
    Ok(())
}

pub fn check_access(cancelled: &AtomicBool, watch_pipe: bool, lease: Option<&Path>) -> Result<()> {
    check_pipe(cancelled, watch_pipe)?;
    if let Some(dir) = lease {
        ensure!(is_live(dir), "Computer control stopped");
    }
    Ok(())
}

pub fn lease_dir(id: &str) -> Result<PathBuf> {
    ensure!(
        id.len() == 32
            && id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase()),
        "Invalid indicator ID"
    );
    Ok(PathBuf::from(format!("/tmp/pi-computer-{id}")))
}
fn private(dir: &Path) -> bool {
    dir.symlink_metadata()
        .is_ok_and(|m| m.is_dir() && m.uid() == geteuid().as_raw() && m.mode() & 0o077 == 0)
}
pub fn control(id: &str, message: &[u8]) -> Result<()> {
    let dir = lease_dir(id)?;
    ensure!(private(&dir), "Invalid control indicator directory");
    let socket = UnixDatagram::unbound()?;
    socket.set_nonblocking(true)?;
    socket.send_to(message, dir.join("hud"))?;
    Ok(())
}
pub fn is_live(dir: &Path) -> bool {
    private(dir)
        && UnixDatagram::unbound()
            .and_then(|s| s.connect(dir.join("hud")))
            .is_ok()
}

pub struct Lease {
    pub dir: PathBuf,
    socket: UnixDatagram,
}
impl Lease {
    pub fn create(dir: PathBuf) -> Result<Self> {
        fs::DirBuilder::new().mode(0o700).create(&dir)?;
        let socket = UnixDatagram::bind(dir.join("hud")).inspect_err(|_| {
            let _ = fs::remove_dir(&dir);
        })?;
        let lease = Self { dir, socket };
        lease.socket.set_nonblocking(true)?;
        Ok(lease)
    }
    pub fn active(&self, expiry: &mut Instant, preview: bool) -> Result<bool> {
        let mut buf = [0; 16];
        match self.socket.recv(&mut buf) {
            Ok(n) => match &buf[..n] {
                b"dismiss" => return Ok(false),
                b"renew" if !preview && Instant::now() < *expiry => {
                    *expiry = Instant::now() + LIFETIME
                }
                _ => (),
            },
            Err(e) if e.kind() == ErrorKind::WouldBlock => (),
            Err(e) => return Err(e.into()),
        }
        Ok(Instant::now() < *expiry && self.dir.join("hud").try_exists()?)
    }
    pub fn jump(&self) -> Option<(Point, f64)> {
        let hint = fs::read_to_string(self.dir.join("jump")).ok()?;
        let mut values = hint.split_ascii_whitespace();
        Some((
            (values.next()?.parse().ok()?, values.next()?.parse().ok()?),
            values.next()?.parse().ok()?,
        ))
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        for name in ["hud", "layers", "jump", "sending-escape", "held"] {
            let _ = fs::remove_file(self.dir.join(name));
        }
        let _ = fs::remove_dir(&self.dir);
    }
}
pub fn now() -> f64 {
    let ts = clock_gettime(ClockId::Monotonic);
    ts.tv_sec as f64 + ts.tv_nsec as f64 * 1e-9
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn watchdog_rejects_stale_or_expired_leases_and_never_extends_previews() -> Result<()> {
        let id = format!("{:032x}", std::process::id());
        let dir = lease_dir(&id)?;
        let lease = Lease::create(dir.clone())?;
        assert!(is_live(&dir));
        let initial = Instant::now() + PREVIEW;
        let mut expiry = initial;
        for preview in [true, false] {
            control(&id, b"renew")?;
            assert!(lease.active(&mut expiry, preview)?);
            assert_eq!(expiry == initial, preview);
        }
        control(&id, b"dismiss")?;
        assert!(!lease.active(&mut expiry, false)?);
        control(&id, b"renew")?;
        expiry = Instant::now();
        assert!(!lease.active(&mut expiry, false)?);
        drop(lease);
        assert!(!is_live(&dir));
        assert!(!dir.exists());
        Ok(())
    }

    #[test]
    fn lease_is_an_opaque_identifier() {
        assert!(lease_dir("0123456789abcdef0123456789abcdef").is_ok());
        assert!(lease_dir("../../../../../../../../../../..").is_err());
        assert!(lease_dir("").is_err());
    }
}
