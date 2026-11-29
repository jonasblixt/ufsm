// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Jonas Blixt <jonas@blxt.se>

//! The agent control channel: `ufsm mcp` (the MCP server AI agents talk to) reaches the running editor through it, so
//! an agent's edits land in the open machine as undo steps the user sees (docs/mcp.md).
//!
//! It is off until the user turns on Settings › Agents. Then the shell listens on 127.0.0.1 only (port 27870, or a
//! free one), with a token made fresh at every start and written, with the port, to `control/token` and
//! `control/current.port` in the config folder (readable by the user's account only). A client's first line must be
//! `{"hello": ..., "token": ...}`; anything else closes the connection. After that every line is a request
//! `{"id", "method", "params"}`. The shell hands it to the webview (event `agent-request`), which runs it on the
//! active machine with the same core functions as the headless server and answers through `agents_reply`; the shell
//! writes `{"id", "result"}` or `{"id", "error"}` back. Models an agent opens or saves by path are added to the fs
//! plugin's scope, as if the user had picked them in a dialog.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::net::{Shutdown, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

use tauri::{Emitter, Manager};
use tauri_plugin_fs::FsExt;

/// The port tried first; when it is taken the OS picks one (the port file says which).
const DEFAULT_PORT: u16 = 27870;
/// Clients served at once.
const MAX_CLIENTS: usize = 8;
/// How long a request may take in the webview before the client is told it did not answer.
const REPLY_TIMEOUT: Duration = Duration::from_secs(300);
/// The longest line a client may send (a batch of commands is a few kB).
const MAX_LINE: usize = 16 * 1024 * 1024;

type Waiting = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<serde_json::Value, String>>>>>;

/// The channel while it listens.
struct Running {
    port: u16,
    stop: Arc<AtomicBool>,
    clients: Arc<Mutex<Vec<TcpStream>>>,
}

/// Managed state: the running channel, and the requests waiting for the webview's answer.
#[derive(Default)]
pub struct AgentControl {
    running: Mutex<Option<Running>>,
    waiting: Waiting,
    next: Arc<AtomicU64>,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    port: u16,
    /// The folder holding the port and token files.
    folder: String,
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
    f.write_all(text.as_bytes()).map_err(fail)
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
        return Ok(AgentStatus {
            port: r.port,
            folder: dir.display().to_string(),
        });
    }
    let listener = TcpListener::bind(("127.0.0.1", DEFAULT_PORT))
        .or_else(|_| TcpListener::bind(("127.0.0.1", 0)))
        .map_err(|e| format!("cannot listen on 127.0.0.1: {e}"))?;
    let port = listener.local_addr().map_err(|e| e.to_string())?.port();
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let token = new_token()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("{}: {e}", dir.display()))?;
    write_private(&dir.join("token"), &token)?;
    write_private(&dir.join("current.port"), &port.to_string())?;

    let stop = Arc::new(AtomicBool::new(false));
    let clients: Arc<Mutex<Vec<TcpStream>>> = Arc::default();
    let (stop2, clients2, waiting, next) = (
        stop.clone(),
        clients.clone(),
        control.waiting.clone(),
        control.next.clone(),
    );
    let count = Arc::new(AtomicUsize::new(0));
    std::thread::spawn(move || {
        while !stop2.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    if count.load(Ordering::Relaxed) >= MAX_CLIENTS {
                        let _ = writeln!(&stream, r#"{{"ok":false,"error":"too many clients"}}"#);
                        continue;
                    }
                    let _ = stream.set_nonblocking(false);
                    if let Ok(clone) = stream.try_clone() {
                        if let Ok(mut list) = clients2.lock() {
                            list.push(clone);
                        }
                    }
                    let (app, token, waiting, next, count) = (
                        app.clone(),
                        token.clone(),
                        waiting.clone(),
                        next.clone(),
                        count.clone(),
                    );
                    count.fetch_add(1, Ordering::Relaxed);
                    std::thread::spawn(move || {
                        serve_client(&app, stream, &token, &waiting, &next);
                        count.fetch_sub(1, Ordering::Relaxed);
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
        stop,
        clients,
    });
    Ok(AgentStatus {
        port,
        folder: dir.display().to_string(),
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
                for c in list.iter() {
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

fn serve_client(
    app: &tauri::AppHandle,
    stream: TcpStream,
    token: &str,
    waiting: &Waiting,
    next: &AtomicU64,
) {
    let Ok(read) = stream.try_clone() else { return };
    let mut reader = BufReader::new(read);
    // The first line authenticates; nothing else is answered before it (an HTTP request from a web page fails here).
    let hello: Option<serde_json::Value> =
        read_line(&mut reader).and_then(|l| serde_json::from_str(&l).ok());
    let given = hello
        .as_ref()
        .and_then(|h| h.get("token"))
        .and_then(|t| t.as_str())
        .unwrap_or("");
    if !same(given, token) {
        send(
            &stream,
            &serde_json::json!({ "ok": false, "error": "wrong token" }),
        );
        let _ = stream.shutdown(Shutdown::Both);
        return;
    }
    let version = app.package_info().version.to_string();
    if !send(
        &stream,
        &serde_json::json!({ "ok": true, "app": "uFSM", "version": version }),
    ) {
        return;
    }
    while let Some(line) = read_line(&mut reader) {
        if line.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<serde_json::Value>(&line) else {
            send(
                &stream,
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
        if !send(&stream, &reply) {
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
