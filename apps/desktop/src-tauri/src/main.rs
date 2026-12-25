// Prevents an extra console window on Windows in release builds (and in the update test's debug ones).
#![cfg_attr(any(not(debug_assertions), feature = "no-console"), windows_subsystem = "windows")]

fn main() {
    yenae_script_lib::run()
}
