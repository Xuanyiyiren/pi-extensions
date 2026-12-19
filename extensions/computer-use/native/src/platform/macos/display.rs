//! Quartz uses global, top-left-origin points, not Retina backing pixels.
use crate::{hud::Point, protocol::Rect};
use anyhow::{Context, Result, ensure};
use objc2_core_foundation::{CGPoint, CGRect, CGSize};
use objc2_core_graphics::*;
use serde::Serialize;
use serde_json::{Value, json};

fn point(p: CGPoint) -> Result<Point> {
    let coord = |v: f64| -> Result<i16> {
        ensure!(
            v.is_finite() && (i16::MIN as f64..=i16::MAX as f64).contains(&v.trunc()),
            "Invalid Quartz coordinate"
        );
        Ok(v as i16)
    };
    Ok((coord(p.x)?, coord(p.y)?))
}
pub(super) fn rect(r: CGRect) -> Result<Rect> {
    let (x, y) = point(r.origin)?;
    let size = |v: f64| -> Result<u16> {
        ensure!(
            (1.0..=u16::MAX as f64).contains(&v),
            "Invalid Quartz bounds"
        );
        Ok(v as u16)
    };
    Ok(Rect {
        x,
        y,
        width: size(r.size.width)?,
        height: size(r.size.height)?,
    })
}
pub(super) fn cg_rect(x: i32, y: i32, width: u16, height: u16) -> CGRect {
    CGRect::new(
        CGPoint::new(x.into(), y.into()),
        CGSize::new(width.into(), height.into()),
    )
}
pub(super) fn cursor() -> Result<Point> {
    let event = CGEvent::new(None).context("No interactive cursor")?;
    point(CGEvent::location(Some(&event)))
}
pub(super) fn cursor_json() -> Result<Value> {
    let (x, y) = cursor()?;
    Ok(json!({"x":x,"y":y}))
}
#[derive(Serialize, PartialEq)]
pub(super) struct Monitor {
    #[serde(skip)]
    pub(super) display: u32,
    id: String,
    pub(super) primary: bool,
    #[serde(flatten)]
    pub(super) area: Rect,
}
pub(super) fn monitors() -> Result<Vec<Monitor>> {
    let mut ids = [0; 33];
    let mut count = 0;
    // Reserve a sentinel slot so we never authorize a truncated desktop.
    ensure!(
        unsafe { CGGetActiveDisplayList(ids.len() as u32, ids.as_mut_ptr(), &mut count) }
            == CGError::Success
            && (1..=32).contains(&count),
        "Cannot enumerate active displays"
    );
    let main = CGMainDisplayID();
    let mut list = ids[..count as usize]
        .iter()
        .map(|&id| {
            Ok(Monitor {
                display: id,
                id: id.to_string(),
                primary: id == main,
                area: rect(CGDisplayBounds(id))?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    list.sort_by_key(|m| m.display);
    ensure!(list.iter().any(|m| m.primary), "Missing primary display");
    Ok(list)
}
pub(super) fn layout(expected: &[Rect]) -> Result<Vec<Monitor>> {
    let actual = monitors()?;
    let mut current: Vec<_> = actual.iter().map(|m| m.area).collect();
    let mut expected = expected.to_vec();
    let order = |r: &Rect| (r.x, r.y, r.width, r.height);
    expected.sort_by_key(order);
    current.sort_by_key(order);
    ensure!(current == expected, "Displays changed. Observe again.");
    Ok(actual)
}
