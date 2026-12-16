//! Layered-window backing store. All pixels supplied by callers must be premultiplied BGRA.
#![allow(dead_code)]
use std::{
    ffi::c_void,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::{COLORREF, HWND, POINT, SIZE},
    Graphics::Gdi::{
        CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, SelectObject, BITMAPINFO,
        BITMAPINFOHEADER, BI_RGB, BLENDFUNCTION, DIB_RGB_COLORS, HBITMAP, HDC, HGDIOBJ,
    },
    UI::WindowsAndMessaging::{UpdateLayeredWindow, ULW_ALPHA},
};

pub struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    bits: *mut c_void,
    width: u32,
    height: u32,
}
impl Surface {
    pub fn new(width: u32, height: u32) -> Result<Self, String> {
        let w = i32::try_from(width).map_err(|e| e.to_string())?;
        let h = i32::try_from(height).map_err(|e| e.to_string())?;
        if w <= 0 || h <= 0 || width > 16384 || height > 16384 {
            return Err("invalid surface dimensions".into());
        }
        unsafe {
            let dc = CreateCompatibleDC(None);
            if dc.is_invalid() {
                return Err("CreateCompatibleDC failed".into());
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: w,
                    biHeight: -h,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(dc), &info, DIB_RGB_COLORS, &mut bits, None, 0)
            {
                Ok(b) => b,
                Err(e) => {
                    let _ = DeleteDC(dc);
                    return Err(e.to_string());
                }
            };
            if bits.is_null() {
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
                let _ = DeleteDC(dc);
                return Err("null DIB pixels".into());
            }
            let previous = SelectObject(dc, HGDIOBJ(bitmap.0));
            if previous.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
                let _ = DeleteDC(dc);
                return Err("SelectObject failed".into());
            }
            Ok(Self {
                dc,
                bitmap,
                previous,
                bits,
                width,
                height,
            })
        }
    }
    pub fn present(&mut self, hwnd: HWND, origin: (i32, i32), bgra: &[u8]) -> Result<(), String> {
        let len = (self.width as usize)
            .checked_mul(self.height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or("size overflow")?;
        if bgra.len() != len {
            return Err("pixel length mismatch".into());
        }
        let point = POINT {
            x: origin.0,
            y: origin.1,
        };
        let size = SIZE {
            cx: self.width as i32,
            cy: self.height as i32,
        };
        let zero = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: 0,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: 1,
        };
        unsafe {
            std::ptr::copy_nonoverlapping(bgra.as_ptr(), self.bits.cast::<u8>(), len);
            UpdateLayeredWindow(
                hwnd,
                None,
                Some(&point),
                Some(&size),
                Some(self.dc),
                Some(&zero),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            )
            .map_err(|e| e.to_string())
        }
    }
}
impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            SelectObject(self.dc, self.previous);
            let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            let _ = DeleteDC(self.dc);
        }
    }
}
/// Coalesce repeated DWM/display notifications, resetting the deadline on every event.
#[derive(Default)]
pub struct Recovery {
    deadline: Option<Instant>,
}
impl Recovery {
    pub fn notify(&mut self, now: Instant) {
        self.deadline = Some(now + Duration::from_millis(1200));
    }
    pub fn due(&mut self, now: Instant) -> bool {
        if self.deadline.is_some_and(|d| now >= d) {
            self.deadline = None;
            true
        } else {
            false
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recovery_coalesces_notifications() {
        let t = Instant::now();
        let mut r = Recovery::default();
        r.notify(t);
        r.notify(t + Duration::from_millis(500));
        assert!(!r.due(t + Duration::from_millis(1200)));
        assert!(r.due(t + Duration::from_millis(1700)));
        assert!(!r.due(t + Duration::from_secs(3)));
    }
}
