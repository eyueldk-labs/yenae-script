//! Scripts' own windows, tray icons, hotkeys, notifications and clipboard.
//!
//! A script asks the engine; the engine prints `YENAE_UI {json}` lines on its stdout and this
//! module makes the real thing. What happens in them (a click, a menu item, a key press, a
//! view calling the script) goes back to the engine as a JSON line on its stdin. No ports.
//!
//! A window's files are served from disk through the app's own `yenae` scheme
//! (`yenae://localhost/<label>/…`, `http://yenae.localhost/<label>/…` on Windows), and a
//! small bridge in each window (`window.yenae`) talks to the script through `script_msg`.
//! Every item is named by the engine: `s-<run>-<id>`.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

use serde_json::{json, Value};
use tauri::{
    http::{Request, Response},
    image::Image,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, LogicalPosition, LogicalSize, Manager, PhysicalPosition, UriSchemeContext, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_clipboard_manager::ClipboardExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut};
use tauri_plugin_notification::NotificationExt;

use crate::widgets;

/// The scheme script windows are served from.
pub const SCHEME: &str = "yenae";

/// A window's files: its folder, extra files by name, and the shared runtime (React and the view helpers).
struct Served {
    dir: PathBuf,
    files: HashMap<String, PathBuf>,
    runtime: Option<PathBuf>,
}

#[derive(Default)]
pub struct ScriptUi {
    /// label -> what the window serves.
    served: Mutex<HashMap<String, Served>>,
    /// label -> the run that owns it (windows, tray icons and hotkeys).
    owners: Mutex<HashMap<String, String>>,
    /// label -> a script's hotkey.
    hotkeys: Mutex<HashMap<String, Shortcut>>,
    /// Windows that only hide when the person closes them (`runInBackground`).
    run_in_background: Mutex<HashSet<String>>,
}

fn base_url() -> String {
    if cfg!(windows) {
        format!("http://{SCHEME}.localhost")
    } else {
        format!("{SCHEME}://localhost")
    }
}

/// A message from the engine (the JSON after `YENAE_UI `).
pub fn from_engine(app: &AppHandle, line: &str) {
    let Ok(msg) = serde_json::from_str::<Value>(line) else { return };
    let app = app.clone();
    // Windows and tray icons are made on the main thread; don't hold up the engine's output.
    tauri::async_runtime::spawn(async move {
        let req = msg.get("req").and_then(Value::as_u64);
        let result = if s(&msg, "op") == "clipboard" { clipboard(&app, &msg) } else { handle(&app, &msg).map(|_| Value::Null) };
        if let Some(req) = req {
            let (value, error) = match result {
                Ok(v) => (v, None),
                Err(e) => (Value::Null, Some(e)),
            };
            crate::to_engine(&app, &json!({ "t": "reply", "req": req, "error": error, "value": value }));
        } else if let Err(e) = result {
            eprintln!("script ui: {e}");
        }
    });
}

/// Reads the clipboard's text (no `text`), or copies `text` to it.
fn clipboard(app: &AppHandle, msg: &Value) -> Result<Value, String> {
    let cb = app.clipboard();
    match msg.get("text").and_then(Value::as_str) {
        Some(text) => cb.write_text(text).map(|_| Value::Null).map_err(|e| format!("Couldn't copy to the clipboard ({e}).")),
        // Empty, or holding something other than text (an image, files): nothing to read.
        None => Ok(Value::String(cb.read_text().unwrap_or_default())),
    }
}

fn s<'a>(v: &'a Value, key: &str) -> &'a str {
    v.get(key).and_then(Value::as_str).unwrap_or("")
}

fn handle(app: &AppHandle, msg: &Value) -> Result<(), String> {
    let ui = app.state::<ScriptUi>();
    let label = s(msg, "label");
    if !label.is_empty() && !label.starts_with("s-") {
        return Err("bad label".into());
    }
    let err = |e: tauri::Error| e.to_string();
    match s(msg, "op") {
        "window.open" => open_window(app, msg),
        "window.set" => {
            if let Some(w) = app.get_webview_window(label) {
                apply(app, &w, msg.get("options").unwrap_or(&Value::Null)).map_err(err)?;
            }
            Ok(())
        }
        "window.send" => {
            if let Some(w) = app.get_webview_window(label) {
                let m = msg.get("msg").cloned().unwrap_or(Value::Null);
                w.eval(format!("window.__yenae_recv && window.__yenae_recv({m})")).map_err(err)?;
            }
            Ok(())
        }
        "window.focus" => {
            let _ = widgets::reveal(app, label);
            Ok(())
        }
        "window.close" => {
            forget(app, label);
            if let Some(w) = app.get_webview_window(label) {
                let _ = w.destroy();
            }
            Ok(())
        }
        // After an update: still here, as a small update leaves it.
        "tray.open" | "hotkey.open" if restoring(msg) && ui.owners.lock().unwrap().contains_key(label) => Ok(()),
        "tray.open" => open_tray(app, msg),
        "tray.set" => {
            let Some(tray) = app.tray_by_id(label) else { return Ok(()) };
            if let Some(icon) = msg.get("icon").and_then(Value::as_str) {
                tray.set_icon(Some(png(icon)?)).map_err(err)?;
            }
            if let Some(tip) = msg.get("tooltip").and_then(Value::as_str) {
                tray.set_tooltip(Some(tip)).map_err(err)?;
            }
            if let Some(items) = msg.get("menu").and_then(Value::as_array) {
                tray.set_menu(Some(menu(app, label, items).map_err(err)?)).map_err(err)?;
            }
            Ok(())
        }
        "tray.close" => {
            forget(app, label);
            app.remove_tray_by_id(label);
            Ok(())
        }
        "hotkey.open" => {
            let keys = s(msg, "keys");
            let shortcut: Shortcut = keys.parse().map_err(|_| format!("Can't read the keys \"{keys}\". Write them like \"Ctrl+Alt+P\"."))?;
            if app.global_shortcut().is_registered(shortcut) {
                return Err(format!("{keys} is already in use."));
            }
            app.global_shortcut()
                .register(shortcut)
                .map_err(|e| format!("{keys} is taken by another program ({e})."))?;
            ui.hotkeys.lock().unwrap().insert(label.to_string(), shortcut);
            ui.owners.lock().unwrap().insert(label.to_string(), s(msg, "run").to_string());
            Ok(())
        }
        "hotkey.close" => {
            forget(app, label);
            Ok(())
        }
        "notify" => {
            let mut n = app.notification().builder().title(s(msg, "title"));
            if let Some(body) = msg.get("body").and_then(Value::as_str) {
                n = n.body(body);
            }
            n.show().map_err(|e| e.to_string())
        }
        "cleanup" => {
            let run = s(msg, "run");
            let labels: Vec<String> = ui.owners.lock().unwrap().iter().filter(|(_, r)| *r == run).map(|(l, _)| l.clone()).collect();
            for l in labels {
                close_item(app, &l);
            }
            Ok(())
        }
        op => Err(format!("unknown request {op}")),
    }
}

/// The engine is bringing back what an update may have closed.
fn restoring(msg: &Value) -> bool {
    msg.get("restore").and_then(Value::as_bool).unwrap_or(false)
}

/// Where a script's window is, so a full update can put it back.
#[derive(serde::Serialize)]
pub struct Place {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    minimized: bool,
    maximized: bool,
}

/// Every script window's place, by label.
pub fn places(app: &AppHandle) -> HashMap<String, Place> {
    let place = |w: &WebviewWindow| -> tauri::Result<Place> {
        let scale = w.scale_factor()?;
        let at: LogicalPosition<f64> = w.outer_position()?.to_logical(scale);
        let size: LogicalSize<f64> = w.inner_size()?.to_logical(scale);
        Ok(Place { x: at.x, y: at.y, width: size.width, height: size.height, minimized: w.is_minimized()?, maximized: w.is_maximized()? })
    };
    script_windows(app).filter_map(|(label, w)| Some((label, place(&w).ok()?))).collect()
}

/// Whether the person can see a script's window.
pub fn any_visible(app: &AppHandle) -> bool {
    script_windows(app).any(|(_, w)| w.is_visible().unwrap_or(true) && !w.is_minimized().unwrap_or(false))
}

fn script_windows(app: &AppHandle) -> impl Iterator<Item = (String, WebviewWindow)> {
    app.webview_windows().into_iter().filter(|(label, _)| label.starts_with("s-"))
}

/// Removes an item's bookkeeping (and a hotkey's registration).
fn forget(app: &AppHandle, label: &str) {
    let ui = app.state::<ScriptUi>();
    ui.owners.lock().unwrap().remove(label);
    ui.served.lock().unwrap().remove(label);
    ui.run_in_background.lock().unwrap().remove(label);
    widgets::gone(app, label);
    let key = ui.hotkeys.lock().unwrap().remove(label);
    if let Some(k) = key {
        let _ = app.global_shortcut().unregister(k);
    }
}

/// Closes whatever the label names.
fn close_item(app: &AppHandle, label: &str) {
    forget(app, label);
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.destroy();
    }
    app.remove_tray_by_id(label);
}

/// Closes everything scripts opened (the engine stopped).
pub fn close_all(app: &AppHandle) {
    let labels: Vec<String> = app.state::<ScriptUi>().owners.lock().unwrap().keys().cloned().collect();
    for l in labels {
        close_item(app, &l);
    }
}

/// A script's hotkey was pressed. Returns false when it isn't one of theirs.
pub fn hotkey_pressed(app: &AppHandle, shortcut: &Shortcut) -> bool {
    let label = app.state::<ScriptUi>().hotkeys.lock().unwrap().iter().find(|(_, k)| k.id() == shortcut.id()).map(|(l, _)| l.clone());
    match label {
        Some(label) => {
            crate::to_engine(app, &json!({ "t": "hotkey", "label": label }));
            true
        }
        None => false,
    }
}

/// The person (or the view) asked a script window to close. Returns true when it was only
/// hidden instead, because its script keeps running in the background (`runInBackground`).
pub fn close_requested(app: &AppHandle, window: &tauri::Window) -> bool {
    let label = window.label();
    if !app.state::<ScriptUi>().run_in_background.lock().unwrap().contains(label) {
        return false;
    }
    let _ = window.hide();
    widgets::hidden(app, label);
    crate::to_engine(app, &json!({ "t": "hidden", "label": label }));
    true
}

/// A script window closed (by the person, or by the script).
pub fn window_closed(app: &AppHandle, label: &str) {
    let ui = app.state::<ScriptUi>();
    let was_open = ui.owners.lock().unwrap().contains_key(label);
    forget(app, label);
    if was_open {
        crate::to_engine(app, &json!({ "t": "closed", "label": label }));
    }
}

fn open_window(app: &AppHandle, msg: &Value) -> Result<(), String> {
    let ui = app.state::<ScriptUi>();
    let label = s(msg, "label");
    let opts = msg.get("options").cloned().unwrap_or(Value::Null);
    let init = msg.get("init").cloned().unwrap_or(Value::Null);
    let restoring = restoring(msg);
    // The same window again: show it with the new options.
    if let Some(w) = app.get_webview_window(label) {
        if restoring {
            // It stayed open through the update; only the files it shares are the new version's.
            if let Some(served) = ui.served.lock().unwrap().get_mut(label) {
                served.runtime = msg.get("runtime").and_then(Value::as_str).map(PathBuf::from);
            }
            return Ok(());
        }
        apply(app, &w, &opts).map_err(|e| e.to_string())?;
        let _ = widgets::reveal(app, label);
        return Ok(());
    }
    if restoring && crate::closed_meanwhile(app, label) {
        return Ok(());
    }
    let url = if let Some(u) = msg.get("url").and_then(Value::as_str) {
        WebviewUrl::External(u.parse().map_err(|_| format!("Bad web address: {u}"))?)
    } else {
        let dir = PathBuf::from(s(msg, "dir"));
        let files = msg
            .get("files")
            .and_then(Value::as_object)
            .map(|m| m.iter().filter_map(|(k, v)| Some((k.clone(), PathBuf::from(v.as_str()?)))).collect())
            .unwrap_or_default();
        let runtime = msg.get("runtime").and_then(Value::as_str).map(PathBuf::from);
        ui.served.lock().unwrap().insert(label.to_string(), Served { dir, files, runtime });
        let entry = s(msg, "entry");
        let u = format!("{}/{label}/{}", base_url(), if entry.is_empty() { "index.html" } else { entry });
        WebviewUrl::CustomProtocol(u.parse().map_err(|_| "Bad view address".to_string())?)
    };
    let size = pair(&opts, "size").unwrap_or((380.0, 480.0));
    let mut b = WebviewWindowBuilder::new(app, label, url)
        .title(opts.get("title").and_then(Value::as_str).unwrap_or("Script"))
        .inner_size(size.0, size.1)
        .visible(false)
        .decorations(opts.get("frame").and_then(Value::as_bool).unwrap_or(true))
        .always_on_top(opts.get("onTop").and_then(Value::as_bool).unwrap_or(false))
        .resizable(opts.get("resizable").and_then(Value::as_bool).unwrap_or(true))
        .skip_taskbar(opts.get("skipTaskbar").and_then(Value::as_bool).unwrap_or(false));
    if let Some((w, h)) = pair(&opts, "minSize") {
        b = b.min_inner_size(w, h);
    }
    if init.get("transparent").and_then(Value::as_bool).unwrap_or(false) {
        b = b.transparent(true);
    }
    if msg.get("url").is_none() {
        b = b.initialization_script(bridge_js(&init));
    }
    if let Some(icon) = app.default_window_icon() {
        b = b.icon(icon.clone()).map_err(|e| e.to_string())?;
    }
    ui.owners.lock().unwrap().insert(label.to_string(), s(msg, "run").to_string());
    if opts.get("runInBackground").and_then(Value::as_bool).unwrap_or(false) {
        ui.run_in_background.lock().unwrap().insert(label.to_string());
    }
    let visible = opts.get("visible").and_then(Value::as_bool).unwrap_or(true);
    // The person keeps this one in the widgets panel, on top or on the taskbar.
    let framed = widgets::opening(app, label, msg, &opts, size);
    let place_before = msg.get("place").filter(|_| restoring && !framed);
    if restoring && !framed {
        // Not in the way of what the person is doing now.
        b = b.focused(false).visible(visible);
    }
    if let Some(p) = place_before {
        let n = |key: &str| p.get(key).and_then(Value::as_f64).unwrap_or(0.0);
        let was = |key: &str| p.get(key).and_then(Value::as_bool).unwrap_or(false);
        // Windows keeps minimized windows far off the screen: those are centered instead. A
        // maximized one has its screen's size, not the one it goes back to.
        b = match (was("minimized"), was("maximized")) {
            (true, _) => b.center(),
            (_, true) => b.position(n("x"), n("y")).maximized(!visible),
            _ => b.position(n("x"), n("y")).inner_size(n("width"), n("height")),
        };
    }
    let front = in_front();
    let w = match b.build() {
        Ok(w) => w,
        Err(e) => {
            forget(app, label);
            return Err(e.to_string());
        }
    };
    if framed {
        let quiet = restoring || msg.pointer("/widget/quiet").and_then(Value::as_bool).unwrap_or(false);
        return widgets::opened(app, label, quiet).map_err(|e| e.to_string());
    }
    if let Some(p) = place_before {
        let was = |key: &str| visible && p.get(key).and_then(Value::as_bool).unwrap_or(false);
        // Not through the builder, as for a hidden one: opening without focus undoes it.
        if was("maximized") {
            let _ = w.maximize();
        }
        if was("minimized") {
            minimize_quietly(&w);
        }
        give_back_front(&w, front);
        return Ok(());
    }
    place(app, &w, opts.get("at").unwrap_or(&json!("center")), Some(size));
    if visible && !restoring {
        let _ = w.show();
        let _ = w.set_focus();
    }
    Ok(())
}

/// Minimizes a window. Windows' usual way also brings the next window to the front, which could
/// be another one just reopened.
#[cfg(windows)]
fn minimize_quietly(w: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_SHOWMINNOACTIVE};
    if let Ok(hwnd) = w.hwnd() {
        unsafe { ShowWindow(hwnd.0, SW_SHOWMINNOACTIVE) };
    }
}
#[cfg(not(windows))]
fn minimize_quietly(w: &WebviewWindow) {
    let _ = w.minimize();
}

/// The window the person is in, whichever program it belongs to.
#[cfg(windows)]
fn in_front() -> isize {
    unsafe { windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow() as isize }
}
#[cfg(not(windows))]
fn in_front() -> isize {
    0
}

/// Windows can't open a window maximized without bringing it to the front: hands that back.
#[cfg(windows)]
fn give_back_front(w: &WebviewWindow, before: isize) {
    use windows_sys::Win32::UI::WindowsAndMessaging::SetForegroundWindow;
    if before != 0 && w.hwnd().is_ok_and(|h| h.0 as isize == in_front()) {
        unsafe { SetForegroundWindow(before as _) };
    }
}
#[cfg(not(windows))]
fn give_back_front(_: &WebviewWindow, _: isize) {}

fn pair(v: &Value, key: &str) -> Option<(f64, f64)> {
    let a = v.get(key)?.as_array()?;
    Some((a.first()?.as_f64()?, a.get(1)?.as_f64()?))
}

/// Changes an open window's options.
fn apply(app: &AppHandle, w: &WebviewWindow, o: &Value) -> tauri::Result<()> {
    if widgets::changing(app, w.label(), o)? {
        return Ok(());
    }
    if let Some(t) = o.get("title").and_then(Value::as_str) {
        w.set_title(t)?;
    }
    if let Some((a, b)) = pair(o, "size") {
        w.set_size(LogicalSize::new(a, b))?;
    }
    if let Some((a, b)) = pair(o, "minSize") {
        w.set_min_size(Some(LogicalSize::new(a, b)))?;
    }
    if let Some(v) = o.get("onTop").and_then(Value::as_bool) {
        w.set_always_on_top(v)?;
    }
    if let Some(v) = o.get("resizable").and_then(Value::as_bool) {
        w.set_resizable(v)?;
    }
    if let Some(v) = o.get("skipTaskbar").and_then(Value::as_bool) {
        w.set_skip_taskbar(v)?;
    }
    if let Some(at) = o.get("at") {
        place(app, w, at, pair(o, "size"));
    }
    match o.get("visible").and_then(Value::as_bool) {
        Some(true) => {
            w.show()?;
            w.set_focus()?;
        }
        Some(false) => w.hide()?,
        None => {}
    }
    Ok(())
}

/// Puts a window at "center", a corner of the screen's free area, the cursor, or { x, y }.
/// `size` is the size just asked for: a window not shown yet may not know its own.
pub fn place(app: &AppHandle, w: &WebviewWindow, at: &Value, size: Option<(f64, f64)>) {
    if let (Some(x), Some(y)) = (at.get("x").and_then(Value::as_f64), at.get("y").and_then(Value::as_f64)) {
        let _ = w.set_position(LogicalPosition::new(x, y));
        return;
    }
    let at = at.as_str().unwrap_or("center");
    let cursor = app.cursor_position().ok();
    let monitor = if at == "cursor" { cursor.and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten()) } else { None }
        .or_else(|| w.current_monitor().ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else { return };
    let area = m.work_area();
    let (ax, ay, aw, ah) = (area.position.x, area.position.y, area.size.width as i32, area.size.height as i32);
    let scale = m.scale_factor();
    let asked = size.map(|(a, b)| ((a * scale) as i32, (b * scale) as i32)).unwrap_or((0, 0));
    let outer = w.outer_size().map(|s| (s.width as i32, s.height as i32)).unwrap_or((0, 0));
    let (ww, wh) = (outer.0.max(asked.0), outer.1.max(asked.1));
    let gap = (16.0 * scale) as i32;
    let (x, y) = match at {
        "top-left" => (ax + gap, ay + gap),
        "top-right" => (ax + aw - ww - gap, ay + gap),
        "bottom-left" => (ax + gap, ay + ah - wh - gap),
        "bottom-right" => (ax + aw - ww - gap, ay + ah - wh - gap),
        "cursor" => match cursor {
            Some(c) => ((c.x as i32).clamp(ax, ax + aw - ww), (c.y as i32).clamp(ay, ay + ah - wh)),
            None => (ax + (aw - ww) / 2, ay + (ah - wh) / 2),
        },
        _ => (ax + (aw - ww) / 2, ay + (ah - wh) / 2),
    };
    let _ = w.set_position(PhysicalPosition::new(x, y));
}

fn png(b64: &str) -> Result<Image<'static>, String> {
    let bytes = base64_decode(b64).ok_or("Bad icon")?;
    Image::from_bytes(&bytes).map(|i| i.to_owned()).map_err(|e| format!("Can't read the icon: {e}"))
}

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let val = |c: u8| -> Option<u32> {
        Some(match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32)
    };
    let bytes: Vec<u8> = s.bytes().filter(|c| !c.is_ascii_whitespace() && *c != b'=').collect();
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut n = 0u32;
        for (i, c) in chunk.iter().enumerate() {
            n |= val(*c)? << (18 - 6 * i);
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Some(out)
}

/// A tray icon's menu. Item ids are `<label>:<index>`, so the menu events find their script.
fn menu(app: &AppHandle, label: &str, items: &[Value]) -> tauri::Result<Menu<tauri::Wry>> {
    let menu = Menu::new(app)?;
    for (i, it) in items.iter().enumerate() {
        if it.get("separator").and_then(Value::as_bool).unwrap_or(false) {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
            continue;
        }
        let text = s(it, "label").replace('&', "&&");
        let enabled = it.get("enabled").and_then(Value::as_bool).unwrap_or(true);
        let id = format!("{label}:{i}");
        match it.get("checked").and_then(Value::as_bool) {
            Some(c) => menu.append(&CheckMenuItem::with_id(app, id, text, enabled, c, None::<&str>)?)?,
            None => menu.append(&MenuItem::with_id(app, id, text, enabled, None::<&str>)?)?,
        }
    }
    Ok(menu)
}

fn open_tray(app: &AppHandle, msg: &Value) -> Result<(), String> {
    let label = s(msg, "label").to_string();
    let err = |e: tauri::Error| e.to_string();
    app.remove_tray_by_id(&label);
    let mut b = TrayIconBuilder::with_id(&label).icon(png(s(msg, "icon"))?).show_menu_on_left_click(false);
    if let Some(tip) = msg.get("tooltip").and_then(Value::as_str) {
        b = b.tooltip(tip);
    }
    if let Some(items) = msg.get("menu").and_then(Value::as_array) {
        b = b.menu(&menu(app, &label, items).map_err(err)?);
    }
    let own = format!("{label}:");
    let click_label = label.clone();
    b.on_menu_event(move |app, e| {
        if let Some(i) = e.id.as_ref().strip_prefix(&own).and_then(|i| i.parse::<u64>().ok()) {
            let label = own.trim_end_matches(':');
            crate::to_engine(app, &json!({ "t": "tray", "label": label, "kind": "menu", "item": i }));
        }
    })
    .on_tray_icon_event(move |tray, e| {
        if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, .. } = e {
            crate::to_engine(tray.app_handle(), &json!({ "t": "tray", "label": click_label, "kind": "click" }));
        }
    })
    .build(app)
    .map_err(err)?;
    app.state::<ScriptUi>().owners.lock().unwrap().insert(label, s(msg, "run").to_string());
    Ok(())
}

/// A script window's bridge to its script: `window.yenae` (see `@yenae/script/view`).
fn bridge_js(init: &Value) -> String {
    format!(
        r#"(() => {{
  if (window.yenae) return;
  const init = {init};
  window.__YENAE_INIT__ = init;
  const root = () => document.documentElement;
  const dark = window.matchMedia("(prefers-color-scheme: dark)");
  const look = () => {{ const r = root(); if (!r) return; r.classList.toggle("dark", dark.matches); r.classList.toggle("transparent", !!init.transparent); }};
  look();
  dark.addEventListener("change", look);
  document.addEventListener("DOMContentLoaded", () => {{
    look();
    // A plain HTML window gets the app's theme too, unless it turned it off.
    if (init.html && init.theme !== false) {{ const l = document.createElement("link"); l.rel = "stylesheet"; l.href = "_theme.css"; document.head.prepend(l); }}
  }});
  const send = (msg) => window.__TAURI_INTERNALS__.invoke("script_msg", {{ msg }});
  const listeners = new Map();
  const fire = (name, data) => (listeners.get(name) || []).slice().forEach((f) => {{ try {{ f(data); }} catch (e) {{ console.error(e); }} }});
  const calls = new Map();
  // Not from 1: after an update, answers to the window's earlier self can still come.
  let next = Date.now();
  const bridge = {{
    state: init.state,
    api: new Proxy({{}}, {{
      get: (_, name) => typeof name !== "string" || name === "then" || name === "toJSON" ? undefined : (data) =>
        new Promise((resolve, reject) => {{ const id = next++; calls.set(id, {{ resolve, reject }}); send({{ kind: "call", id, name, data: data === undefined ? null : data }}); }}),
    }}),
    on(name, fn) {{
      const list = listeners.get(name) || [];
      list.push(fn);
      listeners.set(name, list);
      return () => listeners.set(name, (listeners.get(name) || []).filter((f) => f !== fn));
    }},
    emit(name, data) {{ send({{ kind: "emit", name, data: data === undefined ? null : data }}); }},
    window: {{ close: () => send({{ kind: "close" }}), minimize: () => send({{ kind: "minimize" }}), startDrag: () => send({{ kind: "drag" }}) }},
  }};
  window.__yenae_recv = (m) => {{
    if (m.kind === "state") {{ bridge.state = m.state; fire("state", m.state); }}
    else if (m.kind === "emit") fire(m.name, m.data);
    else if (m.kind === "reply") {{
      const c = calls.get(m.call);
      if (!c) return;
      calls.delete(m.call);
      if (m.error != null) c.reject(new Error(m.error)); else c.resolve(m.value);
    }}
  }};
  window.yenae = bridge;
  // A frameless window moves by its drag areas (data-drag), not by their buttons and fields.
  document.addEventListener("mousedown", (e) => {{
    const t = e.target;
    if (e.button !== 0 || !t || !t.closest || !t.closest("[data-drag]")) return;
    if (t.closest("button, input, select, textarea, a, [data-no-drag]")) return;
    e.preventDefault();
    bridge.window.startDrag();
  }});
  send({{ kind: "hello" }});
}})();"#
    )
}

/// A script window's view talking to its script (or asking for its own window to close, …).
#[tauri::command]
pub fn script_msg(app: AppHandle, window: WebviewWindow, msg: Value) {
    let label = window.label().to_string();
    if !app.state::<ScriptUi>().owners.lock().unwrap().contains_key(&label) {
        return;
    }
    let kind = s(&msg, "kind");
    if matches!(kind, "minimize" | "drag") && widgets::asked(&app, &label, kind) {
        return;
    }
    match kind {
        "close" => {
            let _ = window.close();
        }
        "minimize" => {
            let _ = window.minimize();
        }
        "drag" => {
            let _ = window.start_dragging();
        }
        "hello" | "call" | "emit" => crate::to_engine(&app, &json!({ "t": "view", "label": label, "msg": msg })),
        _ => {}
    }
}

/// Serves script windows' files: `/<label>/<path>` from the window's folder, `/_runtime/…` from the runtime.
pub fn serve(ctx: UriSchemeContext<'_, tauri::Wry>, req: Request<Vec<u8>>) -> Response<Cow<'static, [u8]>> {
    let not_found = || Response::builder().status(404).body(Cow::Borrowed(&b""[..])).unwrap();
    let path = percent_decode(req.uri().path());
    let mut parts = path.trim_start_matches('/').splitn(2, '/');
    let (Some(first), rest) = (parts.next(), parts.next().unwrap_or("")) else { return not_found() };
    let ui = ctx.app_handle().state::<ScriptUi>();
    let served = ui.served.lock().unwrap();
    let file = if first == "_runtime" {
        // Any window's runtime: they all share one.
        served.values().find_map(|s| s.runtime.clone()).and_then(|r| inside(&r, rest))
    } else {
        // The view's own page asks for /_runtime/… by absolute path, so first is a label here.
        served.get(first).and_then(|s| s.files.get(rest).cloned().or_else(|| inside(&s.dir, if rest.is_empty() { "index.html" } else { rest })))
    };
    drop(served);
    let Some(file) = file else { return not_found() };
    match std::fs::read(&file) {
        Ok(bytes) => Response::builder()
            .header("Content-Type", mime(&file))
            .header("Cache-Control", "no-cache")
            .body(Cow::Owned(bytes))
            .unwrap(),
        Err(_) => not_found(),
    }
}

/// `rel` inside `dir`, refusing anything that climbs out of it.
fn inside(dir: &Path, rel: &str) -> Option<PathBuf> {
    let rel = Path::new(rel);
    if rel.components().any(|c| !matches!(c, Component::Normal(_))) {
        return None;
    }
    Some(dir.join(rel))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(v) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn mime(p: &Path) -> &'static str {
    match p.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" | "map" => "application/json",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "wasm" => "application/wasm",
        "txt" => "text/plain; charset=utf-8",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "mp4" => "video/mp4",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_base64_and_percent_escapes() {
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode("aGk=").unwrap(), b"hi");
        assert_eq!(percent_decode("/a%20b/c%2Ed"), "/a b/c.d");
        assert_eq!(percent_decode("/x%"), "/x%");
    }

    #[test]
    fn serves_only_inside_the_folder() {
        assert!(inside(Path::new("/w"), "a/b.js").is_some());
        assert!(inside(Path::new("/w"), "../etc/passwd").is_none());
        assert!(inside(Path::new("/w"), "/etc/passwd").is_none());
    }
}
