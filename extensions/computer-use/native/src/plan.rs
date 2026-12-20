use crate::protocol::{Action, Chord, Motion, Rect, Request, Step, Trajectory, Window};
use anyhow::{Result, bail, ensure};
use std::time::{Duration, Instant};

pub fn contains(monitors: &[Rect], x: i16, y: i16) -> bool {
    monitors.iter().any(|m| {
        (0..i32::from(m.width)).contains(&(x as i32 - m.x as i32))
            && (0..i32::from(m.height)).contains(&(y as i32 - m.y as i32))
    })
}

impl Motion {
    fn valid(&self) -> bool {
        self.samples.len() < 240
            && self.end_us <= 5_000_000
            && self
                .samples
                .iter()
                .all(|&(us, t)| us <= self.end_us && (0.0..=1.0).contains(&t))
            && self
                .samples
                .windows(2)
                .all(|pair| pair[0].0 <= pair[1].0 && pair[0].1 <= pair[1].1)
    }

    // Quadratic Bézier control point relative to the chord midpoint. Keep
    // all three points on one screen: its convex hull then bounds the path.
    // Try the opposite side near an edge, otherwise retain straight travel.
    fn bend(&self, from: (i16, i16), to: (i16, i16), monitors: &[Rect]) -> (f64, f64) {
        if matches!(self.trajectory, Trajectory::Straight) {
            return (0.0, 0.0);
        }
        let (x, y) = (f64::from(from.0), f64::from(from.1));
        let (dx, dy) = (f64::from(to.0) - x, f64::from(to.1) - y);
        let distance = dx.hypot(dy);
        if distance < 30.0 {
            return (0.0, 0.0);
        }
        // Peak deviation is half the control offset: 8% of travel, at most 64 px.
        let scale = 0.16_f64.min(128.0 / distance);
        for m in monitors {
            let screen = std::slice::from_ref(m);
            if !contains(screen, from.0, from.1) || !contains(screen, to.0, to.1) {
                continue;
            }
            let inside = |v: f64, start: i16, size: u16| {
                v >= f64::from(start)
                    && v <= (f64::from(start) + f64::from(size) - 1.0).min(f64::from(i16::MAX))
            };
            for s in [scale, -scale, scale / 2.0, -scale / 2.0] {
                let offset = (-dy * s, dx * s);
                if inside(x + dx / 2.0 + offset.0, m.x, m.width)
                    && inside(y + dy / 2.0 + offset.1, m.y, m.height)
                {
                    return offset;
                }
            }
        }
        (0.0, 0.0)
    }

    // Follow the host's schedule from the live pointer, skipping gaps between
    // displays. Each platform's wait checks for cancellation and a revoked lease.
    pub fn play(
        &self,
        from: (i16, i16),
        to: (i16, i16),
        monitors: &[Rect],
        mut frame: impl FnMut(Instant, Option<(i16, i16)>) -> Result<()>,
    ) -> Result<()> {
        let (x, y) = (f64::from(from.0), f64::from(from.1));
        let (dx, dy) = (f64::from(to.0) - x, f64::from(to.1) - y);
        if dx.hypot(dy) < f64::from(self.min_distance) {
            return Ok(());
        }
        let (bx, by) = self.bend(from, to, monitors);
        let start = Instant::now();
        let at = |us: u32| start + Duration::from_micros(us.into());
        for &(us, t) in &self.samples {
            let weight = 2.0 * t * (1.0 - t);
            let px = (x + dx * t + bx * weight).round() as i16;
            let py = (y + dy * t + by * weight).round() as i16;
            if contains(monitors, px, py) {
                frame(at(us), Some((px, py)))?;
            }
        }
        frame(at(self.end_us), None)
    }
}

impl Step {
    pub fn keyboard(&self) -> bool {
        matches!(
            self,
            Self::Type { .. } | Self::Key { .. } | Self::Paste { .. }
        )
    }
}

// One borrowed plan for single actions and batches. Null overrides inherit
// the batch guard, never the previous step's window.
#[derive(Default)]
pub struct Plan<'a> {
    pub steps: &'a [Step],
    pub sequence: bool,
    default: Option<&'a Window>,
    overrides: Option<&'a [Option<Window>]>,
    previous_window: Option<&'a str>,
    auto_activate: bool,
}
impl<'a> Plan<'a> {
    fn at(&self, i: usize) -> Option<&'a Window> {
        self.overrides.and_then(|v| v[i].as_ref()).or(self.default)
    }

    pub fn dispatch<T>(
        &self,
        input: &mut T,
        release: impl FnOnce(&mut T) -> Result<()>,
        mut send: impl FnMut(&mut T, &Step, Option<&'a Window>, bool) -> Result<()>,
    ) -> Result<()> {
        // A click or shortcut can open a dialog. Even across a barrier, only
        // a deliberate change of keyboard target may take focus back.
        let mut previous = self.previous_window;
        for (i, step) in self.steps.iter().enumerate() {
            let guard = self.at(i);
            let id = guard.map(|w| w.id.as_str());
            let activate = self.auto_activate && step.keyboard() && id != previous;
            if let Err(error) = send(input, step, guard, activate) {
                // A failed release takes priority but still belongs to this step.
                let error = release(input).err().unwrap_or(error);
                if self.sequence {
                    bail!("Step {}: {error}", i + 1);
                }
                return Err(error);
            }
            if step.keyboard() || matches!(step, Step::Click(_) | Step::Mouseup { .. }) {
                previous = id;
            }
        }
        Ok(())
    }
}
impl Request {
    pub fn plan(
        &self,
        live: impl Fn(&Window) -> Result<Window>,
        chord: impl Fn(&Chord) -> Result<()>,
    ) -> Result<Plan<'_>> {
        let mut plan = Plan {
            default: self.guard.as_ref(),
            ..Plan::default()
        };
        match &self.action {
            Action::Input(step) => plan.steps = std::slice::from_ref(step),
            Action::Sequence {
                steps,
                step_guards,
                auto_activate,
                previous_window,
            } => {
                ensure!(
                    step_guards.as_ref().is_none_or(|v| v.len() == steps.len()),
                    "Invalid step guards"
                );
                plan.steps = steps;
                plan.sequence = true;
                plan.auto_activate = *auto_activate;
                plan.previous_window = previous_window.as_deref();
                plan.overrides = step_guards.as_deref();
            }
            _ => bail!("Not an input request"),
        }
        validate(plan.steps, &self.monitors, plan.sequence, chord)?;
        // Resolve each distinct target once before dispatch. Only steps with
        // planned pointer coordinates depend on the observed rectangle.
        let mut seen = std::collections::HashMap::new();
        let mut held = None;
        for (i, step) in plan.steps.iter().enumerate() {
            let guard = plan.at(i);
            if matches!(step, Step::Wait { .. }) {
                ensure!(
                    plan.overrides.is_none_or(|v| v[i].is_none()),
                    "Unexpected wait guard"
                );
                continue;
            }
            ensure!(
                plan.overrides.is_none() || guard.is_some(),
                "Missing step guard"
            );
            if let Some(w) = guard {
                let (previous, result) = seen.entry(&w.id).or_insert_with(|| (w, live(w)));
                ensure!(previous.same_frame(w), "Conflicting window snapshots");
                let current = result.as_ref().map_err(|e| {
                    anyhow::anyhow!("Step {}: preflight failed before any input: {e}", i + 1)
                })?;
                if matches!(
                    step,
                    Step::Click(_) | Step::Move(_) | Step::Mousedown(_) | Step::Scroll(_)
                ) {
                    ensure!(
                        current.same_frame(w),
                        "Step {}: preflight failed before any input: Window changed. Observe again.",
                        i + 1
                    );
                }
            }
            ensure!(
                held.is_none_or(|w| guard == Some(w)),
                "Cannot switch windows during a drag"
            );
            match step {
                Step::Mousedown(_) => held = guard,
                Step::Mouseup { .. } => held = None,
                _ if step.keyboard() => ensure!(
                    !plan.auto_activate || guard.is_some(),
                    "Activation requires a keyboard target"
                ),
                _ => (),
            }
        }
        Ok(plan)
    }
}

// Return whether we actually requested activation. The OS return value is
// advisory: even a rejected request can race a real foreground transition.
// Only repeat observations, never the request or any input.
pub fn activate(
    allowed: bool,
    mut ready: impl FnMut() -> Result<bool>,
    request: impl FnOnce() -> Result<bool>,
) -> Result<bool> {
    if ready()? {
        return Ok(false);
    }
    ensure!(
        allowed,
        "Focus changed. Window activation is disabled for this session."
    );
    let accepted = request()?;
    let deadline = Instant::now() + Duration::from_millis(600);
    let mut previous = false;
    while Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
        let current = ready()?;
        if current && previous {
            return Ok(true);
        }
        previous = current;
    }
    if !accepted {
        bail!(
            "Windows did not grant foreground activation. Check focus and windows. Bring the target to the foreground manually if needed; do not click blindly."
        );
    }
    bail!(
        "Activation requested but the target did not stay in the foreground. Check focus and windows before continuing."
    )
}

// A clipboard change is evidence, not proof that a particular selection was
// copied. Only observe metadata after the single shortcut; never read it back.
pub fn observe_copy(mut changed: impl FnMut() -> Result<bool>) -> Result<serde_json::Value> {
    let until = Instant::now() + Duration::from_millis(500);
    loop {
        let observed = changed()?;
        if observed || Instant::now() >= until {
            return Ok(serde_json::json!({"sent":true,"clipboardChanged":observed}));
        }
        std::thread::sleep(Duration::from_millis(15));
    }
}

// Validate the complete plan before the first press. Each drag can expand to
// three wire steps. Chords are checked against the target platform's key map.
fn validate(
    steps: &[Step],
    monitors: &[Rect],
    sequence: bool,
    chord_check: impl Fn(&Chord) -> Result<()>,
) -> Result<()> {
    ensure!(
        !steps.is_empty() && steps.len() <= 384,
        "Invalid input length"
    );
    let mut held = None;
    for step in steps {
        ensure!(
            held.is_none()
                || matches!(
                    step,
                    Step::Move(_) | Step::Wait { .. } | Step::Mouseup { .. }
                ),
            "Button still held"
        );
        match step {
            Step::Wait { ms } => ensure!(sequence && *ms <= 5000, "Invalid wait"),
            Step::Mouseup { button } => {
                ensure!(held.take() == Some(*button), "Unmatched button release")
            }
            Step::Key { chord, .. } => chord_check(chord)?,
            Step::Paste { text, .. } | Step::Type { text, .. } => {
                if let Step::Type { type_delay_ms, .. } = step {
                    ensure!(
                        type_delay_ms.unwrap_or(0) <= 1000,
                        "Invalid literal text delay"
                    );
                } else {
                    ensure!(sequence, "Invalid paste step");
                }
                crate::protocol::check_literal(text, 1024)?;
            }
            Step::Click(p) | Step::Move(p) | Step::Scroll(p) | Step::Mousedown(p) => {
                match (p.x, p.y) {
                    (Some(x), Some(y)) => {
                        ensure!(contains(monitors, x, y), "Point is outside all monitors")
                    }
                    (None, None) if sequence && !matches!(step, Step::Move(_)) => {}
                    _ => bail!("Invalid pointer target"),
                }
                ensure!(
                    p.motion.as_ref().is_none_or(|m| p.x.is_some() && m.valid())
                        && p.hold_ms.unwrap_or(0) <= 5000
                        && (1..=2).contains(&p.count),
                    "Invalid motion or click"
                );
                if matches!(step, Step::Scroll(_)) {
                    ensure!(
                        (1..=50).contains(&p.delta.unwrap_or(0).unsigned_abs()),
                        "Invalid scroll delta"
                    );
                }
                if matches!(step, Step::Mousedown(_)) {
                    held = Some(p.button);
                }
                ensure!(
                    p.modifiers.len() <= 3
                        && (p.modifiers.is_empty() || !matches!(step, Step::Move(_))),
                    "Invalid pointer modifiers"
                );
                for (index, name) in p.modifiers.iter().enumerate() {
                    ensure!(
                        matches!(name.as_str(), "shift" | "ctrl" | "alt")
                            && !p.modifiers[..index].contains(name),
                        "Invalid pointer modifiers"
                    );
                }
            }
        }
    }
    ensure!(held.is_none(), "Missing button release");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn paste_is_a_bounded_sequence_step_not_an_independent_action() {
        for text in [
            "Hello 😀".to_string(),
            "".into(),
            "a\t".into(),
            "😀".repeat(513),
        ] {
            let step: Step =
                serde_json::from_value(json!({"action":"paste", "text":text})).unwrap();
            let steps = [step];
            assert!(validate(&steps, &[], false, |_| unreachable!()).is_err());
            assert_eq!(
                validate(&steps, &[], true, |_| unreachable!()).is_ok(),
                text == "Hello 😀"
            );
        }
    }

    #[test]
    fn dispatch_stops_at_the_original_error_without_replaying_or_renumbering() {
        let text = json!({"action":"type","text":"x"});
        for (wire, fail_at, expected) in [
            (text.clone(), 1, "interrupted"),
            (
                json!({"action":"sequence", "steps":[text,text,text]}),
                2,
                "Step 2: interrupted",
            ),
        ] {
            let req: Request = serde_json::from_value(wire).unwrap();
            let plan = req.plan(|_| unreachable!(), |_| unreachable!()).unwrap();
            for release_fails in [false, true] {
                let mut count = 0;
                let mut releases = 0;
                let error = plan
                    .dispatch(
                        &mut count,
                        |_| {
                            releases += 1;
                            ensure!(!release_fails, "release failed");
                            Ok(())
                        },
                        |count, _, guard, activate| {
                            assert!(guard.is_none() && !activate);
                            *count += 1;
                            ensure!(*count != fail_at, "interrupted");
                            Ok(())
                        },
                    )
                    .unwrap_err();
                let cause = if release_fails {
                    "release failed"
                } else {
                    "interrupted"
                };
                assert_eq!(error.to_string(), expected.replace("interrupted", cause));
                assert_eq!((count, releases), (fail_at, 1));
            }
        }
    }

    #[test]
    fn invalid_late_steps_never_reach_target_lookup_or_dispatch() {
        for last in [
            json!({"action":"type","text":"a\t"}),
            json!({"action":"type","text":"😀".repeat(513)}),
            json!({"action":"type","text":"a","typeDelayMs":1001}),
            json!({"action":"wait","ms":5001}),
            json!({"action":"mousedown","button":"left","count":1}),
        ] {
            let req: Request = serde_json::from_value(json!({"action":"sequence",
                "guard":{"id":"1","title":"A","x":0,"y":0,"width":50,"height":50},
                "steps":[{"action":"type","text":"first"},last]}))
            .unwrap();
            assert!(
                req.plan(|_| panic!("premature window lookup"), |_| unreachable!())
                    .is_err()
            );
        }
    }

    #[test]
    fn activation_is_opt_in_and_only_observations_repeat() {
        assert!(activate(false, || Ok(false), || panic!()).is_err());
        assert!(!activate(true, || Ok(true), || panic!()).unwrap());
        for accepted in [false, true] {
            let mut samples = [false, true, false, true, true].into_iter();
            let mut activations = 0;
            let sent = activate(
                true,
                || Ok(samples.next().unwrap()),
                || {
                    activations += 1;
                    Ok(accepted)
                },
            )
            .unwrap();
            assert!(sent);
            assert_eq!(activations, 1);
            assert_eq!(samples.len(), 0);
            let mut ready = [Ok(false), Err(anyhow::anyhow!("revoked"))].into_iter();
            assert_eq!(
                activate(true, || ready.next().unwrap(), || Ok(accepted))
                    .unwrap_err()
                    .to_string(),
                "revoked"
            );
        }
    }

    #[test]
    fn activation_timeout_distinguishes_refusal_from_a_lost_foreground() {
        for (accepted, message) in [(false, "did not grant"), (true, "did not stay")] {
            let error = activate(true, || Ok(false), || Ok(accepted)).unwrap_err();
            assert!(error.to_string().contains(message));
        }
    }

    #[test]
    fn continuing_in_a_window_never_reactivates_it_over_a_new_dialog() {
        let a = json!({"id":"1","title":"Frame","x":0,"y":0,"width":500,"height":400});
        let b = json!({"id":"2","title":"Panel","x":50,"y":120,"width":120,"height":20});
        let req: Request = serde_json::from_value(json!({"action":"sequence","guard":a,"autoActivate":true,"steps":[
            {"action":"type","text":"a"}, {"action":"click","button":"left","count":1}, {"action":"wait","ms":10},
            {"action":"type","text":"b"}, {"action":"paste","text":"c"}, {"action":"type","text":"d"}, {"action":"type","text":"e"}],
            "stepGuards":[null,null,null,null,null,b,b]})).unwrap();
        assert_eq!(
            activation(&req),
            [true, false, false, false, false, true, false]
        );
    }

    fn activation(req: &Request) -> Vec<bool> {
        let mut flags = vec![];
        req.plan(|w| Ok(w.clone()), |_| unreachable!())
            .unwrap()
            .dispatch(
                &mut flags,
                |_| panic!("unexpected cleanup"),
                |flags, _, _, activate| {
                    flags.push(activate);
                    Ok(())
                },
            )
            .unwrap();
        flags
    }

    #[test]
    fn a_barrier_does_not_reactivate_over_an_unexpected_dialog() {
        let req: Request = serde_json::from_value(json!({"action":"sequence","autoActivate":true,
            "previousWindow":"1","guard":{"id":"1","title":"Saved","x":0,"y":0,"width":500,"height":400},
            "steps":[{"action":"wait","ms":10},{"action":"type","text":"a"},{"action":"type","text":"b"}],
            "stepGuards":[null,null,{"id":"2","title":"Other","x":50,"y":120,"width":120,"height":20}]})).unwrap();
        assert_eq!(activation(&req), [false, false, true]);
    }

    #[test]
    fn targets_validate_all_snapshots_and_keep_drags_on_the_press_window() {
        let a = json!({"id":"1","title":"Frame","x":0,"y":0,"width":500,"height":400});
        let b = json!({"id":"2","title":"","x":50,"y":120,"width":120,"height":20});
        let mut batch = json!({"action":"sequence","guard":a,"autoActivate":true,"monitors":[a],"steps":[
            {"action":"mousedown","button":"left","count":1}, {"action":"wait","ms":10},
            {"action":"move","button":"left","count":1,"x":45,"y":80}, {"action":"mouseup","button":"left"},
            {"action":"type","text":"example"}], "stepGuards":[b,null,b,b,null]});
        let parse =
            |batch: &serde_json::Value| serde_json::from_value::<Request>(batch.clone()).unwrap();
        let req = parse(&batch);
        let targets = req.plan(|w| Ok(w.clone()), |_| unreachable!()).unwrap();
        let resize = |w: &Window, id: &str| {
            let mut current = w.clone();
            if w.id == id {
                current.bounds.width += 800;
                current.bounds.x -= 1100;
            }
            Ok(current)
        };
        assert!(
            req.plan(|w| resize(w, "1"), |_| unreachable!()).is_ok(),
            "keys follow the receiver"
        );
        assert!(
            req.plan(|w| resize(w, "2"), |_| unreachable!()).is_err(),
            "stale pixel plan"
        );
        assert!(targets.auto_activate);
        assert_eq!(targets.at(0).unwrap().id, "2");
        assert_eq!(targets.at(4).unwrap().id, "1");
        assert!(
            req.plan(
                |w| {
                    ensure!(w.id != "2", "stale");
                    Ok(w.clone())
                },
                |_| unreachable!()
            )
            .is_err()
        );
        for guards in [
            json!([b]),
            json!([b, null, null, b, null]),
            json!([b, null, b, a, null]),
            json!([b, b, b, b, null]),
        ] {
            batch["stepGuards"] = guards;
            assert!(
                parse(&batch)
                    .plan(|w| Ok(w.clone()), |_| unreachable!())
                    .is_err()
            );
        }
        batch["stepGuards"] = json!([b, null, b, b, null]);
        batch["guard"] = serde_json::Value::Null;
        assert!(
            parse(&batch)
                .plan(|w| Ok(w.clone()), |_| unreachable!())
                .is_err()
        );
        batch["stepGuards"][4] = b;
        batch["stepGuards"][4]["width"] = 20.into();
        assert!(
            parse(&batch)
                .plan(|w| Ok(w.clone()), |_| unreachable!())
                .is_err()
        );
        let p = parse(&json!({"action":"prepareKeyboard","guard":a}));
        assert!(matches!(
            p.action,
            Action::PrepareKeyboard {
                auto_activate: false
            }
        ));
    }

    #[test]
    fn apply_host_offsets_from_live_pointer_without_crossing_monitor_gaps() {
        let mut motion = Motion {
            trajectory: Trajectory::Straight,
            samples: vec![(0, 0.25), (15, 0.5), (40, 0.75)],
            end_us: 70,
            min_distance: 8,
        };
        let screens = [
            Rect {
                x: -20,
                y: 0,
                width: 15,
                height: 20,
            },
            Rect {
                x: 5,
                y: 0,
                width: 16,
                height: 20,
            },
        ];
        let mut frames = Vec::new();
        assert!(motion.valid());
        motion
            .play((-20, 10), (20, 10), &screens, |at, p| {
                frames.push((at, p));
                Ok(())
            })
            .unwrap();
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0].1, Some((-10, 10)));
        assert_eq!(frames[1].1, Some((10, 10)));
        assert_eq!(frames[1].0 - frames[0].0, Duration::from_micros(40));
        assert_eq!(frames[2].0 - frames[0].0, Duration::from_micros(70));
        assert_eq!(frames[2].1, None);
        motion
            .play((19, 10), (20, 10), &screens, |_, _| panic!())
            .unwrap();
        motion.samples[1] = (65, 0.5);
        assert!(!motion.valid());
        motion.samples[1] = (15, 1.1);
        assert!(!motion.valid());
    }

    #[test]
    fn curve_preserves_times_and_endpoints_and_bends_inward_at_edges() {
        let mut wire = json!({"samples":[[0,0.0],[50,0.5],[100,1.0]],"endUs":100,"minDistance":0});
        let screen = Rect {
            x: -1000,
            y: -200,
            width: 1600,
            height: 600,
        };
        let track = |wire: &serde_json::Value, y| {
            let path: Motion = serde_json::from_value(wire.clone()).unwrap();
            let mut frames = vec![];
            path.play((-900, y), (100, y), &[screen], |at, p| {
                frames.push((at, p));
                Ok(())
            })
            .unwrap();
            assert_eq!(frames.len(), 4);
            assert_eq!(frames[0].1, Some((-900, y)));
            assert_eq!(frames[2].1, Some((100, y)));
            assert_eq!(frames[3].1, None);
            assert_eq!(frames[1].0 - frames[0].0, Duration::from_micros(50));
            assert_eq!(frames[3].0 - frames[0].0, Duration::from_micros(100));
            frames[1].1.unwrap()
        };
        assert_eq!(track(&wire, 0), (-400, 0));
        wire["trajectory"] = "curve".into();
        assert_eq!(track(&wire, -200), (-400, -136));
        assert_eq!(track(&wire, 399), (-400, 335));
        wire["trajectory"] = "straight".into();
        assert_eq!(track(&wire, 399), (-400, 399));
        wire["trajectory"] = "invalid".into();
        assert!(serde_json::from_value::<Motion>(wire).is_err());
    }

    #[test]
    fn curve_uses_live_direction_and_falls_back_for_short_or_cross_screen_paths() {
        let path = Motion {
            trajectory: Trajectory::Curve,
            samples: vec![(0, 0.5)],
            end_us: 100,
            min_distance: 0,
        };
        let left = Rect {
            x: -500,
            y: 0,
            width: 500,
            height: 500,
        };
        let right = Rect { x: 0, ..left };
        let screens = [left, right];
        assert_eq!(path.bend((100, 100), (100, 200), &screens), (-16.0, 0.0));
        assert_eq!(path.bend((100, 100), (101, 101), &screens), (0.0, 0.0));
        assert_eq!(path.bend((-100, 100), (100, 100), &screens), (0.0, 0.0));
        assert_eq!(
            path.bend((0, 0), (400, 0), &[Rect { height: 1, ..right }]),
            (0.0, 0.0)
        );
        let mut calls = 0;
        assert!(
            path.play((100, 100), (100, 200), &screens, |_, _| {
                calls += 1;
                bail!("cancelled")
            })
            .is_err()
        );
        assert_eq!(calls, 1);
    }

    #[test]
    fn check_the_entire_drag_before_the_first_press() {
        let screens = [Rect {
            x: -80,
            y: 20,
            width: 100,
            height: 70,
        }];
        let mut steps = json!([
            {"action":"mousedown", "button":"left", "x":-80,"y":20,"count":1, "modifiers":["shift"]},
            {"action":"move", "button":"left", "x":19,"y":89,"count":1, "motion":{"samples":[[0,0.5]],"endUs":1000,"minDistance":0}},
            {"action":"mouseup", "button":"left"}
        ]);
        let check = |v: &serde_json::Value| {
            let plan: Vec<Step> = serde_json::from_value(v.clone()).unwrap();
            validate(&plan, &screens, true, |_| Ok(()))
        };
        assert!(check(&steps).is_ok());
        steps[1]["x"] = 20.into();
        assert!(check(&steps).is_err());
        steps[1]["x"] = 19.into();
        steps[2]["button"] = "middle".into();
        assert!(check(&steps).is_err());
        steps.as_array_mut().unwrap().pop();
        assert!(check(&steps).is_err());
    }
}
