//! OIDC login via localhost loopback redirect (RFC 8252 §7.3, D82/NFR-006).
//! The app opens the system browser at the Authentik URL; Authentik redirects to
//! `config.desktopRedirectUri` (e.g. http://127.0.0.1:17890/auth/callback), which this
//! one-shot listener captures and returns to the webview for `signinCallback`.

use std::io::{BufRead, BufReader, Write};
use std::net::TcpListener;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager};

use crate::commands::AppState;

const LOGIN_TIMEOUT: Duration = Duration::from_secs(600);
const READ_TIMEOUT: Duration = Duration::from_secs(10);

const RESPONSE: &str = "HTTP/1.1 200 OK\r\ncontent-type: text/html; charset=utf-8\r\nconnection: close\r\n\r\n<!doctype html><title>Einring</title><p>Sign-in complete — you can return to Einring.</p>";

#[tauri::command]
pub async fn oidc_loopback_login(
    url: String,
    port: u16,
    app: AppHandle,
) -> Result<String, String> {
    // Each attempt supersedes the previous blocked one, freeing the port.
    let gen = app.state::<AppState>().login_gen.fetch_add(1, Ordering::SeqCst) + 1;
    tauri::async_runtime::spawn_blocking(move || loopback_login(&url, port, &app, gen))
        .await
        .map_err(|e| e.to_string())?
}

fn loopback_login(
    url: &str,
    port: u16,
    app: &AppHandle,
    gen: u64,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    // A superseded attempt releases the port asynchronously — retry the bind
    // briefly instead of failing instantly on EADDRINUSE.
    let listener = {
        let mut tries = 0;
        loop {
            match TcpListener::bind(("127.0.0.1", port)) {
                Ok(l) => break l,
                Err(e) => {
                    tries += 1;
                    if tries > 30 || state.login_gen.load(Ordering::SeqCst) != gen {
                        return Err(format!("cannot bind loopback port {port}: {e}"));
                    }
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        }
    };
    open::that(url).map_err(|e| format!("failed to open system browser: {e}"))?;

    listener
        .set_nonblocking(true)
        .map_err(|e| format!("loopback listener error: {e}"))?;
    let deadline = Instant::now() + LOGIN_TIMEOUT;
    loop {
        if Instant::now() > deadline {
            return Err("login timed out".into());
        }
        if state.login_gen.load(Ordering::SeqCst) != gen {
            return Err("superseded by a newer login attempt".into());
        }
        let mut stream = match listener.accept() {
            Ok((s, _)) => s,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            Err(e) => return Err(format!("loopback accept failed: {e}")),
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
        let mut reader = match stream.try_clone() {
            Ok(s) => BufReader::new(s),
            Err(_) => continue,
        };

        // Request line + headers (bodies are not expected on a GET redirect).
        let mut request_line = String::new();
        if reader.read_line(&mut request_line).is_err() {
            continue;
        }
        loop {
            let mut line = String::new();
            match reader.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) if line.trim().is_empty() => break,
                Ok(_) => {}
            }
        }
        let _ = stream.write_all(RESPONSE.as_bytes());
        let _ = stream.flush();

        let path = request_line.split_whitespace().nth(1).unwrap_or("");
        let query = path.split_once('?').map(|(_, q)| q).unwrap_or("");
        // The OIDC response carries `code`/`state` or `error`/`state` in the query.
        if query.contains("code=") || query.contains("error=") {
            return Ok(format!("http://127.0.0.1:{port}{path}"));
        }
    }
}
