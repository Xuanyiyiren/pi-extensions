//! Quartz window identity, stacking and hit tests. AX handles management.
use super::{Dict, display::rect, number};
use crate::{hud::Point, protocol::Window};
use anyhow::{Context, Result, ensure};
use objc2_core_foundation::{CFArray, CFDictionary, CFRetained, CFString, CGRect};
use objc2_core_graphics::*;

fn string(dict: &Dict, key: &CFString) -> Option<String> {
    Some(dict.get(key)?.downcast_ref::<CFString>()?.to_string())
}

pub(super) fn windows() -> Result<Vec<(i32, Window)>> {
    list_windows(CGWindowListOption::OptionOnScreenOnly)
}
pub(super) fn list_windows(scope: CGWindowListOption) -> Result<Vec<(i32, Window)>> {
    let options = scope | CGWindowListOption::ExcludeDesktopElements;
    let info = CGWindowListCopyWindowInfo(options, 0).context("Cannot list macOS windows")?;
    // The CGWindowList API guarantees an array of dictionaries. Keep its
    // front-to-back order when checking occlusion, even beyond the UI limit.
    let list: CFRetained<CFArray<Dict>> = unsafe { CFRetained::cast_unchecked(info) };
    let mut result = Vec::new();
    for item in list.iter() {
        // These constants are framework-owned CFStrings, not input strings.
        unsafe {
            // Keep app palettes and modal panels in the hit-test stack too.
            let levels = [
                kCGNormalWindowLevel,
                kCGFloatingWindowLevel,
                kCGModalPanelWindowLevel,
                kCGUtilityWindowLevel,
            ];
            if !number(&item, kCGWindowLayer).is_some_and(|level| levels.contains(&level)) {
                continue;
            }
            let pid = number(&item, kCGWindowOwnerPID).context("Invalid window owner")?;
            let id = number(&item, kCGWindowNumber).context("Invalid window ID")?;
            let data = item.get(kCGWindowBounds).context("Missing window bounds")?;
            let fields = data
                .downcast_ref::<CFDictionary>()
                .context("Invalid window bounds")?;
            let mut r = CGRect::default();
            ensure!(
                CGRectMakeWithDictionaryRepresentation(Some(fields), &mut r),
                "Invalid window bounds"
            );
            if r.size.width < 1. || r.size.height < 1. {
                continue;
            }
            let title = string(&item, kCGWindowName)
                .or_else(|| string(&item, kCGWindowOwnerName))
                .unwrap_or_default();
            result.push((
                pid,
                Window {
                    id: id.to_string(),
                    pid: pid.try_into().context("Invalid window process")?,
                    title: title.chars().take(240).collect(),
                    bounds: rect(r)?,
                },
            ));
        }
    }
    Ok(result)
}
pub(super) fn live_window(expected: &Window) -> Result<Window> {
    windows()?
        .into_iter()
        .map(|(_, w)| w)
        .find(|w| w == expected)
        .context("Window changed. Observe again.")
}
pub(super) fn check_window(guard: Option<&Window>, at: Option<Point>) -> Result<()> {
    let Some(w) = guard else { return Ok(()) };
    let stack = windows()?;
    ensure!(
        stack.iter().any(|(_, v)| v.same_frame(w)),
        "Window changed. Observe again."
    );
    if let Some((x, y)) = at {
        let front = stack
            .iter()
            .find(|(_, v)| crate::plan::contains(&[v.bounds], x, y));
        ensure!(
            front.is_some_and(|(_, v)| v == w),
            "Target window is covered. Observe again."
        );
    }
    Ok(())
}
