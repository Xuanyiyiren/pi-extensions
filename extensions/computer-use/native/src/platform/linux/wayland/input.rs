use super::{
    Rect, capture,
    focus::Receiver,
    portal::{Event, Portal},
};
use crate::{
    plan,
    platform::linux::keysym,
    protocol::{Button, Pointer, Step},
};
use anyhow::{Context, Result, bail, ensure};
use ashpd::desktop::remote_desktop::KeyState::{Pressed, Released};
use serde_json::{Value, json};
use std::{
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

fn button_code(button: Button) -> i32 {
    match button {
        Button::Left => 0x110,
        Button::Right => 0x111,
        Button::Middle => 0x112,
    }
}

// A portal cannot query the global cursor. A position may be inherited from
// this batch, never from a previous tool call or an invented starting point.
fn preflight(
    steps: &[Step],
    screen: Rect,
    monitors: &[Rect],
    sequence: bool,
    pointer: bool,
    keyboard: bool,
) -> Result<bool> {
    plan::validate(steps, monitors, sequence, |c| {
        keysym::chord(&c.x11).map(drop)
    })?;
    let mut positioned = false;
    for (index, step) in steps.iter().enumerate() {
        let problem = match step {
            Step::Paste { .. } => Some("Clipboard paste unavailable on Wayland"),
            Step::Type { .. } | Step::Key { .. } if !keyboard => {
                Some("Wayland keyboard not granted")
            }
            Step::Move(p) | Step::Click(p) | Step::Mousedown(p) | Step::Scroll(p) => {
                if p.anchor.is_some() {
                    Some("Wayland controls have no screen coordinates")
                } else if !pointer || monitors != [screen] {
                    Some("Wayland pointer not granted or monitor changed")
                } else if !keyboard && !p.modifiers.is_empty() {
                    Some("Wayland modifiers require keyboard access")
                } else if !positioned && p.x.is_none() {
                    Some("Specify x and y for the first Wayland pointer step")
                } else {
                    positioned = true;
                    None
                }
            }
            _ => None,
        };
        if let Some(msg) = problem {
            bail!(
                "Step {}: preflight failed before any input: {msg}",
                index + 1
            );
        }
    }
    Ok(positioned)
}

impl Portal {
    pub(super) fn input(
        &self,
        steps: &[Step],
        monitors: &[Rect],
        sequence: bool,
        cancelled: &AtomicBool,
    ) -> Result<Value> {
        if preflight(
            steps,
            self.screen,
            monitors,
            sequence,
            self.pointer,
            self.keyboard,
        )? {
            ensure!(
                capture::dimensions(&self.frame(cancelled)?)? == self.screen,
                "Wayland portal stopped: stream size changed before input"
            );
        }
        let mut input = Input {
            portal: self,
            cancelled,
            button: None,
            keys: vec![],
            position: None,
        };
        for (i, step) in steps.iter().enumerate() {
            if let Err(err) = input.step(step) {
                let err = input.release().err().unwrap_or(err);
                if sequence {
                    bail!("Step {}: {err}", i + 1);
                }
                return Err(err);
            }
        }
        // Dispatch receipts are not evidence of the physical cursor position.
        Ok(json!({"sent":true,"completed":steps.len(),"typeMethod":"keyboard"}))
    }
}

struct Input<'a> {
    portal: &'a Portal,
    cancelled: &'a AtomicBool,
    button: Option<i32>,
    keys: Vec<u32>,
    position: Option<(i16, i16)>,
}

impl Input<'_> {
    fn live(&self) -> Result<()> {
        self.portal.live(self.cancelled)
    }
    fn send(&self, event: Event) -> Result<()> {
        self.live()?;
        self.portal.notify(event)
    }
    fn wait_until(&self, deadline: Instant) -> Result<()> {
        crate::platform::wait_until(deadline, 15, || self.live())
    }
    fn wait(&self, ms: u16) -> Result<()> {
        self.wait_until(Instant::now() + Duration::from_millis(ms.into()))
    }
    fn press(&mut self, sym: u32) -> Result<()> {
        self.live()?;
        self.keys.push(sym);
        self.portal.notify(Event::Symbol(sym, Pressed))
    }
    fn release(&mut self) -> Result<()> {
        // Do not gate releases on stdin, cancellation or an expiring grant.
        let mut failed = false;
        if let Some(button) = self.button.take() {
            failed |= self.portal.notify(Event::Button(button, Released)).is_err();
        }
        while let Some(key) = self.keys.pop() {
            failed |= self.portal.notify(Event::Symbol(key, Released)).is_err();
        }
        ensure!(
            !failed,
            "Wayland portal stopped: could not confirm input release"
        );
        Ok(())
    }
    fn position(&mut self, p: &Pointer) -> Result<(i16, i16)> {
        let to =
            p.x.zip(p.y)
                .or(self.position)
                .context("Missing Wayland position")?;
        if let (Some(from), Some(path)) = (self.position, &p.motion) {
            path.play(from, to, &[self.portal.screen], |at, pos| {
                self.wait_until(at)?;
                if let Some((x, y)) = pos {
                    self.send(Event::Position(x, y))?;
                }
                Ok(())
            })?;
        }
        self.send(Event::Position(to.0, to.1))?;
        self.position = Some(to);
        Ok(to)
    }
    fn step(&mut self, step: &Step) -> Result<()> {
        self.live()?;
        let p = match step {
            Step::Wait { ms } => return self.wait(*ms),
            Step::Mouseup { .. } => return self.release(),
            Step::Paste { .. } => bail!("Clipboard paste unavailable on Wayland"),
            Step::Key { chord, focus_id } => {
                let receiver = Receiver::current(|| self.live())?;
                for sym in keysym::chord(&chord.x11)? {
                    receiver.check(focus_id.as_deref(), false)?;
                    self.press(sym)?;
                }
                self.wait(12)?;
                return self.release();
            }
            Step::Type {
                text,
                type_delay_ms,
                focus_id,
            } => {
                let receiver = Receiver::current(|| self.live())?;
                for (index, ch) in text.chars().enumerate() {
                    if index > 0 {
                        self.wait(type_delay_ms.unwrap_or(0))?;
                    }
                    if let Err(error) = receiver.check(focus_id.as_deref(), true) {
                        if index == 0 {
                            return Err(error);
                        }
                        bail!("Focus changed after {index} characters; check before continuing");
                    }
                    self.press(keysym::character(ch))?;
                    self.release()?;
                    if ch == '\n' {
                        self.wait(80)?;
                    }
                }
                return Ok(());
            }
            Step::Move(p) | Step::Click(p) | Step::Mousedown(p) | Step::Scroll(p) => p,
        };
        let (x, y) = self.position(p)?;
        if matches!(step, Step::Move(_)) {
            return Ok(());
        }
        for name in &p.modifiers {
            self.press(keysym::modifier(name)?)?;
        }
        if matches!(step, Step::Scroll(_)) {
            self.send(Event::Scroll(i32::from(
                p.delta.context("Missing scroll delta")?,
            )))?;
        } else {
            let code = button_code(p.button);
            for count in 0..p.count {
                if count > 0 {
                    self.wait(80)?;
                    self.send(Event::Position(x, y))?;
                }
                self.live()?;
                self.button = Some(code);
                self.portal.notify(Event::Button(code, Pressed))?;
                if matches!(step, Step::Mousedown(_)) {
                    return Ok(());
                }
                self.wait(p.hold_ms.unwrap_or(16))?;
                self.button = None;
                self.portal.notify(Event::Button(code, Released))?;
            }
        }
        self.release()
    }
}

impl Drop for Input<'_> {
    fn drop(&mut self) {
        let _ = self.release();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SCREEN: Rect = Rect {
        x: 0,
        y: 0,
        width: 320,
        height: 180,
    };

    #[test]
    fn pointer_position_is_inherited_only_inside_a_batch() {
        let steps: Vec<Step> = serde_json::from_value(json!([
            {"action":"move","x":25,"y":10,"button":"left","count":1},
            {"action":"click","button":"left","count":1}
        ]))
        .unwrap();
        let check = |steps: &[Step], monitors: &[Rect]| {
            preflight(steps, SCREEN, monitors, true, true, false)
        };
        assert!(check(&steps, &[SCREEN]).unwrap());
        assert!(check(&steps[1..], &[SCREEN]).is_err());
        assert!(
            check(
                &steps,
                &[Rect {
                    width: 640,
                    ..SCREEN
                }]
            )
            .is_err()
        );
        assert!(preflight(&steps, SCREEN, &[SCREEN], true, false, true).is_err());
    }

    #[test]
    fn reject_ungranted_devices_and_paste_before_the_first_press() {
        for last in [
            json!({"action":"key","chord":{"x11":"Return"}}),
            json!({"action":"type","text":"sample"}),
            json!({"action":"click","button":"left","count":1,"modifiers":["alt"]}),
            json!({"action":"paste","text":"sample"}),
        ] {
            let paste = last["action"] == "paste";
            let steps: Vec<Step> = serde_json::from_value(json!([
                {"action":"click","x":12,"y":20,"button":"left","count":1}, last
            ]))
            .unwrap();
            let err = preflight(&steps, SCREEN, &[SCREEN], true, true, paste).unwrap_err();
            assert!(
                err.to_string()
                    .starts_with("Step 2: preflight failed before any input:")
            );
            assert_eq!(
                preflight(&steps, SCREEN, &[SCREEN], true, true, true).is_err(),
                paste
            );
        }
    }
}
