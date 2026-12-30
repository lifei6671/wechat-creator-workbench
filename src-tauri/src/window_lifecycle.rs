use crate::db::{AppError, Result, Workspace};
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, State, Window};

#[derive(Default)]
pub struct HideRequest(AtomicBool);

#[tauri::command]
pub fn app_hide_confirm(
    window: Window,
    pending: State<'_, HideRequest>,
    sync: State<'_, crate::sync::SyncConnection>,
) -> Result<()> {
    if !pending.0.swap(false, Ordering::AcqRel) {
        return Ok(());
    }
    #[cfg(any(windows, target_os = "macos"))]
    window.hide().map_err(window_error)?;
    sync.wake();
    Ok(())
}

#[tauri::command]
pub fn app_hide_cancel(pending: State<'_, HideRequest>) {
    pending.0.store(false, Ordering::Release);
}

#[cfg(target_os = "macos")]
mod macos_instance;
#[cfg(target_os = "macos")]
pub use macos_instance::macos_instance;

const CLOSE_TO_TRAY: &str = "close_to_tray";

pub struct TrayPreference {
    enabled: AtomicBool,
    write: std::sync::Mutex<()>,
}

impl TrayPreference {
    pub fn load(db: &Workspace) -> Result<Self> {
        let enabled = match db.setting::<bool>(CLOSE_TO_TRAY) {
            Ok(value) => value.unwrap_or(true),
            Err(error) if error.code() == "SETTINGS" => {
                eprintln!("Invalid close_to_tray setting, using the default: {error}");
                true
            }
            Err(error) => return Err(error),
        };
        Ok(Self {
            enabled: AtomicBool::new(enabled),
            write: std::sync::Mutex::new(()),
        })
    }

    fn enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    fn update(&self, db: &Workspace, enabled: bool) -> Result<()> {
        let _write = self.write.lock().expect("tray preference lock poisoned");
        db.set_setting(CLOSE_TO_TRAY, &enabled)?;
        self.enabled.store(enabled, Ordering::Release);
        Ok(())
    }
}

#[tauri::command(async)]
pub fn close_to_tray(
    db: State<'_, Workspace>,
    preference: State<'_, TrayPreference>,
    enabled: Option<bool>,
) -> Result<bool> {
    if let Some(enabled) = enabled {
        preference.update(&db, enabled)?;
        return Ok(enabled);
    }
    Ok(preference.enabled())
}

pub fn close_workspace(window: &Window) -> Result<()> {
    #[cfg(any(windows, target_os = "macos"))]
    if window.state::<TrayPreference>().enabled() {
        let pending = window.state::<HideRequest>();
        if !pending.0.swap(true, Ordering::AcqRel)
            && let Err(error) = window.emit("app-hide-requested", ())
        {
            pending.0.store(false, Ordering::Release);
            return Err(window_error(error));
        }
        return Ok(());
    }
    crate::request_exit(window.app_handle());
    Ok(())
}

fn window_error(error: tauri::Error) -> AppError {
    AppError::new("WINDOW", format!("无法操作工作台窗口：{error}"))
}

#[cfg(any(windows, target_os = "macos"))]
const TRAY_ID: &str = "workspace";

#[cfg(any(windows, target_os = "macos"))]
pub fn create_tray(app: &tauri::App) -> tauri::Result<()> {
    use tauri::{
        menu::{Menu, MenuItem},
        tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    };

    let open = MenuItem::with_id(app, "workspace-open", "打开工作台", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "workspace-quit", "退出工作台", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(app.default_window_icon().expect("application icon").clone())
        .tooltip("微信创作工作台")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                restore_window(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "workspace-open" => restore_window(app),
            "workspace-quit" => crate::request_exit(app),
            _ => {}
        })
        .build(app)?;
    Ok(())
}

pub fn restore_window(app: &AppHandle) {
    if let Some(pending) = app.try_state::<HideRequest>() {
        pending.0.store(false, Ordering::Release);
    }
    let Some(window) = app.get_window("main") else {
        return;
    };
    let restore = || -> tauri::Result<()> {
        if window.is_minimized()? {
            window.unminimize()?;
        }
        #[cfg(windows)]
        crate::graphics::ensure_usable_window_size(&window)?;
        window.show()?;
        window.set_focus()
    };
    if let Err(error) = restore() {
        eprintln!("Could not restore workspace window: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn native_close_checks_remain_responsive_while_the_workspace_is_locked() {
        use std::time::{Duration, Instant};
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        let tray = TrayPreference::load(&db).unwrap();
        let (ready, held) = std::sync::mpsc::channel();
        let (release, done) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let workspace = &db;
            scope.spawn(move || workspace.write(|_| {
                ready.send(()).unwrap();
                done.recv_timeout(Duration::from_secs(2)).unwrap();
                Ok(())
            }).unwrap());
            held.recv().unwrap();
            let start = Instant::now();
            for _ in 0..10_000 {
                assert!(tray.enabled());
                assert!(!db.exit_committed());
            }
            eprintln!("10000 native close checks during a write: {:?}", start.elapsed());
            release.send(()).unwrap();
        });
        db.finish_exit();
        assert!(db.exit_committed());
    }

    #[test]
    fn invalid_imported_tray_preference_can_be_corrected_after_startup() {
        let db = Workspace::open(std::path::Path::new(":memory:")).unwrap();
        db.set_setting(CLOSE_TO_TRAY, &serde_json::Value::Null).unwrap();
        let tray = TrayPreference::load(&db).unwrap();
        assert!(tray.enabled());
        tray.update(&db, false).unwrap();
        assert_eq!(db.setting::<bool>(CLOSE_TO_TRAY).unwrap(), Some(false));
    }

    #[test]
    fn closing_to_tray_defaults_on_and_persists_changes() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("workspace.db");
        let db = Workspace::open(&path).unwrap();
        let tray = TrayPreference::load(&db).unwrap();
        assert!(tray.enabled());
        tray.update(&db, false).unwrap();
        drop(db);
        let db = Workspace::open(&path).unwrap();
        let tray = TrayPreference::load(&db).unwrap();
        assert!(!tray.enabled());
        tray.update(&db, true).unwrap();
        assert!(tray.enabled());
        db.begin_exit();
        assert!(tray.update(&db, false).is_err());
        assert!(tray.enabled());
    }
}
