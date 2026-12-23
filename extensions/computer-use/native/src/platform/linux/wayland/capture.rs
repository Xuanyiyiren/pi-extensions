//! Keep the Linux bridge static (including musl). GStreamer receives the
//! portal's restricted remote as fd 0, never the worker's command stream.
use crate::protocol::Rect;
use anyhow::{Context, Result, ensure};
use rustix::fs::{OFlags, fcntl_setfl};
use std::{
    io::{Cursor, ErrorKind, Read},
    os::fd::OwnedFd,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

pub(super) fn frame(fd: OwnedFd, node: u32, live: impl Fn() -> Result<()>) -> Result<Vec<u8>> {
    live()?;
    // A fresh subscription requests a frame even on a static desktop. Never
    // serve a cached pre-input frame as the result of captureAfter.
    let mut child = Command::new("gst-launch-1.0")
        .args(["-q", "pipewiresrc", "fd=0", &format!("path={node}"), "num-buffers=1",
            "!", "videoconvert", "!", "video/x-raw,format=RGB", "!", "pngenc", "compression-level=1",
            "!", "fdsink", "fd=1", "sync=false"])
        .stdin(Stdio::from(fd)).stdout(Stdio::piped()).stderr(Stdio::null())
        .spawn().context("Wayland capture needs gst-launch-1.0 and the PipeWire, video conversion and PNG plugins")?;
    let result = (|| -> Result<Vec<u8>> {
        let mut out = child.stdout.take().unwrap();
        fcntl_setfl(&out, OFlags::NONBLOCK)?;
        let until = Instant::now() + Duration::from_secs(6);
        let mut png = Vec::new();
        let mut buf = [0; 65536];
        loop {
            live()?;
            ensure!(Instant::now() < until, "Wayland PipeWire frame timed out");
            match out.read(&mut buf) {
                Ok(0) => {
                    if let Some(status) = child.try_wait()? {
                        ensure!(
                            status.success() && !png.is_empty(),
                            "Wayland capture failed. Check PipeWire and GStreamer pipewiresrc, videoconvert and pngenc."
                        );
                        return Ok(png);
                    }
                }
                Ok(n) => {
                    ensure!(png.len() + n <= 80_000_000, "Oversized Wayland frame");
                    png.extend_from_slice(&buf[..n]);
                    continue;
                }
                Err(e) if e.kind() == ErrorKind::WouldBlock => (),
                Err(e) => return Err(e.into()),
            }
            thread::sleep(Duration::from_millis(5));
        }
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

pub(super) fn dimensions(png: &[u8]) -> Result<Rect> {
    let mut decoder = png::Decoder::new(Cursor::new(png));
    let info = decoder.read_header_info()?;
    ensure!(
        info.width > 0
            && info.height > 0
            && info.width <= 32768
            && info.height <= 32768
            && info.width * info.height <= 25_000_000
            && info.color_type == png::ColorType::Rgb
            && info.bit_depth == png::BitDepth::Eight
            && !info.interlaced,
        "Invalid or oversized Wayland screen (25 MP maximum)"
    );
    Ok(Rect {
        x: 0,
        y: 0,
        width: info.width as u16,
        height: info.height as u16,
    })
}

pub(super) fn check_area(screen: Rect, r: Rect) -> Result<()> {
    ensure!(
        r.x >= 0
            && r.y >= 0
            && r.width > 0
            && r.height > 0
            && r.x as u32 + r.width as u32 <= screen.width as u32
            && r.y as u32 + r.height as u32 <= screen.height as u32,
        "Region outside shared Wayland screen"
    );
    Ok(())
}

pub(super) fn crop(bytes: Vec<u8>, screen: Rect, area: Rect, raw: bool) -> Result<Vec<u8>> {
    if !raw && area == screen {
        return Ok(bytes);
    }
    let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info()?;
    let x = area.x as usize * 3;
    let width = area.width as usize * 3;
    let mut rgb = Vec::with_capacity(width * area.height as usize);
    for y in 0..area.y as usize + area.height as usize {
        let row = reader.next_row()?.context("Short Wayland frame")?;
        if y >= area.y as usize {
            rgb.extend_from_slice(row.data().get(x..x + width).context("Short scanline")?);
        }
    }
    if raw {
        return Ok(rgb);
    }
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, area.width.into(), area.height.into());
    encoder.set_color(png::ColorType::Rgb);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&rgb)?;
    writer.finish()?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_geometry_and_crops_use_the_actual_rgb_pixels() -> Result<()> {
        let mut bytes = Vec::new();
        let mut encoder = png::Encoder::new(&mut bytes, 3, 2);
        encoder.set_color(png::ColorType::Rgb);
        encoder
            .write_header()?
            .write_image_data(&(0..18).collect::<Vec<u8>>())?;
        let screen = dimensions(&bytes)?;
        assert_eq!(
            screen,
            Rect {
                x: 0,
                y: 0,
                width: 3,
                height: 2
            }
        );
        let area = Rect {
            x: 1,
            y: 0,
            width: 2,
            height: 2,
        };
        check_area(screen, area)?;
        assert!(check_area(screen, Rect { x: -1, ..area }).is_err());
        assert!(check_area(screen, Rect { y: 1, ..area }).is_err());
        assert!(check_area(screen, Rect { width: 0, ..area }).is_err());
        assert!(dimensions(&bytes[..12]).is_err());
        assert_eq!(
            crop(bytes.clone(), screen, area, true)?,
            [3, 4, 5, 6, 7, 8, 12, 13, 14, 15, 16, 17]
        );
        let png = crop(bytes, screen, area, false)?;
        let mut reader = png::Decoder::new(Cursor::new(png)).read_info()?;
        let mut rgb = [0; 12];
        reader.next_frame(&mut rgb)?;
        assert_eq!(rgb, [3, 4, 5, 6, 7, 8, 12, 13, 14, 15, 16, 17]);
        Ok(())
    }
}
