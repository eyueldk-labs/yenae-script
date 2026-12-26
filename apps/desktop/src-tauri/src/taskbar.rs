//! A widget's own button on the Windows taskbar: its own icon and name, apart from the app's,
//! that can be pinned. Pinned, it starts the script again when it isn't running
//! (`--widget=<key>`, see lib.rs).

use std::path::Path;

/// The argument a pinned button starts the app with.
pub const ARG: &str = "--widget=";

/// An .ico file around a PNG (Windows reads those since Vista).
#[cfg_attr(not(windows), allow(dead_code))]
fn ico(png: &[u8]) -> Vec<u8> {
    let mut out = vec![0, 0, 1, 0, 1, 0];
    // One image, 256 x 256 (written as 0), 32 bits, right after this header.
    out.extend([0, 0, 0, 0, 1, 0, 32, 0]);
    out.extend((png.len() as u32).to_le_bytes());
    out.extend(22u32.to_le_bytes());
    out.extend(png);
    out
}

/// A short name for a key that is the same every time and fits in an id and a file name.
#[cfg_attr(not(windows), allow(dead_code))]
fn short(key: &str) -> String {
    let hash = key.bytes().fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ b as u64).wrapping_mul(0x100_0000_01b3));
    format!("{hash:016x}")
}

/// Gives a window its own taskbar button. `png` is 256 x 256.
#[cfg(windows)]
pub fn own_button(w: &tauri::WebviewWindow, key: &str, name: &str, png: &[u8], dir: &Path) -> Result<(), Box<dyn std::error::Error>> {
    use windows::Win32::Storage::EnhancedStorage::{
        PKEY_AppUserModel_ID, PKEY_AppUserModel_RelaunchCommand, PKEY_AppUserModel_RelaunchDisplayNameResource, PKEY_AppUserModel_RelaunchIconResource,
    };
    use windows::Win32::System::Com::StructuredStorage::PROPVARIANT;
    use windows::Win32::UI::Shell::PropertiesSystem::{IPropertyStore, SHGetPropertyStoreForWindow};

    std::fs::create_dir_all(dir)?;
    let icon = dir.join(format!("{}.ico", short(key)));
    std::fs::write(&icon, ico(png))?;
    let exe = std::env::current_exe()?;
    let hwnd = w.hwnd()?;
    // SAFETY: the window is ours and open; the store is let go of at the end of this block.
    unsafe {
        let store: IPropertyStore = SHGetPropertyStoreForWindow(hwnd)?;
        // The id goes last: it is what makes the taskbar read the others.
        for (property, value) in [
            (&PKEY_AppUserModel_RelaunchCommand, format!("\"{}\" \"{ARG}{key}\"", exe.display())),
            (&PKEY_AppUserModel_RelaunchDisplayNameResource, name.to_string()),
            (&PKEY_AppUserModel_RelaunchIconResource, format!("{},0", icon.display())),
            (&PKEY_AppUserModel_ID, format!("app.yenae.script.widget.{}", short(key))),
        ] {
            store.SetValue(property, &PROPVARIANT::from(value.as_str()))?;
        }
        store.Commit()?;
    }
    Ok(())
}
#[cfg(not(windows))]
pub fn own_button(_: &tauri::WebviewWindow, _: &str, _: &str, _: &[u8], _: &Path) -> Result<(), Box<dyn std::error::Error>> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_ico_points_at_its_png() {
        let file = ico(b"png");
        assert_eq!(file.len(), 25);
        assert_eq!(&file[22..], b"png");
        assert_eq!(u32::from_le_bytes(file[18..22].try_into().unwrap()), 22);
    }

    #[test]
    fn a_key_keeps_its_id() {
        assert_eq!(short("demo#timer|w1"), short("demo#timer|w1"));
        assert_ne!(short("demo#timer|w1"), short("demo#timer|w2"));
    }
}
