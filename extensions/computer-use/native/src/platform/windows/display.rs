//! Physical monitor geometry, per-display scale and system cursor.
use super::wide;
use crate::{hud::Point, protocol::Rect};
use anyhow::{Result, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::{POINT, RECT},
    Graphics::Gdi::*,
    UI::{
        HiDpi::*,
        WindowsAndMessaging::{GetCursorPos, MONITORINFOF_PRIMARY},
    },
};

pub(super) fn rect(r: RECT) -> Option<Rect> {
    let width = r.right.checked_sub(r.left)?.try_into().ok()?;
    let height = r.bottom.checked_sub(r.top)?.try_into().ok()?;
    if width == 0 || height == 0 {
        return None;
    }
    Some(Rect {
        x: r.left.try_into().ok()?,
        y: r.top.try_into().ok()?,
        width,
        height,
    })
}

#[derive(Serialize)]
pub(super) struct Monitor {
    id: String,
    primary: bool,
    #[serde(flatten)]
    pub(super) area: Rect,
    #[serde(skip)]
    pub(super) scale: f32,
}
pub(super) fn monitors() -> Result<Vec<Monitor>> {
    unsafe extern "system" fn visit(h: HMONITOR, _: HDC, _: *mut RECT, ctx: isize) -> i32 {
        let mut info = MONITORINFOEXW::default();
        info.monitorInfo.cbSize = size_of_val(&info) as u32;
        // cbSize requests MONITORINFOEXW, so pass the entire allocation.
        if unsafe { GetMonitorInfoW(h, std::ptr::from_mut(&mut info).cast()) } == 0 {
            return 0;
        }
        let Some(area) = rect(info.monitorInfo.rcMonitor) else {
            return 0;
        };
        let (mut dx, mut dy) = (0, 0);
        if unsafe { GetDpiForMonitor(h, MDT_EFFECTIVE_DPI, &mut dx, &mut dy) } < 0 || dx == 0 {
            return 0;
        }
        // The callback is synchronous and ctx is the stack-local Vec below.
        unsafe { &mut *(ctx as *mut Vec<Monitor>) }.push(Monitor {
            id: wide(&info.szDevice),
            primary: info.monitorInfo.dwFlags & MONITORINFOF_PRIMARY != 0,
            area,
            scale: (dx as f32 / 96.).clamp(1., 5.),
        });
        1
    }
    let mut all = vec![];
    ensure!(
        unsafe {
            EnumDisplayMonitors(
                null_mut(),
                null(),
                Some(visit),
                std::ptr::from_mut(&mut all) as isize,
            )
        } != 0
            && !all.is_empty(),
        "Cannot enumerate monitors"
    );
    Ok(all)
}
pub(super) fn layout(expected: &[Rect]) -> Result<Vec<Monitor>> {
    let current = monitors()?;
    ensure!(
        current.len() == expected.len() && current.iter().all(|m| expected.contains(&m.area)),
        "Displays changed. Observe again."
    );
    Ok(current)
}
pub(super) fn cursor() -> Result<Point> {
    let mut p = POINT::default();
    ensure!(
        unsafe { GetCursorPos(&mut p) } != 0,
        "Cannot access the interactive pointer"
    );
    Ok((p.x.try_into()?, p.y.try_into()?))
}
pub(super) fn cursor_json() -> Result<Value> {
    let (x, y) = cursor()?;
    Ok(json!({"x":x,"y":y}))
}
