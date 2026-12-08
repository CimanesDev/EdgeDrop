use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io,
    net::IpAddr,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tokio::{
    net::{TcpListener, TcpStream, UdpSocket},
    sync::{mpsc, Semaphore},
};
use tokio_tungstenite::tungstenite::{
    handshake::server::{ErrorResponse, Request, Response},
    protocol::WebSocketConfig,
    Message,
};

struct Client {
    send: mpsc::Sender<Value>,
    ip: IpAddr,
    name: String,
    room: Option<uuid::Uuid>,
}

struct Room {
    members: Vec<uuid::Uuid>,
}

#[derive(Default)]
struct Sessions {
    clients: HashMap<uuid::Uuid, Client>,
    codes: HashMap<String, uuid::Uuid>,
    rooms: HashMap<uuid::Uuid, Room>,
    /// Pairing attempts per address in the current minute, so codes cannot be guessed.
    attempts: HashMap<IpAddr, (Instant, u32)>,
}

impl Sessions {
    fn send(&self, id: uuid::Uuid, message: Value) {
        if let Some(client) = self.clients.get(&id) {
            let _ = client.send.try_send(message);
        }
    }

    fn close(&mut self, id: uuid::Uuid) {
        let Some(host) = self
            .clients
            .get_mut(&id)
            .and_then(|client| client.room.take())
        else {
            return;
        };
        if host == id {
            self.codes.retain(|_, owner| *owner != id);
            if let Some(room) = self.rooms.remove(&id) {
                for peer in room.members.into_iter().filter(|peer| *peer != id) {
                    if let Some(other) = self.clients.get_mut(&peer) {
                        other.room = None;
                    }
                    self.send(peer, json!({"kind":"closed"}));
                }
            }
        } else if let Some(room) = self.rooms.get_mut(&host) {
            room.members.retain(|peer| *peer != id);
            for peer in room.members.clone() {
                self.send(peer, json!({"kind":"left","id":id}));
            }
        }
    }

    fn handle(&mut self, id: uuid::Uuid, msg: Value) {
        let Some(client) = self.clients.get(&id) else {
            return;
        };
        match msg["kind"].as_str() {
            Some("leave") => self.close(id),
            Some("signal") => {
                let target = msg["to"]
                    .as_str()
                    .and_then(|value| uuid::Uuid::parse_str(value).ok());
                if let Some(peer) = target.filter(|peer| {
                    *peer != id
                        && msg["payload"].is_object()
                        && client.room.is_some()
                        && self
                            .clients
                            .get(peer)
                            .is_some_and(|other| other.room == client.room)
                }) {
                    self.send(
                        peer,
                        json!({"kind":"signal", "id":id, "payload":msg["payload"]}),
                    );
                }
            }
            Some(kind @ ("create" | "join")) => {
                if client.room.is_some() {
                    self.send(
                        id,
                        json!({"kind":"error", "message":"End the current session first."}),
                    );
                    return;
                }
                let now = Instant::now();
                self.attempts.retain(|_, (until, _)| *until > now);
                let entry = self
                    .attempts
                    .entry(client.ip)
                    .or_insert((now + Duration::from_secs(60), 0));
                entry.1 += 1;
                if entry.1 > 25 {
                    self.send(
                        id,
                        json!({"kind":"error","message":"Too many pairing attempts. Try again in a minute."}),
                    );
                    return;
                }
                if msg["version"] != 2 {
                    self.send(
                        id,
                        json!({"kind":"error","message":"Update Fling on both computers."}),
                    );
                    return;
                }
                let name = msg["name"].as_str().unwrap_or("").trim();
                if name.is_empty()
                    || name.encode_utf16().count() > 32
                    || name.chars().any(char::is_control)
                {
                    self.send(
                        id,
                        json!({"kind":"error", "message":"Enter a valid display name."}),
                    );
                    return;
                }
                self.clients.get_mut(&id).unwrap().name = name.into();
                if kind == "create" {
                    let code = loop {
                        let candidate = format!("{:08}", rand::random_range(0..100_000_000));
                        if !self.codes.contains_key(&candidate) {
                            break candidate;
                        }
                    };
                    self.codes.insert(code.clone(), id);
                    self.rooms.insert(
                        id,
                        Room {
                            members: vec![id],
                        },
                    );
                    self.clients.get_mut(&id).unwrap().room = Some(id);
                    self.send(
                        id,
                        json!({"kind":"room", "code":code, "host":true}),
                    );
                } else if let Some(host) = msg["code"]
                    .as_str()
                    .and_then(|code| self.codes.get(code).copied())
                {
                    let room = self.rooms.get_mut(&host).unwrap();
                    if room.members.len() >= 6 {
                        self.send(
                            id,
                            json!({"kind":"error", "message":"This session is full."}),
                        );
                        return;
                    }
                    let peers = room.members.clone();
                    room.members.push(id);
                    self.clients.get_mut(&id).unwrap().room = Some(host);
                    self.send(id, json!({"kind":"room", "host":false}));
                    for peer in peers {
                        let peer_name = &self.clients.get(&peer).unwrap().name;
                        self.send(id, json!({"kind":"paired", "id":peer,"name":peer_name,"initiator":false,"ice":[]}));
                        self.send(
                            peer,
                            json!({"kind":"paired", "id":id,"name":name,"initiator":true,"ice":[]}),
                        );
                    }
                } else {
                    self.send(
                        id,
                        json!({"kind":"error", "message":"That code is not an active session."}),
                    );
                }
            }
            _ => {}
        }
    }
}

/// The port a joining device asks on, over UDP broadcast, for a session code.
pub fn discovery_port(port: u16) -> u16 {
    port.wrapping_add(1)
}

/// Starts the pairing service. With `lan`, other devices on the network can reach it
/// and find a session by its code; otherwise it serves only this PC (the demo and tests).
pub fn start(port: u16, lan: bool) -> io::Result<()> {
    let listener = std::net::TcpListener::bind((if lan { "0.0.0.0" } else { "127.0.0.1" }, port))?;
    listener.set_nonblocking(true)?;
    let sessions = Arc::new(Mutex::new(Sessions::default()));
    if lan {
        if let Ok(socket) = std::net::UdpSocket::bind(("0.0.0.0", discovery_port(port))) {
            let _ = socket.set_nonblocking(true);
            let sessions = sessions.clone();
            tauri::async_runtime::spawn(async move {
                let Ok(socket) = UdpSocket::from_std(socket) else {
                    return;
                };
                let mut buffer = [0u8; 256];
                while let Ok((size, from)) = socket.recv_from(&mut buffer).await {
                    let Ok(ask) = serde_json::from_slice::<Value>(&buffer[..size]) else {
                        continue;
                    };
                    let known = ask["fling"] == 1
                        && ask["code"]
                            .as_str()
                            .is_some_and(|code| sessions.lock().unwrap().codes.contains_key(code));
                    if known {
                        let reply = json!({"fling":1, "code":ask["code"], "port":port}).to_string();
                        let _ = socket.send_to(reply.as_bytes(), from).await;
                    }
                }
            });
        }
    }
    tauri::async_runtime::spawn(async move {
        let Ok(listener) = TcpListener::from_std(listener) else {
            return;
        };
        let limit = Arc::new(Semaphore::new(16));
        while let Ok((stream, address)) = listener.accept().await {
            let Ok(slot) = limit.clone().try_acquire_owned() else {
                continue;
            };
            let sessions = sessions.clone();
            tokio::spawn(async move {
                let _slot = slot;
                serve(stream, address.ip(), sessions).await;
            });
        }
    });
    Ok(())
}

async fn serve(stream: TcpStream, ip: IpAddr, sessions: Arc<Mutex<Sessions>>) {
    let config = WebSocketConfig::default()
        .max_message_size(Some(32 * 1024))
        .max_frame_size(Some(32 * 1024))
        .max_write_buffer_size(128 * 1024)
        .write_buffer_size(0);
    let handshake = tokio_tungstenite::accept_hdr_async_with_config(
        stream,
        |req: &Request, res: Response| {
            // Only Fling itself may connect, not web pages open on another device.
            let origin = req.headers().get("origin").and_then(|value| value.to_str().ok());
            let allowed = origin.is_none_or(|origin| {
                matches!(
                    origin,
                    "null" | "tauri://localhost" | "http://tauri.localhost" | "https://tauri.localhost"
                )
            });
            if req.uri().path() == "/pair" && allowed {
                Ok(res)
            } else {
                let mut error = ErrorResponse::new(None);
                *error.status_mut() = tauri::http::StatusCode::NOT_FOUND;
                Err(error)
            }
        },
        Some(config),
    );
    let Ok(Ok(mut socket)) = tokio::time::timeout(Duration::from_secs(3), handshake).await else {
        return;
    };
    let id = uuid::Uuid::new_v4();
    let (send, mut queue) = mpsc::channel(64);
    sessions.lock().unwrap().clients.insert(
        id,
        Client {
            ip,
            name: String::new(),
            room: None,
            send,
        },
    );
    let mut next_window = Instant::now() + Duration::from_secs(10);
    let mut messages = 0;
    loop {
        let event = tokio::select! {
            next = socket.next() => next,
            message = queue.recv() => {
                let Some(message) = message else { break };
                let send = socket.send(Message::text(message.to_string()));
                if !matches!(tokio::time::timeout(Duration::from_secs(3), send).await, Ok(Ok(()))) { break; }
                continue;
            }
        };
        match event {
            Some(Ok(Message::Text(text))) => {
                if Instant::now() > next_window {
                    next_window = Instant::now() + Duration::from_secs(10);
                    messages = 0;
                }
                messages += 1;
                if messages > 150 {
                    break;
                }
                let Ok(value) = serde_json::from_str(&text) else {
                    break;
                };
                sessions.lock().unwrap().handle(id, value);
            }
            Some(Ok(Message::Ping(_))) => {
                if socket.flush().await.is_err() {
                    break;
                }
            }
            Some(Ok(Message::Pong(_))) => {}
            _ => break,
        }
    }
    let mut sessions = sessions.lock().unwrap();
    sessions.close(id);
    sessions.clients.remove(&id);
}
