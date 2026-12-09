#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod bundle;
mod clipboard;
mod demo;
mod droptarget;
mod explorer;
mod library;
mod phone;
mod preview;
mod storage;
mod updater;

use serde::{Deserialize, Serialize};
use droptarget::{Drag, Payload};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    rc::Rc,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use std::sync::Arc;
use storage::{Incoming, Offer, Source};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use windows_sys::Win32::{
    Foundation::POINT,
    UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON, VK_RBUTTON},
        WindowsAndMessaging::{
            GetClassNameW, GetCursorPos, GetGUIThreadInfo, GetParent, GetSystemMetrics,
            WindowFromPoint, GUITHREADINFO, SM_SWAPBUTTON,
        },
    },
};

const SIDES: [&str; 2] = ["left", "right"];
/// Tauri's default WebView2 flags, plus real local addresses in WebRTC candidates.
/// Without that, WebView2 hides them behind mDNS names that other PCs often cannot resolve.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,WebRtcHideLocalIpsWithMdns";

#[derive(Clone, Deserialize, Serialize, PartialEq)]
struct Person {
    id: String,
    name: String,
}

/// Who sits on each side of this screen. Dropping a file on that edge sends it to them.
#[derive(Clone, Default, Deserialize, Serialize, PartialEq)]
struct Edge {
    left: Vec<Person>,
    right: Vec<Person>,
    busy: bool,
}

impl Edge {
    fn people(&self, side: usize) -> &[Person] {
        if side == 0 {
            &self.left
        } else {
            &self.right
        }
    }

    fn has(&self, id: &str) -> bool {
        self.left.iter().chain(&self.right).any(|person| person.id == id)
    }

    fn empty(&self) -> bool {
        self.left.is_empty() && self.right.is_empty()
    }
}

fn edge_label(side: usize) -> &'static str {
    if side == 0 {
        "edge-left"
    } else {
        "edge-right"
    }
}

fn edge_side(label: &str) -> Option<usize> {
    match label {
        "edge-left" => Some(0),
        "edge-right" => Some(1),
        _ => None,
    }
}

/// Which person on an edge a drop at this height goes to: the edge splits into equal slots.
fn slot(count: usize, y: f64, height: f64) -> usize {
    if count == 0 || height <= 0.0 {
        return 0;
    }
    ((y / height * count as f64).floor().max(0.0) as usize).min(count - 1)
}

fn class_name(hwnd: windows_sys::Win32::Foundation::HWND) -> String {
    let mut name = [0u16; 64];
    let len = unsafe { GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32) }.max(0) as usize;
    String::from_utf16_lossy(&name[..len])
}

/// True when a press landed in an Explorer or desktop file view, where a drag carries files.
fn shell_view_at(point: POINT) -> bool {
    unsafe {
        let mut hwnd = WindowFromPoint(point);
        for _ in 0..10 {
            if hwnd.is_null() {
                return false;
            }
            if class_name(hwnd) == "SHELLDLL_DefView" {
                return true;
            }
            hwnd = GetParent(hwnd);
        }
    }
    false
}

/// True while any app runs an OLE drag and drop: Windows gives the mouse capture to an
/// OLE window of this class for the whole drag. This works for touch pads, pens and swapped
/// mouse buttons, and for drags that start in a browser, where button polling can miss.
fn ole_drag_active() -> bool {
    unsafe {
        let mut info: GUITHREADINFO = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<GUITHREADINFO>() as u32;
        GetGUIThreadInfo(0, &mut info) != 0
            && !info.hwndCapture.is_null()
            && class_name(info.hwndCapture) == "CLIPBRDWNDCLASS"
    }
}

/// The primary mouse button, which is the right one when the buttons are swapped.
fn primary_held() -> bool {
    let button = if unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0 {
        VK_RBUTTON
    } else {
        VK_LBUTTON
    };
    unsafe { GetAsyncKeyState(button as i32) < 0 }
}

const MAX_BATCH: usize = 20;
const MAX_TRANSFERS: usize = 60;

#[derive(Clone, Serialize)]
struct Outgoing {
    id: String,
    #[serde(flatten)]
    offer: Offer,
    /// A folder Fling zipped for the trip; the receiver unpacks it.
    folder: bool,
}

/// Where Fling packs folders before sending them.
fn outgoing_temp() -> PathBuf {
    std::env::temp_dir().join("Fling").join("outgoing")
}

#[derive(Clone, Serialize)]
struct Link {
    url: String,
    title: String,
}

/// Files or a link picked for one person, ready for the page to offer.
#[derive(Clone, Serialize)]
struct Staged {
    recipient: String,
    files: Vec<Outgoing>,
    link: Option<Link>,
}

#[derive(Clone, Deserialize, Serialize)]
struct Notice {
    id: String,
    sender: String,
    name: String,
    size: u64,
    thumbnail: Option<String>,
    #[serde(default)]
    count: u32,
    #[serde(default)]
    link: bool,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    text: bool,
}

/// Physical-pixel geometry of the screen edge that sends files.
#[derive(Clone, Copy)]
struct Zone {
    right: bool,
    /// The outer screen boundary on the sending side.
    edge: i32,
    /// Width of the edge window: a drag this close to the edge is over the target.
    width: i32,
    /// Distance at which the ghost target starts to appear.
    approach: i32,
    /// Strip that always shows the target, as before.
    pad: i32,
    top: i32,
    bottom: i32,
    scale: f64,
}

impl Zone {
    fn distance(&self, x: i32) -> i32 {
        if self.right {
            self.edge - 1 - x
        } else {
            x - self.edge
        }
    }
}

#[derive(Default)]
struct Files {
    sources: HashMap<String, Source>,
    /// Temporary zips of folders being sent, removed when their transfer ends.
    packed: HashMap<String, PathBuf>,
    incoming: HashMap<String, Incoming>,
    saved: Option<PathBuf>,
    /// Zips received in this run, the only archives the page may ask to unpack.
    received_zips: std::collections::HashSet<String>,
    edge: Option<Edge>,
    /// Bumped on every group change, so a drop can tell the targets moved mid-drag.
    generation: u64,
    zones: [Option<Zone>; 2],
    drag_armed: bool,
    drag_generation: Option<u64>,
    /// Files or a link dropped on the main window, waiting for the page to say whose card it landed on.
    pending: Option<Payload>,
    /// Show both edges until this moment, so people can see where they appear.
    preview_until: Option<std::time::Instant>,
}

/// Choices from the Settings dialog that the native side acts on.
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Preferences {
    edge_preview: bool,
    tray: bool,
}

impl Default for Preferences {
    fn default() -> Self {
        Self { edge_preview: true, tray: false }
    }
}

struct AppState {
    /// The last image read from the clipboard, as PNG, ready to send.
    clipboard_image: Mutex<Option<Vec<u8>>>,
    /// The release found by the last update check.
    update: Mutex<Option<updater::Release>>,
    updates: bool,
    demo: bool,
    preferences: Mutex<Preferences>,
    folder: Mutex<PathBuf>,
    settings: PathBuf,
    files: Mutex<Files>,
    edge_changed: tokio::sync::Notify,
    notice_generation: AtomicU64,
    demo_count: AtomicU64,
    demo_port: u16,
    /// Whether this PC hosts sessions for other devices on the local network.
    lan: bool,
    thumbs: Mutex<()>,
    /// A phone joined by QR code, through a small page Fling serves on the local network.
    phone: Arc<phone::Phone>,
}

fn only_main(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Request denied.".into())
    }
}
fn message(error: impl std::fmt::Display) -> String {
    error.to_string()
}

/// Opens the files (packing any folders) for one person. Runs off the UI thread:
/// zipping a folder can take a moment.
fn stage(state: &AppState, payload: Payload, recipient: String) -> Result<Staged, String> {
    let paths = {
        let files = state.files.lock().map_err(message)?;
        if !files.edge.as_ref().is_some_and(|edge| edge.has(&recipient)) {
            return Err("That person is no longer in the session.".into());
        }
        let paths = match payload {
            Payload::Link { url, title } => {
                return Ok(Staged { recipient, files: Vec::new(), link: Some(Link { url, title }) });
            }
            Payload::Files(paths) => paths,
        };
        if paths.len() > MAX_BATCH {
            return Err(format!("Send up to {MAX_BATCH} files at a time."));
        }
        if files.sources.len() + paths.len() > MAX_TRANSFERS {
            return Err("Too many files are waiting to send. Let some finish first.".into());
        }
        paths
    };
    let mut staged = Vec::new();
    let cleanup = |staged: &Vec<(String, Source, Offer, Option<PathBuf>)>| {
        for (_, _, _, temp) in staged {
            if let Some(temp) = temp {
                let _ = fs::remove_dir_all(temp);
            }
        }
    };
    for path in &paths {
        let label = |error: String| {
            if paths.len() > 1 {
                let name = path.file_name().unwrap_or_default().to_string_lossy();
                format!("{name}: {error}")
            } else {
                error
            }
        };
        let id = uuid::Uuid::new_v4().to_string();
        let (file, temp) = if fs::symlink_metadata(path).is_ok_and(|meta| meta.is_dir()) {
            let temp = outgoing_temp().join(&id);
            match bundle::pack(path, &temp) {
                Ok(zip) => (zip, Some(temp)),
                Err(error) => {
                    let _ = fs::remove_dir_all(&temp);
                    cleanup(&staged);
                    return Err(label(error.to_string()));
                }
            }
        } else {
            (path.clone(), None)
        };
        match Source::open(&file) {
            Ok((source, offer)) => staged.push((id, source, offer, temp)),
            Err(error) => {
                if let Some(temp) = temp {
                    let _ = fs::remove_dir_all(temp);
                }
                cleanup(&staged);
                let text = if file != *path && error.to_string().contains("100 MiB") {
                    "That folder is over 100 MB once zipped.".to_string()
                } else {
                    error.to_string()
                };
                return Err(label(text));
            }
        }
    }
    let mut files = state.files.lock().map_err(message)?;
    let mut outgoing = Vec::new();
    for (id, source, offer, temp) in staged {
        files.sources.insert(id.clone(), source);
        let folder = temp.is_some();
        if let Some(temp) = temp {
            files.packed.insert(id.clone(), temp);
        }
        outgoing.push(Outgoing { id, offer, folder });
    }
    Ok(Staged { recipient, files: outgoing, link: None })
}

fn transfer_id(id: &str) -> Result<(), String> {
    uuid::Uuid::parse_str(id).map(drop).map_err(|_| "Invalid transfer.".into())
}

#[tauri::command]
fn config(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let folder = state.folder.lock().map_err(message)?;
    Ok(serde_json::json!({"demo": state.demo, "folder":*folder, "demoPort":state.demo_port,
        "lan": state.lan, "addresses": lan_addresses(), "updates": state.updates,
        "version": env!("CARGO_PKG_VERSION")}))
}

/// This PC's addresses on private networks, for joiners who type the host's address by hand.
fn lan_addresses() -> Vec<String> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter_map(|interface| match interface.ip() {
            std::net::IpAddr::V4(ip) if ip.is_private() && !interface.is_loopback() => Some(ip.to_string()),
            _ => None,
        })
        .collect()
}

/// Asks the local network, by UDP broadcast, which Fling is hosting this code.
/// Returns that host's pairing address, or None when nobody answers in time.
#[tauri::command]
async fn lan_find(
    window: WebviewWindow,
    state: State<'_, AppState>,
    code: String,
) -> Result<Option<String>, String> {
    only_main(&window)?;
    if code.len() != 8 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err("Enter all 8 digits of the session code.".into());
    }
    let port = demo::discovery_port(state.demo_port);
    let socket = tokio::net::UdpSocket::bind(("0.0.0.0", 0)).await.map_err(message)?;
    socket.set_broadcast(true).map_err(message)?;
    let mut targets = vec![std::net::Ipv4Addr::BROADCAST, std::net::Ipv4Addr::LOCALHOST];
    for interface in if_addrs::get_if_addrs().unwrap_or_default() {
        if let if_addrs::IfAddr::V4(v4) = interface.addr {
            if let Some(broadcast) = v4.broadcast {
                targets.push(broadcast);
            }
        }
    }
    let ask = serde_json::json!({"fling":1, "code":code}).to_string();
    let deadline = tokio::time::Instant::now() + std::time::Duration::from_millis(3000);
    let mut buffer = [0u8; 256];
    while tokio::time::Instant::now() < deadline {
        for target in &targets {
            let _ = socket.send_to(ask.as_bytes(), (*target, port)).await;
        }
        let round = tokio::time::Instant::now() + std::time::Duration::from_millis(500);
        while let Ok(Ok((size, from))) = tokio::time::timeout_at(round, socket.recv_from(&mut buffer)).await {
            let Ok(reply) = serde_json::from_slice::<serde_json::Value>(&buffer[..size]) else {
                continue;
            };
            if reply["fling"] == 1 && reply["code"] == code.as_str() {
                if let Some(host_port) = reply["port"].as_u64().filter(|p| *p > 0 && *p <= 65535) {
                    return Ok(Some(format!("ws://{}:{host_port}/pair", from.ip())));
                }
            }
        }
    }
    Ok(None)
}

#[tauri::command]
async fn choose(window: WebviewWindow, recipient: String) -> Result<Option<Staged>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    #[cfg(feature = "qa")]
    if let Some(path) = std::env::var_os("EDGEDROP_QA_SEND_FILE") {
        // Simulate a drag onto the recipient's slot on whichever edge they sit.
        let (side, index, count) = {
            let state = app.state::<AppState>();
            let edge = state.files.lock().map_err(message)?.edge.clone().unwrap_or_default();
            (0..2)
                .find_map(|side| {
                    let people = edge.people(side);
                    people
                        .iter()
                        .position(|person| person.id == recipient)
                        .map(|index| (side, index, people.len()))
                })
                .ok_or("That person is no longer in the session.")?
        };
        let label = edge_label(side);
        let edge = app.get_webview_window(label).ok_or("Missing edge.")?;
        let height = edge.inner_size().map_err(message)?.height as f64;
        let paths: Vec<PathBuf> = std::env::split_paths(&path).collect();
        let (x, y) = (16.0, height * (index as f64 + 0.5) / count as f64);
        edge.show().map_err(message)?;
        drag(&app, label, Drag::Enter { payload: Payload::Files(paths.clone()), x, y });
        tokio::time::sleep(std::time::Duration::from_millis(950)).await;
        drag(&app, label, Drag::Drop { payload: Payload::Files(paths), x, y });
        edge.hide().map_err(message)?;
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Choose files to send")
            .pick_files()
            .map(|paths| stage(&app.state::<AppState>(), Payload::Files(paths), recipient))
            .transpose()
    })
    .await
    .map_err(message)?
}

#[tauri::command]
fn read_file(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<Response, String> {
    only_main(&window)?;
    let mut files = state.files.lock().map_err(message)?;
    files
        .sources
        .get_mut(&id)
        .ok_or("No outgoing file.")?
        .read()
        .map(Response::new)
        .map_err(message)
}

#[tauri::command]
fn release_source(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    only_main(&window)?;
    let mut files = state.files.lock().map_err(message)?;
    files.sources.remove(&id);
    if let Some(temp) = files.packed.remove(&id) {
        drop(files);
        let _ = fs::remove_dir_all(temp);
    }
    Ok(())
}

#[tauri::command]
fn receive_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
    name: String,
    size: u64,
) -> Result<(), String> {
    only_main(&window)?;
    transfer_id(&id)?;
    let mut files = state.files.lock().map_err(message)?;
    if files.incoming.contains_key(&id) {
        return Err("This file is already being received.".into());
    }
    if files.incoming.len() >= MAX_TRANSFERS {
        return Err("Too many files are arriving at once.".into());
    }
    let folder = state.folder.lock().map_err(message)?;
    let record = Incoming::create(&folder, name, size).map_err(message)?;
    drop(folder);
    files.incoming.insert(id, record);
    Ok(())
}

#[tauri::command]
fn write_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    req: Request<'_>,
) -> Result<u64, String> {
    only_main(&window)?;
    let InvokeBody::Raw(data) = req.body() else {
        return Err("Expected file data.".into());
    };
    let id = req
        .headers()
        .get("x-transfer")
        .and_then(|value| value.to_str().ok())
        .ok_or("Missing transfer.")?;
    state
        .files
        .lock()
        .map_err(message)?
        .incoming
        .get_mut(id)
        .ok_or("No incoming file.")?
        .write(data)
        .map_err(message)
}

#[tauri::command]
async fn finish_file(window: WebviewWindow, id: String, digest: String) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let record = state
            .files
            .lock()
            .map_err(message)?
            .incoming
            .remove(&id)
            .ok_or("No incoming file.")?;
        let path = record.finish(&digest).map_err(message)?;
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let folder = path
            .parent()
            .ok_or("Could not locate the saved folder.")?
            .to_path_buf();
        let mut files = state.files.lock().map_err(message)?;
        if name.to_ascii_lowercase().ends_with(".zip") {
            files.received_zips.insert(name.clone());
        }
        files.saved = Some(path);
        drop(files);
        Ok(serde_json::json!({ "name": name, "folder": folder }))
    })
    .await
    .map_err(message)?
}

#[tauri::command]
fn release_incoming(window: WebviewWindow, state: State<'_, AppState>, id: String) -> Result<(), String> {
    only_main(&window)?;
    state.files.lock().map_err(message)?.incoming.remove(&id);
    Ok(())
}

#[tauri::command]
async fn reveal(window: WebviewWindow, latest: bool) -> Result<(), String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let saved = if latest {
            state.files.lock().map_err(message)?.saved.clone()
        } else {
            None
        };
        let folder = saved
            .as_ref()
            .and_then(|file| file.parent())
            .map(PathBuf::from)
            .unwrap_or(state.folder.lock().map_err(message)?.clone());
        if !latest {
            fs::create_dir_all(&folder).map_err(message)?;
        }
        explorer::show(&folder, saved.as_deref()).map_err(message)
    })
    .await
    .map_err(message)?
}

fn library_file(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    let folder = app.state::<AppState>().folder.lock().map_err(message)?.clone();
    library::resolve(&folder, name).map_err(message)
}

#[tauri::command]
async fn library_list(window: WebviewWindow) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let folder = app.state::<AppState>().folder.lock().map_err(message)?.clone();
        let files = library::list(&folder).map_err(message)?;
        Ok(serde_json::json!({ "folder": folder, "files": files }))
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn library_thumbnail(window: WebviewWindow, name: String) -> Result<Option<String>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = library_file(&app, &name)?;
        // Decode one image at a time so a folder of large photos cannot exhaust memory.
        let state = app.state::<AppState>();
        let _turn = state.thumbs.lock().map_err(message)?;
        Ok(library::thumbnail_source(&path).and_then(preview::library))
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn library_read(
    window: WebviewWindow,
    name: String,
    limit: Option<u64>,
) -> Result<Response, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = library_file(&app, &name)?;
        library::read(&path, limit).map(Response::new).map_err(message)
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn library_open(window: WebviewWindow, name: String) -> Result<(), String> {
    only_main(&window)?;
    if !library::launchable(&name) {
        return Err("This file type can run code, so Fling only shows it in its folder.".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = library_file(&app, &name)?;
        explorer::open(&path).map_err(message)
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn library_reveal(window: WebviewWindow, name: String) -> Result<(), String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = library_file(&app, &name)?;
        let folder = path.parent().ok_or("Missing folder.")?.to_path_buf();
        explorer::show(&folder, Some(&path)).map_err(message)
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn source_thumbnail(window: WebviewWindow, id: String) -> Result<Option<String>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let data = app
            .state::<AppState>()
            .files
            .lock()
            .map_err(message)?
            .sources
            .get_mut(&id)
            .and_then(Source::preview_data);
        Ok(data.and_then(preview::thumbnail))
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn choose_folder(window: WebviewWindow) -> Result<Option<PathBuf>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let current = state.folder.lock().map_err(message)?.clone();
        let select = || {
            rfd::FileDialog::new()
                .set_title("Choose where Fling saves files")
                .set_directory(current)
                .pick_folder()
        };
        #[cfg(feature = "qa")]
        let selection = std::env::var_os("EDGEDROP_QA_SAVE_FOLDER")
            .map(PathBuf::from)
            .or_else(select);
        #[cfg(not(feature = "qa"))]
        let selection = select();
        let Some(path) = selection else {
            return Ok(None);
        };
        let probe = format!("edgedrop-{}.tmp", uuid::Uuid::new_v4());
        let saved = Incoming::create(&path, probe, 0)
            .and_then(|file| {
                file.finish("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
            })
            .map_err(|_| {
                "Choose a writable folder on a drive that supports Windows file markers."
            })?;
        fs::remove_file(saved).map_err(message)?;
        if let Some(profile) = state.settings.parent() {
            fs::create_dir_all(profile).map_err(message)?;
        }
        fs::write(&state.settings, serde_json::to_vec(&path).map_err(message)?).map_err(message)?;
        *state.folder.lock().map_err(message)? = path.clone();
        Ok(Some(path))
    })
    .await
    .map_err(message)?
}

/// Fit both edge windows to a screen: the one under `at` when given, else the one Fling is on.
fn position_edges(app: &AppHandle, at: Option<POINT>) -> tauri::Result<()> {
    let Some(main) = app.get_webview_window("main") else {
        return Ok(());
    };
    let under = match at {
        Some(point) => app.monitor_from_point(point.x as f64, point.y as f64)?,
        None => None,
    };
    let Some(monitor) = under.or(main.current_monitor()?).or(main.primary_monitor()?) else {
        return Ok(());
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = (218.0 * scale).round() as u32;
    let height = work.size.height;
    let y = work.position.y;
    let mut zones = [None; 2];
    for (side, zone) in zones.iter_mut().enumerate() {
        let right = side == 1;
        let x = if right {
            work.position.x + (work.size.width - width) as i32
        } else {
            work.position.x
        };
        if let Some(edge) = app.get_webview_window(edge_label(side)) {
            edge.set_size(PhysicalSize::new(width, height))?;
            edge.set_position(PhysicalPosition::new(x, y))?;
        }
        *zone = Some(Zone {
            right,
            edge: if right { x + width as i32 } else { x },
            width: width as i32,
            approach: ((work.size.width as f64) * 0.32).max(width as f64 * 2.2) as i32,
            pad: (85.0 * scale).round() as i32,
            top: y,
            bottom: y + height as i32,
            scale,
        });
    }
    app.state::<AppState>().files.lock().unwrap().zones = zones;
    Ok(())
}

fn hide_edge(app: &AppHandle, side: usize) {
    if let Some(edge) = app.get_webview_window(edge_label(side)) {
        let _ = edge.emit("native-drag", false);
        let _ = edge.emit("edge-preview", false);
        let _ = edge.hide();
    }
}

fn monitor_edge(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use std::time::{Duration, Instant};
        let mut shown = [false; 2];
        let mut sent = [(-1.0_f64, -1000.0_f64); 2];
        let mut last_active = [Instant::now() - Duration::from_secs(1); 2];
        let mut was_held = false;
        let mut press = POINT { x: 0, y: 0 };
        let mut press_at = Instant::now();
        let mut press_shell = false;
        loop {
            let (edge, mut zones, armed, preview) = {
                let state = app.state::<AppState>();
                let mut files = state.files.lock().unwrap();
                if files.preview_until.is_some_and(|until| until <= Instant::now()) {
                    files.preview_until = None;
                }
                (
                    files.edge.clone().filter(|edge| !edge.busy && !edge.empty()),
                    files.zones,
                    files.drag_armed,
                    files.preview_until.is_some(),
                )
            };
            if preview {
                for side in 0..2 {
                    if !shown[side] {
                        shown[side] = true;
                        if let Some(window) = app.get_webview_window(edge_label(side)) {
                            let _ = window.show();
                            let _ = window.emit("edge-preview", true);
                        }
                    }
                }
            } else if let Some(edge) = edge {
                let mut cursor = POINT { x: 0, y: 0 };
                // Sample the drag button and position. An OLE drag counts even when the button
                // state is invisible to polling (touch pads, pens, swapped buttons).
                let ole = ole_drag_active();
                let ghosts = app.state::<AppState>().preferences.lock().unwrap().edge_preview;
                let held = ole || primary_held();
                let located = unsafe { GetCursorPos(&mut cursor) != 0 };
                if held && !was_held {
                    press = cursor;
                    press_at = Instant::now();
                    press_shell = located && shell_view_at(cursor);
                    // Follow the drag to whichever screen it starts on.
                    let on_zones = matches!(zones, [Some(left), Some(right)]
                        if cursor.x >= left.edge && cursor.x < right.edge
                            && cursor.y >= left.top && cursor.y < left.bottom);
                    if located && !on_zones && position_edges(&app, Some(cursor)).is_ok() {
                        zones = app.state::<AppState>().files.lock().unwrap().zones;
                    }
                }
                if !held && was_held && armed {
                    app.state::<AppState>().files.lock().unwrap().drag_armed = false;
                }
                was_held = held;
                // A press in Explorer or on the desktop that starts moving is a file drag: show both edges now.
                let moved = (cursor.x - press.x).pow(2) + (cursor.y - press.y).pow(2);
                let file_drag = held && (armed || (press_shell && moved > 100) || (ole && moved > 400));
                for side in 0..2 {
                    let Some(zone) = zones[side].filter(|_| !edge.people(side).is_empty()) else {
                        if shown[side] {
                            shown[side] = false;
                            hide_edge(&app, side);
                        }
                        continue;
                    };
                    let in_rows = located && cursor.y >= zone.top && cursor.y < zone.bottom;
                    let distance = zone.distance(cursor.x);
                    let on_screen = in_rows && distance >= 0;
                    // The strip at the very edge always shows the target.
                    let inside = held && on_screen && distance < zone.pad;
                    // A long drag toward the edge from further away also counts.
                    // Presses that start near the edge (scroll bars, window borders) do not.
                    let approaching = held
                        && ghosts
                        && on_screen
                        && distance < zone.approach
                        && zone.distance(press.x) > zone.approach
                        && press_at.elapsed() > Duration::from_millis(180);
                    let active = inside || approaching || (file_drag && ghosts);
                    if active {
                        last_active[side] = Instant::now();
                    }
                    let visible = active
                        || (shown[side]
                            && !held
                            && last_active[side].elapsed() < Duration::from_millis(130));
                    if visible != shown[side] {
                        shown[side] = visible;
                        if visible {
                            if let Some(window) = app.get_webview_window(edge_label(side)) {
                                let _ = window.show();
                            }
                        } else {
                            hide_edge(&app, side);
                            sent[side] = (-1.0, -1000.0);
                        }
                    }
                    if shown[side] && held && located {
                        let progress = if !on_screen {
                            0.0
                        } else if distance <= zone.width {
                            1.0
                        } else if distance < zone.approach {
                            1.0 - (distance - zone.width) as f64
                                / (zone.approach - zone.width) as f64
                        } else {
                            0.0
                        };
                        let y = (cursor.y - zone.top) as f64 / zone.scale;
                        if (progress - sent[side].0).abs() > 0.01 || (y - sent[side].1).abs() > 2.0
                        {
                            sent[side] = (progress, y);
                            if let Some(window) = app.get_webview_window(edge_label(side)) {
                                let _ = window.emit(
                                    "edge-approach",
                                    serde_json::json!({ "progress": progress, "y": y }),
                                );
                            }
                        }
                    }
                }
            } else {
                for side in 0..2 {
                    if shown[side] {
                        shown[side] = false;
                        hide_edge(&app, side);
                    }
                }
            }
            let state = app.state::<AppState>();
            if preview || shown.iter().any(|&shown| shown) || {
                let files = state.files.lock().unwrap();
                files.edge.as_ref().is_some_and(|edge| !edge.busy && !edge.empty())
            } {
                tokio::select! {
                    _ = tokio::time::sleep(Duration::from_millis(24)) => {},
                    _ = state.edge_changed.notified() => {},
                }
            } else {
                state.edge_changed.notified().await;
            }
        }
    });
}

#[tauri::command]
fn set_edge(
    window: WebviewWindow,
    state: State<'_, AppState>,
    value: Option<Edge>,
) -> Result<(), String> {
    only_main(&window)?;
    if value.as_ref().is_some_and(|edge| {
        edge.left.len() + edge.right.len() > 6
            || edge.left.iter().chain(&edge.right).any(|person| {
                person.name.encode_utf16().count() > 32
                    || person.id.is_empty()
                    || person.id.len() > 64
            })
    }) {
        return Err("Invalid screen edge.".into());
    }
    let app = window.app_handle();
    let mut files = state.files.lock().map_err(message)?;
    if files.edge == value {
        return Ok(());
    }
    let first = files.zones.iter().all(Option::is_none);
    files.edge = value.clone();
    files.generation += 1;
    drop(files);
    if first {
        position_edges(app, None).map_err(message)?;
    }
    let edge = value.unwrap_or_default();
    for (side, name) in SIDES.iter().enumerate() {
        if let Some(window) = app.get_webview_window(edge_label(side)) {
            window
                .emit(
                    "edge-update",
                    serde_json::json!({ "side": name, "people": edge.people(side), "busy": edge.busy }),
                )
                .map_err(message)?;
        }
    }
    state.edge_changed.notify_one();
    Ok(())
}

fn flash_edge(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    window
        .request_user_attention(Some(tauri::UserAttentionType::Informational))
        .map_err(message)?;
    Ok(())
}

#[tauri::command]
fn notify_offer(window: WebviewWindow, notice: Notice) -> Result<(), String> {
    only_main(&window)?;
    if notice.sender.encode_utf16().count() > 32
        || notice.name.encode_utf16().count() > 160
        || uuid::Uuid::parse_str(&notice.id).is_err()
        || notice.name.is_empty() && !notice.link
        || notice.size > MAX_BATCH as u64 * 100 * 1024 * 1024
        || notice.count as usize > MAX_BATCH
        || (notice.link && notice.url.as_deref().and_then(droptarget::web_address).is_none())
        || (!notice.link && notice.url.is_some())
        || (notice.text && (notice.link || notice.size != 0 || notice.count != 0))
        || notice
            .thumbnail
            .as_ref()
            .is_some_and(|url| url.len() > 22_000 || !url.starts_with("data:image/jpeg;base64,"))
    {
        return Err("Invalid notification.".into());
    }
    flash_edge(window.clone())?;
    let app = window.app_handle().clone();
    let Some(toast) = app.get_webview_window("notice") else {
        return Ok(());
    };
    let Some(monitor) = window
        .current_monitor()
        .map_err(message)?
        .or(window.primary_monitor().map_err(message)?)
    else {
        return Ok(());
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let inset = (18.0 * scale) as i32;
    let width = (392.0 * scale) as u32;
    let height = (184.0 * scale) as u32;
    toast
        .set_size(PhysicalSize::new(width, height))
        .map_err(message)?;
    toast
        .set_position(PhysicalPosition::new(
            work.position.x + work.size.width as i32 - width as i32 - inset,
            work.position.y + work.size.height as i32 - height as i32 - inset,
        ))
        .map_err(message)?;
    toast.emit("incoming-notice", notice).map_err(message)?;
    toast.show().map_err(message)?;
    let generation = app
        .state::<AppState>()
        .notice_generation
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(22)).await;
        if app
            .state::<AppState>()
            .notice_generation
            .load(Ordering::Relaxed)
            == generation
        {
            let _ = toast.hide();
        }
    });
    Ok(())
}

#[tauri::command]
fn notice_decision(window: WebviewWindow, id: String, accept: bool) -> Result<(), String> {
    if window.label() != "notice" || uuid::Uuid::parse_str(&id).is_err() {
        return Err("Invalid offer.".into());
    }
    let main = window
        .app_handle()
        .get_webview_window("main")
        .ok_or("Fling is closed.")?;
    main.emit(
        "offer-decision",
        serde_json::json!({ "id": id, "accept": accept }),
    )
    .map_err(message)
}

#[tauri::command]
fn notice_result(window: WebviewWindow, id: String, error: Option<String>) -> Result<(), String> {
    only_main(&window)?;
    if let Some(toast) = window.app_handle().get_webview_window("notice") {
        toast
            .emit(
                "offer-decision-result",
                serde_json::json!({ "id": id, "error": error }),
            )
            .map_err(message)?;
    }
    Ok(())
}

#[tauri::command]
fn quit_app(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    window.app_handle().exit(0);
    Ok(())
}

#[tauri::command]
fn dismiss_notice(window: WebviewWindow) -> Result<(), String> {
    match window.label() {
        "notice" => window.hide().map_err(message),
        "main" => window
            .app_handle()
            .get_webview_window("notice")
            .map(|notice| notice.hide().map_err(message))
            .unwrap_or(Ok(())),
        _ => Err("Request denied.".into()),
    }
}

#[tauri::command]
fn show_home(window: WebviewWindow) -> Result<(), String> {
    if !matches!(window.label(), "edge-left" | "edge-right" | "notice") {
        return Err("Request denied.".into());
    }
    if window.label() == "notice" {
        let _ = window.hide();
    }
    show_main(window.app_handle());
    Ok(())
}

#[tauri::command]
fn launch_demo(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    let index = window
        .app_handle()
        .state::<AppState>()
        .demo_count
        .fetch_add(1, Ordering::Relaxed)
        + 1;
    Command::new(std::env::current_exe().map_err(message)?)
        .arg(format!("--demo-peer={index}"))
        .spawn()
        .map(drop)
        .map_err(message)
}

fn report(app: &AppHandle, result: Result<Staged, String>) {
    if let Some(main) = app.get_webview_window("main") {
        match result {
            Ok(offer) => {
                let _ = main.emit("native-offer", offer);
            }
            Err(error) => {
                let _ = main.emit("native-error", error);
                let _ = main.request_user_attention(Some(tauri::UserAttentionType::Informational));
            }
        }
    }
}

/// What a drag carries, in a few words for the edge card.
fn describe(payload: &Payload) -> (String, &'static str) {
    match payload {
        Payload::Files(paths) if paths.len() == 1 => (
            paths[0].file_name().unwrap_or_default().to_string_lossy().into_owned(),
            "file",
        ),
        Payload::Files(paths) => (format!("{} files", paths.len()), "files"),
        Payload::Link { url, title } => (
            if title.is_empty() { url.clone() } else { title.clone() },
            "link",
        ),
    }
}

/// Handles a drag over one of Fling's windows. Returns whether it can be dropped there.
fn drag(app: &AppHandle, window: &str, event: Drag) -> bool {
    let state = app.state::<AppState>();
    let side = edge_side(window);
    if side.is_none() && window != "main" {
        return false;
    }
    let Some(webview) = app.get_webview_window(window) else {
        return false;
    };
    let can_send = state
        .files
        .lock()
        .unwrap()
        .edge
        .as_ref()
        .is_some_and(|e| !e.busy && !e.empty())
        || (side.is_none() && state.phone.connected());
    let scale = webview.scale_factor().unwrap_or(1.0);
    let position_event = if side.is_some() { "edge-drag-position" } else { "main-drag-over" };
    match event {
        Drag::Enter { payload, x, y } => {
            if !can_send {
                return false;
            }
            let mut files = state.files.lock().unwrap();
            files.drag_generation = Some(files.generation);
            // A real drag passed over Fling: show the ghost targets at once.
            files.drag_armed = true;
            drop(files);
            state.edge_changed.notify_one();
            let _ = webview.emit("native-drag", true);
            let (name, kind) = describe(&payload);
            let _ = webview.emit(
                position_event,
                serde_json::json!({"x": x / scale, "y": y / scale, "name": name, "kind": kind}),
            );
            true
        }
        Drag::Over { x, y } => {
            if can_send {
                let _ = webview.emit(position_event, serde_json::json!({"x": x / scale, "y": y / scale}));
            }
            can_send
        }
        Drag::Leave => {
            let _ = webview.emit("native-drag", false);
            true
        }
        Drag::Drop { payload, x, y } => {
            let _ = webview.emit("native-drag", false);
            if !can_send {
                return false;
            }
            let mut files = state.files.lock().unwrap();
            let Some(generation) = files.drag_generation.take() else {
                return false;
            };
            if generation != files.generation {
                drop(files);
                report(app, Err("Your group changed during the drag. Drop it again.".into()));
                return true;
            }
            let Some(side) = side else {
                // The page knows which card is under the pointer; it answers with drop_to.
                files.pending = Some(payload);
                drop(files);
                let _ = webview.emit("main-drop", serde_json::json!({"x": x / scale, "y": y / scale}));
                return true;
            };
            let people = files.edge.clone().unwrap_or_default().people(side).to_vec();
            drop(files);
            let height = webview.inner_size().map(|size| size.height as f64).unwrap_or(0.0);
            if let Some(person) = people.get(slot(people.len(), y, height)) {
                let (app, id) = (app.clone(), person.id.clone());
                tauri::async_runtime::spawn_blocking(move || {
                    report(&app, stage(&app.state::<AppState>(), payload, id));
                });
            }
            true
        }
    }
}

/// Gives a window Fling's drop target, which takes files and links. Must run on the UI thread.
fn attach_drop(app: &AppHandle, label: &'static str) -> usize {
    let Some(window) = app.get_webview_window(label) else {
        return 0;
    };
    let Ok(hwnd) = window.hwnd() else {
        return 0;
    };
    let handle = app.clone();
    droptarget::attach(hwnd.0 as isize, Rc::new(move |event| drag(&handle, label, event)))
}

fn show_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.unminimize();
        let _ = main.set_focus();
    }
}

#[tauri::command]
fn set_settings(window: WebviewWindow, state: State<'_, AppState>, value: Preferences) -> Result<(), String> {
    only_main(&window)?;
    *state.preferences.lock().map_err(message)? = value;
    if let Some(tray) = window.app_handle().tray_by_id("fling") {
        tray.set_visible(value.tray).map_err(message)?;
    }
    if !value.tray {
        show_main_if_hidden(window.app_handle());
    }
    Ok(())
}

fn show_main_if_hidden(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        if !main.is_visible().unwrap_or(true) {
            show_main(app);
        }
    }
}

/// The icon beside the clock, shown when Fling is set to live in the system tray.
fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };
    let open = MenuItem::with_id(app, "open", "Open Fling", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Fling", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let tray = TrayIconBuilder::with_id("fling")
        .icon(window_icon())
        .tooltip("Fling")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                show_main(tray.app_handle());
            }
        })
        .build(app)?;
    tray.set_visible(false)
}

#[tauri::command]
fn open_link(window: WebviewWindow, url: String) -> Result<(), String> {
    if !matches!(window.label(), "main" | "notice") {
        return Err("Request denied.".into());
    }
    let url = droptarget::web_address(&url).ok_or("Fling only opens web links.")?;
    explorer::open_url(&url).map_err(message)
}

/// Looks for a newer release on GitHub.
#[tauri::command]
async fn update_check(
    window: WebviewWindow,
    state: State<'_, AppState>,
) -> Result<Option<updater::Release>, String> {
    only_main(&window)?;
    if !state.updates {
        return Ok(None);
    }
    let release = updater::check().await?;
    *state.update.lock().map_err(message)? = release.clone();
    Ok(release)
}

/// Installs the release found by the last check, then starts the new copy and quits.
#[tauri::command]
async fn update_install(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    only_main(&window)?;
    let release = state.update.lock().map_err(message)?.clone().ok_or("There's no update to install.")?;
    let exe = updater::install(&release).await?;
    std::process::Command::new(&exe)
        .arg("--after-update")
        .spawn()
        .map_err(|error| format!("The update is installed. Start Fling again to use it ({error})."))?;
    window.app_handle().exit(0);
    Ok(())
}

#[tauri::command]
fn update_page(window: WebviewWindow) -> Result<(), String> {
    only_main(&window)?;
    explorer::open_url(updater::PAGE).map_err(message)
}

/// Shows both screen edges for a few seconds, so people can check where they appear.
#[tauri::command]
fn preview_edges(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    only_main(&window)?;
    position_edges(window.app_handle(), None).map_err(message)?;
    state.files.lock().map_err(message)?.preview_until =
        Some(std::time::Instant::now() + std::time::Duration::from_millis(2600));
    state.edge_changed.notify_one();
    Ok(())
}

#[tauri::command]
async fn drop_to(window: WebviewWindow, recipient: Option<String>) -> Result<Option<Staged>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let path = state.files.lock().map_err(message)?.pending.take();
        match (path, recipient) {
            (Some(payload), Some(recipient)) => stage(&state, payload, recipient).map(Some),
            _ => Ok(None),
        }
    })
    .await
    .map_err(message)?
}

/// What is on the clipboard: text, and a preview of any image (kept natively for sending).
#[tauri::command]
async fn read_clipboard(window: WebviewWindow) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let copied = clipboard::read();
        let preview = copied.image.clone().and_then(preview::thumbnail);
        let size = copied.image.as_ref().map(Vec::len);
        *app.state::<AppState>().clipboard_image.lock().map_err(message)? = copied.image;
        Ok(serde_json::json!({ "text": copied.text, "image": preview, "imageSize": size }))
    })
    .await
    .map_err(message)?
}

/// Sends the clipboard image read last as a PNG file.
#[tauri::command]
async fn send_clipboard_image(window: WebviewWindow, recipient: String, name: String) -> Result<Staged, String> {
    only_main(&window)?;
    if !storage::valid_name(&name) || !name.to_ascii_lowercase().ends_with(".png") {
        return Err("Invalid image name.".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let image = state.clipboard_image.lock().map_err(message)?.take().ok_or("Copy an image first.")?;
        let temp = outgoing_temp().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&temp).map_err(message)?;
        let path = temp.join(&name);
        if let Err(error) = fs::write(&path, image) {
            let _ = fs::remove_dir_all(&temp);
            return Err(message(error));
        }
        match stage(&state, Payload::Files(vec![path]), recipient) {
            Ok(staged) => {
                if let Some(file) = staged.files.first() {
                    state.files.lock().map_err(message)?.packed.insert(file.id.clone(), temp);
                }
                Ok(staged)
            }
            Err(error) => {
                let _ = fs::remove_dir_all(&temp);
                Err(error)
            }
        }
    })
    .await
    .map_err(message)?
}

fn phone_events(app: &AppHandle) -> impl Fn(phone::Event) + Send + Sync + 'static {
    let app = app.clone();
    move |event| {
        let payload = match event {
            phone::Event::State => serde_json::json!({ "kind": "state" }),
            phone::Event::File { name, folder } => {
                if let Ok(mut files) = app.state::<AppState>().files.lock() {
                    if name.to_ascii_lowercase().ends_with(".zip") {
                        files.received_zips.insert(name.clone());
                    }
                    files.saved = Some(folder.join(&name));
                }
                serde_json::json!({ "kind": "file", "name": name, "folder": folder })
            }
            phone::Event::Text(text) => serde_json::json!({ "kind": "text", "text": text }),
        };
        let _ = app.emit_to("main", "phone-event", payload);
    }
}

fn qr_image(url: &str) -> Option<String> {
    use base64::Engine;
    let code = qrcode::QrCode::with_error_correction_level(url, qrcode::EcLevel::M).ok()?;
    let svg = code
        .render::<qrcode::render::svg::Color>()
        .min_dimensions(232, 232)
        .quiet_zone(true)
        .dark_color(qrcode::render::svg::Color("#1d1611"))
        .light_color(qrcode::render::svg::Color("#ffffff"))
        .build();
    Some(format!("data:image/svg+xml;base64,{}", base64::engine::general_purpose::STANDARD.encode(svg)))
}

fn phone_addresses() -> Vec<String> {
    if phone::local_only() { vec!["127.0.0.1".into()] } else { lan_addresses() }
}

fn phone_status_value(state: &AppState) -> serde_json::Value {
    let mut status = state.phone.status(&phone_addresses());
    if let Some(qr) = status["urls"][0].as_str().and_then(qr_image) {
        status["qr"] = qr.into();
    }
    status
}

/// The QR code for one of this PC's phone addresses (never any other text).
#[tauri::command]
fn phone_qr(window: WebviewWindow, state: State<'_, AppState>, url: String) -> Result<String, String> {
    only_main(&window)?;
    let known = state.phone.status(&phone_addresses())["urls"].as_array().is_some_and(|urls| urls.iter().any(|u| u == &url));
    if !known {
        return Err("That address is no longer this PC's.".into());
    }
    qr_image(&url).ok_or("Could not make the code.".into())
}

/// Starts the page for phones, if needed, and returns its address and QR code.
#[tauri::command]
fn phone_open(window: WebviewWindow, state: State<'_, AppState>, name: String) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    if state.demo {
        return Err("Connect your phone from the main Fling window.".into());
    }
    state.phone.set_pc_name(&name);
    state.phone.start(phone_events(window.app_handle()))?;
    if phone_addresses().is_empty() {
        return Err("This PC isn't on a Wi-Fi or wired network.".into());
    }
    Ok(phone_status_value(&state))
}

#[tauri::command]
fn phone_status(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    Ok(state.phone.status(&phone_addresses()))
}

/// Stops the page for phones; the phone keeps its key and reconnects when it starts again.
#[tauri::command]
fn phone_stop(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    state.phone.stop();
    Ok(state.phone.status(&phone_addresses()))
}

/// A new QR code: the old one, and any phone using it, stop working.
#[tauri::command]
fn phone_forget(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    state.phone.forget();
    Ok(phone_status_value(&state))
}

/// Queues files and folders (zipped) for the phone. Returns the names queued.
fn phone_queue(state: &AppState, payload: Payload) -> Result<Vec<String>, String> {
    let paths = match payload {
        Payload::Link { url, .. } => {
            state.phone.send_text(&url)?;
            return Ok(vec![url]);
        }
        Payload::Files(paths) => paths,
    };
    if paths.len() > MAX_BATCH {
        return Err(format!("Send up to {MAX_BATCH} files at a time."));
    }
    let mut names = Vec::new();
    for path in paths {
        if fs::symlink_metadata(&path).is_ok_and(|meta| meta.is_dir()) {
            let temp = outgoing_temp().join(uuid::Uuid::new_v4().to_string());
            match bundle::pack(&path, &temp).map_err(message).and_then(|zip| state.phone.send_file(&zip, Some(temp.clone()))) {
                Ok(name) => names.push(name),
                Err(error) => {
                    let _ = fs::remove_dir_all(&temp);
                    return Err(error);
                }
            }
        } else {
            names.push(state.phone.send_file(&path, None)?);
        }
    }
    Ok(names)
}

#[tauri::command]
async fn phone_choose(window: WebviewWindow) -> Result<Vec<String>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        match rfd::FileDialog::new().set_title("Choose files for your phone").pick_files() {
            Some(paths) => phone_queue(&app.state::<AppState>(), Payload::Files(paths)),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(message)?
}

/// Sends what was just dropped on the phone card.
#[tauri::command]
async fn phone_drop(window: WebviewWindow) -> Result<Vec<String>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let payload = state.files.lock().map_err(message)?.pending.take();
        match payload {
            Some(payload) => phone_queue(&state, payload),
            None => Ok(Vec::new()),
        }
    })
    .await
    .map_err(message)?
}

#[tauri::command]
fn phone_text(window: WebviewWindow, state: State<'_, AppState>, text: String) -> Result<(), String> {
    only_main(&window)?;
    state.phone.send_text(&text)
}

/// Sends the clipboard image read last to the phone as a PNG.
#[tauri::command]
async fn phone_clipboard_image(window: WebviewWindow, name: String) -> Result<(), String> {
    only_main(&window)?;
    if !storage::valid_name(&name) || !name.to_ascii_lowercase().ends_with(".png") {
        return Err("Invalid image name.".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let image = state.clipboard_image.lock().map_err(message)?.take().ok_or("Copy an image first.")?;
        let temp = outgoing_temp().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(&temp).map_err(message)?;
        let path = temp.join(&name);
        let result = fs::write(&path, image).map_err(message).and_then(|()| state.phone.send_file(&path, Some(temp.clone())));
        if result.is_err() {
            let _ = fs::remove_dir_all(&temp);
        }
        result.map(drop)
    })
    .await
    .map_err(message)?
}

/// Unpacks a received folder zip in the save folder. Returns the new folder's name.
#[tauri::command]
async fn unpack_folder(window: WebviewWindow, name: String) -> Result<String, String> {
    only_main(&window)?;
    let state = window.state::<AppState>();
    // Only an archive that just arrived, never any zip already in the save folder.
    if !state.files.lock().map_err(message)?.received_zips.remove(&name) {
        return Err("Not a received folder.".into());
    }
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let path = library_file(&app, &name)?;
        bundle::unpack(&path).map_err(message)
    })
    .await
    .map_err(message)?
}

#[tauri::command]
async fn library_open_folder(window: WebviewWindow, name: String) -> Result<(), String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let folder = app.state::<AppState>().folder.lock().map_err(message)?.clone();
        let path = library::resolve_folder(&folder, &name).map_err(message)?;
        explorer::show(&path, None).map_err(message)
    })
    .await
    .map_err(message)?
}

/// The taskbar and title bar icon, decoded from the same artwork as the in-app logo.
fn window_icon() -> tauri::image::Image<'static> {
    let art = image::load_from_memory(include_bytes!("../../app/assets/logo-512.png"))
        .map(|image| image.resize(256, 256, image::imageops::FilterType::Lanczos3).into_rgba8())
        .unwrap_or_else(|_| image::RgbaImage::new(1, 1));
    let (width, height) = art.dimensions();
    tauri::image::Image::new_owned(art.into_raw(), width, height)
}

fn main() {
    let index = std::env::args()
        .find_map(|arg| {
            if arg == "--demo-peer" {
                Some(1)
            } else {
                arg.strip_prefix("--demo-peer=")
                    .and_then(|raw| raw.parse::<u32>().ok())
            }
        })
        .unwrap_or(0);
    let demo_peer = index > 0;
    if std::env::args().any(|arg| arg == "--after-update") {
        // Let the copy that installed the update quit and free its ports.
        std::thread::sleep(std::time::Duration::from_millis(1500));
    }
    // Automated runs and development builds never update themselves.
    let updates = !demo_peer
        && !cfg!(debug_assertions)
        && std::env::var_os("EDGEDROP_DATA_DIR").is_none()
        && std::env::var("EDGEDROP_UPDATES").map_or(true, |value| value != "0");
    let demo_port = std::env::var("EDGEDROP_DEMO_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .filter(|port| *port > 0)
        .unwrap_or(8788);
    // The demo partners and the automated tests stay on this PC.
    let lan = !demo_peer && std::env::var("EDGEDROP_LAN").map_or(true, |value| value != "0");
    tauri::Builder::default()
        .setup(move |app| {
            let base = std::env::var_os("EDGEDROP_DATA_DIR").map(PathBuf::from);
            let directory = base
                .as_ref()
                .map(|path| path.join("profiles"))
                .unwrap_or(app.path().app_local_data_dir()?)
                .join(match index {
                    0 => "desktop".into(),
                    1 => "demo".into(),
                    _ => format!("demo-{index}"),
                });
            let default_folder = base
                .as_ref()
                .map(|path| path.join("received"))
                .unwrap_or(app.path().download_dir()?)
                .join(match index {
                    0 => "Fling".into(),
                    1 => "Fling Demo".into(),
                    _ => format!("Fling Demo {index}"),
                });
            let settings = directory.join("edgedrop-save-folder.json");
            let folder = fs::read(&settings)
                .ok()
                .and_then(|data| serde_json::from_slice::<PathBuf>(&data).ok())
                .filter(|path| path.is_absolute())
                .unwrap_or(default_folder);
            app.manage(AppState {
                clipboard_image: Mutex::new(None),
                update: Mutex::new(None),
                updates,
                demo: demo_peer,
                preferences: Mutex::new(Preferences::default()),
                folder: Mutex::new(folder),
                settings,
                files: Mutex::new(Files::default()),
                edge_changed: tokio::sync::Notify::new(),
                notice_generation: AtomicU64::new(0),
                demo_count: AtomicU64::new(0),
                demo_port,
                lan,
                thumbs: Mutex::new(()),
                phone: {
                    let _ = fs::create_dir_all(&directory);
                    let handle = app.handle().clone();
                    Arc::new(phone::Phone::new(directory.join("phone.key"), move || {
                        handle.state::<AppState>().folder.lock().map(|f| f.clone()).unwrap_or_default()
                    }))
                },
            });
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .icon(window_icon())?
                .title(if demo_peer {
                    "Fling · Demo partner"
                } else {
                    "Fling"
                })
                .data_directory(directory.clone())
                .additional_browser_args(BROWSER_ARGS)
                .on_navigation(local_page)
                .disable_drag_drop_handler()
                .inner_size(940.0, 720.0)
                .min_inner_size(780.0, 560.0)
                .build()?;
            for side in 0..2 {
                WebviewWindowBuilder::new(app, edge_label(side), WebviewUrl::App("edge.html".into()))
                    .title(if side == 0 {
                        "Fling left edge"
                    } else {
                        "Fling right edge"
                    })
                    .data_directory(directory.clone())
                    .additional_browser_args(BROWSER_ARGS)
                    .on_navigation(local_page)
                    .disable_drag_drop_handler()
                    .decorations(false)
                    .transparent(true)
                    .shadow(false)
                    .always_on_top(true)
                    .focusable(false)
                    .skip_taskbar(true)
                    .resizable(false)
                    .visible(false)
                    .inner_size(218.0, 166.0)
                    .build()?;
            }
            WebviewWindowBuilder::new(app, "notice", WebviewUrl::App("notice.html".into()))
                .title("Fling incoming file")
                .data_directory(directory)
                .additional_browser_args(BROWSER_ARGS)
                .on_navigation(local_page)
                .decorations(false)
                .transparent(true)
                .shadow(false)
                .always_on_top(true)
                .focusable(false)
                .skip_taskbar(true)
                .resizable(false)
                .visible(false)
                .inner_size(332.0, 136.0)
                .build()?;
            if !demo_peer {
                let _ = demo::start(demo_port, lan);
            }
            // Folder zips left behind by a crash. Other Fling windows (demo partners) may be
            // sending right now, so only clear ones older than a day.
            for entry in fs::read_dir(outgoing_temp()).into_iter().flatten().flatten() {
                let old = entry.metadata().and_then(|m| m.modified()).ok()
                    .and_then(|time| time.elapsed().ok())
                    .is_some_and(|age| age.as_secs() > 86_400);
                if old {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
            if updates {
                updater::clean_up();
            }
            monitor_edge(app.handle().clone());
            let _ = build_tray(app.handle());
            // WebView2 may finish its own windows a moment after the builder returns, so
            // attach the drop targets again shortly after.
            const DROP_WINDOWS: [&str; 3] = ["main", "edge-left", "edge-right"];
            for label in DROP_WINDOWS {
                attach_drop(app.handle(), label);
            }
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                for delay in [400, 1600] {
                    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        for label in DROP_WINDOWS {
                            attach_drop(&app, label);
                        }
                    });
                }
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
                    if window.label() == "main" =>
                {
                    let _ = position_edges(app, None);
                }
                WindowEvent::CloseRequested { api, .. } if window.label() == "main" && in_tray(app) => {
                    api.prevent_close();
                    let _ = window.hide();
                }
                WindowEvent::Resized(_)
                    if window.label() == "main"
                        && in_tray(app)
                        && window.is_minimized().unwrap_or(false) =>
                {
                    let _ = window.hide();
                }
                WindowEvent::Destroyed if window.label() == "main" => app.exit(0),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            phone_open,
            phone_status,
            phone_forget,
            phone_stop,
            phone_qr,
            phone_choose,
            phone_drop,
            phone_text,
            phone_clipboard_image,
            config,
            choose,
            read_file,
            release_source,
            receive_file,
            write_file,
            finish_file,
            source_thumbnail,
            release_incoming,
            reveal,
            choose_folder,
            notify_offer,
            dismiss_notice,
            notice_decision,
            notice_result,
            quit_app,
            set_edge,
            drop_to,
            show_home,
            launch_demo,
            library_list,
            library_thumbnail,
            library_read,
            library_open,
            library_reveal,
            lan_find,
            open_link,
            preview_edges,
            set_settings,
            unpack_folder,
            library_open_folder,
            read_clipboard,
            send_clipboard_image,
            update_check,
            update_install,
            update_page
        ])
        .run(tauri::generate_context!())
        .expect("Could not start Fling");
}

fn in_tray(app: &AppHandle) -> bool {
    app.try_state::<AppState>()
        .is_some_and(|state| state.preferences.lock().is_ok_and(|p| p.tray))
}

fn local_page(url: &tauri::Url) -> bool {
    matches!(
        (url.scheme(), url.host_str()),
        ("tauri", Some("localhost")) | ("http" | "https", Some("tauri.localhost"))
    )
}

#[cfg(test)]
mod tests {
    use super::slot;

    #[test]
    fn drops_split_the_edge_into_equal_slots() {
        assert_eq!(slot(1, 900.0, 1000.0), 0);
        assert_eq!(slot(2, 499.0, 1000.0), 0);
        assert_eq!(slot(2, 500.0, 1000.0), 1);
        assert_eq!(slot(3, 1000.0, 1000.0), 2);
        assert_eq!(slot(3, -4.0, 1000.0), 0);
    }
}
