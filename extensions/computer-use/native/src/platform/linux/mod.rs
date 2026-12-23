//! Select the desktop once per worker. A Wayland session must never fall
//! through to XWayland, even if the portal is unavailable or revoked.
mod atspi;
mod events;
mod keysym;
mod wayland;
mod x11;

use crate::protocol::Command;
use anyhow::{Result, ensure};
use std::{env, sync::atomic::AtomicBool};
pub use x11::overlay;

pub fn worker(
    cancelled: &AtomicBool,
    serve: bool,
) -> impl Fn(Command, Option<&crate::pipe::Subscription>) -> Result<Vec<u8>> + '_ {
    let wayland = wayland::Wayland::detect();
    let frames = crate::pixels::Store::default();
    move |command, watch| match command {
        Command::Desktop(req) if let Some(watch) = watch => {
            events::listen(&req, cancelled, wayland.as_ref(), watch)
        }
        Command::Desktop(req) => match &wayland {
            Some(session) => session.execute(*req, cancelled, serve, &frames),
            None => x11::execute(*req, cancelled, serve, &frames),
        },
        Command::Browser(query) => {
            // Headless queries need no display. A combined session must still
            // respect a user stop on its next read-only query.
            if let Some(session) = &wayland {
                session.check_session(cancelled)?;
            }
            crate::browser::execute(query, cancelled)
        }
    }
}

// The HUD runs in its own process, so it also needs this check.
fn check_x11_display(remote: bool) -> Result<()> {
    ensure!(
        !wayland::detected(),
        "Wayland uses the system sharing indicator, not the X11 overlay."
    );
    let display = env::var("DISPLAY").unwrap_or_default();
    ensure!(
        !remote
            || !["localhost:", "127.0.0.1:", "[::1]:"]
                .iter()
                .any(|prefix| display.starts_with(prefix)),
        "Refusing a forwarded X11 display. Use the remote desktop session."
    );
    ensure!(
        !display.is_empty(),
        "No DISPLAY. Run in an authenticated X11 desktop session."
    );
    Ok(())
}
