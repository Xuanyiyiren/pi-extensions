#![deny(unsafe_code, unsafe_op_in_unsafe_fn)]

mod browser;
mod controls;
mod hud;
mod pipe;
mod pixels;
mod plan;
mod platform;
mod protocol;
mod receiver;

use anyhow::{Result, bail};
use std::{env, io, process::ExitCode, sync::Arc};

fn run() -> Result<()> {
    let cancelled = Arc::default();
    #[cfg(unix)]
    platform::watch_signals(Arc::clone(&cancelled))?;
    let serve = match env::args().nth(1).as_deref() {
        Some("overlay") => return platform::overlay(&cancelled),
        Some("serve") => true,
        Some("once") => false,
        Some("version") => {
            println!("pi-computer {} PI2", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        _ => bail!("Usage: pi-computer serve|once|overlay|version"),
    };
    pipe::run(
        io::stdin().lock(),
        io::stdout(),
        serve,
        &cancelled,
        platform::worker(&cancelled, serve),
    )
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
