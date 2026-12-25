//! The desktop shell: a window, a tray icon, a global hotkey, autostart and updates, and
//! scripts' own windows, tray icons and hotkeys (script_ui.rs). All script work happens in
//! the engine, a Bun process started here as a sidecar.

mod script_ui;
mod taskbar;
mod updates;
mod widgets;

use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, RwLock,
};
use std::time::{Duration, Instant};

use tauri::{
    menu::{Menu, MenuItem},
    path::BaseDirectory,
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use updates::Updates;

/// Toggles the window from anywhere.
const HOTKEY: &str = "CommandOrControl+Shift+Space";

struct Running {
    /// Held so the engine's stdin stays open; the engine exits when it closes.
    child: CommandChild,
    pid: u32,
    exited: Arc<AtomicBool>,
}

#[derive(Default)]
struct Engine {
    /// `{ port, token, workspace }` once the engine prints YENAE_READY.
    info: Mutex<Option<serde_json::Value>>,
    running: Mutex<Option<Running>>,
    exited: Mutex<Option<Arc<AtomicBool>>>,
    /// How the last engine process ended (3: its port was taken).
    exit_code: Mutex<Option<i32>>,
    /// The engine's last messages, shown if it can't start (also kept in engine.log).
    log: Mutex<std::collections::VecDeque<String>>,
    /// Set when the engine couldn't be started after retrying.
    failed: Mutex<Option<String>>,
    /// During an update: what happens in scripts' windows, for the next engine. Their scripts
    /// keep running, so the windows stay too.
    held: Mutex<Option<Vec<serde_json::Value>>>,
}

/// The tray's right-click menu: Scripts, grouped by package as on the home screen (one
/// click runs one), then Show and Quit.
fn tray_menu(app: &AppHandle, items: &[TrayItem]) -> tauri::Result<Menu<tauri::Wry>> {
    use tauri::image::Image;
    use tauri::menu::{IconMenuItem, PredefinedMenuItem, Submenu};
    let folder_icon = || Image::new(include_bytes!("../icons/tray/folder.rgba"), 32, 32);
    let script_icon = || Image::new(include_bytes!("../icons/tray/script.rgba"), 32, 32);
    // "&" marks a keyboard accelerator in Windows menus; double it to show one.
    let label = |s: &str| s.replace('&', "&&");
    // A script with presets opens a small menu: its last values, then each preset.
    let script_entry = |s: &TrayScript| -> tauri::Result<Box<dyn tauri::menu::IsMenuItem<tauri::Wry>>> {
        if s.presets.is_empty() {
            return Ok(Box::new(IconMenuItem::with_id(app, format!("run:{}", s.id), label(&s.name), true, Some(script_icon()), None::<&str>)?));
        }
        let sub = Submenu::new(app, label(&s.name), true)?;
        let _ = sub.set_icon(Some(script_icon()));
        sub.append(&MenuItem::with_id(app, format!("run:{}", s.id), "Last values", true, None::<&str>)?)?;
        for (i, p) in s.presets.iter().enumerate().take(20) {
            sub.append(&MenuItem::with_id(app, format!("preset:{i}:{}", s.id), label(p), true, None::<&str>)?)?;
        }
        Ok(Box::new(sub))
    };
    let menu = Menu::new(app)?;
    if !items.is_empty() {
        let scripts = Submenu::with_id(app, "scripts", "Scripts", true)?;
        for it in items.iter().take(60) {
            match it {
                TrayItem::Script(s) => scripts.append(script_entry(s)?.as_ref())?,
                TrayItem::Folder { name, scripts: inner } => {
                    let sub = Submenu::new(app, label(name), true)?;
                    let _ = sub.set_icon(Some(folder_icon()));
                    for s in inner.iter().take(60) {
                        sub.append(script_entry(s)?.as_ref())?;
                    }
                    scripts.append(&sub)?;
                }
            }
        }
        menu.append(&scripts)?;
        menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    if widgets::available() {
        // Linux tells no clicks on the icon, so this is the way to them there.
        menu.append(&MenuItem::with_id(app, "widgets", "Widgets", true, None::<&str>)?)?;
    }
    menu.append(&MenuItem::with_id(app, "show", "Show", true, None::<&str>)?)?;
    menu.append(&MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?)?;
    Ok(menu)
}

#[derive(serde::Deserialize, Clone)]
struct TrayScript {
    id: String,
    name: String,
    #[serde(default)]
    presets: Vec<String>,
}

#[derive(serde::Deserialize, Clone)]
#[serde(tag = "type", rename_all = "lowercase")]
enum TrayItem {
    Script(TrayScript),
    Folder { name: String, scripts: Vec<TrayScript> },
}

/// The window keeps the tray's Scripts menu in step with the home screen.
#[tauri::command]
fn set_tray_scripts(app: AppHandle, items: Vec<TrayItem>) {
    if let (Some(tray), Ok(menu)) = (app.tray_by_id("tray"), tray_menu(&app, &items)) {
        let _ = tray.set_menu(Some(menu));
    }
}

/// A script run from the tray that needs input: bring the window forward.
#[tauri::command]
fn show_window(app: AppHandle) {
    show_main(&app);
}


/// Where the window waits: starting, ready, or failed (with why and the engine's last words).
#[tauri::command]
fn engine_status(app: AppHandle) -> serde_json::Value {
    let e = app.state::<Engine>();
    let ready = e.info.lock().unwrap().is_some();
    let failed = e.failed.lock().unwrap().clone();
    let log: Vec<String> = e.log.lock().unwrap().iter().cloned().collect();
    serde_json::json!({
        "ready": ready,
        "failed": failed,
        "log": log,
        "version": app.package_info().version.to_string(),
        "logFile": app.path().app_data_dir().map(|d| d.join("engine.log").to_string_lossy().to_string()).unwrap_or_default(),
    })
}

/// "Try again" on the window's error: start the engine afresh.
#[tauri::command]
async fn restart_engine(app: AppHandle) {
    stop_engine(&app);
    start_engine_supervised(app).await;
}

/// Starts the engine and makes sure it comes up. If it exits because its port is taken
/// (an engine left over from before an update or a crash), that leftover is stopped and
/// it tries again; a slow first start (a virus scan of a freshly installed Bun) is waited for.
pub(crate) async fn start_engine_supervised(app: AppHandle) {
    let engine = app.state::<Engine>();
    *engine.failed.lock().unwrap() = None;
    for attempt in 1..=3 {
        start_engine(&app);
        let start = Instant::now();
        loop {
            if engine.info.lock().unwrap().is_some() {
                return;
            }
            if engine_exited(&app) || start.elapsed() > Duration::from_secs(45) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let code = *engine.exit_code.lock().unwrap();
        log_line(&app, &format!("engine didn't start (attempt {attempt}, exit {code:?})"));
        // Not stop_engine: scripts it took over after an update go on to the next one.
        kill_engine(&app);
        // A leftover engine (from before an update or a crash) can hold the database or the
        // port: stop it whatever the error was.
        kill_stale_engines(&app);
        tokio::time::sleep(Duration::from_millis(500 * attempt as u64)).await;
    }
    let reason = {
        let log = engine.log.lock().unwrap();
        if log.iter().any(|l| l.contains("couldn't launch the engine")) {
            "Part of Yenae Script is missing or blocked. Download it again from the website and install it over this one.".to_string()
        } else {
            "The background engine didn't start.".to_string()
        }
    };
    *engine.failed.lock().unwrap() = Some(reason);
}

/// Stops engines this app started earlier that are still running (they hold its port).
/// Engines are recognised by the data folder they were given, wherever they were installed.
fn kill_stale_engines(app: &AppHandle) {
    let Ok(data) = app.path().app_data_dir() else { return };
    let data = data.to_string_lossy().to_string();
    let Some(sys) = processes() else { return };
    for (pid, p) in sys.processes() {
        let cmd: Vec<String> = p.cmd().iter().map(|a| a.to_string_lossy().to_string()).collect();
        let is_engine = cmd.iter().any(|a| a.ends_with("main.js")) && cmd.windows(2).any(|w| w[0] == "--data" && w[1] == data);
        if is_engine {
            kill_tree(&sys, *pid);
        }
    }
    std::thread::sleep(Duration::from_millis(500));
}

/// The process table, or None where sysinfo can't read it on this machine.
fn processes() -> Option<sysinfo::System> {
    use sysinfo::{ProcessRefreshKind, ProcessesToUpdate, System, UpdateKind};
    let mut sys = System::new().ok()?;
    sys.refresh_processes_specifics(ProcessesToUpdate::All, true, ProcessRefreshKind::nothing().with_cmd(UpdateKind::Always));
    Some(sys)
}

/// Whether this process holds running scripts (host.ts). It outlives its engine during an
/// update, and ends by itself, scripts included, when its engine goes any other way.
fn holds_scripts(p: &sysinfo::Process) -> bool {
    p.cmd().iter().any(|a| a.to_string_lossy().ends_with("host.js"))
}

/// Ends a process and everything it started, except running scripts.
fn kill_tree(sys: &sysinfo::System, root: sysinfo::Pid) {
    let mut all = vec![root];
    let mut i = 0;
    while i < all.len() {
        let parent = all[i];
        all.extend(sys.processes().iter().filter(|(_, p)| p.parent() == Some(parent) && !holds_scripts(p)).map(|(pid, _)| *pid));
        i += 1;
    }
    for pid in all.iter().rev() {
        if let Some(p) = sys.process(*pid) {
            p.kill();
        }
    }
}

/// Keeps the engine's last lines in memory and appends them to engine.log in the app's data folder.
fn log_line(app: &AppHandle, line: &str) {
    let e = app.state::<Engine>();
    {
        let mut log = e.log.lock().unwrap();
        log.push_back(line.to_string());
        while log.len() > 40 {
            log.pop_front();
        }
    }
    if let Ok(dir) = app.path().app_data_dir() {
        use std::io::Write;
        let path = dir.join("engine.log");
        // Keep the file small: start over past 1 MB.
        if std::fs::metadata(&path).map(|m| m.len() > 1_000_000).unwrap_or(false) {
            let _ = std::fs::remove_file(&path);
        }
        if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
            let _ = writeln!(f, "{} {line}", chrono_now());
        }
    }
}

/// Seconds since 1970, enough to order the log lines.
fn chrono_now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// A JSON line to the engine (its stdin): what happened in a script's window, tray icon or hotkey.
pub(crate) fn to_engine(app: &AppHandle, msg: &serde_json::Value) {
    // The engine handing over still needs the answers it asked for.
    if msg["t"] != "reply" {
        if let Some(held) = app.state::<Engine>().held.lock().unwrap().as_mut() {
            held.push(msg.clone());
            return;
        }
    }
    write_engine(app, &msg.to_string());
}

fn write_engine(app: &AppHandle, line: &str) {
    if let Some(r) = app.state::<Engine>().running.lock().unwrap().as_mut() {
        let _ = r.child.write(format!("{line}\n").as_bytes());
    }
}

/// An update is starting: keep what happens in scripts' windows for the next engine.
pub(crate) fn hold_script_events(app: &AppHandle) {
    app.state::<Engine>().held.lock().unwrap().get_or_insert_default();
}

/// The engine is up (or stays): pass on what was kept.
pub(crate) fn release_script_events(app: &AppHandle) {
    // Held while writing, so nothing newer gets ahead.
    let engine = app.state::<Engine>();
    let mut held = engine.held.lock().unwrap();
    for msg in held.take().unwrap_or_default() {
        write_engine(app, &msg.to_string());
    }
}

/// The person closed this window during the update, and the engine doesn't know yet.
pub(crate) fn closed_meanwhile(app: &AppHandle, label: &str) -> bool {
    let engine = app.state::<Engine>();
    let held = engine.held.lock().unwrap();
    held.iter().flatten().any(|m| m["t"] == "closed" && m["label"] == label)
}

pub(crate) fn engine_info_value(app: &AppHandle) -> Option<serde_json::Value> {
    app.state::<Engine>().info.lock().unwrap().clone()
}

pub(crate) fn engine_exited(app: &AppHandle) -> bool {
    app.state::<Engine>().exited.lock().unwrap().as_ref().map(|e| e.load(Ordering::SeqCst)).unwrap_or(true)
}

#[tauri::command]
fn engine_info(engine: tauri::State<Engine>) -> Option<serde_json::Value> {
    engine.info.lock().unwrap().clone()
}

/// The UI reports how many runs need the user (questions waiting, schedules failing),
/// so the tray says so while the window is hidden.
/// The tray icon says how things are without opening the window: a dot for running (teal),
/// waiting for an answer (amber), failed (red) or just finished (green), and the tooltip says why.
#[tauri::command]
fn set_tray_state(app: AppHandle, state: String, tip: String) {
    use tauri::image::Image;
    let rgba: &'static [u8] = match state.as_str() {
        "running" => include_bytes!("../icons/tray/state-running.rgba"),
        "waiting" => include_bytes!("../icons/tray/state-waiting.rgba"),
        "failed" => include_bytes!("../icons/tray/state-failed.rgba"),
        "done" => include_bytes!("../icons/tray/state-done.rgba"),
        _ => include_bytes!("../icons/tray/state-idle.rgba"),
    };
    if let Some(tray) = app.tray_by_id("tray") {
        let _ = tray.set_icon(Some(Image::new(rgba, 32, 32)));
        let _ = tray.set_tooltip(Some(if tip.is_empty() { "Yenae Script".to_string() } else { format!("Yenae Script: {tip}") }));
    }
}

#[tauri::command]
fn update_status(app: AppHandle) -> updates::Status {
    app.state::<Updates>().status(&app)
}

/// "Check for updates" in Settings. Returns whether one is ready.
#[tauri::command]
async fn check_updates(app: AppHandle) -> Result<bool, String> {
    updates::check(&app).await
}

/// "Restart to update": now, or as soon as nothing is running.
#[tauri::command]
async fn apply_update(app: AppHandle) -> Result<(), String> {
    updates::apply_when_idle(&app).await
}

/// The interface calls this once it has drawn, so a new version is known to work.
#[tauri::command]
fn ui_ready(app: AppHandle) {
    app.state::<Updates>().mark_ui_ready();
    widgets::ready(&app);
}

#[tauri::command]
fn dismiss_whats_new(app: AppHandle) {
    app.state::<Updates>().dismiss_whats_new();
    let _ = app.emit("update-status", app.state::<Updates>().status(&app));
}

fn show_main(app: &AppHandle) {
    widgets::hide_panel(app);
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
        // Lets the UI put the cursor in search, so the hotkey works as a launcher.
        let _ = w.emit("shown", ());
    }
}

fn toggle_main(app: &AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_main(app);
        }
    }
}

/// Starts the engine from the active small update, or the one built into the app.
pub(crate) fn start_engine(app: &AppHandle) {
    if let Err(e) = try_start_engine(app) {
        // Couldn't even launch it (a missing or blocked file): say so and stop waiting for it.
        log_line(app, &format!("couldn't launch the engine: {e}"));
        let engine = app.state::<Engine>();
        *engine.info.lock().unwrap() = None;
        *engine.exit_code.lock().unwrap() = None;
        *engine.exited.lock().unwrap() = Some(Arc::new(AtomicBool::new(true)));
    }
}

fn try_start_engine(app: &AppHandle) -> Result<(), Box<dyn std::error::Error>> {
    let data = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data)?;
    let main_js = match app.state::<Updates>().engine_dir() {
        Some(dir) => dir.join("main.js"),
        None => app.path().resolve("engine/main.js", BaseDirectory::Resource)?,
    };
    let (mut rx, child) = app
        .shell()
        .sidecar("bun")?
        .args([
            main_js.to_string_lossy().to_string(),
            "--data".into(),
            data.to_string_lossy().to_string(),
            "--exit-with-stdin".into(),
            "--ui-stdio".into(),
        ])
        .spawn()?;
    let exited = Arc::new(AtomicBool::new(false));
    let engine = app.state::<Engine>();
    *engine.info.lock().unwrap() = None;
    *engine.exited.lock().unwrap() = Some(exited.clone());
    *engine.exit_code.lock().unwrap() = None;
    *engine.running.lock().unwrap() = Some(Running { pid: child.pid(), child, exited: exited.clone() });

    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                CommandEvent::Stdout(line) => {
                    let line = String::from_utf8_lossy(&line);
                    if let Some(json) = line.trim().strip_prefix("YENAE_UI ") {
                        script_ui::from_engine(&handle, json);
                    } else if let Some(json) = line.trim().strip_prefix("YENAE_READY ") {
                        if let Ok(v) = serde_json::from_str(json) {
                            *handle.state::<Engine>().info.lock().unwrap() = Some(v);
                            release_script_events(&handle);
                        }
                    }
                }
                CommandEvent::Stderr(line) => {
                    let l = String::from_utf8_lossy(&line).trim_end().to_string();
                    eprintln!("engine: {l}");
                    log_line(&handle, &l);
                }
                CommandEvent::Terminated(p) => {
                    eprintln!("engine exited: {:?}", p.code);
                    *handle.state::<Engine>().exit_code.lock().unwrap() = p.code;
                    log_line(&handle, &format!("engine exited ({:?})", p.code));
                    exited.store(true, Ordering::SeqCst);
                    // Its scripts ended with it: close their windows, tray icons and hotkeys.
                    // In an update they go on, and the next engine takes them over.
                    if handle.state::<Engine>().held.lock().unwrap().is_none() {
                        script_ui::close_all(&handle);
                    }
                }
                _ => {}
            }
        }
        exited.store(true, Ordering::SeqCst);
    });
    Ok(())
}

/// Stops the engine and waits for it to go: closing its stdin makes it stop running
/// scripts (unless it handed them over) and exit; if it hasn't after a few seconds, it is ended.
pub(crate) fn stop_engine(app: &AppHandle) {
    let engine = app.state::<Engine>();
    *engine.info.lock().unwrap() = None;
    let Some(Running { child, pid, exited }) = engine.running.lock().unwrap().take() else { return };
    drop(child);
    let start = Instant::now();
    while !exited.load(Ordering::SeqCst) && start.elapsed() < Duration::from_secs(6) {
        std::thread::sleep(Duration::from_millis(50));
    }
    if !exited.load(Ordering::SeqCst) {
        if let Some(sys) = processes() {
            kill_tree(&sys, sysinfo::Pid::from_u32(pid));
        }
        std::thread::sleep(Duration::from_millis(300));
    }
}

/// Ends the engine at once. Scripts it had just taken over in an update keep running, for the
/// next engine; any others end (see host.ts).
pub(crate) fn kill_engine(app: &AppHandle) {
    let engine = app.state::<Engine>();
    *engine.info.lock().unwrap() = None;
    let Some(Running { child, exited, .. }) = engine.running.lock().unwrap().take() else { return };
    let _ = child.kill();
    let start = Instant::now();
    while !exited.load(Ordering::SeqCst) && start.elapsed() < Duration::from_secs(3) {
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn quit(app: &AppHandle) {
    stop_engine(app);
    app.exit(0);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // The interface is served from the active small update when there is one (see updates.rs).
    let mut context = tauri::generate_context!();
    let ui_dir = Arc::new(RwLock::new(None));
    let embedded = context.set_assets(Box::new(updates::NoAssets));
    context.set_assets(Box::new(updates::UiAssets { embedded, dir: ui_dir.clone() }));

    tauri::Builder::default()
        // A second launch focuses the running app instead of starting another engine.
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            // Not there yet while the app is still starting.
            let ready = app.try_state::<Updates>().is_some_and(|u| u.is_ui_ready());
            if !widgets::wanted(app, &args, ready) {
                show_main(app);
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            Some(vec!["--hidden"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == ShortcutState::Pressed && !script_ui::hotkey_pressed(app, shortcut) {
                        toggle_main(app);
                    }
                })
                .build(),
        )
        .manage(Engine::default())
        .manage(script_ui::ScriptUi::default())
        .manage(widgets::Widgets::default())
        .register_uri_scheme_protocol(script_ui::SCHEME, script_ui::serve)
        .invoke_handler(tauri::generate_handler![
            engine_info,
            engine_status,
            restart_engine,
            set_tray_state,
            update_status,
            check_updates,
            apply_update,
            ui_ready,
            dismiss_whats_new,
            set_tray_scripts,
            show_window,
            script_ui::script_msg,
            widgets::widgets,
            widgets::widget_pick,
            widgets::widget_put,
            widgets::widget_show,
            widgets::widget_small,
            widgets::widget_icon,
            widgets::widget_menu,
            widgets::widgets_close
        ])
        .setup(move |app| {
            let handle = app.handle().clone();

            // Choose the version to run before anything loads.
            app.manage(Updates::new(&handle, ui_dir.clone()));
            widgets::load(&handle);

            tauri::async_runtime::spawn(start_engine_supervised(handle.clone()));

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Yenae Script")
                .inner_size(1040.0, 700.0)
                .min_inner_size(360.0, 420.0)
                .visible(false)
                // Or it takes the keyboard from the person's program while it is hidden.
                .focused(false)
                .center()
                .build()?;

            let menu = tray_menu(&handle, &[])?;
            TrayIconBuilder::with_id("tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("Yenae Script")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, e| match e.id.as_ref() {
                    "show" => show_main(app),
                    "widgets" => widgets::open_panel(app),
                    id if widgets::menu_chosen(app, id) => {}
                    "quit" => quit(app),
                    id => {
                        // A script: the window runs it (and comes forward only if it needs input).
                        if let Some(script) = id.strip_prefix("run:") {
                            let _ = app.emit("tray-run", serde_json::json!({ "script": script }));
                        } else if let Some((i, script)) = id.strip_prefix("preset:").and_then(|r| r.split_once(':')) {
                            let _ = app.emit("tray-run", serde_json::json!({ "script": script, "preset": i.parse::<usize>().ok() }));
                        }
                    }
                })
                .on_tray_icon_event(|tray, e| {
                    if let TrayIconEvent::Click { button: MouseButton::Left, button_state: MouseButtonState::Up, position, .. } = e {
                        // The widgets, or the app when no script has one on.
                        if !widgets::tray_clicked(tray.app_handle(), position) {
                            show_main(tray.app_handle());
                        }
                    }
                })
                .build(app)?;

            if let Err(e) = app.global_shortcut().register(HOTKEY) {
                eprintln!("hotkey {HOTKEY} unavailable: {e}");
            }

            // Started at login: stay in the tray so schedules run without a window. After a
            // full update, reopen the way the app was before it.
            let hidden = updates::take_relaunch_hidden(&handle).unwrap_or_else(|| std::env::args().any(|a| a == "--hidden"));
            let args: Vec<String> = std::env::args().collect();
            if !widgets::wanted(&handle, &args, false) && !hidden {
                show_main(&handle);
            }

            tauri::async_runtime::spawn(updates::watch_startup(handle.clone()));
            tauri::async_runtime::spawn(updates::run(handle.clone()));
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the main window keeps the app (and schedules) running in the tray.
            // A script's window really closes, and its script hears about it, unless the
            // script asked to keep running in the background: then it only hides.
            if window.label().starts_with("s-") {
                match event {
                    WindowEvent::CloseRequested { api, .. } => {
                        if script_ui::close_requested(window.app_handle(), window) {
                            api.prevent_close();
                        }
                    }
                    WindowEvent::Destroyed => script_ui::window_closed(window.app_handle(), window.label()),
                    WindowEvent::Focused(false) => widgets::left(window.app_handle(), window.label()),
                    _ => {}
                }
                return;
            }
            if widgets::is_frame(window.label()) {
                match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => widgets::moved(window.app_handle(), window.label()),
                    WindowEvent::Focused(true) => widgets::entered(window.app_handle(), window.label()),
                    WindowEvent::Focused(false) => widgets::left(window.app_handle(), window.label()),
                    // Alt+F4: put away, not closed, or its widget would go with it.
                    WindowEvent::CloseRequested { api, .. } => {
                        api.prevent_close();
                        widgets::put_away(window.app_handle(), window.label());
                    }
                    _ => {}
                }
                return;
            }
            if window.label() != "main" {
                return;
            }
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(context)
        .expect("error while running Yenae Script");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kill_tree_ends_a_process_and_what_it_started() {
        let (shell, flag, script) = if cfg!(windows) {
            ("cmd", "/C", "start /B ping -n 60 127.0.0.1 >NUL & ping -n 60 127.0.0.1 >NUL")
        } else {
            ("sh", "-c", "sleep 60 & sleep 60")
        };
        let mut child = std::process::Command::new(shell).args([flag, script]).spawn().unwrap();
        std::thread::sleep(Duration::from_millis(500));
        let root = sysinfo::Pid::from_u32(child.id());
        let sys = processes().expect("process table");
        let kids: Vec<_> = sys.processes().iter().filter(|(_, p)| p.parent() == Some(root)).map(|(pid, _)| *pid).collect();
        assert!(!kids.is_empty(), "the shell started something");
        kill_tree(&sys, root);
        let _ = child.wait();
        std::thread::sleep(Duration::from_millis(300));
        let after = processes().expect("process table");
        assert!(kids.iter().all(|k| after.process(*k).map_or(true, |p| p.status() == sysinfo::ProcessStatus::Zombie)), "its children are gone");
    }
}
