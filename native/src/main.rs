#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod demo;
mod explorer;
mod library;
mod preview;
mod storage;

use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::PathBuf,
    process::Command,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use storage::{Incoming, Offer, Source};
use tauri::{
    ipc::{InvokeBody, Request, Response},
    AppHandle, DragDropEvent, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use windows_sys::Win32::{
    Foundation::POINT,
    UI::{
        Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
        WindowsAndMessaging::{GetClassNameW, GetCursorPos, GetParent, WindowFromPoint},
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

/// True when a press landed in an Explorer or desktop file view, where a drag carries files.
fn shell_view_at(point: POINT) -> bool {
    unsafe {
        let mut hwnd = WindowFromPoint(point);
        for _ in 0..10 {
            if hwnd.is_null() {
                return false;
            }
            let mut name = [0u16; 64];
            let len = GetClassNameW(hwnd, name.as_mut_ptr(), name.len() as i32).max(0) as usize;
            if String::from_utf16_lossy(&name[..len]) == "SHELLDLL_DefView" {
                return true;
            }
            hwnd = GetParent(hwnd);
        }
    }
    false
}

#[derive(Clone, Serialize)]
struct Staged {
    #[serde(flatten)]
    offer: Offer,
    recipient: String,
}

#[derive(Clone, Deserialize, Serialize)]
struct Notice {
    id: String,
    sender: String,
    name: String,
    size: u64,
    thumbnail: Option<String>,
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
    source: Option<Source>,
    incoming: Option<Incoming>,
    saved: Option<PathBuf>,
    edge: Option<Edge>,
    /// Bumped on every group change, so a drop can tell the targets moved mid-drag.
    generation: u64,
    zones: [Option<Zone>; 2],
    drag_armed: bool,
    drag_generation: Option<u64>,
    /// A file dropped on the main window, waiting for the page to say whose card it landed on.
    pending: Option<PathBuf>,
}

struct AppState {
    demo: bool,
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

fn stage(state: &AppState, path: PathBuf, recipient: String) -> Result<Staged, String> {
    let mut files = state.files.lock().map_err(message)?;
    if files.source.is_some() {
        return Err("Finish the current outgoing file first.".into());
    }
    if !files.edge.as_ref().is_some_and(|edge| edge.has(&recipient)) {
        return Err("That person is no longer in the session.".into());
    }
    let (source, offer) = Source::open(&path).map_err(message)?;
    files.source = Some(source);
    Ok(Staged { offer, recipient })
}

#[tauri::command]
fn config(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let folder = state.folder.lock().map_err(message)?;
    Ok(serde_json::json!({"demo": state.demo, "folder":*folder, "demoPort":state.demo_port,
        "lan": state.lan, "addresses": lan_addresses()}))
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
        let paths = vec![PathBuf::from(path)];
        let position = PhysicalPosition::new(16.0, height * (index as f64 + 0.5) / count as f64);
        edge.show().map_err(message)?;
        drag(
            &app,
            label,
            &DragDropEvent::Enter {
                paths: paths.clone(),
                position,
            },
        );
        tokio::time::sleep(std::time::Duration::from_millis(950)).await;
        drag(&app, label, &DragDropEvent::Drop { paths, position });
        edge.hide().map_err(message)?;
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Choose a file to send")
            .pick_file()
            .map(|path| stage(&app.state::<AppState>(), path, recipient))
            .transpose()
    })
    .await
    .map_err(message)?
}

#[tauri::command]
fn read_file(window: WebviewWindow, state: State<'_, AppState>) -> Result<Response, String> {
    only_main(&window)?;
    let mut files = state.files.lock().map_err(message)?;
    files
        .source
        .as_mut()
        .ok_or("No outgoing file.")?
        .read()
        .map(Response::new)
        .map_err(message)
}

#[tauri::command]
fn release_source(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    only_main(&window)?;
    state.files.lock().map_err(message)?.source = None;
    Ok(())
}

#[tauri::command]
fn receive_file(
    window: WebviewWindow,
    state: State<'_, AppState>,
    name: String,
    size: u64,
) -> Result<(), String> {
    only_main(&window)?;
    let mut files = state.files.lock().map_err(message)?;
    if files.incoming.is_some() {
        return Err("A file is already being received.".into());
    }
    let folder = state.folder.lock().map_err(message)?;
    files.incoming = Some(Incoming::create(&folder, name, size).map_err(message)?);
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
    state
        .files
        .lock()
        .map_err(message)?
        .incoming
        .as_mut()
        .ok_or("No incoming file.")?
        .write(data)
        .map_err(message)
}

#[tauri::command]
async fn finish_file(window: WebviewWindow, digest: String) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let record = state
            .files
            .lock()
            .map_err(message)?
            .incoming
            .take()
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
        state.files.lock().map_err(message)?.saved = Some(path);
        Ok(serde_json::json!({ "name": name, "folder": folder }))
    })
    .await
    .map_err(message)?
}

#[tauri::command]
fn release_incoming(window: WebviewWindow, state: State<'_, AppState>) -> Result<(), String> {
    only_main(&window)?;
    state.files.lock().map_err(message)?.incoming = None;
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
async fn source_thumbnail(window: WebviewWindow) -> Result<Option<String>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let data = app
            .state::<AppState>()
            .files
            .lock()
            .map_err(message)?
            .source
            .as_mut()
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

fn position_edges(app: &AppHandle) -> tauri::Result<()> {
    let Some(main) = app.get_webview_window("main") else {
        return Ok(());
    };
    let Some(monitor) = main.current_monitor()?.or(main.primary_monitor()?) else {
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
            let (edge, zones, armed) = {
                let state = app.state::<AppState>();
                let files = state.files.lock().unwrap();
                (
                    files.edge.clone().filter(|edge| !edge.busy && !edge.empty()),
                    files.zones,
                    files.drag_armed,
                )
            };
            if let Some(edge) = edge {
                let mut cursor = POINT { x: 0, y: 0 };
                // Sample only the local drag button and position. OLE confirms the file payload.
                let held = unsafe { GetAsyncKeyState(VK_LBUTTON as i32) < 0 };
                let located = unsafe { GetCursorPos(&mut cursor) != 0 };
                if held && !was_held {
                    press = cursor;
                    press_at = Instant::now();
                    press_shell = located && shell_view_at(cursor);
                }
                if !held && was_held && armed {
                    app.state::<AppState>().files.lock().unwrap().drag_armed = false;
                }
                was_held = held;
                // A press in Explorer or on the desktop that starts moving is a file drag: show both edges now.
                let moved = (cursor.x - press.x).pow(2) + (cursor.y - press.y).pow(2);
                let file_drag = held && (armed || (press_shell && moved > 100));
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
                        && on_screen
                        && distance < zone.approach
                        && zone.distance(press.x) > zone.approach
                        && press_at.elapsed() > Duration::from_millis(180);
                    let active = inside || approaching || file_drag;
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
            if shown.iter().any(|&shown| shown) || {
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
        position_edges(app).map_err(message)?;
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
        || notice.size > 100 * 1024 * 1024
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
    if let Some(main) = window.app_handle().get_webview_window("main") {
        main.unminimize()
            .and_then(|_| main.set_focus())
            .map_err(message)?;
    }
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

fn drag(app: &AppHandle, window: &str, event: &DragDropEvent) {
    let state = app.state::<AppState>();
    let side = edge_side(window);
    if side.is_none() && window != "main" {
        return;
    }
    let Some(webview) = app.get_webview_window(window) else {
        return;
    };
    let can_send = state
        .files
        .lock()
        .unwrap()
        .edge
        .as_ref()
        .is_some_and(|e| !e.busy && !e.empty());
    let scale = webview.scale_factor().unwrap_or(1.0);
    match event {
        DragDropEvent::Enter {
            paths, position, ..
        } if can_send && paths.len() == 1 => {
            let mut files = state.files.lock().unwrap();
            files.drag_generation = Some(files.generation);
            // A real file drag passed over Fling: show the ghost targets at once.
            files.drag_armed = true;
            drop(files);
            state.edge_changed.notify_one();
            let _ = webview.emit("native-drag", true);
            let name = paths[0].file_name().unwrap_or_default().to_string_lossy();
            let _ = webview.emit(
                if side.is_some() { "edge-drag-position" } else { "main-drag-over" },
                serde_json::json!({"x":position.x / scale,"y":position.y / scale,"name":name}),
            );
        }
        DragDropEvent::Over { position } if can_send => {
            let _ = webview.emit(
                if side.is_some() { "edge-drag-position" } else { "main-drag-over" },
                serde_json::json!({"x":position.x / scale,"y":position.y / scale}),
            );
        }
        DragDropEvent::Leave => {
            let _ = webview.emit("native-drag", false);
        }
        DragDropEvent::Drop { paths, position } => {
            let _ = webview.emit("native-drag", false);
            if !can_send {
                return;
            }
            let mut files = state.files.lock().unwrap();
            let Some(generation) = files.drag_generation.take() else {
                return;
            };
            let [file] = paths.as_slice() else {
                drop(files);
                return report(app, Err("Drop one local file at a time.".into()));
            };
            if generation != files.generation {
                drop(files);
                return report(
                    app,
                    Err("Your group changed during the drag. Drop the file again.".into()),
                );
            }
            let Some(side) = side else {
                // The page knows which card is under the pointer; it answers with drop_to.
                files.pending = Some(file.clone());
                drop(files);
                let _ = webview.emit(
                    "main-drop",
                    serde_json::json!({"x":position.x / scale,"y":position.y / scale}),
                );
                return;
            };
            let people = files.edge.clone().unwrap_or_default().people(side).to_vec();
            drop(files);
            let height = webview
                .inner_size()
                .map(|size| size.height as f64)
                .unwrap_or(0.0);
            let Some(person) = people.get(slot(people.len(), position.y, height)) else {
                return;
            };
            report(app, stage(&state, file.clone(), person.id.clone()));
        }
        _ => {}
    }
}

#[tauri::command]
fn drop_to(
    window: WebviewWindow,
    state: State<'_, AppState>,
    recipient: Option<String>,
) -> Result<Option<Staged>, String> {
    only_main(&window)?;
    let path = state.files.lock().map_err(message)?.pending.take();
    match (path, recipient) {
        (Some(path), Some(recipient)) => stage(&state, path, recipient).map(Some),
        _ => Ok(None),
    }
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
                demo: demo_peer,
                folder: Mutex::new(folder),
                settings,
                files: Mutex::new(Files::default()),
                edge_changed: tokio::sync::Notify::new(),
                notice_generation: AtomicU64::new(0),
                demo_count: AtomicU64::new(0),
                demo_port,
                lan,
                thumbs: Mutex::new(()),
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
            monitor_edge(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::DragDrop(event) => drag(app, window.label(), event),
                WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
                    if window.label() == "main" =>
                {
                    let _ = position_edges(app);
                }
                WindowEvent::Destroyed if window.label() == "main" => app.exit(0),
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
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
            lan_find
        ])
        .run(tauri::generate_context!())
        .expect("Could not start Fling");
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
