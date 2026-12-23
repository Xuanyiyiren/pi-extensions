//! PI2: one command executor, bounded read-only observers, and one frame writer.
//! The reader stays available for cancellation even during a native gesture.
use crate::protocol::{Action, Command, MAX_REPLY, decode, read_line};
use anyhow::{Context, Result, bail, ensure};
use std::{
    collections::HashMap,
    io::{BufRead, Write},
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicUsize, Ordering},
        mpsc::sync_channel,
    },
    thread,
    time::{Duration, Instant},
};

const LIMIT: usize = 8;

struct Credit {
    armed: AtomicBool,
    closed: AtomicBool,
}

// A pulse carries no OS payload. Until the host arms the next read, all
// changes collapse into the state it is about to inspect.
pub struct Subscription<'a> {
    credit: &'a Credit,
    deadline: Instant,
    write: &'a dyn Fn(&str, &[u8]) -> Result<()>,
}
impl Subscription<'_> {
    pub fn live(&self) -> bool {
        !self.credit.closed.load(Ordering::Acquire) && Instant::now() < self.deadline
    }
    pub fn ready(&self, source: &str) -> Result<()> {
        ensure!(self.live(), "Desktop subscription cancelled");
        (self.write)("ready", source.as_bytes())
    }
    pub fn pulse(&self) -> Result<()> {
        if self.live() && self.credit.armed.swap(false, Ordering::AcqRel) {
            (self.write)("signal", &[])?;
        }
        Ok(())
    }
}

fn frame(out: &Mutex<impl Write>, id: u32, kind: &str, data: &[u8]) -> Result<()> {
    let mut out = out
        .lock()
        .map_err(|_| anyhow::anyhow!("Desktop output closed"))?;
    writeln!(out, "PI2 {id} {kind} {}", data.len())?;
    out.write_all(data)?;
    out.flush()?;
    Ok(())
}
fn bounded(data: Vec<u8>) -> Result<Vec<u8>> {
    ensure!(
        data.len() <= MAX_REPLY,
        "Desktop result exceeds 32 MiB. Use a smaller region."
    );
    Ok(data)
}
fn reply(out: &Mutex<impl Write>, id: u32, data: Result<Vec<u8>>) -> Result<()> {
    match data.and_then(bounded) {
        Ok(data) => frame(out, id, "result", &data),
        Err(error) => frame(out, id, "error", error.to_string().as_bytes()),
    }
}
fn read_only(command: &Command) -> bool {
    matches!(command, Command::Desktop(req) if matches!(req.action,
        Action::Status | Action::Windows | Action::Focus | Action::Inspect | Action::Screenshot(_) | Action::ElementBounds { .. }))
}

pub fn run(
    mut input: impl BufRead,
    mut output: impl Write + Send,
    serve: bool,
    cancelled: &AtomicBool,
    dispatch: impl Fn(Command, Option<&Subscription>) -> Result<Vec<u8>> + Sync,
) -> Result<()> {
    if !serve {
        let request =
            crate::protocol::read_message(&mut input)?.context("Missing desktop request")?;
        output.write_all(&bounded(dispatch(request, None)?)?)?;
        output.flush()?;
        return Ok(());
    }
    let out = Mutex::new(output);
    frame(
        &out,
        0,
        "result",
        if cfg!(windows) {
            b"region-v1 pixels-v1"
        } else {
            b"pixels-v1"
        },
    )?;
    let listeners = Mutex::new(HashMap::<u32, std::sync::Arc<Credit>>::new());
    let probes = AtomicUsize::new(0);
    let (out, listeners, probes, dispatch) = (&out, &listeners, &probes, &dispatch);
    thread::scope(|scope| {
        let (tx, rx) = sync_channel(1);
        let executor = scope.spawn(move || -> Result<()> {
            while let Ok((id, command)) = rx.recv() {
                reply(out, id, dispatch(command, None))?;
            }
            Ok(())
        });
        let mut read = || -> Result<()> {
            let mut last = 0;
            while let Some(line) = read_line(&mut input)? {
                let mut parts = line.splitn(3, |b| *b == b' ');
                let id = parts
                    .next()
                    .and_then(|s| std::str::from_utf8(s).ok()?.parse::<u32>().ok())
                    .filter(|n| *n != 0)
                    .context("Invalid desktop request ID")?;
                let op = parts.next().context("Missing desktop operation")?;
                if matches!(op, b"arm" | b"cancel") {
                    // A terminal frame may have crossed a late cancel/ack.
                    ensure!(
                        id <= last && parts.next().is_none(),
                        "Invalid desktop control frame"
                    );
                    if let Some(credit) = listeners.lock().unwrap().get(&id) {
                        if op == b"cancel" {
                            credit.closed.store(true, Ordering::Release);
                        } else {
                            credit.armed.store(true, Ordering::Release);
                        }
                    }
                    continue;
                }
                ensure!(id > last, "Stale desktop request ID");
                last = id;
                let request = decode::<Command>(parts.next().context("Missing desktop command")?)?;
                match op {
                    b"call" => tx
                        .send((id, request))
                        .map_err(|_| anyhow::anyhow!("Desktop executor closed"))?,
                    b"probe" => {
                        ensure!(
                            read_only(&request),
                            "Only observations may bypass desktop ordering"
                        );
                        if probes.load(Ordering::Acquire) >= LIMIT {
                            reply(
                                out,
                                id,
                                Err(anyhow::anyhow!("Too many desktop observations")),
                            )?;
                            continue;
                        }
                        probes.fetch_add(1, Ordering::AcqRel);
                        scope.spawn(move || {
                            let result = dispatch(request, None);
                            probes.fetch_sub(1, Ordering::AcqRel);
                            if reply(out, id, result).is_err() {
                                cancelled.store(true, Ordering::Release);
                            }
                        });
                    }
                    b"listen" => {
                        ensure!(
                            matches!(&request, Command::Desktop(req) if req.is_listener()),
                            "Invalid desktop listener"
                        );
                        let credit = std::sync::Arc::new(Credit {
                            armed: AtomicBool::new(true),
                            closed: AtomicBool::new(false),
                        });
                        {
                            let mut active = listeners.lock().unwrap();
                            if active.len() >= LIMIT {
                                drop(active);
                                reply(
                                    out,
                                    id,
                                    Err(anyhow::anyhow!("Too many desktop subscriptions")),
                                )?;
                                continue;
                            }
                            active.insert(id, credit.clone());
                        }
                        scope.spawn(move || {
                            let watch = Subscription {
                                credit: &credit,
                                deadline: Instant::now() + Duration::from_secs(65),
                                write: &|kind, data| frame(out, id, kind, data),
                            };
                            let result = dispatch(request, Some(&watch));
                            listeners.lock().unwrap().remove(&id);
                            if reply(out, id, result).is_err() {
                                cancelled.store(true, Ordering::Release);
                            }
                        });
                    }
                    _ => bail!("Invalid desktop operation"),
                }
            }
            Ok(())
        };
        let result = read();
        cancelled.store(true, Ordering::Release);
        for listener in listeners.lock().unwrap().values() {
            listener.closed.store(true, Ordering::Release);
        }
        drop(tx);
        executor.join().expect("desktop executor panicked")?;
        result
    })
}
