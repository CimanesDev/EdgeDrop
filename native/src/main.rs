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
        WindowsAndMessaging::GetCursorPos,
    },
};

#[derive(Clone, Deserialize, Serialize)]
struct Edge {
    side: String,
    name: String,
    recipient: String,
    busy: bool,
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
    zone: Option<Zone>,
    drag_armed: bool,
    drag_target: Option<String>,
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

fn stage(state: &AppState, path: PathBuf, expected: Option<String>) -> Result<Staged, String> {
    let mut files = state.files.lock().map_err(message)?;
    if files.source.is_some() {
        return Err("Finish the current outgoing file first.".into());
    }
    let recipient = files
        .edge
        .as_ref()
        .ok_or("Select a groupmate first.")?
        .recipient
        .clone();
    if expected.is_some_and(|expected| expected != recipient) {
        return Err("The recipient changed during the drag. Drop the file again.".into());
    }
    let (source, offer) = Source::open(&path).map_err(message)?;
    files.source = Some(source);
    Ok(Staged { offer, recipient })
}

#[tauri::command]
fn config(window: WebviewWindow, state: State<'_, AppState>) -> Result<serde_json::Value, String> {
    only_main(&window)?;
    let folder = state.folder.lock().map_err(message)?;
    Ok(serde_json::json!({"demo": state.demo, "folder":*folder, "demoPort":state.demo_port}))
}

#[tauri::command]
async fn choose(window: WebviewWindow) -> Result<Option<Staged>, String> {
    only_main(&window)?;
    let app = window.app_handle().clone();
    #[cfg(feature = "qa")]
    if let Some(path) = std::env::var_os("EDGEDROP_QA_SEND_FILE") {
        let paths = vec![PathBuf::from(path)];
        let position = PhysicalPosition::new(16.0, 240.0);
        let edge = app.get_webview_window("edge").ok_or("Missing edge.")?;
        edge.show().map_err(message)?;
        drag(
            &app,
            "edge",
            &DragDropEvent::Enter {
                paths: paths.clone(),
                position,
            },
        );
        tokio::time::sleep(std::time::Duration::from_millis(950)).await;
        drag(&app, "edge", &DragDropEvent::Drop { paths, position });
        edge.hide().map_err(message)?;
        return Ok(None);
    }
    tauri::async_runtime::spawn_blocking(move || {
        rfd::FileDialog::new()
            .set_title("Choose a file to send")
            .pick_file()
            .map(|path| stage(&app.state::<AppState>(), path, None))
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

fn position_edge(app: &AppHandle, side: &str) -> tauri::Result<()> {
    let Some(main) = app.get_webview_window("main") else {
        return Ok(());
    };
    let Some(edge) = app.get_webview_window("edge") else {
        return Ok(());
    };
    let Some(monitor) = main.current_monitor()?.or(main.primary_monitor()?) else {
        return Ok(());
    };
    let work = monitor.work_area();
    let scale = monitor.scale_factor();
    let width = (218.0 * scale).round() as u32;
    let height = work.size.height;
    let x = if side == "left" {
        work.position.x
    } else {
        work.position.x + (work.size.width - width) as i32
    };
    let y = work.position.y;
    edge.set_size(PhysicalSize::new(width, height))?;
    edge.set_position(PhysicalPosition::new(x, y))?;
    let state = app.state::<AppState>();
    let right = side != "left";
    state.files.lock().unwrap().zone = Some(Zone {
        right,
        edge: if right { x + width as i32 } else { x },
        width: width as i32,
        approach: ((work.size.width as f64) * 0.32).max(width as f64 * 2.2) as i32,
        pad: (85.0 * scale).round() as i32,
        top: y,
        bottom: y + height as i32,
        scale,
    });
    Ok(())
}

fn monitor_edge(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        use std::time::{Duration, Instant};
        let mut shown = false;
        let mut was_held = false;
        let mut press_x = 0;
        let mut press_at = Instant::now();
        let mut last_held = Instant::now() - Duration::from_secs(1);
        let mut sent = (-1.0_f64, -1000.0_f64);
        loop {
            let (enabled, zone, armed) = {
                let state = app.state::<AppState>();
                let files = state.files.lock().unwrap();
                (
                    files.edge.as_ref().is_some_and(|edge| !edge.busy),
                    files.zone,
                    files.drag_armed,
                )
            };
            if let Some(zone) = zone.filter(|_| enabled) {
                let mut cursor = POINT { x: 0, y: 0 };
                // Sample only the local drag button and position. OLE confirms the file payload.
                let held = unsafe { GetAsyncKeyState(VK_LBUTTON as i32) < 0 };
                let located = unsafe { GetCursorPos(&mut cursor) != 0 };
                if held && !was_held {
                    press_x = cursor.x;
                    press_at = Instant::now();
                }
                if !held && was_held && armed {
                    app.state::<AppState>().files.lock().unwrap().drag_armed = false;
                }
                was_held = held;
                let in_rows = located && cursor.y >= zone.top && cursor.y < zone.bottom;
                let distance = zone.distance(cursor.x);
                let on_screen = in_rows && distance >= 0;
                // The original strip at the very edge always shows the target.
                let inside = held && on_screen && distance < zone.pad;
                // A drag heading for the edge from further away shows the ghost early.
                // Presses that start near the edge (scroll bars, window borders) do not count.
                let approaching = held
                    && on_screen
                    && distance < zone.approach
                    && (armed
                        || (zone.distance(press_x) > zone.approach
                            && press_at.elapsed() > Duration::from_millis(180)));
                let active = inside || approaching || (held && armed);
                if active {
                    last_held = Instant::now();
                }
                let visible =
                    active || (shown && !held && last_held.elapsed() < Duration::from_millis(130));
                if visible != shown {
                    shown = visible;
                    if let Some(edge) = app.get_webview_window("edge") {
                        if shown {
                            let _ = edge.show();
                        } else {
                            let _ = edge.emit("native-drag", false);
                            let _ = edge.hide();
                            sent = (-1.0, -1000.0);
                        }
                    }
                }
                if shown && held && located {
                    let progress = if distance <= zone.width {
                        1.0
                    } else if distance < zone.approach {
                        1.0 - (distance - zone.width) as f64 / (zone.approach - zone.width) as f64
                    } else {
                        0.0
                    };
                    let y = (cursor.y - zone.top) as f64 / zone.scale;
                    if (progress - sent.0).abs() > 0.01 || (y - sent.1).abs() > 2.0 {
                        sent = (progress, y);
                        if let Some(edge) = app.get_webview_window("edge") {
                            let _ = edge.emit(
                                "edge-approach",
                                serde_json::json!({ "progress": progress, "y": y }),
                            );
                        }
                    }
                }
            } else if shown {
                shown = false;
                if let Some(edge) = app.get_webview_window("edge") {
                    let _ = edge.emit("native-drag", false);
                    let _ = edge.hide();
                }
            }
            let state = app.state::<AppState>();
            if enabled {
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
    if value.as_ref().is_some_and(|e| {
        !matches!(e.side.as_str(), "left" | "right") || e.name.encode_utf16().count() > 32
    }) {
        return Err("Invalid screen edge.".into());
    }
    let app = window.app_handle();
    let mut files = state.files.lock().map_err(message)?;
    let moved = files.edge.as_ref().map(|e| &e.side) != value.as_ref().map(|e| &e.side);
    files.edge = value.clone();
    drop(files);
    if let Some(edge) = app.get_webview_window("edge") {
        if let Some(value) = value {
            if moved {
                position_edge(app, &value.side).map_err(message)?;
            }
            edge.emit("edge-update", value).map_err(message)?;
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
    if !matches!(window.label(), "edge" | "notice") {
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

fn drag(app: &AppHandle, window: &str, event: &DragDropEvent) {
    let state = app.state::<AppState>();
    let can_send = state
        .files
        .lock()
        .unwrap()
        .edge
        .as_ref()
        .is_some_and(|e| !e.busy);
    let target = if window == "edge" { "edge" } else { "main" };
    let Some(webview) = app.get_webview_window(target) else {
        return;
    };
    match event {
        DragDropEvent::Enter {
            paths, position, ..
        } if can_send && paths.len() == 1 => {
            let mut files = state.files.lock().unwrap();
            files.drag_target = files.edge.as_ref().map(|edge| edge.recipient.clone());
            // A real file drag passed over Fling: show the ghost target at once.
            files.drag_armed = true;
            drop(files);
            state.edge_changed.notify_one();
            let scale = webview.scale_factor().unwrap_or(1.0);
            let _ = webview.emit("native-drag", true);
            if window == "edge" {
                let name = paths[0].file_name().unwrap_or_default().to_string_lossy();
                let _ = webview.emit(
                    "edge-drag-position",
                    serde_json::json!({"y":position.y / scale,"name":name}),
                );
            }
        }
        DragDropEvent::Leave => {
            state.files.lock().unwrap().drag_target = None;
            let _ = webview.emit("native-drag", false);
        }
        DragDropEvent::Drop { paths, .. } => {
            let _ = webview.emit("native-drag", false);
            if !can_send {
                return;
            }
            let expected = state.files.lock().unwrap().drag_target.take();
            let result = if let [file] = paths.as_slice() {
                if expected.is_none() {
                    return;
                }
                stage(&state, file.clone(), expected)
            } else {
                Err("Drop one local file at a time.".into())
            };
            if let Some(main) = app.get_webview_window("main") {
                match result {
                    Ok(offer) => {
                        let _ = main.emit("native-offer", offer);
                    }
                    Err(error) => {
                        let _ = main.emit("native-error", error);
                        let _ = main
                            .request_user_attention(Some(tauri::UserAttentionType::Informational));
                    }
                }
            }
        }
        _ => {}
    }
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
                thumbs: Mutex::new(()),
            });
            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title(if demo_peer {
                    "Fling · Demo partner"
                } else {
                    "Fling"
                })
                .data_directory(directory.clone())
                .on_navigation(local_page)
                .inner_size(940.0, 720.0)
                .min_inner_size(600.0, 560.0)
                .build()?;
            WebviewWindowBuilder::new(app, "edge", WebviewUrl::App("edge.html".into()))
                .title("Fling screen edge")
                .data_directory(directory.clone())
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
            WebviewWindowBuilder::new(app, "notice", WebviewUrl::App("notice.html".into()))
                .title("Fling incoming file")
                .data_directory(directory)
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
                let _ = demo::start(demo_port);
            }
            monitor_edge(app.handle().clone());
            Ok(())
        })
        .on_window_event(|window, event| {
            let app = window.app_handle();
            match event {
                WindowEvent::CloseRequested { api, .. } if window.label() == "main" => {
                    api.prevent_close();
                    let _ = window.minimize();
                }
                WindowEvent::DragDrop(event) => drag(app, window.label(), event),
                WindowEvent::Moved(_) | WindowEvent::ScaleFactorChanged { .. }
                    if window.label() == "main" =>
                {
                    let state = app.state::<AppState>();
                    let side = state
                        .files
                        .lock()
                        .unwrap()
                        .edge
                        .as_ref()
                        .map(|e| e.side.clone());
                    if let Some(side) = side {
                        let _ = position_edge(app, &side);
                    }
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
            show_home,
            launch_demo,
            library_list,
            library_thumbnail,
            library_read,
            library_open,
            library_reveal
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
