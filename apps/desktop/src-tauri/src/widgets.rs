//! Widgets: scripts' windows kept where the person wants them for quick access.
//!
//! A script's window opens as its own window, as ever. The person can move it to the panel by
//! the clock (one widget at a time, picked from tabs), keep it on top of other windows, or give
//! it a button on the taskbar. It stays the same window all along, so nothing typed in it is
//! lost: the app draws a frame (the panel, or a holder) and the script's window, without its
//! title bar, sits inside it and moves with it. Both are the app's interface (`Widgets.tsx`).
//!
//! Where a widget lives is remembered per script (`widgets.json` in the app's data folder).
//!
//! No lock is held while calling into a window: those calls wait for the main thread, which may
//! be waiting for the lock.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{
    menu::{Menu, MenuItem},
    AppHandle, Emitter, LogicalSize, Manager, Monitor, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

pub const PANEL: &str = "panel";
const HOLDER: &str = "w-";

/// The frames' measures around a widget, in logical pixels: what `.wp` and `.wh` in styles.css draw,
/// and a margin.
const RAIL: f64 = 100.0;
const PANEL_HEAD: f64 = 52.0;
const PANEL_FOOT: f64 = 56.0;
const HOLDER_HEAD: f64 = 42.0;
const PAD: f64 = 8.0;
const PILL: (f64, f64) = (190.0, 42.0);
/// The panel's room for a widget: at least this, and a resizable widget gets no more than MOST.
const LEAST: (f64, f64) = (300.0, 220.0);
const MOST: (f64, f64) = (460.0, 480.0);
/// Between a frame and the edge of the screen.
const GAP: f64 = 12.0;

/// Where a widget lives.
#[derive(Clone, Copy, PartialEq, Eq, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Spot {
    /// Its own window, as its script made it.
    #[default]
    Own,
    Panel,
    Top,
    Taskbar,
}

impl Spot {
    fn held(self) -> bool {
        matches!(self, Spot::Top | Spot::Taskbar)
    }
}

/// What is remembered of a widget between runs of its script.
#[derive(Clone, Default, Serialize, Deserialize)]
struct Saved {
    spot: Spot,
    #[serde(default)]
    small: bool,
    /// Where its holder was, in physical pixels.
    #[serde(default)]
    at: Option<(i32, i32)>,
}

/// A script's open window, and what its script asked for, to give back when it is on its own again.
#[derive(Clone)]
struct Item {
    order: u64,
    key: String,
    name: String,
    title: String,
    size: (f64, f64),
    min: (f64, f64),
    frame: bool,
    on_top: bool,
    resizable: bool,
    skip_taskbar: bool,
    at: Value,
    /// Its script hid it, or it was closed and runs on in the background.
    hidden: bool,
    place: Saved,
}

impl Item {
    /// Its holder's size, when it isn't small.
    fn held_size(&self) -> (f64, f64) {
        (self.size.0.max(200.0) + 2.0 * PAD, self.size.1 + HOLDER_HEAD + PAD)
    }
}

#[derive(Default)]
pub struct Widgets {
    items: Mutex<HashMap<String, Item>>,
    /// The tab open in the panel.
    picked: Mutex<Option<String>>,
    saved: Mutex<HashMap<String, Saved>>,
    file: Mutex<Option<PathBuf>>,
    writing: AtomicBool,
    /// When the panel hid itself: the click that took its focus may be on the tray icon.
    hid: Mutex<Option<Instant>>,
    /// Where the tray icon was last clicked: the panel opens in that corner.
    clicked: Mutex<Option<PhysicalPosition<f64>>>,
    /// Started from a widget's taskbar button: its key, until the interface can run its script.
    wanted: Mutex<Option<String>>,
}

fn state(app: &AppHandle) -> tauri::State<'_, Widgets> {
    app.state::<Widgets>()
}

/// Wayland doesn't let an app place its windows, so a widget couldn't sit in a frame there.
pub fn available() -> bool {
    !cfg!(target_os = "linux") || std::env::var_os("WAYLAND_DISPLAY").is_none() || std::env::var("GDK_BACKEND").is_ok_and(|b| b == "x11")
}

fn holder_label(label: &str) -> String {
    format!("{HOLDER}{label}")
}

/// The app's own frames, not a script's window.
pub fn is_frame(label: &str) -> bool {
    label == PANEL || label.starts_with(HOLDER)
}

fn get(app: &AppHandle, label: &str) -> Option<Item> {
    state(app).items.lock().unwrap().get(label).cloned()
}

fn change(app: &AppHandle, label: &str, f: impl FnOnce(&mut Item)) -> Option<Item> {
    let st = state(app);
    let mut items = st.items.lock().unwrap();
    let item = items.get_mut(label)?;
    f(item);
    Some(item.clone())
}

fn spot(app: &AppHandle, label: &str) -> Spot {
    get(app, label).map(|i| i.place.spot).unwrap_or_default()
}

fn picked(app: &AppHandle) -> Option<String> {
    state(app).picked.lock().unwrap().clone()
}

/// The widget inside the panel now, if its tab is one that shows there.
fn docked(app: &AppHandle) -> Option<String> {
    picked(app).filter(|l| spot(app, l) == Spot::Panel)
}

// ---- what is remembered ----

pub fn load(app: &AppHandle) {
    let Ok(dir) = app.path().app_data_dir() else { return };
    let file = dir.join("widgets.json");
    let st = state(app);
    if let Some(saved) = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice(&b).ok()) {
        *st.saved.lock().unwrap() = saved;
    }
    *st.file.lock().unwrap() = Some(file);
}

/// Remembers a widget's place, writing at most once a second (a drag changes it all the time).
fn remember(app: &AppHandle, item: &Item) {
    let st = state(app);
    st.saved.lock().unwrap().insert(item.key.clone(), item.place.clone());
    if st.writing.swap(true, Ordering::SeqCst) {
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let st = state(&app);
        st.writing.store(false, Ordering::SeqCst);
        let text = serde_json::to_vec_pretty(&*st.saved.lock().unwrap()).unwrap_or_default();
        let file = st.file.lock().unwrap().clone();
        if let Some(file) = file {
            let _ = std::fs::write(file, text);
        }
    });
}

// ---- what the interface draws ----

/// `{ picked, items: { label: { spot, small } } }`
fn snapshot(app: &AppHandle) -> Value {
    let st = state(app);
    let items: serde_json::Map<String, Value> =
        st.items.lock().unwrap().iter().map(|(l, i)| (l.clone(), json!({ "spot": i.place.spot, "small": i.place.small, "order": i.order }))).collect();
    json!({ "picked": picked(app), "items": items })
}

fn tell(app: &AppHandle) {
    let _ = app.emit("widgets", snapshot(app));
}

// ---- frames ----

fn page(app: &AppHandle, label: &str, title: &str) -> tauri::Result<WebviewWindow> {
    WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(PILL.0, PILL.1)
        .decorations(false)
        // GTK gives a window that can't be resized no less than 200 x 200.
        .resizable(cfg!(target_os = "linux"))
        .min_inner_size(100.0, 40.0)
        .maximizable(false)
        .skip_taskbar(true)
        .visible(false)
        .focused(false)
        .build()
}

fn panel(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    if let Some(w) = app.get_webview_window(PANEL) {
        return Ok(w);
    }
    let w = page(app, PANEL, "Widgets")?;
    w.set_always_on_top(true)?;
    Ok(w)
}

fn holder(app: &AppHandle, label: &str, item: &Item) -> tauri::Result<WebviewWindow> {
    let name = holder_label(label);
    let w = match app.get_webview_window(&name) {
        Some(w) => w,
        None => page(app, &name, &item.title)?,
    };
    let top = item.place.spot == Spot::Top;
    w.set_always_on_top(top)?;
    w.set_skip_taskbar(top)?;
    Ok(w)
}

fn drop_holder(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(&holder_label(label)) {
        let _ = w.destroy();
    }
}

/// Keeps `w` right above `frame`, moving in front and behind with it.
#[cfg(windows)]
fn set_owner(w: &WebviewWindow, frame: Option<&WebviewWindow>) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowLongPtrW, GWLP_HWNDPARENT};
    let owner = frame.and_then(|f| f.hwnd().ok()).map(|h| h.0 as isize).unwrap_or(0);
    if let Ok(hwnd) = w.hwnd() {
        // SAFETY: both are windows of this process; 0 takes the owner away.
        unsafe { SetWindowLongPtrW(hwnd.0, GWLP_HWNDPARENT, owner) };
    }
}
#[cfg(target_os = "linux")]
fn set_owner(w: &WebviewWindow, frame: Option<&WebviewWindow>) {
    use gtk::prelude::GtkWindowExt;
    let (w, frame) = (w.clone(), frame.cloned());
    let _ = w.clone().run_on_main_thread(move || {
        if let Ok(win) = w.gtk_window() {
            win.set_transient_for(frame.and_then(|f| f.gtk_window().ok()).as_ref());
        }
    });
}
#[cfg(not(any(windows, target_os = "linux")))]
fn set_owner(_: &WebviewWindow, _: Option<&WebviewWindow>) {}

/// Takes a script's window out of its own title bar and into a frame.
fn put_inside(w: &WebviewWindow, frame: &WebviewWindow, on_top: bool) -> tauri::Result<()> {
    if w.is_maximized()? {
        w.unmaximize()?;
    }
    if w.is_minimized()? {
        w.hide()?;
        w.unminimize()?;
    }
    w.set_decorations(false)?;
    w.set_shadow(false)?;
    // The frame decides the size, also under the least its script asked for.
    w.set_min_size(None::<LogicalSize<f64>>)?;
    set_owner(w, Some(frame));
    w.set_skip_taskbar(true)?;
    w.set_always_on_top(on_top)
}

/// A window's place and size, in physical pixels.
type Bounds = ((i32, i32), (i32, i32));

/// The room a frame has for its widget.
fn room((at, size): Bounds, scale: f64, is_panel: bool) -> Bounds {
    let px = |v: f64| (v * scale).round() as i32;
    let (left, top, foot) = if is_panel { (RAIL, PANEL_HEAD, PANEL_FOOT) } else { (PAD, HOLDER_HEAD, PAD) };
    ((at.0 + px(left), at.1 + px(top)), (size.0 - px(left) - px(PAD), size.1 - px(top) - px(foot)))
}

/// Puts a widget's window where its frame has room for it. `at` is where the frame was just put,
/// when that may not show in what the system says of it yet.
fn lay_out(app: &AppHandle, label: &str, at: Option<Bounds>) {
    let Some(item) = get(app, label) else { return };
    let is_panel = item.place.spot == Spot::Panel;
    let frame = if is_panel { app.get_webview_window(PANEL) } else { app.get_webview_window(&holder_label(label)) };
    let (Some(frame), Some(w)) = (frame, app.get_webview_window(label)) else { return };
    if item.place.small || frame.is_minimized().unwrap_or(false) {
        return;
    }
    let now = || Some((frame.inner_position().ok()?.into(), frame.inner_size().ok().map(|s| (s.width as i32, s.height as i32))?));
    let Some(bounds) = at.or_else(now) else { return };
    let scale = frame.scale_factor().unwrap_or(1.0);
    let ((x, y), (width, height)) = room(bounds, scale, is_panel);
    let (ww, wh) = if item.resizable { (width, height) } else { (width.min((item.size.0 * scale) as i32), height.min((item.size.1 * scale) as i32)) };
    let _ = w.set_size(PhysicalSize::new(ww.max(1), wh.max(1)));
    let _ = w.set_position(PhysicalPosition::new(x + (width - ww) / 2, y + (height - wh) / 2));
}

fn monitor_at(app: &AppHandle, x: f64, y: f64) -> Option<Monitor> {
    app.monitor_from_point(x, y).ok().flatten().or_else(|| app.primary_monitor().ok().flatten())
}

/// A frame's outer size for this much inside, no larger than the screen has room for.
fn fit(m: &Monitor, (w, h): (f64, f64)) -> (i32, i32) {
    let (area, scale) = (m.work_area(), m.scale_factor());
    let gap = 2.0 * GAP * scale;
    (((w * scale).min(area.size.width as f64 - gap)) as i32, ((h * scale).min(area.size.height as f64 - gap)) as i32)
}

/// `at`, moved as little as it takes to be all on the screen.
fn on_screen(m: &Monitor, at: (i32, i32), size: (i32, i32)) -> (i32, i32) {
    let a = m.work_area();
    let within = |v: i32, from: i32, room: i32, size: i32| v.min(from + room - size).max(from);
    (within(at.0, a.position.x, a.size.width as i32, size.0), within(at.1, a.position.y, a.size.height as i32, size.1))
}

/// Resizes and places at once; `size` is physical.
fn set_bounds(w: &WebviewWindow, at: (i32, i32), size: (i32, i32)) {
    // First onto its screen, so a different scale there doesn't change the size after.
    let _ = w.set_position(PhysicalPosition::new(at.0, at.1));
    let _ = w.set_size(PhysicalSize::new(size.0, size.1));
    let _ = w.set_position(PhysicalPosition::new(at.0, at.1));
}

// ---- the panel ----

/// The room the panel gives its widgets. The same for all that fit, so the tabs stay put while
/// going from one to the next.
fn panel_room<'a>(sizes: impl Iterator<Item = &'a (f64, f64)>, now: Option<(bool, (f64, f64), (f64, f64))>) -> (f64, f64) {
    let (mut w, mut h) = LEAST;
    for s in sizes {
        w = w.max(s.0.min(MOST.0));
        h = h.max(s.1.min(MOST.1));
    }
    if let Some((resizable, size, min)) = now {
        let needs = if resizable { min } else { size };
        w = w.max(needs.0);
        h = h.max(needs.1);
    }
    (w, h)
}

/// Shows the panel with the picked tab, in the corner of the screen where the tray icon is.
fn show_panel(app: &AppHandle) -> tauri::Result<()> {
    let first = {
        let st = state(app);
        let items = st.items.lock().unwrap();
        let mut picked = st.picked.lock().unwrap();
        if picked.as_ref().is_none_or(|l| !items.contains_key(l)) {
            // One that lives here, before one that is showing somewhere else.
            *picked = items.iter().min_by_key(|(_, i)| (i.place.spot != Spot::Panel, i.order)).map(|(l, _)| l.clone());
        }
        picked.clone()
    };
    let w = panel(app)?;
    let clicked = *state(app).clicked.lock().unwrap();
    let Some(m) = (match clicked {
        Some(p) => monitor_at(app, p.x, p.y),
        None => app.primary_monitor()?,
    }) else {
        return Ok(());
    };
    let (sizes, now) = {
        let st = state(app);
        let items = st.items.lock().unwrap();
        let sizes: Vec<(f64, f64)> = items.values().filter(|i| i.place.spot == Spot::Panel).map(|i| i.size).collect();
        (sizes, first.as_ref().and_then(|l| items.get(l)).filter(|i| i.place.spot == Spot::Panel).map(|i| (i.resizable, i.size, i.min)))
    };
    let inside = panel_room(sizes.iter(), now);
    let size = fit(&m, (inside.0 + RAIL + PAD, inside.1 + PANEL_HEAD + PANEL_FOOT));
    let at = corner(&m, clicked, size);
    set_bounds(&w, at, size);
    if let Some(label) = docked(app) {
        if let Some(inner) = app.get_webview_window(&label) {
            put_inside(&inner, &w, true)?;
            lay_out(app, &label, Some((at, size)));
        }
    }
    tell(app);
    w.show()?;
    show_docked(app, &w)
}

/// Shows the picked widget in the open panel and hides the others that live there.
fn show_docked(app: &AppHandle, panel: &WebviewWindow) -> tauri::Result<()> {
    let now = docked(app);
    let others: Vec<String> = {
        let st = state(app);
        let items = st.items.lock().unwrap();
        items.iter().filter(|(l, i)| i.place.spot == Spot::Panel && Some(*l) != now.as_ref()).map(|(l, _)| l.clone()).collect()
    };
    let inner = now.and_then(|l| {
        came_back(app, &l);
        app.get_webview_window(&l)
    });
    match &inner {
        Some(w) => {
            w.show()?;
            w.set_focus()?;
        }
        None => panel.set_focus()?,
    }
    for l in others {
        if let Some(w) = app.get_webview_window(&l) {
            w.hide()?;
        }
    }
    Ok(())
}

/// The corner of the free screen nearest to the tray icon.
fn corner(m: &Monitor, clicked: Option<PhysicalPosition<f64>>, size: (i32, i32)) -> (i32, i32) {
    let a = m.work_area();
    let gap = (GAP * m.scale_factor()) as i32;
    let (mx, my) = (m.position().x as f64 + m.size().width as f64 / 2.0, m.position().y as f64 + m.size().height as f64 / 2.0);
    let (right, bottom) = clicked.map(|p| (p.x >= mx, p.y >= my)).unwrap_or((true, true));
    (
        if right { a.position.x + a.size.width as i32 - size.0 - gap } else { a.position.x + gap },
        if bottom { a.position.y + a.size.height as i32 - size.1 - gap } else { a.position.y + gap },
    )
}

pub fn hide_panel(app: &AppHandle) {
    let Some(w) = app.get_webview_window(PANEL) else { return };
    if !w.is_visible().unwrap_or(false) {
        return;
    }
    *state(app).hid.lock().unwrap() = Some(Instant::now());
    if let Some(inner) = docked(app).and_then(|l| app.get_webview_window(&l)) {
        let _ = inner.hide();
    }
    let _ = w.hide();
}

/// The tray icon was clicked. Returns false when there is nothing for the panel to show.
pub fn tray_clicked(app: &AppHandle, at: PhysicalPosition<f64>) -> bool {
    if !available() || state(app).items.lock().unwrap().is_empty() {
        return false;
    }
    *state(app).clicked.lock().unwrap() = Some(at);
    if app.get_webview_window(PANEL).is_some_and(|w| w.is_visible().unwrap_or(false)) {
        hide_panel(app);
    } else if state(app).hid.lock().unwrap().is_none_or(|t| t.elapsed() > Duration::from_millis(400)) {
        open_panel(app);
    }
    true
}

pub fn open_panel(app: &AppHandle) {
    let app = app.clone();
    // Not on the main thread: making the window there would wait for itself.
    tauri::async_runtime::spawn(async move {
        if let Err(e) = show_panel(&app) {
            eprintln!("widgets panel: {e}");
        }
    });
}

// ---- holders ----

/// Where a holder goes when the person hasn't put it anywhere yet.
fn first_place(app: &AppHandle, label: &str, m: &Monitor, on_top: bool, size: (i32, i32)) -> (i32, i32) {
    let a = m.work_area();
    let gap = (GAP * m.scale_factor()) as i32;
    if !on_top {
        // Over the middle of the taskbar, where its button is.
        return (a.position.x + (a.size.width as i32 - size.0) / 2, a.position.y + a.size.height as i32 - size.1 - gap);
    }
    // Top right, under the ones already there.
    let x = a.position.x + a.size.width as i32 - size.0 - gap;
    let mut y = a.position.y + gap;
    let others: Vec<String> = state(app).items.lock().unwrap().iter().filter(|(l, i)| *l != label && i.place.spot == Spot::Top).map(|(l, _)| l.clone()).collect();
    let mut taken: Vec<(i32, i32)> = others
        .iter()
        .filter_map(|l| app.get_webview_window(&holder_label(l)))
        .filter_map(|w| Some((w.outer_position().ok()?, w.outer_size().ok()?)))
        .filter(|(p, s)| p.x + s.width as i32 > x)
        .map(|(p, s)| (p.y, p.y + s.height as i32))
        .collect();
    taken.sort();
    for (top, bottom) in taken {
        if top < y + size.1 && bottom > y {
            y = bottom + gap;
        }
    }
    (x, if y + size.1 > a.position.y + a.size.height as i32 { a.position.y + gap } else { y })
}

/// Gives a holder its size (a small one is a pill) and place, and its widget the room inside.
fn arrange(app: &AppHandle, label: &str) -> tauri::Result<()> {
    let Some(item) = get(app, label) else { return Ok(()) };
    let Some(frame) = app.get_webview_window(&holder_label(label)) else { return Ok(()) };
    let at = item.place.at;
    let monitor = match at {
        Some((x, y)) => monitor_at(app, x as f64, y as f64),
        None => app.primary_monitor()?,
    };
    let Some(m) = monitor else { return Ok(()) };
    let want = if item.place.small { PILL } else { item.held_size() };
    let size = fit(&m, want);
    let at = at.unwrap_or_else(|| first_place(app, label, &m, item.place.spot == Spot::Top, size));
    let at = on_screen(&m, at, size);
    change(app, label, |i| i.place.at = Some(at));
    set_bounds(&frame, at, size);
    lay_out(app, label, Some((at, size)));
    Ok(())
}

/// Shows a held widget: its holder, and unless it is small its window inside.
fn show_held(app: &AppHandle, label: &str, focus: bool) -> tauri::Result<()> {
    let (Some(item), Some(w)) = (get(app, label), app.get_webview_window(label)) else { return Ok(()) };
    let frame = holder(app, label, &item)?;
    put_inside(&w, &frame, item.place.spot == Spot::Top)?;
    arrange(app, label)?;
    came_back(app, label);
    if frame.is_minimized()? {
        frame.unminimize()?;
    }
    frame.show()?;
    if item.place.small {
        w.hide()?;
    } else {
        w.show()?;
    }
    if focus {
        if item.place.small { &frame } else { &w }.set_focus()?;
    }
    Ok(())
}

// ---- moving a widget ----

/// Moves a widget to where the person wants it, and shows it there.
fn put(app: &AppHandle, label: &str, to: Spot) -> tauri::Result<()> {
    let Some(before) = get(app, label) else { return Ok(()) };
    let Some(w) = app.get_webview_window(label) else { return Ok(()) };
    let from = before.place.spot;
    if from == to {
        return reveal(app, label);
    }
    let Some(item) = change(app, label, |i| i.place = Saved { spot: to, small: false, at: None }) else { return Ok(()) };
    remember(app, &item);
    match to {
        Spot::Panel => {
            *state(app).picked.lock().unwrap() = Some(label.to_string());
            show_panel(app)?;
            // After: its window belongs to the panel now, and doesn't go with its holder.
            drop_holder(app, label);
        }
        Spot::Top | Spot::Taskbar => {
            show_held(app, label, true)?;
        }
        Spot::Own => {
            if from == Spot::Panel {
                hide_panel(app);
            }
            set_owner(&w, None);
            drop_holder(app, label);
            w.set_decorations(item.frame)?;
            w.set_shadow(true)?;
            w.set_skip_taskbar(item.skip_taskbar)?;
            w.set_always_on_top(item.on_top)?;
            w.set_size(LogicalSize::new(item.size.0, item.size.1))?;
            if item.min != (0.0, 0.0) {
                w.set_min_size(Some(LogicalSize::new(item.min.0, item.min.1)))?;
            }
            crate::script_ui::place(app, &w, &item.at, Some(item.size));
            came_back(app, label);
            w.show()?;
            w.set_focus()?;
        }
    }
    tell(app);
    Ok(())
}

/// Brings a widget forward, wherever it lives.
pub fn reveal(app: &AppHandle, label: &str) -> tauri::Result<()> {
    let Some(w) = app.get_webview_window(label) else { return Ok(()) };
    match spot(app, label) {
        Spot::Panel => {
            *state(app).picked.lock().unwrap() = Some(label.to_string());
            show_panel(app)
        }
        Spot::Top | Spot::Taskbar => show_held(app, label, true),
        Spot::Own => {
            came_back(app, label);
            w.unminimize()?;
            w.show()?;
            w.set_focus()
        }
    }
}

/// It shows again: the app's list of windows stops saying it is hidden.
fn came_back(app: &AppHandle, label: &str) {
    let mut was = false;
    change(app, label, |i| was = std::mem::take(&mut i.hidden));
    if was {
        crate::to_engine(app, &json!({ "t": "shown", "label": label }));
    }
}

// ---- called by script_ui.rs ----

fn pair(v: &Value, key: &str) -> Option<(f64, f64)> {
    let a = v.get(key)?.as_array()?;
    Some((a.first()?.as_f64()?, a.get(1)?.as_f64()?))
}

/// A script is opening a window. Returns whether it goes into a frame.
pub fn opening(app: &AppHandle, label: &str, msg: &Value, opts: &Value, size: (f64, f64)) -> bool {
    let Some(about) = msg.get("widget") else { return false };
    let text = |v: &Value, key: &str| v.get(key).and_then(Value::as_str).unwrap_or("").to_string();
    let flag = |key: &str, or: bool| opts.get(key).and_then(Value::as_bool).unwrap_or(or);
    let key = text(about, "key");
    let st = state(app);
    let mut place = st.saved.lock().unwrap().get(&key).cloned().unwrap_or_default();
    if !available() {
        place.spot = Spot::Own;
    }
    let mut items = st.items.lock().unwrap();
    let item = Item {
        order: items.values().map(|i| i.order + 1).max().unwrap_or(0),
        key,
        name: text(about, "name"),
        title: text(opts, "title"),
        size,
        min: pair(opts, "minSize").unwrap_or((0.0, 0.0)),
        frame: flag("frame", true),
        on_top: flag("onTop", false),
        resizable: flag("resizable", true),
        skip_taskbar: flag("skipTaskbar", false),
        at: opts.get("at").cloned().unwrap_or(json!("center")),
        hidden: !flag("visible", true),
        place,
    };
    let framed = item.place.spot != Spot::Own;
    items.insert(label.to_string(), item);
    framed
}

/// The window is made (hidden): put it in its frame. One the person just started comes forward;
/// one brought back after an update or started by itself stays out of the way.
pub fn opened(app: &AppHandle, label: &str, quiet: bool) -> tauri::Result<()> {
    let Some(item) = get(app, label) else { return Ok(()) };
    match item.place.spot {
        _ if item.hidden => {}
        Spot::Panel if !quiet => reveal(app, label)?,
        Spot::Top => show_held(app, label, !quiet)?,
        Spot::Taskbar if quiet => {
            // Only its button, until it is clicked.
            show_held(app, label, false)?;
            to_button(app, label);
        }
        Spot::Taskbar => show_held(app, label, true)?,
        _ => {}
    }
    tell(app);
    Ok(())
}

/// The script changes its window. Returns true when a frame has it, so only what the frame
/// doesn't decide is left to change: the title.
pub fn changing(app: &AppHandle, label: &str, o: &Value) -> tauri::Result<bool> {
    let flag = |key: &str| o.get(key).and_then(Value::as_bool);
    let Some(item) = change(app, label, |i| {
        if let Some(t) = o.get("title").and_then(Value::as_str) {
            i.title = t.to_string();
        }
        i.size = pair(o, "size").unwrap_or(i.size);
        i.min = pair(o, "minSize").unwrap_or(i.min);
        i.on_top = flag("onTop").unwrap_or(i.on_top);
        i.resizable = flag("resizable").unwrap_or(i.resizable);
        i.skip_taskbar = flag("skipTaskbar").unwrap_or(i.skip_taskbar);
        if let Some(at) = o.get("at") {
            i.at = at.clone();
        }
        if flag("visible") == Some(false) {
            i.hidden = true;
        }
    }) else {
        return Ok(false);
    };
    if item.place.spot == Spot::Own {
        return Ok(false);
    }
    if o.get("title").is_some() {
        if let Some(w) = app.get_webview_window(label) {
            w.set_title(&item.title)?;
        }
        if let Some(w) = app.get_webview_window(&holder_label(label)) {
            w.set_title(&item.title)?;
        }
    }
    match flag("visible") {
        Some(true) => reveal(app, label)?,
        Some(false) => hidden(app, label),
        None if o.get("size").is_some() => {
            if item.place.spot.held() {
                arrange(app, label)?;
            } else {
                lay_out(app, label, None);
            }
        }
        None => {}
    }
    Ok(true)
}

/// A window was hidden by its script, or closed and runs on in the background.
pub fn hidden(app: &AppHandle, label: &str) {
    let Some(item) = change(app, label, |i| i.hidden = true) else { return };
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
    if item.place.spot.held() {
        if let Some(w) = app.get_webview_window(&holder_label(label)) {
            let _ = w.hide();
        }
    } else if item.place.spot == Spot::Panel && picked(app).as_deref() == Some(label) {
        hide_panel(app);
    }
}

/// A script's window is gone.
pub fn gone(app: &AppHandle, label: &str) {
    let st = state(app);
    if st.items.lock().unwrap().remove(label).is_none() {
        return;
    }
    drop_holder(app, label);
    let was_picked = {
        let mut picked = st.picked.lock().unwrap();
        let was = picked.as_deref() == Some(label);
        if was {
            *picked = None;
        }
        was
    };
    if was_picked {
        hide_panel(app);
    }
    tell(app);
}

/// A view asks to move its window (a drag area) or to minimize it. Returns true when its frame
/// took care of it.
pub fn asked(app: &AppHandle, label: &str, what: &str) -> bool {
    let at = spot(app, label);
    let frame = app.get_webview_window(&holder_label(label));
    match (at, what) {
        (Spot::Own, _) => return false,
        (Spot::Panel, "minimize") => hide_panel(app),
        (Spot::Panel, _) => {}
        (Spot::Top, "minimize") => {
            let _ = set_small(app, label, true);
        }
        (_, "minimize") => to_button(app, label),
        (_, _) => {
            let _ = frame.map(|w| w.start_dragging());
        }
    }
    true
}

fn set_small(app: &AppHandle, label: &str, small: bool) -> tauri::Result<()> {
    let edge = |app: &AppHandle| -> Option<i32> {
        // On the right half of its screen it keeps its right edge, where the button just was.
        let w = app.get_webview_window(&holder_label(label))?;
        let (at, size, m) = (w.outer_position().ok()?, w.outer_size().ok()?, w.current_monitor().ok()??);
        let right = at.x + size.width as i32;
        (at.x + size.width as i32 / 2 > m.position().x + m.size().width as i32 / 2).then_some(right)
    };
    let right = edge(app);
    let scale = app.get_webview_window(&holder_label(label)).and_then(|w| w.scale_factor().ok()).unwrap_or(1.0);
    let Some(item) = change(app, label, |i| {
        i.place.small = small;
        let width = if small { PILL.0 } else { i.held_size().0 };
        if let (Some(at), Some(right)) = (i.place.at.as_mut(), right) {
            at.0 = right - (width * scale) as i32;
        }
    }) else {
        return Ok(());
    };
    remember(app, &item);
    tell(app);
    show_held(app, label, true)
}

// ---- called by lib.rs ----

/// The widget a holder holds.
fn holds(frame: &str) -> Option<&str> {
    frame.strip_prefix(HOLDER)
}

/// A frame moved or changed size: its widget goes along.
pub fn moved(app: &AppHandle, frame: &str) {
    let Some(label) = holds(frame) else {
        if let Some(l) = docked(app) {
            lay_out(app, &l, None);
        }
        return;
    };
    let Some(w) = app.get_webview_window(frame) else { return };
    if w.is_minimized().unwrap_or(false) || !w.is_visible().unwrap_or(false) {
        return;
    }
    // On its way back from its button, where Linux may put it anywhere: `entered` puts it right.
    if spot(app, label) == Spot::Taskbar && !app.get_webview_window(label).is_some_and(|w| w.is_visible().unwrap_or(false)) {
        return;
    }
    if let Ok(at) = w.outer_position() {
        if let Some(item) = change(app, label, |i| i.place.at = Some((at.x, at.y))) {
            remember(app, &item);
        }
    }
    lay_out(app, label, None);
}

/// A taskbar widget goes back to its button. Its window is hidden first: not every system
/// takes it along with its frame.
fn to_button(app: &AppHandle, label: &str) {
    if let Some(w) = app.get_webview_window(label) {
        let _ = w.hide();
    }
    if let Some(w) = app.get_webview_window(&holder_label(label)) {
        if let Ok(at) = w.outer_position() {
            change(app, label, |i| i.place.at = Some((at.x, at.y)));
        }
        let _ = w.minimize();
    }
}

/// A frame got the focus, maybe from its button on the taskbar: its widget shows with it.
pub fn entered(app: &AppHandle, frame: &str) {
    let Some(label) = holds(frame) else { return };
    let Some(item) = get(app, label).filter(|i| i.place.spot.held() && !i.place.small && !i.hidden) else { return };
    let Some(w) = app.get_webview_window(label) else { return };
    if item.place.spot == Spot::Taskbar && !w.is_visible().unwrap_or(true) {
        if let (Some((x, y)), Some(f)) = (item.place.at, app.get_webview_window(frame)) {
            let _ = f.set_position(tauri::PhysicalPosition::new(x, y));
        }
        let _ = w.show();
        lay_out(app, label, None);
        let _ = w.set_focus();
    }
}

/// The person went to another window: the panel closes, and a taskbar widget goes back to its button.
pub fn left(app: &AppHandle, label: &str) {
    let owner = holds(label).unwrap_or(label);
    let is_panel = label == PANEL || spot(app, owner) == Spot::Panel;
    if !is_panel && spot(app, owner) != Spot::Taskbar {
        return;
    }
    let (app, owner) = (app.clone(), owner.to_string());
    tauri::async_runtime::spawn(async move {
        // Going from the frame to the widget inside it leaves one before it enters the other.
        for _ in 0..20 {
            tokio::time::sleep(Duration::from_millis(120)).await;
            if !on_the_taskbar() {
                break;
            }
            // A click on its taskbar button: Windows brings it back or minimizes it by itself.
            if is_panel {
                break;
            }
        }
        let has_focus = |l: &str| app.get_webview_window(l).is_some_and(|w| w.is_focused().unwrap_or(false));
        if is_panel {
            if !has_focus(PANEL) && !docked(&app).is_some_and(|l| has_focus(&l)) {
                hide_panel(&app);
            }
        } else if !has_focus(&owner) && !has_focus(&holder_label(&owner)) {
            if let Some(w) = app.get_webview_window(&holder_label(&owner)) {
                if w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true) {
                    to_button(&app, &owner);
                }
            }
        }
    });
}

/// Whether the person is on the taskbar right now, about to click one of its buttons.
#[cfg(windows)]
fn on_the_taskbar() -> bool {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetForegroundWindow};
    let mut name = [0u16; 64];
    // SAFETY: the buffer is ours and its length is given.
    let len = unsafe { GetClassNameW(GetForegroundWindow(), name.as_mut_ptr(), name.len() as i32) };
    matches!(String::from_utf16_lossy(&name[..len.max(0) as usize]).as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd")
}
#[cfg(not(windows))]
fn on_the_taskbar() -> bool {
    false
}

/// The person closed a frame: a taskbar widget goes back to its button, others to the panel.
pub fn put_away(app: &AppHandle, frame: &str) {
    match holds(frame) {
        None => hide_panel(app),
        Some(label) if spot(app, label) == Spot::Taskbar => to_button(app, label),
        Some(label) => {
            if let Some(item) = change(app, label, |i| i.place = Saved { spot: Spot::Panel, small: false, at: None }) {
                remember(app, &item);
            }
            let w = app.get_webview_window(label);
            if let Some(w) = &w {
                let _ = w.hide();
                set_owner(w, None);
            }
            drop_holder(app, label);
            tell(app);
        }
    }
}

/// The version changed: the frames draw the new one's interface.
pub fn reload(app: &AppHandle) {
    for (label, w) in app.webview_windows() {
        if is_frame(&label) {
            let _ = w.eval("location.reload()");
        }
    }
}

/// Whether the panel is open: an update that reloads it waits.
pub fn panel_open(app: &AppHandle) -> bool {
    app.get_webview_window(PANEL).is_some_and(|w| w.is_visible().unwrap_or(false))
}

// ---- called by the interface ----

/// Only the app's own frames may move widgets: scripts' windows can call commands too.
fn own_frame(w: &WebviewWindow) -> bool {
    is_frame(w.label())
}

#[tauri::command]
pub fn widgets(app: AppHandle) -> Value {
    snapshot(&app)
}

/// A tab was clicked. A window that is on its own moves in; one on top or on the taskbar stays
/// there, and the panel says so.
#[tauri::command]
pub async fn widget_pick(app: AppHandle, window: WebviewWindow, label: String) -> Result<(), String> {
    if !own_frame(&window) {
        return Ok(());
    }
    let r = if spot(&app, &label) == Spot::Own {
        put(&app, &label, Spot::Panel)
    } else {
        *state(&app).picked.lock().unwrap() = Some(label);
        show_panel(&app)
    };
    r.map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn widget_put(app: AppHandle, window: WebviewWindow, label: String, to: Spot) -> Result<(), String> {
    if !own_frame(&window) {
        return Ok(());
    }
    put(&app, &label, to).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn widget_show(app: AppHandle, window: WebviewWindow, label: String) -> Result<(), String> {
    if !own_frame(&window) {
        return Ok(());
    }
    reveal(&app, &label).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn widget_small(app: AppHandle, window: WebviewWindow, label: String, small: bool) -> Result<(), String> {
    if !own_frame(&window) {
        return Ok(());
    }
    set_small(&app, &label, small).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn widgets_close(app: AppHandle, window: WebviewWindow) {
    if !own_frame(&window) {
        return;
    }
    hide_panel(&app);
}

/// A holder drew its script's icon (PNG, 256 x 256): it goes on the taskbar.
#[tauri::command]
pub async fn widget_icon(app: AppHandle, window: WebviewWindow, icon: String) -> Result<(), String> {
    let Some(item) = holds(window.label()).and_then(|l| get(&app, l)) else { return Ok(()) };
    let png = crate::script_ui::base64_decode(&icon).ok_or("Bad icon")?;
    window.set_icon(tauri::image::Image::from_bytes(&png).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?.join("widget-icons");
    crate::taskbar::own_button(&window, &item.key, &item.name, &png, &dir).map_err(|e| e.to_string())
}

/// The app was started from a widget's own button. Shows the widget, or has the interface run
/// its script, now or once it is ready.
pub fn wanted(app: &AppHandle, args: &[String]) -> bool {
    let Some(key) = args.iter().find_map(|a| a.strip_prefix(crate::taskbar::ARG)) else { return false };
    *state(app).wanted.lock().unwrap() = Some(key.to_string());
    // Looked at after the key is in place, so the interface getting ready just now can't miss it.
    if app.try_state::<crate::updates::Updates>().is_some_and(|u| u.is_ui_ready()) {
        ready(app);
    }
    true
}

/// The interface can run scripts now.
pub fn ready(app: &AppHandle) {
    let Some(key) = state(app).wanted.lock().unwrap().take() else { return };
    let open = state(app).items.lock().unwrap().iter().find(|(_, i)| i.key == key).map(|(l, _)| l.clone());
    if let Some(label) = open {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let _ = reveal(&app, &label);
        });
    } else {
        let script = key.rsplit_once('|').map_or(key.as_str(), |(s, _)| s);
        let _ = app.emit("tray-run", json!({ "script": script }));
    }
}

/// The other places a widget can go. A menu of the system's: one drawn in the frame would be
/// behind the widget.
#[tauri::command]
pub fn widget_menu(app: AppHandle, window: WebviewWindow, label: String) -> Result<(), String> {
    if !own_frame(&window) || get(&app, &label).is_none() {
        return Ok(());
    }
    let now = spot(&app, &label);
    let menu = Menu::new(&app).map_err(|e| e.to_string())?;
    for (to, id, text) in [
        (Spot::Panel, "panel", "Move to the widgets panel"),
        (Spot::Top, "top", "Keep on top"),
        (Spot::Taskbar, "taskbar", "Give it a taskbar button"),
        (Spot::Own, "own", "Open in its own window"),
    ] {
        if to != now {
            let item = MenuItem::with_id(&app, format!("widget:{id}:{label}"), text, true, None::<&str>).map_err(|e| e.to_string())?;
            menu.append(&item).map_err(|e| e.to_string())?;
        }
    }
    window.popup_menu(&menu).map_err(|e| e.to_string())
}

/// A choice in `widget_menu`: `widget:<spot>:<label>`.
pub fn menu_chosen(app: &AppHandle, id: &str) -> bool {
    let Some((to, label)) = id.strip_prefix("widget:").and_then(|r| r.split_once(':')) else { return false };
    let Ok(to) = serde_json::from_value::<Spot>(json!(to)) else { return false };
    let (app, label) = (app.clone(), label.to_string());
    tauri::async_runtime::spawn(async move {
        if let Err(e) = put(&app, &label, to) {
            eprintln!("widget: {e}");
        }
    });
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_panel_keeps_one_size_for_widgets_that_fit() {
        let sizes = [(260.0, 120.0), (340.0, 300.0), (900.0, 700.0)];
        let small = panel_room(sizes.iter(), Some((true, sizes[0], (0.0, 0.0))));
        let large = panel_room(sizes.iter(), Some((true, sizes[2], (0.0, 0.0))));
        assert_eq!(small, MOST);
        assert_eq!(small, large, "the tabs stay put");
    }

    #[test]
    fn a_widget_that_cannot_shrink_gets_the_room_it_needs() {
        let sizes = [(900.0, 700.0)];
        assert_eq!(panel_room(sizes.iter(), Some((false, sizes[0], (0.0, 0.0)))), (900.0, 700.0));
        assert_eq!(panel_room(sizes.iter(), Some((true, sizes[0], (600.0, 100.0)))), (600.0, MOST.1));
        assert_eq!(panel_room([].iter(), None), LEAST);
    }

    #[test]
    fn a_widget_sits_inside_its_frame() {
        let ((x, y), (w, h)) = room(((100, 50), (600, 400)), 1.5, true);
        assert_eq!((x, y), (100 + 150, 50 + 78));
        assert!(x + w <= 700 && y + h <= 450);
    }

    #[test]
    fn reads_what_an_earlier_version_saved() {
        let s: Saved = serde_json::from_str(r#"{ "spot": "top" }"#).unwrap();
        assert!(s.spot == Spot::Top && !s.small && s.at.is_none());
    }
}
