use std::{io, os::windows::ffi::OsStrExt, path::Path, ptr};
use windows_sys::Win32::{
    System::Com::{CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED},
    UI::{
        Shell::{
            Common::ITEMIDLIST, SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW,
        },
        WindowsAndMessaging::SW_SHOWNORMAL,
    },
};

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

fn select_file(path: &Path) -> io::Result<()> {
    // Give the Shell a file identifier instead of building Explorer command-line switches.
    unsafe {
        let init = CoInitializeEx(ptr::null_mut(), COINIT_APARTMENTTHREADED as u32);
        if init < 0 {
            return Err(io::Error::from_raw_os_error(init));
        }
        let mut item: *mut ITEMIDLIST = ptr::null_mut();
        let parsed = SHParseDisplayName(
            wide(path).as_ptr(),
            ptr::null_mut(),
            &mut item,
            0,
            ptr::null_mut(),
        );
        let result = if parsed < 0 || item.is_null() {
            parsed.min(-1)
        } else {
            SHOpenFolderAndSelectItems(item, 0, ptr::null(), 0)
        };
        CoTaskMemFree(item.cast());
        CoUninitialize();
        if result >= 0 {
            Ok(())
        } else {
            Err(io::Error::from_raw_os_error(result))
        }
    }
}

/// Open a file with its default Windows handler. Callers must refuse executable types.
pub fn open(file: &Path) -> io::Result<()> {
    let verb: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let handle = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            wide(file).as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if handle as isize > 32 {
        Ok(())
    } else {
        Err(io::Error::other("Windows has no app to open this file."))
    }
}

pub fn show(folder: &Path, file: Option<&Path>) -> io::Result<()> {
    if let Some(file) = file {
        if file.is_file() && select_file(file).is_ok() {
            return Ok(());
        }
    }
    if !folder.is_dir() {
        return Err(io::Error::other("This folder is no longer available."));
    }
    let verb: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let handle = unsafe {
        ShellExecuteW(
            ptr::null_mut(),
            verb.as_ptr(),
            wide(folder).as_ptr(),
            ptr::null(),
            ptr::null(),
            SW_SHOWNORMAL,
        )
    };
    if handle as isize > 32 {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "Windows could not open {}",
            folder.display()
        )))
    }
}

/// Open a web address in the default browser. Callers must pass only http or https addresses.
pub fn open_url(url: &str) -> io::Result<()> {
    let verb: Vec<u16> = "open".encode_utf16().chain(Some(0)).collect();
    let target: Vec<u16> = url.encode_utf16().chain(Some(0)).collect();
    let handle = unsafe {
        ShellExecuteW(ptr::null_mut(), verb.as_ptr(), target.as_ptr(), ptr::null(), ptr::null(), SW_SHOWNORMAL)
    };
    if handle as isize > 32 {
        Ok(())
    } else {
        Err(io::Error::other("Windows could not open this link."))
    }
}
