//! Phones join by scanning a QR code. Fling serves a small web page on the local network, and
//! the phone sends and receives through it with no app to install.
//!
//! Everything after the page itself is sealed with XSalsa20-Poly1305 under a 32-byte key that
//! travels only inside the QR code, in the URL fragment, which browsers never send over the
//! network. Other devices on the Wi-Fi see only sealed bytes and can't read, forge or replay
//! requests. The page's own address holds a hash of the key, so it reveals nothing.

use crate::storage::{self, Incoming, CHUNK};
use crypto_secretbox::{
    aead::{Aead, KeyInit},
    Key, Nonce, XSalsa20Poly1305,
};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{Read, Seek, SeekFrom},
    net::IpAddr,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

/// Plaintext bytes per sealed piece of a file, both ways.
pub const PIECE: usize = 512 * 1024;
/// The same per-file limit as transfers between PCs.
pub const MAX_FILE: u64 = 100 * 1024 * 1024;
const MAX_ITEMS: usize = 40;
const MAX_TEXT: usize = 10_000;
const MAX_BODY: usize = PIECE + 4096;
const MAX_REQUESTS: usize = 24;
const PORTS: std::ops::Range<u16> = 47820..47830;
/// A phone that hasn't asked for anything for this long counts as gone.
const SEEN: Duration = Duration::from_secs(40);
const POLL: Duration = Duration::from_secs(20);

const PAGE: &str = include_str!("../phone/index.html");
const SCRIPT: &str = include_str!("../phone/phone.js");
const STYLE: &str = include_str!("../phone/phone.css");
const NACL: &str = include_str!("../phone/nacl-fast.min.js");
const ICON: &[u8] = include_bytes!("../../app/assets/logo-512.png");
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; \
    media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/// Something that happened on the phone side, for the app window.
pub enum Event {
    /// The phone connected or went away.
    State,
    File { name: String, folder: PathBuf },
    Text(String),
}

enum Kind {
    File { path: PathBuf, name: String, size: u64, temp: Option<PathBuf> },
    Text(String),
}

struct Item {
    seq: u64,
    id: String,
    kind: Kind,
    at: u64,
}

impl Item {
    fn describe(&self) -> Value {
        match &self.kind {
            Kind::File { name, size, .. } => {
                json!({"seq": self.seq, "id": self.id, "kind": "file", "name": name, "size": size, "at": self.at})
            }
            Kind::Text(text) => json!({"seq": self.seq, "id": self.id, "kind": "text", "text": text, "at": self.at}),
        }
    }
    fn release(&self) {
        if let Kind::File { temp: Some(temp), .. } = &self.kind {
            let _ = fs::remove_dir_all(temp);
        }
    }
}

struct Upload {
    incoming: Incoming,
    next: u32,
    size: u64,
    touched: Instant,
}

struct Inner {
    key: [u8; 32],
    port: Option<u16>,
    seq: u64,
    items: VecDeque<Item>,
    uploads: HashMap<String, Upload>,
    nonces: HashSet<[u8; 24]>,
    order: VecDeque<[u8; 24]>,
    last_seen: Option<Instant>,
    device: String,
    pc: String,
    /// Bumped when the key changes or serving stops, so a waiting request ends.
    epoch: u64,
    /// Disconnected: the server keeps its port but turns every request away. (Dropping a
    /// tiny_http server would leave the phone's kept-alive connections hanging.)
    paused: bool,
}

pub struct Phone {
    inner: Mutex<Inner>,
    changed: Condvar,
    key_file: PathBuf,
    active: AtomicUsize,
    /// Where files from the phone are saved: the app's current save folder.
    folder_for: Box<dyn Fn() -> PathBuf + Send + Sync>,
}

/// Automated tests keep the phone page on this PC (no firewall prompt, no network).
pub fn local_only() -> bool {
    std::env::var("EDGEDROP_PHONE_LOCAL").is_ok_and(|value| value == "1")
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

fn new_key() -> [u8; 32] {
    let mut key = [0u8; 32];
    rand::rng().fill_bytes(&mut key);
    key
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn unhex(text: &str) -> Option<[u8; 32]> {
    let text = text.trim();
    if text.len() != 64 {
        return None;
    }
    let mut out = [0u8; 32];
    for (index, byte) in out.iter_mut().enumerate() {
        *byte = u8::from_str_radix(text.get(index * 2..index * 2 + 2)?, 16).ok()?;
    }
    Some(out)
}

/// The public path segment for a key: a hash, so the address gives nothing away.
pub fn path_id(key: &[u8; 32]) -> String {
    let mut hash = Sha256::new();
    hash.update(b"fling-phone-path");
    hash.update(key);
    hex(&hash.finalize()[..12])
}

fn base64url(bytes: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn seal(key: &[u8; 32], plain: &[u8]) -> Vec<u8> {
    let cipher = XSalsa20Poly1305::new(Key::from_slice(key));
    let mut nonce = [0u8; 24];
    rand::rng().fill_bytes(&mut nonce);
    let sealed = cipher.encrypt(Nonce::from_slice(&nonce), plain).expect("sealing cannot fail");
    let mut out = Vec::with_capacity(24 + sealed.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&sealed);
    out
}

pub fn open(key: &[u8; 32], data: &[u8]) -> Option<([u8; 24], Vec<u8>)> {
    if data.len() < 24 + 16 {
        return None;
    }
    let cipher = XSalsa20Poly1305::new(Key::from_slice(key));
    let nonce: [u8; 24] = data[..24].try_into().ok()?;
    let plain = cipher.decrypt(Nonce::from_slice(&nonce), &data[24..]).ok()?;
    Some((nonce, plain))
}

/// A message: a 4-byte big-endian JSON length, the JSON, then any raw file bytes.
pub fn frame(message: &Value, data: &[u8]) -> Vec<u8> {
    let text = message.to_string();
    let mut out = Vec::with_capacity(4 + text.len() + data.len());
    out.extend_from_slice(&(text.len() as u32).to_be_bytes());
    out.extend_from_slice(text.as_bytes());
    out.extend_from_slice(data);
    out
}

pub fn unframe(plain: &[u8]) -> Option<(Value, &[u8])> {
    let length = u32::from_be_bytes(plain.get(..4)?.try_into().ok()?) as usize;
    let text = plain.get(4..4 + length)?;
    Some((serde_json::from_slice(text).ok()?, &plain[4 + length..]))
}

/// A short, friendly guess at the phone from its browser.
fn device_name(agent: &str) -> String {
    let agent = agent.to_ascii_lowercase();
    if agent.contains("ipad") {
        "iPad"
    } else if agent.contains("iphone") {
        "iPhone"
    } else if agent.contains("android") {
        if agent.contains("mobile") { "Android phone" } else { "Android tablet" }
    } else {
        "Phone"
    }
    .into()
}

fn private_client(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_private() || ip.is_loopback() || ip.is_link_local(),
        IpAddr::V6(ip) => {
            ip.is_loopback()
                || ip.to_ipv4_mapped().is_some_and(|v4| v4.is_private() || v4.is_loopback())
                || (ip.segments()[0] & 0xfe00) == 0xfc00
                || (ip.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

impl Phone {
    pub fn new(key_file: PathBuf, folder_for: impl Fn() -> PathBuf + Send + Sync + 'static) -> Self {
        let key = fs::read_to_string(&key_file).ok().and_then(|text| unhex(&text)).unwrap_or_else(|| {
            let key = new_key();
            let _ = fs::write(&key_file, hex(&key));
            key
        });
        Self {
            inner: Mutex::new(Inner {
                key,
                port: None,
                seq: 0,
                items: VecDeque::new(),
                uploads: HashMap::new(),
                nonces: HashSet::new(),
                order: VecDeque::new(),
                last_seen: None,
                device: String::new(),
                pc: String::new(),
                epoch: 0,
                paused: false,
            }),
            changed: Condvar::new(),
            key_file,
            active: AtomicUsize::new(0),
            folder_for: Box::new(folder_for),
        }
    }

    pub fn connected(&self) -> bool {
        self.inner.lock().unwrap().last_seen.is_some_and(|at| at.elapsed() < SEEN)
    }

    /// The page address for this PC's best local address, plus the others.
    pub fn status(&self, addresses: &[String]) -> Value {
        let inner = self.inner.lock().unwrap();
        let connected = inner.last_seen.is_some_and(|at| at.elapsed() < SEEN);
        let urls: Vec<String> = match inner.port.filter(|_| !inner.paused) {
            Some(port) => addresses
                .iter()
                .map(|ip| format!("http://{ip}:{port}/{}/#k={}", path_id(&inner.key), base64url(&inner.key)))
                .collect(),
            None => Vec::new(),
        };
        json!({
            "running": inner.port.is_some() && !inner.paused,
            "connected": connected,
            "device": if connected { inner.device.clone() } else { String::new() },
            "urls": urls,
            "waiting": inner.items.len(),
        })
    }

    pub fn set_pc_name(&self, name: &str) {
        let name: String = name.trim().chars().take(40).collect();
        self.inner.lock().unwrap().pc = name;
    }

    /// Makes a new key: the old QR code and any phone using it stop working.
    pub fn forget(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.key = new_key();
        let _ = fs::write(&self.key_file, hex(&inner.key));
        for item in inner.items.drain(..) {
            item.release();
        }
        inner.uploads.clear();
        inner.nonces.clear();
        inner.order.clear();
        inner.last_seen = None;
        inner.epoch += 1;
        drop(inner);
        self.changed.notify_all();
    }

    /// Disconnects: every request is turned away and the phone shows it can't reach the
    /// PC. The key stays, so connecting again later picks up with the same phone.
    pub fn stop(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.paused = true;
        inner.last_seen = None;
        inner.uploads.clear();
        inner.epoch += 1;
        drop(inner);
        self.changed.notify_all();
    }

    fn push(&self, kind: Kind) {
        let mut inner = self.inner.lock().unwrap();
        inner.seq += 1;
        let item = Item { seq: inner.seq, id: uuid::Uuid::new_v4().simple().to_string(), kind, at: now_ms() };
        inner.items.push_back(item);
        while inner.items.len() > MAX_ITEMS {
            if let Some(old) = inner.items.pop_front() {
                old.release();
            }
        }
        drop(inner);
        self.changed.notify_all();
    }

    pub fn send_text(&self, text: &str) -> Result<(), String> {
        let text = text.trim();
        if text.is_empty() || text.chars().count() > MAX_TEXT {
            return Err("Send up to 10,000 characters.".into());
        }
        self.push(Kind::Text(text.into()));
        Ok(())
    }

    /// Queues a file for the phone. `temp` is a folder Fling made for it, removed with the item.
    pub fn send_file(&self, path: &Path, temp: Option<PathBuf>) -> Result<String, String> {
        let name = path.file_name().and_then(|name| name.to_str()).unwrap_or_default().to_string();
        let meta = fs::metadata(path).map_err(|error| error.to_string())?;
        if !meta.is_file() || !storage::valid_name(&name) {
            return Err(format!("{name}: unsupported file."));
        }
        if meta.len() > MAX_FILE {
            return Err(format!("{name} is over 100 MB."));
        }
        self.push(Kind::File { path: path.to_path_buf(), name: name.clone(), size: meta.len(), temp });
        Ok(name)
    }

    /// Starts serving on the local network, if it isn't already. Returns the port.
    pub fn start(self: &Arc<Self>, on_event: impl Fn(Event) + Send + Sync + 'static) -> Result<u16, String> {
        {
            let mut inner = self.inner.lock().unwrap();
            if let Some(port) = inner.port {
                inner.paused = false;
                return Ok(port);
            }
        }
        let host = if local_only() { "127.0.0.1" } else { "0.0.0.0" };
        // Test runs (local only) use their own ports, so they never meet a real Fling here.
        let mut ports = if local_only() { 47830..47840 } else { PORTS };
        let server = ports
            .find_map(|port| tiny_http::Server::http((host, port)).ok())
            .or_else(|| tiny_http::Server::http((host, 0)).ok())
            .ok_or("Could not open a network port for your phone.")?;
        let port = server.server_addr().to_ip().map(|address| address.port()).ok_or("No port.")?;
        {
            let mut inner = self.inner.lock().unwrap();
            inner.port = Some(port);
            inner.paused = false;
        }
        let on_event = Arc::new(on_event);
        // Tell the app when the phone goes quiet.
        {
            let phone = self.clone();
            let on_event = on_event.clone();
            std::thread::spawn(move || {
                let mut was = false;
                loop {
                    std::thread::sleep(Duration::from_secs(3));
                    let now = phone.connected();
                    if now != was {
                        was = now;
                        on_event(Event::State);
                    }
                    let mut inner = phone.inner.lock().unwrap();
                    inner.uploads.retain(|_, upload| upload.touched.elapsed() < Duration::from_secs(600));
                }
            });
        }
        let phone = self.clone();
        std::thread::spawn(move || {
            for request in server.incoming_requests() {
                if phone.active.load(Ordering::SeqCst) >= MAX_REQUESTS {
                    let _ = request.respond(tiny_http::Response::from_string("Busy").with_status_code(503));
                    continue;
                }
                phone.active.fetch_add(1, Ordering::SeqCst);
                let phone = phone.clone();
                let on_event = on_event.clone();
                std::thread::spawn(move || {
                    phone.serve(request, port, &*on_event);
                    phone.active.fetch_sub(1, Ordering::SeqCst);
                });
            }
        });
        Ok(port)
    }

    fn serve(&self, mut request: tiny_http::Request, port: u16, on_event: &(dyn Fn(Event) + Send + Sync)) {
        use tiny_http::{Header, Response};
        let plain = |text: &str, code: u16| Response::from_string(text.to_string()).with_status_code(code);
        let header = |name: &str, value: &str| Header::from_bytes(name.as_bytes(), value.as_bytes()).unwrap();
        // Only devices on the local network, and only by IP address, so a web page elsewhere
        // can't reach this server through a DNS name that points here.
        if !request.remote_addr().is_some_and(|address| private_client(address.ip())) {
            let _ = request.respond(plain("Forbidden", 403));
            return;
        }
        let host_ok = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("Host"))
            .map(|h| h.value.as_str().to_string())
            .is_some_and(|host| {
                let ip = host.rsplit_once(':').map_or(host.as_str(), |(ip, p)| if p == port.to_string() { ip } else { "" });
                ip.trim_matches(['[', ']']).parse::<IpAddr>().is_ok()
            });
        if !host_ok {
            let _ = request.respond(plain("Forbidden", 403));
            return;
        }
        let agent = request
            .headers()
            .iter()
            .find(|h| h.field.equiv("User-Agent"))
            .map(|h| h.value.as_str().to_string())
            .unwrap_or_default();
        let (key, id) = {
            let inner = self.inner.lock().unwrap();
            // While disconnected the page still loads (and says it can't reach the PC).
            if inner.paused && *request.method() != tiny_http::Method::Get {
                drop(inner);
                let _ = request.respond(plain("Stopped", 503));
                return;
            }
            (inner.key, path_id(&inner.key))
        };
        let url = request.url().split(['?', '#']).next().unwrap_or("/").to_string();
        let rest = url.strip_prefix('/').unwrap_or("");
        let (first, tail) = rest.split_once('/').map_or((rest, None), |(a, b)| (a, Some(b)));
        let security = [
            header("Cache-Control", "no-store"),
            header("Referrer-Policy", "no-referrer"),
            header("X-Content-Type-Options", "nosniff"),
            header("Content-Security-Policy", CSP),
        ];
        let respond = |request: tiny_http::Request, body: Vec<u8>, kind: &str, code: u16| {
            let mut response = Response::from_data(body).with_status_code(code).with_header(header("Content-Type", kind));
            for h in security.iter().cloned() {
                response.add_header(h);
            }
            let _ = request.respond(response);
        };
        if first != id {
            // An old or mistyped address: explain instead of a bare error.
            let page = PAGE.replace("<body>", "<body data-stale=\"1\">");
            return respond(request, page.into_bytes(), "text/html; charset=utf-8", if rest.is_empty() { 200 } else { 404 });
        }
        match (request.method(), tail) {
            (tiny_http::Method::Get, None) => {
                let _ = request.respond(plain("", 301).with_header(header("Location", &format!("/{id}/"))));
            }
            (tiny_http::Method::Get, Some("")) => respond(request, PAGE.as_bytes().to_vec(), "text/html; charset=utf-8", 200),
            (tiny_http::Method::Get, Some("phone.js")) => respond(request, SCRIPT.as_bytes().to_vec(), "text/javascript; charset=utf-8", 200),
            (tiny_http::Method::Get, Some("nacl.js")) => respond(request, NACL.as_bytes().to_vec(), "text/javascript; charset=utf-8", 200),
            (tiny_http::Method::Get, Some("phone.css")) => respond(request, STYLE.as_bytes().to_vec(), "text/css; charset=utf-8", 200),
            (tiny_http::Method::Get, Some("icon.png")) => respond(request, ICON.to_vec(), "image/png", 200),
            (tiny_http::Method::Post, Some("api")) => {
                let mut body = Vec::new();
                let too_big = request.body_length().is_some_and(|length| length > MAX_BODY);
                if too_big || request.as_reader().take(MAX_BODY as u64 + 1).read_to_end(&mut body).is_err() || body.len() > MAX_BODY {
                    return respond(request, b"Too large".to_vec(), "text/plain", 413);
                }
                let Some((nonce, plain_body)) = open(&key, &body) else {
                    return respond(request, b"This code is out of date. Scan the QR code in Fling again.".to_vec(), "text/plain", 401);
                };
                {
                    let mut inner = self.inner.lock().unwrap();
                    if inner.key != key || !inner.nonces.insert(nonce) {
                        drop(inner);
                        return respond(request, b"Replayed".to_vec(), "text/plain", 409);
                    }
                    inner.order.push_back(nonce);
                    while inner.order.len() > 50_000 {
                        if let Some(old) = inner.order.pop_front() {
                            inner.nonces.remove(&old);
                        }
                    }
                    if inner.paused {
                        drop(inner);
                        return respond(request, b"Stopped".to_vec(), "text/plain", 503);
                    }
                    let was = inner.last_seen.is_some_and(|at| at.elapsed() < SEEN);
                    inner.last_seen = Some(Instant::now());
                    inner.device = device_name(&agent);
                    drop(inner);
                    if !was {
                        on_event(Event::State);
                    }
                }
                let Some((message, data)) = unframe(&plain_body) else {
                    return respond(request, b"Bad request".to_vec(), "text/plain", 400);
                };
                let (reply, bytes) = match self.handle(&key, &message, data, on_event) {
                    Ok(reply) => reply,
                    Err(error) => (json!({"error": error}), Vec::new()),
                };
                respond(request, seal(&key, &frame(&reply, &bytes)), "application/octet-stream", 200);
            }
            _ => respond(request, b"Not found".to_vec(), "text/plain", 404),
        }
    }

    fn handle(
        &self,
        key: &[u8; 32],
        message: &Value,
        data: &[u8],
        on_event: &(dyn Fn(Event) + Send + Sync),
    ) -> Result<(Value, Vec<u8>), String> {
        match message["op"].as_str() {
            Some("inbox") => {
                let after = message["after"].as_u64().unwrap_or(0);
                let deadline = Instant::now() + POLL;
                let mut inner = self.inner.lock().unwrap();
                let epoch = inner.epoch;
                while inner.seq <= after && inner.epoch == epoch && inner.key == *key {
                    let left = deadline.saturating_duration_since(Instant::now());
                    if left.is_zero() {
                        break;
                    }
                    inner = self.changed.wait_timeout(inner, left).unwrap().0;
                    // A wait ended by Disconnect or New code doesn't count as the phone being here.
                    if inner.epoch == epoch {
                        inner.last_seen = Some(Instant::now());
                    }
                }
                if inner.epoch != epoch && inner.paused {
                    return Err("Fling stopped connecting to phones.".into());
                }
                if inner.key != *key {
                    return Err("This code is out of date. Scan the QR code in Fling again.".into());
                }
                // A phone that missed items past the list's end just gets what is still here.
                let items: Vec<Value> = inner.items.iter().filter(|item| item.seq > after).map(Item::describe).collect();
                let reply = json!({"pc": inner.pc, "seq": inner.seq, "items": items, "piece": PIECE});
                Ok((reply, Vec::new()))
            }
            Some("get") => {
                let id = message["id"].as_str().unwrap_or_default();
                let n = message["n"].as_u64().ok_or("Bad request.")?;
                let (path, size) = {
                    let inner = self.inner.lock().unwrap();
                    match inner.items.iter().find(|item| item.id == id).map(|item| &item.kind) {
                        Some(Kind::File { path, size, .. }) => (path.clone(), *size),
                        _ => return Err("That file is no longer offered. Send it again from your PC.".into()),
                    }
                };
                let offset = n.checked_mul(PIECE as u64).ok_or("Bad request.")?;
                if offset > size || (offset == size && size != 0) {
                    return Err("Bad request.".into());
                }
                let mut file = fs::File::open(&path).map_err(|_| "That file was moved on your PC.".to_string())?;
                if file.metadata().map(|m| m.len()).ok() != Some(size) {
                    return Err("That file changed on your PC. Send it again.".into());
                }
                file.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
                let length = (size - offset).min(PIECE as u64) as usize;
                let mut bytes = vec![0u8; length];
                file.read_exact(&mut bytes).map_err(|e| e.to_string())?;
                Ok((json!({"id": id, "n": n}), bytes))
            }
            Some("text") => {
                let text = message["text"].as_str().unwrap_or_default().trim().to_string();
                if text.is_empty() || text.chars().count() > MAX_TEXT {
                    return Err("Send up to 10,000 characters.".into());
                }
                on_event(Event::Text(text));
                Ok((json!({"ok": true}), Vec::new()))
            }
            Some("begin") => {
                let name = message["name"].as_str().unwrap_or_default().trim().to_string();
                let size = message["size"].as_u64().ok_or("Bad request.")?;
                if !storage::valid_name(&name) {
                    return Err(format!("{name}: Fling can't save a file with that name."));
                }
                if size > MAX_FILE {
                    return Err(format!("{name} is over 100 MB."));
                }
                let folder = (self.folder_for)();
                let fid = uuid::Uuid::new_v4().simple().to_string();
                let incoming = Incoming::create(&folder, name.clone(), size).map_err(|e| e.to_string())?;
                if size == 0 {
                    let digest = incoming.digest();
                    let path = incoming.finish(&digest).map_err(|e| e.to_string())?;
                    self.saved(&path, on_event);
                    return Ok((json!({"fid": fid, "done": true}), Vec::new()));
                }
                let mut inner = self.inner.lock().unwrap();
                if inner.uploads.len() >= 8 {
                    return Err("Too many files are arriving at once.".into());
                }
                inner.uploads.insert(fid.clone(), Upload { incoming, next: 0, size, touched: Instant::now() });
                Ok((json!({"fid": fid}), Vec::new()))
            }
            Some("up") => {
                let fid = message["fid"].as_str().unwrap_or_default().to_string();
                let n = message["n"].as_u64().ok_or("Bad request.")? as u32;
                let mut upload = self.inner.lock().unwrap().uploads.remove(&fid).ok_or("That upload was stopped. Try again.")?;
                if n != upload.next || data.is_empty() || data.len() > PIECE {
                    return Err("The upload got out of step. Try again.".into());
                }
                let mut offset = 0;
                for slice in data.chunks(CHUNK) {
                    offset = upload.incoming.write(slice).map_err(|e| e.to_string())?;
                }
                if offset == upload.size {
                    let digest = upload.incoming.digest();
                    let path = upload.incoming.finish(&digest).map_err(|e| e.to_string())?;
                    self.saved(&path, on_event);
                    return Ok((json!({"done": true}), Vec::new()));
                }
                upload.next += 1;
                upload.touched = Instant::now();
                self.inner.lock().unwrap().uploads.insert(fid, upload);
                Ok((json!({"done": false}), Vec::new()))
            }
            Some("cancel") => {
                let fid = message["fid"].as_str().unwrap_or_default();
                self.inner.lock().unwrap().uploads.remove(fid);
                Ok((json!({"ok": true}), Vec::new()))
            }
            _ => Err("Unknown request.".into()),
        }
    }

    fn saved(&self, path: &Path, on_event: &(dyn Fn(Event) + Send + Sync)) {
        let name = path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        let folder = path.parent().map(Path::to_path_buf).unwrap_or_default();
        on_event(Event::File { name, folder });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seals_frames_and_rejects_tampering() {
        let key = new_key();
        let message = json!({"op": "up", "fid": "abc", "n": 3});
        let sealed = seal(&key, &frame(&message, b"hello"));
        let (_, plain) = open(&key, &sealed).unwrap();
        let (back, data) = unframe(&plain).unwrap();
        assert_eq!(back, message);
        assert_eq!(data, b"hello");
        let mut bad = sealed.clone();
        *bad.last_mut().unwrap() ^= 1;
        assert!(open(&key, &bad).is_none());
        assert!(open(&new_key(), &sealed).is_none());
        assert_ne!(path_id(&key), path_id(&new_key()));
        assert_eq!(path_id(&key).len(), 24);
    }

    fn post(port: u16, path: &str, body: &[u8]) -> (u16, Vec<u8>) {
        use std::io::Write;
        let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
        let head = format!("POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
        stream.write_all(head.as_bytes()).unwrap();
        stream.write_all(body).unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let split = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        let code = head.split_whitespace().nth(1).unwrap().parse().unwrap();
        let mut body = raw[split + 4..].to_vec();
        if head.to_ascii_lowercase().contains("transfer-encoding: chunked") {
            let mut out = Vec::new();
            let mut rest = &body[..];
            loop {
                let line = rest.windows(2).position(|w| w == b"\r\n").unwrap();
                let size = usize::from_str_radix(std::str::from_utf8(&rest[..line]).unwrap().trim(), 16).unwrap();
                if size == 0 { break; }
                out.extend_from_slice(&rest[line + 2..line + 2 + size]);
                rest = &rest[line + 2 + size + 2..];
            }
            body = out;
        }
        (code, body)
    }

    #[test]
    fn a_phone_sends_and_receives_through_the_server() {
        let root = std::env::temp_dir().join(format!("fling-phone-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(root.join("save")).unwrap();
        let save = root.join("save");
        let phone = Arc::new(Phone::new(root.join("phone.key"), move || save.clone()));
        let events = Arc::new(Mutex::new(Vec::new()));
        let seen = events.clone();
        let port = phone
            .start(move |event| {
                seen.lock().unwrap().push(match event {
                    Event::State => "state".to_string(),
                    Event::File { name, .. } => format!("file:{name}"),
                    Event::Text(text) => format!("text:{text}"),
                })
            })
            .unwrap();
        let key = phone.inner.lock().unwrap().key;
        let api = format!("/{}/api", path_id(&key));
        let call = |message: Value, data: &[u8]| {
            let (code, body) = post(port, &api, &seal(&key, &frame(&message, data)));
            assert_eq!(code, 200);
            let (_, plain) = open(&key, &body).unwrap();
            let (reply, bytes) = unframe(&plain).unwrap();
            (reply, bytes.to_vec())
        };
        // Phone to PC: a file in two pieces, then a note.
        let content: Vec<u8> = (0..PIECE + 1000).map(|i| (i % 251) as u8).collect();
        let (begin, _) = call(json!({"op": "begin", "name": "photo.jpg", "size": content.len()}), &[]);
        let fid = begin["fid"].as_str().unwrap().to_string();
        let (first, _) = call(json!({"op": "up", "fid": fid, "n": 0}), &content[..PIECE]);
        assert_eq!(first["done"], false);
        let (out_of_step, _) = call(json!({"op": "up", "fid": fid, "n": 5}), &content[PIECE..]);
        assert!(out_of_step["error"].is_string());
        let (begin, _) = call(json!({"op": "begin", "name": "photo.jpg", "size": content.len()}), &[]);
        let fid = begin["fid"].as_str().unwrap().to_string();
        call(json!({"op": "up", "fid": fid, "n": 0}), &content[..PIECE]);
        let (last, _) = call(json!({"op": "up", "fid": fid, "n": 1}), &content[PIECE..]);
        assert_eq!(last["done"], true);
        assert_eq!(fs::read(root.join("save").join("photo.jpg")).unwrap(), content);
        call(json!({"op": "text", "text": "hi from the phone"}), &[]);
        assert!(phone.connected());
        // PC to phone: a note and a file, read back piece by piece.
        phone.send_text("hello phone").unwrap();
        let file = root.join("report.pdf");
        fs::write(&file, &content).unwrap();
        phone.send_file(&file, None).unwrap();
        let (inbox, _) = call(json!({"op": "inbox", "after": 0}), &[]);
        let items = inbox["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["text"], "hello phone");
        let id = items[1]["id"].as_str().unwrap();
        let (_, a) = call(json!({"op": "get", "id": id, "n": 0}), &[]);
        let (_, b) = call(json!({"op": "get", "id": id, "n": 1}), &[]);
        assert_eq!([a, b].concat(), content);
        // A replayed request, a forged one and a stranger's address are refused.
        let body = seal(&key, &frame(&json!({"op": "text", "text": "again"}), &[]));
        assert_eq!(post(port, &api, &body).0, 200);
        assert_eq!(post(port, &api, &body).0, 409);
        assert_eq!(post(port, &api, &seal(&new_key(), &frame(&json!({"op": "inbox"}), &[]))).0, 401);
        assert_eq!(post(port, "/0123/api", &body).0, 404);
        // Disconnecting closes the port; connecting again works with the same key. A
        // phone waiting for news at that moment doesn't count as still connected.
        let waiting = {
            let api = api.clone();
            let body = seal(&key, &frame(&json!({"op": "inbox", "after": 999}), &[]));
            std::thread::spawn(move || post(port, &api, &body))
        };
        std::thread::sleep(Duration::from_millis(300));
        phone.stop();
        let _ = waiting.join();
        assert!(!phone.connected());
        assert_eq!(post(port, &api, &seal(&key, &frame(&json!({"op": "text", "text": "x"}), &[]))).0, 503);
        assert_eq!(phone.status(&[]).get("running"), Some(&json!(false)));
        let again = phone.start(|_| {}).unwrap();
        assert_eq!(again, port);
        let (code, _) = post(port, &api, &seal(&key, &frame(&json!({"op": "text", "text": "back"}), &[])));
        assert_eq!(code, 200);
        // A new code ends the old phone.
        phone.forget();
        assert_eq!(post(port, &api, &seal(&key, &frame(&json!({"op": "inbox"}), &[]))).0, 404);
        let log = events.lock().unwrap().clone();
        assert!(log.contains(&"file:photo.jpg".to_string()));
        assert!(log.contains(&"text:hi from the phone".to_string()));
        let _ = fs::remove_dir_all(&root);
    }

    /// Serves a phone page for a browser test: `cargo test --release serve_for_browser -- --ignored --nocapture`.
    #[test]
    #[ignore]
    fn serve_for_browser() {
        let root = std::env::temp_dir().join("fling-phone-browser");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("save")).unwrap();
        let save = root.join("save");
        let phone = Arc::new(Phone::new(root.join("phone.key"), move || save.clone()));
        phone.set_pc_name("Josh");
        phone.start(|_| {}).unwrap();
        fs::write(root.join("hello.txt"), b"hello from the PC").unwrap();
        phone.send_file(&root.join("hello.txt"), None).unwrap();
        phone.send_text("https://cimanesdev.github.io/Fling/").unwrap();
        println!("URL {}", phone.status(&["127.0.0.1".into()])["urls"][0].as_str().unwrap());
        println!("SAVE {}", root.join("save").display());
        std::thread::sleep(Duration::from_secs(90));
    }

    #[test]
    fn keys_round_trip_and_clients_stay_local() {
        let key = new_key();
        assert_eq!(unhex(&hex(&key)), Some(key));
        assert!(unhex("zz").is_none());
        assert!(private_client("192.168.1.9".parse().unwrap()));
        assert!(private_client("10.0.0.2".parse().unwrap()));
        assert!(!private_client("8.8.8.8".parse().unwrap()));
        assert_eq!(device_name("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iPhone");
        assert_eq!(device_name("Mozilla/5.0 (Linux; Android 15; Pixel 9) Mobile Safari"), "Android phone");
    }
}
