//! PI1 worker lifetime and OS selection. Keep unsafe system bindings local to
//! their implementations; platform-independent planning lives above this layer.
use anyhow::Result;
use std::time::{Duration, Instant};
#[cfg(any(windows, target_os = "macos"))]
use {crate::protocol::Command, std::sync::atomic::AtomicBool};

#[cfg(unix)]
mod unix;
#[cfg(unix)]
pub use unix::watch_signals;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
#[allow(unsafe_code)] // Quartz, AX, ScreenCaptureKit and AppKit bindings.
mod macos;
#[cfg(windows)]
#[allow(unsafe_code)] // Win32 FFI.
mod windows;

// Keep pure model tests runnable on other hosts without linking GUI libraries.
#[cfg(all(test, not(target_os = "macos")))]
mod macos {
    mod quartz;
}
#[cfg(all(test, not(windows)))]
mod windows {
    mod editor;
    mod keys;
    mod paste;
}

#[cfg(target_os = "linux")]
pub use linux::{overlay, worker};
#[cfg(target_os = "macos")]
use macos::execute;
#[cfg(target_os = "macos")]
pub use macos::overlay;
#[cfg(windows)]
use windows::execute;
#[cfg(windows)]
pub use windows::{EventWait, overlay};

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
compile_error!("The native desktop helper supports Linux, macOS and Windows");

// Even a zero-length pause must check for cancellation before the next event.
fn wait_until(deadline: Instant, poll_ms: u64, live: impl Fn() -> Result<()>) -> Result<()> {
    let interval = Duration::from_millis(poll_ms);
    loop {
        live()?;
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Ok(());
        }
        std::thread::sleep(left.min(interval));
    }
}

// These platforms open a fresh desktop for each request. Linux additionally
// needs a worker-scoped portal session, including checks on browser-only reads.
#[cfg(any(target_os = "macos", windows))]
pub fn worker(cancelled: &AtomicBool, serve: bool) -> impl Fn(Command) -> Result<Vec<u8>> + '_ {
    move |command| match command {
        Command::Desktop(req) => execute(*req, cancelled, serve),
        Command::Browser(query) => crate::browser::execute(query, cancelled),
    }
}

#[cfg(test)]
#[test]
fn expired_input_deadlines_still_check_revocation() {
    let result = wait_until(Instant::now(), 20, || anyhow::bail!("revoked"));
    assert_eq!(result.unwrap_err().to_string(), "revoked");
}
