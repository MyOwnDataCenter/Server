// My Own Data Center on this computer: a tray icon that says whether the connector is connected,
// and a settings window to choose what the server may do here. The connector (connector/agent.py)
// does the work and keeps running without this app; this app only talks to it, over 127.0.0.1,
// with the token it writes to local.json (readable by this user only).

use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

/// Where "Support My Own Data Center" goes: GitHub Sponsors for the project.
pub const DONATE_URL: &str = "https://github.com/sponsors/MyOwnDataCenter";

fn config_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(home);
        base.join("omarchy-connector")
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).unwrap_or_else(|| home().join(".config"));
        base.join("omarchy-connector")
    }
}

fn home() -> PathBuf {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from).unwrap_or_default()
}

#[derive(Deserialize)]
struct Local {
    port: u16,
    token: String,
}

const NOT_JOINED: &str = "This computer isn’t connected to a My Own Data Center server yet. On your server, open Machines, then Add a computer, and run the command it gives you here.";
const NOT_RUNNING: &str = "The connector isn’t running on this computer. It starts again on its own within a minute, or when you sign in again.";

/// One call to the connector on this computer.
fn agent(method: &str, path: &str, body: Option<Value>) -> Result<Value, String> {
    let dir = config_dir();
    if !dir.join("config.json").exists() {
        return Err(NOT_JOINED.into());
    }
    let raw = std::fs::read_to_string(dir.join("local.json")).map_err(|_| NOT_RUNNING.to_string())?;
    let local: Local = serde_json::from_str(&raw).map_err(|_| NOT_RUNNING.to_string())?;
    let url = format!("http://127.0.0.1:{}{}", local.port, path);
    let req = ureq::request(method, &url)
        .set("Authorization", &format!("Bearer {}", local.token))
        .timeout(Duration::from_secs(5));
    let res = match body {
        Some(b) => req.send_json(b),
        None => req.call(),
    };
    match res {
        Ok(r) => r.into_json::<Value>().map_err(|e| e.to_string()),
        Err(ureq::Error::Status(_, r)) => Err(r
            .into_json::<Value>()
            .ok()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()).map(String::from))
            .unwrap_or_else(|| "The connector said no.".into())),
        Err(_) => Err(NOT_RUNNING.into()),
    }
}

#[tauri::command]
fn status() -> Result<Value, String> {
    agent("GET", "/v1/status", None)
}

#[tauri::command]
fn set_abilities(app: AppHandle, abilities: Value) -> Result<Value, String> {
    let s = agent("POST", "/v1/abilities", Some(json!({ "abilities": abilities })))?;
    refresh(&app, Ok(s.clone()));
    Ok(s)
}

#[tauri::command]
fn set_paused(app: AppHandle, paused: bool) -> Result<Value, String> {
    let s = agent("POST", "/v1/pause", Some(json!({ "paused": paused })))?;
    refresh(&app, Ok(s.clone()));
    Ok(s)
}

#[tauri::command]
fn donate_url() -> &'static str {
    DONATE_URL
}

/// The tray and its menu items that change with the connection.
struct Tray {
    icon: TrayIcon,
    line: MenuItem<tauri::Wry>,
    pause: MenuItem<tauri::Wry>,
    open: MenuItem<tauri::Wry>,
    state: Mutex<String>,
    server: Mutex<String>,
}

fn tray_image(app: &AppHandle, name: &str) -> Option<Image<'static>> {
    let file = app.path().resolve(format!("tray/{name}.png"), tauri::path::BaseDirectory::Resource).ok()?;
    Image::from_path(file).ok()
}

/// What the tray says: "Connected to MODC · 192.168.25.80", "Paused", or why it isn't connected.
pub fn describe(s: &Result<Value, String>) -> (String, String, String) {
    match s {
        Ok(v) if v.get("paused").and_then(Value::as_bool) == Some(true) => ("paused".into(), "Paused: My Own Data Center can’t reach this computer".into(), "Resume connection".into()),
        Ok(v) if v.get("connected").and_then(Value::as_bool) == Some(true) => (
            "connected".into(),
            format!("Connected to MODC · {}", v.get("serverHost").and_then(Value::as_str).unwrap_or("your server")),
            "Pause connection".into(),
        ),
        Ok(v) => (
            "offline".into(),
            format!("Connecting to {}…", v.get("serverHost").and_then(Value::as_str).unwrap_or("your server")),
            "Pause connection".into(),
        ),
        Err(e) if e == NOT_JOINED => ("offline".into(), "Not connected to a server yet".into(), "Pause connection".into()),
        Err(_) => ("offline".into(), "The connector isn’t running".into(), "Pause connection".into()),
    }
}

fn refresh(app: &AppHandle, s: Result<Value, String>) {
    let (state, line, pause) = describe(&s);
    if let Some(tray) = app.try_state::<Tray>() {
        let _ = tray.line.set_text(&line);
        let _ = tray.pause.set_text(&pause);
        let _ = tray.pause.set_enabled(s.is_ok());
        let server = s.as_ref().ok().and_then(|v| v.get("server").and_then(Value::as_str)).unwrap_or("").to_string();
        let _ = tray.open.set_enabled(!server.is_empty());
        *tray.server.lock().unwrap() = server;
        let _ = tray.icon.set_tooltip(Some(&line));
        let mut last = tray.state.lock().unwrap();
        if *last != state {
            // The macOS menu bar takes a black template it tints for light and dark.
            let name = if cfg!(target_os = "macos") { if state == "connected" { "template".to_string() } else { "template-paused".to_string() } } else { state.clone() };
            if let Some(img) = tray_image(app, &name) {
                let _ = if cfg!(target_os = "macos") { tray.icon.set_icon_templated(Some(img)) } else { tray.icon.set_icon(Some(img)) };
            }
            *last = state;
        }
    }
    let _ = app.emit("status", match s {
        Ok(v) => v,
        Err(e) => json!({ "error": e }),
    });
}

fn show_settings(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_settings(app)))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec!["--tray"])))
        .invoke_handler(tauri::generate_handler![status, set_abilities, set_paused, donate_url])
        .setup(|app| {
            // A tray app: no Dock icon on a Mac.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            // Starts with the computer's sign-in from now on. Turned off from the system's own
            // login items, it stays off: this only runs on the first start.
            let first = app.path().app_config_dir().map(|d| d.join("started")).ok();
            if let Some(mark) = first {
                if !mark.exists() {
                    let _ = app.autolaunch().enable();
                    let _ = std::fs::create_dir_all(mark.parent().unwrap());
                    let _ = std::fs::write(&mark, b"1");
                }
            }

            let line = MenuItem::with_id(app, "line", "Looking for the connector…", false, None::<&str>)?;
            let open = MenuItem::with_id(app, "open", "Open My Own Data Center", false, None::<&str>)?;
            let settings = MenuItem::with_id(app, "settings", "Settings…", true, None::<&str>)?;
            let pause = MenuItem::with_id(app, "pause", "Pause connection", false, None::<&str>)?;
            let donate = MenuItem::with_id(app, "donate", "Support My Own Data Center ♥", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit (the connector keeps running)", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let menu = Menu::with_items(app, &[&line, &sep1, &open, &settings, &pause, &sep2, &donate, &quit])?;

            let handle = app.handle().clone();
            let first_icon = tray_image(&handle, if cfg!(target_os = "macos") { "template-paused" } else { "offline" }).unwrap_or_else(|| app.default_window_icon().unwrap().clone());
            let builder = TrayIconBuilder::with_id("modc");
            let builder = if cfg!(target_os = "macos") { builder.icon_templated(first_icon) } else { builder.icon(first_icon) };
            let icon = builder
                .tooltip("My Own Data Center")
                .menu(&menu)
                .show_menu_on_left_click(cfg!(target_os = "macos"))
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        let server = app.state::<Tray>().server.lock().unwrap().clone();
                        if !server.is_empty() {
                            let _ = app.opener().open_url(server, None::<&str>);
                        }
                    }
                    "settings" => show_settings(app),
                    "pause" => {
                        let paused = agent("GET", "/v1/status", None).ok().and_then(|v| v.get("paused").and_then(Value::as_bool)).unwrap_or(false);
                        let s = agent("POST", "/v1/pause", Some(json!({ "paused": !paused })));
                        refresh(app, s);
                    }
                    "donate" => {
                        let _ = app.opener().open_url(DONATE_URL, None::<&str>);
                    }
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    // Windows and Linux: a left click opens settings; the menu is on the right.
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = event {
                        if !cfg!(target_os = "macos") {
                            show_settings(tray.app_handle());
                        }
                    }
                })
                .build(app)?;
            app.manage(Tray { icon, line, pause, open, state: Mutex::new(String::new()), server: Mutex::new(String::new()) });

            // Ask the connector how it's doing every few seconds.
            let poll = app.handle().clone();
            std::thread::spawn(move || loop {
                refresh(&poll, agent("GET", "/v1/status", None));
                std::thread::sleep(Duration::from_secs(4));
            });

            // Opened by hand (not at sign-in): show settings straight away.
            if !std::env::args().any(|a| a == "--tray") {
                show_settings(app.handle());
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the tray icon; Quit is in its menu.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running My Own Data Center");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn says_what_the_tray_shows() {
        let connected = describe(&Ok(json!({ "connected": true, "paused": false, "serverHost": "192.168.25.80" })));
        assert_eq!(connected.0, "connected");
        assert_eq!(connected.1, "Connected to MODC · 192.168.25.80");
        assert_eq!(connected.2, "Pause connection");
        let paused = describe(&Ok(json!({ "connected": false, "paused": true })));
        assert_eq!(paused.0, "paused");
        assert_eq!(paused.2, "Resume connection");
        assert_eq!(describe(&Ok(json!({ "connected": false, "serverHost": "nobilis" }))).1, "Connecting to nobilis…");
        assert_eq!(describe(&Err(NOT_JOINED.into())).1, "Not connected to a server yet");
        assert_eq!(describe(&Err(NOT_RUNNING.into())).1, "The connector isn’t running");
    }
}
