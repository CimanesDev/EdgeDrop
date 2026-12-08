//! Fling's own OLE drop target. It accepts files, like the webview's built-in handler did,
//! plus web links dragged from a browser (a link, or the site icon beside the address bar).
use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf, ptr, rc::Rc};
use windows::{
    core::{implement, BOOL, Ref, PCWSTR},
    Win32::{
        Foundation::{DRAGDROP_E_INVALIDHWND, HGLOBAL, HWND, LPARAM, POINT, POINTL},
        Graphics::Gdi::ScreenToClient,
        System::{
            DataExchange::RegisterClipboardFormatW,
            Com::{IDataObject, DVASPECT_CONTENT, FORMATETC, TYMED_HGLOBAL},
            Memory::{GlobalLock, GlobalSize, GlobalUnlock},
            Ole::{
                IDropTarget, IDropTarget_Impl, RegisterDragDrop, ReleaseStgMedium, RevokeDragDrop,
                CF_HDROP, CF_UNICODETEXT, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE,
            },
            SystemServices::MODIFIERKEYS_FLAGS,
        },
        UI::{
            Shell::{DragQueryFileW, HDROP},
            WindowsAndMessaging::EnumChildWindows,
        },
    },
};

pub enum Payload {
    Files(Vec<PathBuf>),
    Link { url: String, title: String },
}

pub enum Drag {
    Enter { payload: Payload, x: f64, y: f64 },
    Over { x: f64, y: f64 },
    Leave,
    Drop { payload: Payload, x: f64, y: f64 },
}

/// Receives drag events in client pixels. Returns whether the drag can be dropped here.
pub type Handler = Rc<dyn Fn(Drag) -> bool>;

const MAX_LINK: usize = 4096;

fn format(name: &str) -> u16 {
    let wide: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) as u16 }
}

fn request(format: u16) -> FORMATETC {
    FORMATETC {
        cfFormat: format,
        ptd: ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    }
}

/// Reads a UTF-16 text format, up to its first NUL.
unsafe fn text(data: &IDataObject, format: u16) -> Option<String> {
    let mut medium = data.GetData(&request(format)).ok()?;
    let global: HGLOBAL = medium.u.hGlobal;
    let pointer = GlobalLock(global) as *const u16;
    let result = if pointer.is_null() {
        None
    } else {
        let units = (GlobalSize(global) / 2).min(MAX_LINK * 2);
        let slice = std::slice::from_raw_parts(pointer, units);
        let end = slice.iter().position(|&unit| unit == 0).unwrap_or(units);
        Some(String::from_utf16_lossy(&slice[..end]))
    };
    let _ = GlobalUnlock(global);
    ReleaseStgMedium(&mut medium);
    result
}

unsafe fn files(data: &IDataObject) -> Option<Vec<PathBuf>> {
    let mut medium = data.GetData(&request(CF_HDROP.0)).ok()?;
    let hdrop = HDROP(medium.u.hGlobal.0 as _);
    let count = DragQueryFileW(hdrop, 0xFFFF_FFFF, None);
    let mut paths = Vec::new();
    for index in 0..count {
        let length = DragQueryFileW(hdrop, index, None) as usize;
        let mut buffer = vec![0u16; length + 1];
        DragQueryFileW(hdrop, index, Some(&mut buffer));
        paths.push(OsString::from_wide(&buffer[..length]).into());
    }
    ReleaseStgMedium(&mut medium);
    (!paths.is_empty()).then_some(paths)
}

/// An http or https address, trimmed, or None.
pub fn web_address(raw: &str) -> Option<String> {
    let url = raw.trim();
    let lower = url.to_ascii_lowercase();
    (url.len() <= MAX_LINK
        && (lower.starts_with("https://") || lower.starts_with("http://"))
        && url.len() > 8
        && !url.chars().any(|c| c.is_whitespace() || c.is_control()))
    .then(|| url.to_string())
}

unsafe fn link(data: &IDataObject) -> Option<(String, String)> {
    // Firefox and Chromium: "url\ntitle".
    if let Some(moz) = text(data, format("text/x-moz-url")) {
        let mut lines = moz.split(['\r', '\n']).filter(|line| !line.is_empty());
        if let Some(url) = lines.next().and_then(web_address) {
            return Some((url, lines.next().unwrap_or_default().trim().to_string()));
        }
    }
    if let Some(url) = text(data, format("UniformResourceLocatorW")).as_deref().and_then(web_address) {
        return Some((url, String::new()));
    }
    let url = text(data, CF_UNICODETEXT.0).as_deref().and_then(web_address)?;
    Some((url, String::new()))
}

fn payload(data: Ref<'_, IDataObject>) -> Option<Payload> {
    let data = data.as_ref()?;
    unsafe {
        if let Some(paths) = files(data) {
            return Some(Payload::Files(paths));
        }
        link(data).map(|(url, mut title)| {
            title = title.chars().take(300).collect();
            Payload::Link { url, title }
        })
    }
}

#[implement(IDropTarget)]
struct Target {
    hwnd: HWND,
    handler: Handler,
    effect: std::cell::Cell<DROPEFFECT>,
}

impl Target {
    fn client(&self, pt: &POINTL) -> (f64, f64) {
        let mut point = POINT { x: pt.x, y: pt.y };
        let _ = unsafe { ScreenToClient(self.hwnd, &mut point) };
        (point.x as f64, point.y as f64)
    }
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for Target_Impl {
    fn DragEnter(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let (x, y) = self.client(pt);
        let accepted = payload(data).is_some_and(|payload| (self.handler)(Drag::Enter { payload, x, y }));
        let result = if accepted { DROPEFFECT_COPY } else { DROPEFFECT_NONE };
        self.effect.set(result);
        unsafe { *effect = result };
        Ok(())
    }

    fn DragOver(
        &self,
        _keys: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        if self.effect.get() != DROPEFFECT_NONE {
            let (x, y) = self.client(pt);
            if !(self.handler)(Drag::Over { x, y }) {
                self.effect.set(DROPEFFECT_NONE);
            }
        }
        unsafe { *effect = self.effect.get() };
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        if self.effect.replace(DROPEFFECT_NONE) != DROPEFFECT_NONE {
            (self.handler)(Drag::Leave);
        }
        Ok(())
    }

    fn Drop(
        &self,
        data: Ref<'_, IDataObject>,
        _keys: MODIFIERKEYS_FLAGS,
        pt: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let accepted = self.effect.replace(DROPEFFECT_NONE) != DROPEFFECT_NONE;
        let (x, y) = self.client(pt);
        match payload(data) {
            Some(payload) if accepted => {
                (self.handler)(Drag::Drop { payload, x, y });
                unsafe { *effect = DROPEFFECT_COPY };
            }
            _ => {
                (self.handler)(Drag::Leave);
                unsafe { *effect = DROPEFFECT_NONE };
            }
        }
        Ok(())
    }
}

/// Puts Fling's drop target on every window inside `top`, the webview's own included.
/// Returns how many windows took it. Must run on the UI thread.
pub fn attach(top: isize, handler: Handler) -> usize {
    let top = HWND(top as _);
    let mut windows: Vec<HWND> = Vec::new();
    unsafe extern "system" fn collect(hwnd: HWND, list: LPARAM) -> BOOL {
        (*(list.0 as *mut Vec<HWND>)).push(hwnd);
        true.into()
    }
    unsafe {
        let _ = EnumChildWindows(Some(top), Some(collect), LPARAM(&mut windows as *mut _ as isize));
    }
    let mut count = 0;
    for hwnd in windows {
        let target: IDropTarget = Target {
            hwnd: top,
            handler: handler.clone(),
            effect: DROPEFFECT_NONE.into(),
        }
        .into();
        unsafe {
            if RevokeDragDrop(hwnd) != Err(DRAGDROP_E_INVALIDHWND.into())
                && RegisterDragDrop(hwnd, &target).is_ok()
            {
                count += 1;
            }
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::web_address;

    #[test]
    fn only_web_addresses_count_as_links() {
        assert_eq!(web_address(" https://example.com/a?b=1 ").as_deref(), Some("https://example.com/a?b=1"));
        assert!(web_address("http://x.y").is_some());
        assert!(web_address("javascript:alert(1)").is_none());
        assert!(web_address("file:///C:/Windows").is_none());
        assert!(web_address("https://exa mple.com").is_none());
        assert!(web_address("https://").is_none());
    }
}
