// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

//! The agent control channel: `ufsm mcp` (the MCP server AI agents talk to) reaches the running editor through it, so
//! an agent's edits land in the open machine as undo steps the user sees (docs/mcp.md).
//!
//! It is off until the user turns on Settings › Agents. Then the shell listens on 127.0.0.1 only (port 27870, or a
//! free one), with a token made fresh at every start and written, with the port, to `control/token` and
//! `control/current.port` in the config folder (readable by the user's account only). A client's first line must be
//! `{"hello": ..., "token": ...}`, sent within 5 s and at most 4 kB; anything else closes the connection, and only a
//! client past that check counts against the 8 served at once. After that every line is a request
//! `{"id", "method", "params"}`. The shell hands it to the webview (event `agent-request`), which runs it on the
//! active machine with the same core functions as the headless server and answers through `agents_reply`; the shell
//! writes `{"id", "result"}` or `{"id", "error"}` back. Models an agent opens or saves by path are added to the fs
//! plugin's scope, as if the user had picked them in a dialog. The webview hears how many clients passed the token
//! check (event `agent-clients`, the count) whenever that changes, for the status bar's marker.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

/// The port tried first; when it is taken the OS picks one (the port file says which).
const DEFAULT_PORT: u16 = 27870;
/// Clients served at once (past the token check).
const MAX_CLIENTS: usize = 8;
/// Connections that have not sent their hello line yet. Each is closed after HELLO_TIMEOUT, so connections that never
/// say anything hold a slot for a few seconds only, and never one of an agent's.
const MAX_PENDING: usize = 16;
/// How long a new connection has to send its hello line.
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);
/// The longest hello line (the token is 64 characters).
const MAX_HELLO: usize = 4 * 1024;
/// How long a request may take in the webview before the client is told it did not answer.
const REPLY_TIMEOUT: Duration = Duration::from_secs(300);
/// The longest line a client may send (a batch of commands is a few kB).
const MAX_LINE: usize = 16 * 1024 * 1024;

type Waiting = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<serde_json::Value, String>>>>>;
/// The connections of a running channel, by a number of their own, so stop() can close them all; each one's thread
/// removes its own when it ends.
type Clients = Arc<Mutex<HashMap<u64, TcpStream>>>;

/// The channel while it listens.
struct Running {
    port: u16,
    token: String,
    stop: Arc<AtomicBool>,
    clients: Clients,
}

/// Managed state: the running channel, the requests waiting for the webview's answer, and the clients connected.
#[derive(Default)]
pub struct AgentControl {
    running: Mutex<Option<Running>>,
    waiting: Waiting,
    next: Arc<AtomicU64>,
    /// Clients past the token check, over every start (a client of a stopped channel counts until its thread ends).
    connected: Arc<Mutex<usize>>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    port: u16,
    /// The folder holding the port and token files.
    folder: String,
    /// Clients connected now (later changes come as `agent-clients` events).
    clients: usize,
}

/// An authenticated client while it is connected: counted from `new` until dropped, and the webview hears the count
/// (event `agent-clients`) at both ends. The count is changed and sent under its lock, so the events arrive in order.
struct Connected<'a> {
    app: &'a tauri::AppHandle,
    count: &'a Mutex<usize>,
}

impl<'a> Connected<'a> {
    fn new(app: &'a tauri::AppHandle, count: &'a Mutex<usize>) -> Self {
        change_count(app, count, |n| n + 1);
        Self { app, count }
    }
}

impl Drop for Connected<'_> {
    fn drop(&mut self) {
        change_count(self.app, self.count, |n| n.saturating_sub(1));
    }
}

fn change_count(app: &tauri::AppHandle, count: &Mutex<usize>, f: impl FnOnce(usize) -> usize) {
    if let Ok(mut n) = count.lock() {
        *n = f(*n);
        let _ = app.emit_to("main", "agent-clients", *n);
    }
}

fn connected_now(control: &AgentControl) -> usize {
    control.connected.lock().map(|n| *n).unwrap_or(0)
}

fn control_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|d| d.join("control"))
        .map_err(|e| format!("no config folder: {e}"))
}

/// 32 random bytes from the OS, as hex.
fn new_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// Write a file only the user's account can read (on Unix; on Windows the config folder's ACL already is the user's).
fn write_private(path: &Path, text: &str) -> Result<(), String> {
    let fail = |e: std::io::Error| format!("{}: {e}", path.display());
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts.open(path).map_err(fail)?;
    // The mode above applies to a new file only: an existing one keeps its own unless it is set again (before the
    // token goes in).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        f.set_permissions(std::fs::Permissions::from_mode(0o600))
            .map_err(fail)?;
    }
    f.write_all(text.as_bytes()).map_err(fail)
}

/// Write the port and token files (at a start, and again when a start finds the channel running but a file gone).
fn write_control_files(dir: &Path, port: u16, token: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    write_private(&dir.join("token"), token)?;
    write_private(&dir.join("current.port"), &port.to_string())
}

/// Counts a connection in a counter while it lives.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    /// A slot, or None when `max` are taken.
    fn take(count: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
        // Counted first, so two connections at once cannot both take the last slot.
        let slot = Self(count.clone());
        (count.fetch_add(1, Ordering::AcqRel) < max).then_some(slot)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

/// Compare without stopping at the first difference.
fn same(a: &str, b: &str) -> bool {
    a.len() == b.len()
        && a.bytes()
            .zip(b.bytes())
            .fold(0u8, |acc, (x, y)| acc | (x ^ y))
            == 0
}

/// Start listening (Settings › Agents turned on, or on at start). Starting again while running keeps the channel.
#[tauri::command]
pub fn agents_start(
    app: tauri::AppHandle,
    control: tauri::State<'_, AgentControl>,
) -> Result<AgentStatus, String> {
    let dir = control_dir(&app)?;
    let mut running = control.running.lock().map_err(|e| e.to_string())?;
    if let Some(r) = running.as_ref() {
        // Running already: the files may have been removed meanwhile (`ufsm mcp` finds the channel through them).
        if !dir.join("token").is_file() || !dir.join("current.port").is_file() {
            write_control_files(&dir, r.port, &r.token)?;
        }
        return Ok(AgentStatus {
            port: r.port,
            folder: dir.display().to_string(),
            clients: connected_now(&control),
        });
    }
    let listener = TcpListener::bind(("127.0.0.1", DEFAULT_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
        .map_err(|e| format!("cannot listen on 127.0.0.1: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let token = new_token()?;
    write_control_files(&dir, port, &token)?;

    let stop = Arc::new(AtomicBool::new(false));
    let clients: Clients = Arc::default();
    let (stop2, clients2, token2, waiting, next, connected) = (
        stop.clone(),
        clients.clone(),
        token.clone(),
        control.waiting.clone(),
        control.next.clone(),
        control.connected.clone(),
    );
    let limits = Limits::default();
    std::thread::spawn(move || {
        let mut key = 0u64;
        while !stop2.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    // Counted until the hello line is read (or not, in time).
                    let Some(pending) = Slot::take(&limits.pending, MAX_PENDING) else {
                        let _ = writeln!(&stream, r#"{{"ok":false,"error":"too many clients"}}"#);
                        continue;
                    };
                    let _ = stream.set_nonblocking(false);
                    let Ok(clone) = stream.try_clone() else {
                        continue;
                    };
                    key += 1;
                    if let Ok(mut list) = clients2.lock() {
                        list.insert(key, clone);
                    }
                    // stop() came between the accept and the insert: it did not see this one
                    if stop2.load(Ordering::Relaxed) {
                        let _ = stream.shutdown(Shutdown::Both);
                        break;
                    }
                    let (app, token, waiting, next, connected, limits, clients) = (
                        app.clone(),
                        token2.clone(),
                        waiting.clone(),
                        next.clone(),
                        connected.clone(),
                        limits.clone(),
                        clients2.clone(),
                    );
                    let id = key;
                    std::thread::spawn(move || {
                        let channel = Channel {
                            app: &app,
                            token: &token,
                            waiting: &waiting,
                            next: &next,
                            connected: &connected,
                            limits: &limits,
                        };
                        serve_client(&channel, &stream, pending);
                        // Close it here, whatever ended it (the client left, a line too long, a failed send): the
                        // client sees the end of the stream instead of waiting for an answer that never comes, and the
                        // copy kept for stop() goes too.
                        let _ = stream.shutdown(Shutdown::Both);
                        if let Ok(mut list) = clients.lock() {
                            list.remove(&id);
                        }
                    });
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(_) => std::thread::sleep(Duration::from_millis(200)),
            }
        }
    });
    *running = Some(Running {
        port,
        token,
        stop,
        clients,
    });
    Ok(AgentStatus {
        port,
        folder: dir.display().to_string(),
        clients: connected_now(&control),
    })
}

/// Stop listening, disconnect every client and remove the port and token files.
#[tauri::command]
pub fn agents_stop(
    app: tauri::AppHandle,
    control: tauri::State<'_, AgentControl>,
) -> Result<(), String> {
    stop(&app, &control);
    Ok(())
}

/// Also called when the app exits.
pub fn stop(app: &tauri::AppHandle, control: &AgentControl) {
    if let Ok(mut running) = control.running.lock() {
        if let Some(r) = running.take() {
            r.stop.store(true, Ordering::Relaxed);
            if let Ok(list) = r.clients.lock() {
                for c in list.values() {
                    let _ = c.shutdown(Shutdown::Both);
                }
            }
        }
    }
    if let Ok(dir) = control_dir(app) {
        let _ = std::fs::remove_file(dir.join("current.port"));
        let _ = std::fs::remove_file(dir.join("token"));
    }
}

/// The webview's answer to request `rid`: the result as JSON text, or an error message.
#[tauri::command]
pub fn agents_reply(
    control: tauri::State<'_, AgentControl>,
    rid: u64,
    result: Option<String>,
    error: Option<String>,
) {
    let tx = control.waiting.lock().ok().and_then(|mut w| w.remove(&rid));
    if let Some(tx) = tx {
        let answer = match (result, error) {
            (_, Some(e)) => Err(e),
            (Some(text), None) => {
                serde_json::from_str(&text).map_err(|e| format!("bad answer from the editor: {e}"))
            }
            (None, None) => Ok(serde_json::Value::Null),
        };
        let _ = tx.send(answer);
    }
}

#[derive(Clone, serde::Serialize)]
struct AgentRequest {
    rid: u64,
    method: String,
    params: serde_json::Value,
}

fn send(mut stream: &TcpStream, value: &serde_json::Value) -> bool {
    let mut line = value.to_string();
    line.push('\n');
    stream
        .write_all(line.as_bytes())
        .and_then(|_| stream.flush())
        .is_ok()
}

/// One line, at most MAX_LINE bytes; None at the end of the stream or on a longer line.
fn read_line(reader: &mut BufReader<TcpStream>) -> Option<String> {
    let mut buf = Vec::new();
    let mut limited = std::io::Read::take(&mut *reader, MAX_LINE as u64 + 1);
    let n = limited.read_until(b'\n', &mut buf).ok()?;
    if n == 0 || buf.len() > MAX_LINE {
        return None;
    }
    String::from_utf8(buf)
        .ok()
        .map(|s| s.trim_end().to_string())
}

/// The hello line: at most MAX_HELLO bytes within HELLO_TIMEOUT of the connection (however slowly it trickles in);
/// None otherwise, or at the end of the stream. Lines after it stay in `reader`.
fn read_hello(reader: &mut BufReader<TcpStream>) -> Option<String> {
    let deadline = Instant::now() + HELLO_TIMEOUT;
    let mut buf = Vec::new();
    loop {
        let left = deadline
            .checked_duration_since(Instant::now())
            .filter(|d| !d.is_zero())?;
        reader.get_ref().set_read_timeout(Some(left)).ok()?;
        let chunk = match reader.fill_buf() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return None, // timed out, or the connection failed
        };
        if chunk.is_empty() {
            return None;
        }
        let (n, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => (i + 1, true),
            None => (chunk.len(), false),
        };
        buf.extend_from_slice(&chunk[..n]);
        reader.consume(n);
        if buf.len() > MAX_HELLO {
            return None;
        }
        if done {
            break;
        }
    }
    reader.get_ref().set_read_timeout(None).ok()?;
    String::from_utf8(buf)
        .ok()
        .map(|s| s.trim_end().to_string())
}

/// The connection counts of a running channel.
#[derive(Clone, Default)]
struct Limits {
    /// Connections that have not sent their hello line yet (at most MAX_PENDING).
    pending: Arc<AtomicUsize>,
    /// Clients past the token check (at most MAX_CLIENTS).
    authed: Arc<AtomicUsize>,
}

/// What a client's thread needs of the channel and the app.
struct Channel<'a> {
    app: &'a tauri::AppHandle,
    token: &'a str,
    waiting: &'a Waiting,
    next: &'a AtomicU64,
    connected: &'a Mutex<usize>,
    limits: &'a Limits,
}

/// Serve one connection until it ends; the caller closes it. `pending` is the connection's slot until its hello.
fn serve_client(ch: &Channel, stream: &TcpStream, pending: Slot) {
    let Ok(read) = stream.try_clone() else { return };
    let mut reader = BufReader::new(read);
    // The first line authenticates; nothing else is answered before it (an HTTP request from a web page fails here).
    // A connection that does not send it, in time and short, is closed, and it never takes an agent's place.
    let hello: Option<serde_json::Value> =
        read_hello(&mut reader).and_then(|l| serde_json::from_str(&l).ok());
    drop(pending);
    let given = hello
        .as_ref()
        .and_then(|h| h.get("token"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    if !same(given, ch.token) {
        send(
            stream,
            &serde_json::json!({ "ok": false, "error": "wrong token" }),
        );
        return;
    }
    let Some(_slot) = Slot::take(&ch.limits.authed, MAX_CLIENTS) else {
        send(
            stream,
            &serde_json::json!({ "ok": false, "error": "too many clients" }),
        );
        return;
    };
    let (app, waiting, next) = (ch.app, ch.waiting, ch.next);
    let version = app.package_info().version.to_string();
    if !send(
        stream,
        &serde_json::json!({ "ok": true, "app": "uFSM", "version": version }),
    ) {
        return;
    }
    // counted until this function returns (the client left, or the channel stopped)
    let _connected = Connected::new(app, ch.connected);
    while let Some(line) = read_line(&mut reader) {
        if line.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<serde_json::Value>(&line) else {
            send(
                stream,
                &serde_json::json!({ "id": null, "error": "not JSON" }),
            );
            continue;
        };
        let id = req.get("id").cloned().unwrap_or(serde_json::Value::Null);
        let method = req
            .get("method")
            .and_then(|m| m.as_str())
            .unwrap_or("")
            .to_string();
        let params = req
            .get("params")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        grant_paths(app, &method, &params);
        let rid = next.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, rx) = mpsc::channel();
        if let Ok(mut w) = waiting.lock() {
            w.insert(rid, tx);
        }
        let answer = match app.emit_to("main", "agent-request", AgentRequest { rid, method, params }) {
            Err(e) => Err(format!("the editor window cannot be reached: {e}")),
            Ok(()) => rx.recv_timeout(REPLY_TIMEOUT).unwrap_or_else(|_| {
                Err("the editor did not answer in time; inspect the machine before sending a change again".into())
            }),
        };
        if let Ok(mut w) = waiting.lock() {
            w.remove(&rid);
        }
        let reply = match answer {
            Ok(result) => serde_json::json!({ "id": id, "result": result }),
            Err(error) => serde_json::json!({ "id": id, "error": error }),
        };
        if !send(stream, &reply) {
            break;
        }
    }
}

/// A model an agent opens or saves by an absolute `.ufsm` path becomes reachable for the fs plugin, as a file picked in
/// a dialog would. Nothing else is granted; generated code goes through write_generated next to such a model.
fn grant_paths(app: &tauri::AppHandle, method: &str, params: &serde_json::Value) {
    if method != "tools/call" {
        return;
    }
    let name = params.get("name").and_then(|n| n.as_str()).unwrap_or("");
    if name != "open" && name != "save" {
        return;
    }
    let Some(path) = params
        .get("arguments")
        .and_then(|a| a.get("path"))
        .and_then(|p| p.as_str())
    else {
        return;
    };
    let p = Path::new(path);
    let is_model = p
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("ufsm"));
    if p.is_absolute() && is_model {
        let _ = app.fs_scope().allow_file(p);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A connected pair: the client's end and the server's reader.
    fn pair() -> (TcpStream, BufReader<TcpStream>) {
        let l = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let client = TcpStream::connect(l.local_addr().unwrap()).unwrap();
        let (server, _) = l.accept().unwrap();
        (client, BufReader::new(server))
    }

    #[test]
    fn hello_is_one_line_and_the_next_stays_buffered() {
        let (mut client, mut reader) = pair();
        client
            .write_all(b"{\"token\":\"x\"}\n{\"id\":1}\n")
            .unwrap();
        assert_eq!(
            read_hello(&mut reader).as_deref(),
            Some("{\"token\":\"x\"}")
        );
        assert_eq!(reader.get_ref().read_timeout().unwrap(), None);
        assert_eq!(read_line(&mut reader).as_deref(), Some("{\"id\":1}"));
    }

    #[test]
    fn hello_longer_than_the_limit_is_refused() {
        let (mut client, mut reader) = pair();
        client.write_all(&vec![b'a'; MAX_HELLO + 10]).unwrap();
        client.write_all(b"\n").unwrap();
        assert_eq!(read_hello(&mut reader), None);
    }

    #[test]
    fn a_silent_connection_is_given_up_after_the_timeout() {
        let (_client, mut reader) = pair();
        let t = Instant::now();
        assert_eq!(read_hello(&mut reader), None);
        let took = t.elapsed();
        assert!(took >= HELLO_TIMEOUT - Duration::from_millis(100) && took < HELLO_TIMEOUT * 2);
    }

    #[test]
    fn slots_are_limited_and_given_back() {
        let count = Arc::new(AtomicUsize::new(0));
        let a = Slot::take(&count, 2).unwrap();
        let _b = Slot::take(&count, 2).unwrap();
        assert!(Slot::take(&count, 2).is_none());
        assert_eq!(count.load(Ordering::Acquire), 2);
        drop(a);
        assert!(Slot::take(&count, 2).is_some());
        assert_eq!(count.load(Ordering::Acquire), 1);
    }
}
