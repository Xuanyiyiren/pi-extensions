//! The host plans expressions, chords and drags. Only resolved desktop commands
//! cross this pipe. stdout is reserved for PI2 frames (or one raw reply).
use anyhow::{Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, Read};

const MAX_LINE: u64 = 8 * 1024 * 1024;
pub const MAX_REPLY: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct Rect {
    pub x: i16,
    pub y: i16,
    pub width: u16,
    pub height: u16,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct Window {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub pid: u32,
    #[cfg(windows)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    #[serde(flatten)]
    pub bounds: Rect,
}

// Keyboard receivers and bindings follow the window, not its presentation.
// Pixel plans additionally pin the frame they were computed against.
impl PartialEq for Window {
    fn eq(&self, other: &Self) -> bool {
        #[cfg(windows)]
        if self.owner != other.owner {
            return false;
        }
        self.id == other.id && self.pid == other.pid
    }
}
impl Window {
    pub fn same_frame(&self, other: &Self) -> bool {
        self == other && self.bounds == other.bounds
    }
    // Browser input additionally correlates the observed title with a CDP tab.
    pub fn same_snapshot(&self, other: &Self) -> bool {
        self.same_frame(other) && self.title == other.title
    }
}

// Keep browser-only reads separate from platform input, session and HUD
// commands. Both modes use the same PI2 pipe and response size checks.
#[derive(Deserialize)]
#[serde(untagged)]
pub enum Command {
    Desktop(Box<Request>),
    Browser(crate::browser::Query),
}

#[derive(Deserialize)]
pub struct Request {
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    #[serde(default)]
    pub remote: bool,
    #[cfg(windows)]
    #[serde(rename = "windowsSessionId")]
    pub session: Option<u32>,
    #[cfg(windows)]
    #[serde(default, rename = "keyboardOnly")]
    pub keyboard_only: bool,
    #[cfg(windows)]
    #[serde(rename = "afterRegion")]
    pub after: Option<AfterRegion>,
    pub lease: Option<String>,
    pub guard: Option<Window>,
    #[cfg(any(windows, target_os = "macos"))]
    #[serde(rename = "watchWindow")]
    pub watch_window: Option<String>,
    // An AT-SPI top level is never a geometric guard or activation target.
    #[cfg(target_os = "linux")]
    #[serde(rename = "accessibleWindow")]
    pub accessible_window: Option<String>,
    pub control: Option<crate::controls::Selector>,
    pub pixels: Option<crate::pixels::Plan>,
    #[serde(default)]
    pub monitors: Vec<Rect>,
    #[serde(flatten)]
    pub action: Action,
}

#[cfg(windows)]
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AfterRegion {
    #[serde(flatten)]
    pub area: Rect,
    pub monitors: Vec<Rect>,
    pub settle_ms: u16,
    pub pixels: Option<crate::pixels::Plan>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "lowercase")]
pub enum Action {
    Status,
    #[cfg(target_os = "linux")]
    #[serde(rename = "waylandStart")]
    WaylandStart {
        pointer: bool,
        keyboard: bool,
        #[serde(default)]
        controls: bool,
    },
    Windows,
    Focus,
    #[serde(rename = "prepareKeyboard", rename_all = "camelCase")]
    PrepareKeyboard {
        #[serde(default)]
        auto_activate: bool,
    },
    Screenshot(Rect),
    Browser(crate::browser::Input),
    Window {
        #[serde(flatten)]
        op: WindowOp,
    },
    Clipboard {
        #[serde(flatten)]
        op: ClipboardOp,
    },
    #[serde(rename_all = "camelCase")]
    Insert {
        text: String,
        focus_id: String,
        #[serde(default)]
        verify_text: bool,
    },
    Inspect,
    #[serde(rename = "elementBounds")]
    ElementBounds {
        element: String,
    },
    Uia {
        element: String,
        operation: crate::controls::Operation,
    },
    #[serde(rename_all = "camelCase")]
    Sequence {
        steps: Vec<Step>,
        #[serde(default)]
        auto_activate: bool,
        previous_window: Option<String>,
        step_guards: Option<Vec<Option<Window>>>,
    },
    #[serde(untagged)]
    Input(Step),
}

impl Action {
    // Only operations that can interact with the desktop, not clipboard
    // storage, observation or keyboard preparation.
    pub fn is_input(&self) -> bool {
        matches!(
            self,
            Self::Input(_)
                | Self::Sequence { .. }
                | Self::Window { .. }
                | Self::Insert { .. }
                | Self::Browser(_)
                | Self::Uia { .. }
                | Self::Clipboard {
                    op: ClipboardOp::Copy { .. }
                        | ClipboardOp::PasteCurrent { .. }
                        | ClipboardOp::Paste { .. }
                }
        )
    }
}

#[derive(Deserialize)]
#[serde(tag = "operation", rename_all = "lowercase")]
pub enum WindowOp {
    Activate,
    Minimize,
    Maximize,
    Restore,
    Close,
    Move { x: i16, y: i16 },
    Resize { width: u16, height: u16 },
}

impl WindowOp {
    pub fn validate(&self, monitors: &[Rect]) -> anyhow::Result<()> {
        match *self {
            Self::Move { x, y } => ensure!(
                crate::plan::contains(monitors, x, y),
                "Window origin is outside all monitors"
            ),
            Self::Resize { width, height } => ensure!(
                (1..=32767).contains(&width) && (1..=32767).contains(&height),
                "Invalid window size"
            ),
            _ => (),
        }
        Ok(())
    }
}

#[derive(Deserialize)]
#[serde(
    tag = "operation",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum ClipboardOp {
    Status,
    Clear,
    Copy {
        focus_id: String,
    },
    #[serde(rename = "pasteCurrent")]
    PasteCurrent {
        focus_id: String,
    },
    Read,
    Write {
        text: String,
    },
    Paste {
        text: String,
        focus_id: String,
    },
}

pub fn check_literal(text: &str, limit: usize) -> Result<()> {
    ensure!(
        !text.is_empty()
            && text.encode_utf16().count() <= limit
            && !text.chars().any(|c| c.is_control() && c != '\n'),
        "Invalid or oversized text"
    );
    Ok(())
}

pub fn check_text(text: &str, clipboard: bool) -> Result<()> {
    if !clipboard {
        return check_literal(text, 16384);
    }
    ensure!(
        !text.is_empty() && text.encode_utf16().count() <= 16384 && !text.contains('\0'),
        "Invalid or oversized text"
    );
    Ok(())
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Step {
    Wait {
        ms: u16,
    },
    Key {
        chord: Chord,
        focus_id: Option<String>,
        #[cfg(windows)]
        #[serde(default)]
        pin_document: bool,
    },
    Paste {
        text: String,
        focus_id: Option<String>,
        #[cfg(windows)]
        #[serde(default)]
        pin_document: bool,
    },
    Type {
        text: String,
        type_delay_ms: Option<u16>,
        focus_id: Option<String>,
        #[cfg(windows)]
        #[serde(default)]
        pin_document: bool,
    },
    Move(Pointer),
    Click(Pointer),
    Scroll(Pointer),
    Mousedown(Pointer),
    Mouseup {
        button: Button,
    },
}

#[derive(Deserialize)]
pub struct Chord {
    #[cfg(target_os = "linux")]
    pub x11: String,
    #[cfg(target_os = "macos")]
    pub mac: MacChord,
    #[cfg(windows)]
    pub windows: Vec<u16>,
    #[cfg(windows)]
    #[serde(default, rename = "preferScanCodes")]
    pub prefer_scan_codes: bool,
}

#[cfg(target_os = "macos")]
#[derive(Deserialize)]
pub struct MacChord {
    pub code: u16,
    pub modifiers: Vec<String>,
}

#[derive(Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Button {
    Left,
    Middle,
    Right,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pointer {
    pub x: Option<i16>,
    pub y: Option<i16>,
    pub button: Button,
    pub count: u8,
    pub delta: Option<i8>,
    pub hold_ms: Option<u16>,
    pub motion: Option<Motion>,
    pub anchor: Option<crate::controls::Anchor>,
    #[serde(default)]
    pub modifiers: Vec<String>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Trajectory {
    #[default]
    Straight,
    Curve,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Motion {
    #[serde(default)]
    pub trajectory: Trajectory,
    pub samples: Vec<(u32, f64)>,
    pub end_us: u32,
    pub min_distance: u8,
}

impl Request {
    pub fn is_listener(&self) -> bool {
        matches!(
            self.action,
            Action::Windows | Action::Focus | Action::Inspect
        )
    }
}

pub fn read_line(input: &mut impl BufRead) -> Result<Option<Vec<u8>>> {
    let mut line = Vec::new();
    let size = input
        .by_ref()
        .take(MAX_LINE + 1)
        .read_until(b'\n', &mut line)?;
    if size == 0 {
        return Ok(None);
    }
    ensure!(
        size as u64 <= MAX_LINE && line.pop() == Some(b'\n'),
        "Invalid or incomplete desktop request"
    );
    if line.last() == Some(&b'\r') {
        line.pop();
    }
    Ok(Some(line))
}

pub fn decode<T: serde::de::DeserializeOwned>(line: &[u8]) -> Result<T> {
    // Never include a malformed request or typed text in diagnostics.
    STANDARD
        .decode(line)
        .ok()
        .and_then(|data| serde_json::from_slice(&data).ok())
        .ok_or_else(|| anyhow::anyhow!("Invalid desktop request"))
}

pub fn read_message<T: serde::de::DeserializeOwned>(input: &mut impl BufRead) -> Result<Option<T>> {
    read_line(input)?.as_deref().map(decode).transpose()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipe::run;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[test]
    fn window_identity_survives_layout_changes_but_pixel_plans_require_the_frame() {
        let base: Window = serde_json::from_value(serde_json::json!({"id":"42","pid":23,"title":"Demo","x":1,"y":2,"width":640,"height":480})).unwrap();
        for title in ["* Demo", "● Other", "Saved 新文件", "Rendering 12%"] {
            let mut edited = base.clone();
            edited.title = title.into();
            assert!(edited.same_frame(&base) && !edited.same_snapshot(&base));
            edited.title.clone_from(&base.title);
            edited.bounds.x = -1500;
            edited.bounds.width = 1440;
            assert!(edited == base && !edited.same_frame(&base) && !edited.same_snapshot(&base));
            edited.bounds = base.bounds;
            edited.pid += 1;
            assert!(edited != base);
            edited.pid = base.pid;
            edited.id = "43".into();
            assert!(edited != base);
        }
        #[cfg(windows)]
        {
            let mut owned = base.clone();
            owned.owner = Some("18".into());
            assert!(owned != base);
        }
    }
    #[cfg(target_os = "linux")]
    #[test]
    fn wayland_controls_use_one_grant_independent_of_input_devices() {
        let mut start =
            serde_json::json!({"action":"waylandStart","pointer":false,"keyboard":false});
        for expected in [false, true] {
            let command = serde_json::from_value::<Command>(start.clone()).unwrap();
            assert!(
                matches!(command, Command::Desktop(req) if matches!(req.action,
                Action::WaylandStart { pointer: false, keyboard: false, controls } if controls == expected))
            );
            start["controls"] = true.into();
        }
    }

    #[test]
    fn browser_input_is_always_desktop_bound_and_rejects_arbitrary_commands() {
        let mut message = serde_json::json!({"action":"browser","operation":"click","tab":"abc","port":9222,"element":"dom:0123456789abcdef01234567","remote":true,"lease":"lease","guard":{"id":"123","title":"Test","x":0,"y":0,"width":600,"height":400}});
        assert!(
            matches!(serde_json::from_value::<Command>(message.clone()).unwrap(),Command::Desktop(req) if req.lease.as_deref()==Some("lease") && req.guard.is_some() && matches!(req.action,Action::Browser(_)))
        );
        for key in ["expression", "url", "method", "selector", "script"] {
            message[key] = "not supported".into();
            assert!(serde_json::from_value::<Command>(message.clone()).is_err());
            message.as_object_mut().unwrap().remove(key);
        }
        assert!(check_text(&"😀".repeat(8192), false).is_ok());
        for text in ["", "x\0", "x\r", &"😀".repeat(8193)] {
            assert!(check_text(text, false).is_err())
        }
    }
    #[test]
    fn raw_and_framed_replies_preserve_binary_bytes() {
        let line = format!("{}\n", STANDARD.encode(r#"{"action":"status"}"#));
        let mut out = vec![];
        run(
            line.as_bytes(),
            &mut out,
            false,
            &AtomicBool::new(false),
            |_, _| Ok(vec![0, 10, 255]),
        )
        .unwrap();
        assert_eq!(out, [0, 10, 255]);
        out.clear();
        let first = AtomicBool::new(true);
        let requests = format!("1 call {line}2 call {line}");
        run(
            requests.as_bytes(),
            &mut out,
            true,
            &AtomicBool::new(false),
            |_, _| {
                if first.swap(false, Ordering::Relaxed) {
                    anyhow::bail!("guard")
                }
                Ok(vec![0, 10, 255])
            },
        )
        .unwrap();
        let hello = if cfg!(windows) {
            &b"PI2 0 result 19\nregion-v1 pixels-v1"[..]
        } else {
            &b"PI2 0 result 9\npixels-v1"[..]
        };
        assert_eq!(
            out.strip_prefix(hello),
            Some(&b"PI2 1 error 5\nguardPI2 2 result 3\n\0\n\xff"[..])
        );
    }

    #[test]
    fn listeners_use_only_observation_actions_on_every_platform() {
        for action in ["windows", "focus", "inspect", "status", "waitUntil"] {
            let req = serde_json::from_value::<Request>(serde_json::json!({"action": action}));
            assert_eq!(
                req.is_ok_and(|r| r.is_listener()),
                matches!(action, "windows" | "focus" | "inspect")
            );
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_wire_preserves_session_subscription_plan_and_crop() {
        let mut value = serde_json::json!({
            "action":"inspect", "windowsSessionId":7, "remote":true, "watchWindow":"42"
        });
        let req: Request = serde_json::from_value(value.clone()).unwrap();
        assert!(req.is_listener());
        assert_eq!(req.session, Some(7));
        assert_eq!(req.watch_window.as_deref(), Some("42"));
        value["action"] = "sequence".into();
        value["steps"] =
            serde_json::json!([{"action":"key","chord":{"windows":[17,65]},"focusId":"win:1:2"}]);
        value["afterRegion"] =
            serde_json::json!({"x":-5,"y":10,"width":10,"height":10,"settleMs":25,"monitors":[]});
        let req: Request = serde_json::from_value(value.clone()).unwrap();
        assert_eq!(req.after.unwrap().area.x, -5);
        let Action::Sequence { steps, .. } = req.action else {
            panic!()
        };
        assert!(
            matches!(&steps[0],Step::Key{chord,focus_id,..} if chord.windows==[17,65] && focus_id.as_deref()==Some("win:1:2"))
        );
        value["action"] = "uia".into();
        value["element"] = "uia:0123456789abcdef01234567".into();
        value["operation"] = "toggle".into();
        let req: Request = serde_json::from_value(value.clone()).unwrap();
        assert!(matches!(
            req.action,
            Action::Uia {
                operation: crate::controls::Operation::Toggle,
                ..
            }
        ));
        value["operation"] = "setValue".into();
        assert!(serde_json::from_value::<Request>(value).is_err());
    }

    #[test]
    fn observation_channels_reject_input_and_activation_before_dispatch() {
        for command in [
            r#"{"action":"sequence","steps":[]}"#,
            r#"{"action":"prepareKeyboard","autoActivate":true}"#,
            r#"{"action":"insert","focusId":"fixture","text":"private"}"#,
            r#"{"action":"window","operation":"activate"}"#,
        ] {
            let encoded = STANDARD.encode(command);
            assert!(decode::<Command>(encoded.as_bytes()).is_ok());
            for op in ["probe", "listen"] {
                let input = format!("1 {op} {encoded}\n");
                let cancelled = AtomicBool::new(false);
                let error = run(input.as_bytes(), vec![], true, &cancelled, |_, _| {
                    panic!("input escaped the executor")
                })
                .unwrap_err();
                assert_eq!(
                    error.to_string(),
                    if op == "probe" {
                        "Only observations may bypass desktop ordering"
                    } else {
                        "Invalid desktop listener"
                    }
                );
                assert!(cancelled.load(Ordering::Acquire));
            }
        }
    }

    #[test]
    fn reject_truncated_unknown_and_oversized_requests_before_dispatch() {
        for line in [
            STANDARD.encode(r#"{"action":"status"}"#),
            format!("{}\n", STANDARD.encode(r#"{"action":"bad"}"#)),
            "A".repeat(MAX_LINE as usize + 1),
        ] {
            assert!(
                run(
                    line.as_bytes(),
                    Vec::new(),
                    true,
                    &AtomicBool::new(false),
                    |_, _| panic!("dispatched")
                )
                .is_err()
            );
        }
    }
}
