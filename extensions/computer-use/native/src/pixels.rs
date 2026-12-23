//! Worker-local RGB comparisons. No files, input, polling or threshold policy.
//! A watch retains its baseline and latest sample; a verification consumes its
//! baseline in one call. Never hold the table lock across capture or encoding.
use crate::protocol::{Action, Rect, Request, Window};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex, time::Instant};

const MAX_PIXELS: usize = 9_000_000;

#[derive(Deserialize)]
pub struct Plan {
    id: String,
    #[serde(flatten)]
    op: Op,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
enum Op {
    Begin {
        tolerance: u8,
        regions: Vec<Rect>,
        sampling: bool,
    },
    Sample {
        advance: bool,
    },
    Finish {
        crop: bool,
    },
    Image {
        #[serde(default)]
        crop: bool,
    },
    Discard,
}

struct Frames {
    area: Rect,
    guard: Option<Window>,
    lease: Option<String>,
    #[cfg(windows)]
    session: Option<u32>,
    tolerance: u8,
    regions: Vec<Rect>,
    sampling: bool,
    baseline: Vec<u8>,
    last: Option<(Vec<u8>, Option<Bounds>)>,
    touched: Instant,
}

#[derive(Default)]
pub struct Store(Mutex<HashMap<String, Frames>>);

fn size(r: Rect) -> usize {
    usize::from(r.width) * usize::from(r.height)
}

fn inside(area: Rect, r: Rect) -> bool {
    size(r) > 0
        && r.x >= area.x
        && r.y >= area.y
        && i32::from(r.x) + i32::from(r.width) <= i32::from(area.x) + i32::from(area.width)
        && i32::from(r.y) + i32::from(r.height) <= i32::from(area.y) + i32::from(area.height)
}

#[derive(Clone, Copy, Serialize, Debug, PartialEq)]
struct Bounds {
    x: i32,
    y: i32,
    width: u16,
    height: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Measure {
    changed_pixels: usize,
    change_bounds: Option<Bounds>,
}

impl Frames {
    fn check(&self, req: &Request, area: Rect, op: &Op) -> Result<()> {
        ensure!(
            self.area == area,
            "Capture area moved or resized; use a fixed region for comparison"
        );
        // An inline region is absolute, independent of the input window guard.
        let guard = if matches!(req.action, Action::Screenshot(_)) {
            req.guard.as_ref()
        } else {
            None
        };
        ensure!(
            self.guard.as_ref() == guard && self.lease == req.lease,
            "Pixel comparison target changed"
        );
        #[cfg(windows)]
        ensure!(
            self.session == req.session,
            "Pixel comparison session changed"
        );
        ensure!(
            matches!(op, Op::Sample { .. } | Op::Image { .. }) == self.sampling,
            "Invalid pixel comparison phase"
        );
        Ok(())
    }

    fn measure(&self, rgb: &[u8], r: Rect) -> Measure {
        let w = usize::from(self.area.width);
        let start = (i32::from(r.y) - i32::from(self.area.y)) as usize * w
            + (i32::from(r.x) - i32::from(self.area.x)) as usize;
        let (mut left, mut right, mut top, mut bottom) = (r.width, 0, r.height, 0);
        let mut count = 0;
        for y in 0..r.height {
            let lo = (start + usize::from(y) * w) * 3;
            let hi = lo + usize::from(r.width) * 3;
            let a = &self.baseline[lo..hi];
            let b = &rgb[lo..hi];
            if a == b {
                continue;
            }
            for (x, (a, b)) in a
                .as_chunks::<3>()
                .0
                .iter()
                .zip(b.as_chunks::<3>().0)
                .enumerate()
            {
                if a[0].abs_diff(b[0]) <= self.tolerance
                    && a[1].abs_diff(b[1]) <= self.tolerance
                    && a[2].abs_diff(b[2]) <= self.tolerance
                {
                    continue;
                }
                left = left.min(x as u16);
                right = right.max(x as u16);
                top = top.min(y);
                bottom = y;
                count += 1;
            }
        }
        Measure {
            changed_pixels: count,
            change_bounds: (count != 0).then(|| Bounds {
                x: i32::from(r.x) + i32::from(left),
                y: i32::from(r.y) + i32::from(top),
                width: right - left + 1,
                height: bottom - top + 1,
            }),
        }
    }
}

fn encode(out: &mut Vec<u8>, rgb: &[u8], area: Rect, crop: Option<&Bounds>) -> Result<()> {
    let (w, h) = crop.map_or((area.width, area.height), |r| (r.width, r.height));
    let mut encoder = png::Encoder::new(out, w.into(), h.into());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header()?;
    if let Some(r) = crop {
        let stride = usize::from(area.width) * 3;
        let start =
            (r.y - i32::from(area.y)) as usize * stride + (r.x - i32::from(area.x)) as usize * 3;
        let mut stream = writer.stream_writer()?;
        for row in 0..usize::from(h) {
            let offset = start + stride * row;
            std::io::Write::write_all(&mut stream, &rgb[offset..offset + usize::from(w) * 3])?;
        }
        stream.finish()?;
    } else {
        writer.write_image_data(rgb)?;
    }
    writer.finish()?;
    Ok(())
}

impl Store {
    fn put(&self, id: &str, frames: Frames) -> Result<()> {
        let mut table = self.0.lock().unwrap();
        table.retain(|_, f| f.touched.elapsed().as_secs() < 90);
        ensure!(!table.contains_key(id), "Duplicate pixel comparison");
        // Account for the second frame of every outstanding watch up front.
        let cost = |f: &Frames| size(f.area) * if f.sampling { 2 } else { 1 };
        ensure!(
            table.len() < 9
                && table.values().map(cost).sum::<usize>() + cost(&frames) <= 4 * MAX_PIXELS,
            "Too many retained desktop pixels. Use smaller regions or fewer watches."
        );
        table.insert(id.into(), frames);
        Ok(())
    }

    #[cfg(windows)]
    pub fn check_inline(&self, req: &Request, area: Rect, plan: &Plan) -> Result<()> {
        ensure!(
            matches!(plan.op, Op::Finish { .. }),
            "Invalid inline comparison"
        );
        self.0
            .lock()
            .unwrap()
            .get(&plan.id)
            .context("Missing pixel baseline")?
            .check(req, area, &plan.op)
    }

    // The platform still owns all session, lease, layout and window checks.
    // Without a plan use the ordinary screenshot path unchanged.
    pub fn capture(
        &self,
        req: &Request,
        area: Rect,
        plan: Option<&Plan>,
        capture: impl FnOnce(bool) -> Result<Vec<u8>>,
    ) -> Result<Vec<u8>> {
        let Some(Plan { id, op }) = plan else {
            return capture(false);
        };
        ensure!(
            id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            "Invalid pixel comparison ID"
        );
        if matches!(op, Op::Discard) {
            self.0.lock().unwrap().remove(id);
            return Ok(vec![]);
        }
        ensure!(
            (1..=MAX_PIXELS).contains(&size(area)),
            "Invalid pixel comparison size (9 MP maximum)"
        );
        let read = || {
            let rgb = capture(true)?;
            ensure!(rgb.len() == size(area) * 3, "Unexpected RGB frame size");
            Ok::<_, anyhow::Error>(rgb)
        };
        if let Op::Begin {
            tolerance,
            regions,
            sampling,
        } = op
        {
            ensure!(
                *tolerance < 255
                    && regions.len() <= 16
                    && regions.iter().all(|&r| inside(area, r))
                    && regions.iter().copied().map(size).sum::<usize>() <= MAX_PIXELS,
                "Invalid comparison regions or tolerance"
            );
            self.put(
                id,
                Frames {
                    area,
                    guard: req.guard.clone(),
                    lease: req.lease.clone(),
                    #[cfg(windows)]
                    session: req.session,
                    tolerance: *tolerance,
                    regions: regions.clone(),
                    sampling: *sampling,
                    baseline: read()?,
                    last: None,
                    touched: Instant::now(),
                },
            )?;
            return Ok(id.as_bytes().to_vec());
        }
        let mut f = self
            .0
            .lock()
            .unwrap()
            .remove(id)
            .context("Missing pixel baseline")?;
        f.check(req, area, op)?;
        let mut out = Vec::new();
        if let Op::Image { crop } = op {
            // Use the bounds measured on this exact sample, never a new capture.
            if *crop {
                if let Some((rgb, Some(bounds))) = &f.last {
                    encode(&mut out, rgb, area, Some(bounds))?;
                }
            } else {
                let rgb = f.last.as_ref().map_or(&f.baseline, |(rgb, _)| rgb);
                encode(&mut out, rgb, area, None)?;
            }
            return Ok(out);
        }
        if matches!(op, Op::Sample { advance: true }) {
            f.baseline = f.last.take().context("No previous pixel sample")?.0;
        }
        f.last = None;
        let rgb = read()?;
        let measures: Vec<_> = std::iter::once(area)
            .chain(f.regions.iter().copied())
            .map(|r| f.measure(&rgb, r))
            .collect();
        serde_json::to_writer(&mut out, &measures)?;
        out.push(b'\n');
        match op {
            Op::Sample { .. } => {
                f.last = Some((rgb, measures[0].change_bounds));
                f.touched = Instant::now();
                self.put(id, f)?;
            }
            Op::Finish { crop: true } => {
                if let Some(bounds) = &measures[0].change_bounds {
                    encode(&mut out, &rgb, area, Some(bounds))?;
                }
            }
            Op::Finish { crop: false } => encode(&mut out, &rgb, area, None)?,
            _ => unreachable!(),
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    const AREA: Rect = Rect {
        x: -7,
        y: 4,
        width: 4,
        height: 2,
    };
    const ID: &str = "1234567890abcdef1234567890abcdef";

    fn run(store: &Store, area: Rect, mut op: Value, bytes: Option<Vec<u8>>) -> Result<Vec<u8>> {
        op["id"] = json!(ID);
        let mut req = json!(area);
        req["action"] = json!("screenshot");
        req["pixels"] = op;
        let req: Request = serde_json::from_value(req)?;
        store.capture(&req, area, req.pixels.as_ref(), |raw| {
            assert!(raw);
            Ok(bytes.expect("unexpected desktop capture"))
        })
    }

    fn start(sampling: bool) -> Value {
        json!({"op":"begin", "tolerance":2, "sampling":sampling,
            "regions":[{"x":-6,"y":4,"width":1,"height":2}]})
    }
    fn read(png: &[u8]) -> Result<Vec<u8>> {
        let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info()?;
        let mut rgb = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut rgb)?;
        Ok(rgb)
    }

    #[test]
    fn global_rgb_bounds_tolerance_and_cropped_after_only() -> Result<()> {
        let store = Store::default();
        let finish = json!({"op":"finish","crop":true});
        let before = vec![5; 24];
        let mut after = before.clone();
        after[0] = 7; // exactly the tolerance
        after[4] = 2;
        after[20] = 8;
        assert_eq!(
            run(&store, AREA, start(false), Some(before))?,
            ID.as_bytes()
        );
        let bytes = run(&store, AREA, finish.clone(), Some(after.clone()))?;
        let mut parts = bytes.splitn(2, |&b| b == b'\n');
        assert_eq!(
            serde_json::from_slice::<Value>(parts.next().unwrap())?,
            json!([
                {"changedPixels":2,"changeBounds":{"x":-6,"y":4,"width":2,"height":2}},
                {"changedPixels":1,"changeBounds":{"x":-6,"y":4,"width":1,"height":1}}
            ])
        );
        assert_eq!(
            read(parts.next().unwrap())?,
            [&after[3..9], &after[15..21]].concat()
        );
        assert!(run(&store, AREA, finish.clone(), None).is_err());
        run(&store, AREA, start(false), Some(after.clone()))?;
        let same = run(&store, AREA, finish, Some(after))?;
        assert!(same.ends_with(b"\n"));
        assert_eq!(
            serde_json::from_slice::<Value>(&same)?[0],
            json!({"changedPixels":0,"changeBounds":null})
        );
        Ok(())
    }

    #[test]
    fn samples_advance_only_when_requested_and_return_last_without_recapture() -> Result<()> {
        let store = Store::default();
        run(&store, AREA, start(true), Some(vec![0; 24]))?;
        for (value, advance, count) in [(3, false, 8), (5, true, 0), (6, false, 8)] {
            let out = run(
                &store,
                AREA,
                json!({"op":"sample","advance":advance}),
                Some(vec![value; 24]),
            )?;
            assert_eq!(
                serde_json::from_slice::<Value>(&out)?[0]["changedPixels"],
                count
            );
        }
        assert_eq!(
            read(&run(&store, AREA, json!({"op":"image"}), None)?)?,
            vec![6; 24]
        );
        assert!(store.0.lock().unwrap().is_empty());
        Ok(())
    }

    #[test]
    fn cropped_watch_uses_only_the_last_samples_bounds_and_pixels() -> Result<()> {
        let store = Store::default();
        let sample = json!({"op":"sample", "advance":false});
        let crop = json!({"op":"image", "crop":true});
        for changed in [true, false] {
            run(&store, AREA, start(true), Some(vec![0; 24]))?;
            run(&store, AREA, sample.clone(), Some(vec![255; 24]))?;
            let mut last = vec![0; 24];
            last[22] = if changed { 3 } else { 2 };
            run(&store, AREA, sample.clone(), Some(last))?;
            let png = run(&store, AREA, crop.clone(), None)?;
            if changed {
                assert_eq!(read(&png)?, [0, 3, 0]);
            } else {
                assert!(png.is_empty());
            }
            assert!(store.0.lock().unwrap().is_empty());
        }
        Ok(())
    }

    #[test]
    fn rejects_bad_geometry_mismatched_modes_and_reuse_before_capture() -> Result<()> {
        let store = Store::default();
        let mut bad = start(true);
        bad["regions"][0]["x"] = json!(-8);
        assert!(run(&store, AREA, bad, None).is_err());
        assert!(
            run(
                &store,
                Rect {
                    width: 4000,
                    height: 3000,
                    ..AREA
                },
                start(false),
                None
            )
            .is_err()
        );
        assert!(run(&store, AREA, start(false), Some(vec![0; 23])).is_err());
        for (r, op) in [
            (Rect { x: 0, ..AREA }, json!({"op":"finish","crop":false})),
            (AREA, json!({"op":"image"})),
            (AREA, json!({"op":"sample","advance":false})),
        ] {
            run(&store, AREA, start(false), Some(vec![0; 24]))?;
            assert!(run(&store, r, op, None).is_err());
        }
        run(&store, AREA, start(true), Some(vec![0; 24]))?;
        run(&store, AREA, json!({"op":"discard"}), None)?;
        assert!(run(&store, AREA, json!({"op":"image"}), None).is_err());
        Ok(())
    }
}
