mod telnet;
mod connection_lifecycle;
mod image_upload;
use connection_lifecycle::{ConnectionAttempt, ConnectionEvents};
pub mod uao;
#[cfg(target_os = "linux")]
mod linux_notification;

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Manager, State};
#[cfg(desktop)]
use tauri::{Window, WindowEvent};
use telnet::{BbsCharset, BbsConnection, ConnectionStatusPayload};

pub struct StartupState {
    pub revealed: AtomicBool,
    pub pending_maximize: AtomicBool,
}

impl StartupState {
    fn new() -> Self {
        Self {
            revealed: AtomicBool::new(false),
            pending_maximize: AtomicBool::new(false),
        }
    }
}

fn reveal_main_window(_app: &AppHandle, _startup: &StartupState) {
    if _startup.revealed.swap(true, Ordering::SeqCst) {
        return;
    }
    #[cfg(desktop)]
    {
        if let Some(main_window) = _app.get_webview_window("main") {
            if _startup.pending_maximize.swap(false, Ordering::SeqCst) {
                let _ = main_window.maximize();
            }
            let _ = main_window.show();
            let _ = main_window.set_focus();
        }
        if let Some(splash_window) = _app.get_webview_window("splashscreen") {
            let _ = splash_window.close();
        }
    }
}

#[tauri::command]
fn complete_startup(app: AppHandle, startup: State<'_, StartupState>) {
    reveal_main_window(&app, &startup);
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct WindowState {
    pub width: f64,
    pub height: f64,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub is_maximized: bool,
}

impl WindowState {
    fn load(app: &AppHandle) -> Option<Self> {
        let path = app.path().app_config_dir().ok()?.join("window_state.json");
        let content = std::fs::read_to_string(path).ok()?;
        serde_json::from_str(&content).ok()
    }

    fn save(&self, app: &AppHandle) {
        if let Ok(config_dir) = app.path().app_config_dir() {
            let _ = std::fs::create_dir_all(&config_dir);
            let path = config_dir.join("window_state.json");
            if let Ok(json) = serde_json::to_string_pretty(self) {
                let _ = std::fs::write(path, json);
            }
        }
    }

    fn clear(app: &AppHandle) {
        if let Ok(config_dir) = app.path().app_config_dir() {
            let path = config_dir.join("window_state.json");
            let _ = std::fs::remove_file(path);
        }
    }

    #[cfg(desktop)]
    fn apply_geometry_to(&self, window: &tauri::WebviewWindow) {
        use tauri::{LogicalPosition, LogicalSize, Position, Size};
        if self.is_maximized {
            return;
        }
        if self.width >= 400.0 && self.height >= 300.0 {
            let _ = window.set_size(Size::Logical(LogicalSize {
                width: self.width,
                height: self.height,
            }));
        }
        if let (Some(x), Some(y)) = (self.x, self.y) {
            if x >= 0.0 && y >= 0.0 && x < 10000.0 && y < 10000.0 {
                let _ = window.set_position(Position::Logical(LogicalPosition { x, y }));
            }
        }
    }
}

#[cfg(desktop)]
fn save_current_window_state(window: &Window) {
    let scale = window.scale_factor().unwrap_or(1.0);
    let size = match window.outer_size() {
        Ok(size) => size,
        Err(_) => return,
    };
    let position = window.outer_position().ok();
    let is_maximized = window.is_maximized().unwrap_or(false);
    let state = WindowState {
        width: f64::from(size.width) / scale,
        height: f64::from(size.height) / scale,
        x: position.map(|pos| f64::from(pos.x) / scale),
        y: position.map(|pos| f64::from(pos.y) / scale),
        is_maximized,
    };
    if state.width >= 400.0 && state.height >= 300.0 {
        state.save(&window.app_handle());
    }
}

pub struct AntiIdleSettings {
    pub enabled: bool,
    pub interval_secs: u64,
    pub keys_suppressed: bool,
}

pub struct AppState {
    pub connections: Arc<Mutex<HashMap<String, BbsConnection>>>,
    pub connection_attempts: Mutex<HashMap<String, Arc<ConnectionAttempt>>>,
    pub cancelled_before_start: Mutex<HashSet<(String, String)>>,
    pub anti_idle: Arc<Mutex<AntiIdleSettings>>,
    pub remember_window_state: Arc<Mutex<bool>>,
}

#[tauri::command]
async fn connect(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    address: String,
    port: u16,
    charset: Option<String>,
    transport: Option<String>,
    attempt_id: String,
) -> Result<String, String> {
    let attempt = ConnectionAttempt::new(attempt_id);
    {
        // Always lock attempts before connections, including the final commit.
        let mut attempts = state.connection_attempts.lock().map_err(|e| e.to_string())?;
        if state.cancelled_before_start.lock().map_err(|e| e.to_string())?.remove(&(tab_id.clone(), attempt.id.clone())) {
            attempt.cancel();
            return Err("CONNECTION_CANCELLED".into());
        }
        if let Some(old) = attempts.insert(tab_id.clone(), attempt.clone()) { old.cancel(); }
        if let Some(old) = state.connections.lock().map_err(|e| e.to_string())?.remove(&tab_id) { old.disconnect(); }
    }
    let events = ConnectionEvents::new(app, attempt.clone());
    let _ = events.emit("connection-status", ConnectionStatusPayload { tab_id: tab_id.clone(), status: "connecting".into() });
    let transport = transport.unwrap_or_else(|| if port == 22 || port == 8888 { "ssh".into() } else { "telnet".into() });
    let charset = charset.as_deref().map(BbsCharset::from_str).unwrap_or(BbsCharset::Big5);
    let result = tokio::select! {
        biased;
        _ = attempt.cancelled() => Err("CONNECTION_CANCELLED".to_string()),
        result = async {
            match transport.as_str() {
                "wss" => BbsConnection::connect_wss(tab_id.clone(), &address, charset, events.clone()).await,
                "ssh" => BbsConnection::connect_ssh(tab_id.clone(), &address, port, charset, events.clone()).await,
                _ => BbsConnection::connect_telnet(tab_id.clone(), &address, port, charset, events.clone()).await,
            }
        } => result,
    };
    let attempts = state.connection_attempts.lock().map_err(|e| e.to_string())?;
    let current = attempt.is_current(attempts.get(&tab_id));
    match result {
        Ok(conn) if current => {
            let is_suppressed = state.anti_idle.lock().map(|s| s.keys_suppressed).unwrap_or(false);
            conn.set_keys_suppressed(is_suppressed);
            state.connections.lock().map_err(|e| e.to_string())?.insert(tab_id, conn);
            Ok("connected".into())
        }
        Ok(conn) => { conn.disconnect(); Err("CONNECTION_CANCELLED".into()) }
        Err(error) => {
            if current {
                let _ = events.emit("connection-status", ConnectionStatusPayload { tab_id: tab_id.clone(), status: "disconnected".into() });
                // Retain the cancelled slot until disconnect/replacement, so a
                // delayed disconnect cannot create a never-consumed tombstone.
            }
            attempt.cancel();
            Err(error)
        }
    }
}

#[tauri::command]
async fn set_charset(
    state: State<'_, AppState>,
    tab_id: String,
    charset: String,
) -> Result<(), String> {
    let map = state.connections.lock().map_err(|e| e.to_string())?;
    if let Some(conn) = map.get(&tab_id) {
        conn.set_charset(BbsCharset::from_str(&charset));
        Ok(())
    } else {
        Err(format!("Tab {} not connected", tab_id))
    }
}

#[tauri::command]
fn connection_session(state: State<'_, AppState>, tab_id: String) -> Result<String, String> {
    let map = state.connections.lock().map_err(|e| e.to_string())?;
    map.get(&tab_id).map(|conn| conn.session_token()).ok_or_else(|| "未連線".to_string())
}

#[tauri::command]
async fn send_input(
    state: State<'_, AppState>,
    tab_id: String,
    data: String,
    expected_session: Option<String>,
) -> Result<(), String> {
    let conn = {
        let map = state.connections.lock().map_err(|e| e.to_string())?;
        map.get(&tab_id).cloned()
    };
    if let Some(conn) = conn {
        if expected_session.as_ref().is_some_and(|expected| expected != &conn.session_token()) {
            return Err("STALE_CONNECTION: 連線已變更，已取消舊貼上".to_string());
        }
        tauri::async_runtime::spawn_blocking(move || {
            conn.record_activity();
            conn.send(&data).map_err(|e| e.to_string())
        })
            .await.map_err(|e| e.to_string())?
    } else {
        Err(format!("Tab {} not connected", tab_id))
    }
}

#[tauri::command]
async fn send_bytes(
    state: State<'_, AppState>,
    tab_id: String,
    bytes: Vec<u8>,
) -> Result<(), String> {
    let conn = {
        let map = state.connections.lock().map_err(|e| e.to_string())?;
        map.get(&tab_id).cloned()
    };
    if let Some(conn) = conn {
        tauri::async_runtime::spawn_blocking(move || {
            conn.record_activity();
            conn.send_raw(&bytes).map_err(|e| e.to_string())
        })
            .await.map_err(|e| e.to_string())?
    } else {
        Err(format!("Tab {} not connected", tab_id))
    }
}

#[tauri::command]
fn set_raw_terminal_capture(enabled: bool) -> Result<(), String> {
    #[cfg(debug_assertions)]
    telnet::set_raw_capture_enabled(enabled);
    #[cfg(not(debug_assertions))]
    let _ = enabled;
    Ok(())
}

#[tauri::command]
async fn record_activity(
    state: State<'_, AppState>,
    tab_id: Option<String>,
) -> Result<(), String> {
    let map = state.connections.lock().map_err(|e| e.to_string())?;
    if let Some(id) = tab_id {
        if let Some(conn) = map.get(&id) {
            conn.record_activity();
        }
    } else {
        for conn in map.values() {
            conn.record_activity();
        }
    }
    Ok(())
}

#[tauri::command]
async fn set_anti_idle(
    state: State<'_, AppState>,
    enabled: bool,
    interval_secs: u64,
) -> Result<(), String> {
    let mut config = state.anti_idle.lock().map_err(|e| e.to_string())?;
    config.enabled = enabled;
    config.interval_secs = interval_secs;
    println!("[Rust Anti-Idle] Config updated: enabled={}, interval={}s", enabled, interval_secs);
    Ok(())
}

#[tauri::command]
async fn set_anti_idle_suppressed(
    state: State<'_, AppState>,
    suppressed: bool,
    tab_id: Option<String>,
) -> Result<(), String> {
    {
        let mut config = state.anti_idle.lock().map_err(|e| e.to_string())?;
        config.keys_suppressed = suppressed;
    }
    let map = state.connections.lock().map_err(|e| e.to_string())?;
    if let Some(id) = tab_id {
        if let Some(conn) = map.get(&id) {
            conn.set_keys_suppressed(suppressed);
            if !suppressed {
                conn.record_activity();
            }
        }
    } else {
        for conn in map.values() {
            conn.set_keys_suppressed(suppressed);
            if !suppressed {
                conn.record_activity();
            }
        }
    }
    println!("[Rust Anti-Idle] Keys suppression updated: suppressed={}", suppressed);
    Ok(())
}

#[tauri::command]
async fn disconnect(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    attempt_id: String,
) -> Result<(), String> {
    let mut attempts = state.connection_attempts.lock().map_err(|e| e.to_string())?;
    if attempts.get(&tab_id).is_none_or(|current| current.id != attempt_id) {
        // disconnect can be dispatched before the async connect command starts.
        state.cancelled_before_start.lock().map_err(|e| e.to_string())?.insert((tab_id, attempt_id));
        return Ok(());
    }
    if let Some(attempt) = attempts.remove(&tab_id) {
        let _ = ConnectionEvents::new(app, attempt.clone()).emit("connection-status", ConnectionStatusPayload {
            tab_id: tab_id.clone(), status: "disconnected".into(),
        });
        attempt.cancel();
    }
    if let Some(old) = state.connections.lock().map_err(|e| e.to_string())?.remove(&tab_id) { old.disconnect(); }
    Ok(())
}

#[tauri::command]
async fn open_browser_url(app: AppHandle, url: String) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    app.opener().open_url(&url, None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn save_window_state(
    app: AppHandle,
    width: f64,
    height: f64,
    x: Option<f64>,
    y: Option<f64>,
    is_maximized: bool,
) -> Result<(), String> {
    let state = WindowState {
        width,
        height,
        x,
        y,
        is_maximized,
    };
    state.save(&app);
    Ok(())
}

#[tauri::command]
async fn get_saved_window_state(app: AppHandle) -> Result<Option<WindowState>, String> {
    Ok(WindowState::load(&app))
}

#[tauri::command]
async fn set_remember_window_state(
    app: AppHandle,
    state: State<'_, AppState>,
    enabled: bool,
) -> Result<(), String> {
    if let Ok(mut remember) = state.remember_window_state.lock() {
        *remember = enabled;
    }
    if !enabled {
        WindowState::clear(&app);
    }
    Ok(())
}

#[tauri::command]
async fn set_always_on_top(_app: AppHandle, _always_on_top: bool) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        if let Some(window) = _app.get_webview_window("main") {
            window.set_always_on_top(_always_on_top).map_err(|e| e.to_string())?;
            return Ok(_always_on_top);
        } else {
            return Err("找不到主視窗".to_string());
        }
    }
    #[cfg(not(desktop))]
    {
        Ok(false)
    }
}

pub fn clamp_fit_window_inner_size(
    width: f64,
    height: f64,
    max_width: f64,
    max_height: f64,
) -> Option<(f64, f64)> {
    if !width.is_finite() || !height.is_finite() {
        return None;
    }
    let upper_w = if max_width.is_finite() { max_width.max(360.0) } else { 10000.0 };
    let upper_h = if max_height.is_finite() { max_height.max(360.0) } else { 10000.0 };
    let w = width.clamp(360.0, upper_w).round();
    let h = height.clamp(360.0, upper_h).round();
    Some((w, h))
}

#[tauri::command]
async fn fit_window_inner_size(app: AppHandle, width: f64, height: f64) -> Result<bool, String> {
    #[cfg(desktop)]
    {
        use tauri::{LogicalSize, Size};
        let Some(window) = app.get_webview_window("main") else {
            return Ok(false);
        };
        if window.is_maximized().unwrap_or(false) || window.is_fullscreen().unwrap_or(false) {
            return Ok(false);
        }

        let mut max_w = 10000.0_f64;
        let mut max_h = 10000.0_f64;
        if let Ok(Some(monitor)) = window.current_monitor() {
            let mon_scale = monitor.scale_factor().max(0.5);
            let mon_w = f64::from(monitor.size().width) / mon_scale;
            let mon_h = f64::from(monitor.size().height) / mon_scale;
            let win_scale = window.scale_factor().unwrap_or(mon_scale).max(0.5);
            let (frame_w, frame_h) = match (window.outer_size(), window.inner_size()) {
                (Ok(outer), Ok(inner)) => (
                    (f64::from(outer.width.saturating_sub(inner.width)) / win_scale).max(0.0),
                    (f64::from(outer.height.saturating_sub(inner.height)) / win_scale).max(0.0),
                ),
                _ => (16.0, 48.0),
            };
            max_w = (mon_w - frame_w - 8.0).max(360.0);
            max_h = (mon_h - frame_h - 40.0).max(360.0);
        }

        let Some((w, h)) = clamp_fit_window_inner_size(width, height, max_w, max_h) else {
            return Ok(false);
        };
        window
            .set_size(Size::Logical(LogicalSize { width: w, height: h }))
            .map_err(|e| e.to_string())?;
        Ok(true)
    }
    #[cfg(not(desktop))]
    {
        let _ = (app, width, height);
        Ok(false)
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct PttArticleItem {
    pub id: String,
    pub title: String,
    pub author: String,
    pub date: String,
    pub nrec: String,
    pub link: String,
    pub board: String,
}

pub fn parse_ptt_articles_html(html: &str, board: &str) -> Vec<PttArticleItem> {
    let mut articles = Vec::new();
    // Skip index 0 because everything before the first <div class="r-ent"> is the page header
    // which contains top navigation and Cloudflare honeypot trap links (<a href="/cdn-cgi/content?...">)
    for block in html.split("<div class=\"r-ent\">").skip(1) {
        let title_block_start = match block.find("class=\"title\"") {
            Some(idx) => idx,
            None => continue,
        };
        let title_block = &block[title_block_start..];
        let title_div_end = match title_block.find("</div>") {
            Some(idx) => idx,
            None => continue,
        };
        let title_section = &title_block[..title_div_end];

        let link_start = match title_section.find("<a href=\"") {
            Some(idx) => idx + "<a href=\"".len(),
            None => continue, // Deleted article or no link, skip
        };
        let link_end = match title_section[link_start..].find('"') {
            Some(idx) => link_start + idx,
            None => continue,
        };
        let raw_link = title_section[link_start..link_end].trim();

        // Must be a legitimate PTT article link; reject honeypots, search links, etc.
        if raw_link.contains("cdn-cgi")
            || raw_link.contains("search?")
            || raw_link.contains("javascript:")
            || !raw_link.contains("/bbs/")
        {
            continue;
        }

        // Normalize link to relative path e.g. /bbs/Stock/M.123456789.A.ABC.html
        let link = if let Some(pos) = raw_link.find("/bbs/") {
            raw_link[pos..].to_string()
        } else {
            raw_link.to_string()
        };

        if !link.ends_with(".html") {
            continue;
        }

        let id = link
            .rsplit('/')
            .next()
            .and_then(|file| file.strip_suffix(".html"))
            .unwrap_or(&link)
            .to_string();

        if !id.starts_with("M.") {
            continue;
        }

        let after_link = &title_section[link_end..];
        let title_tag_end = match after_link.find('>') {
            Some(idx) => idx + 1,
            None => continue,
        };
        let title_close = match after_link[title_tag_end..].find("</a>") {
            Some(idx) => title_tag_end + idx,
            None => continue,
        };
        let raw_title = &after_link[title_tag_end..title_close];
        let title = unescape_html(raw_title).trim().to_string();

        if title.is_empty() || title == "批踢踢實業坊" || is_deleted_article_title(&title) {
            continue;
        }

        let author = extract_tag_content(block, "class=\"author\">", "</div>").unwrap_or_default();
        if author.is_empty() || author == "-" {
            continue;
        }

        let date = extract_tag_content(block, "class=\"date\">", "</div>").unwrap_or_default();
        let raw_nrec = extract_tag_content(block, "class=\"nrec\">", "</div>").unwrap_or_default();
        let nrec = strip_tags(&raw_nrec).trim().to_string();

        articles.push(PttArticleItem {
            id,
            title,
            author,
            date,
            nrec,
            link,
            board: board.to_string(),
        });
    }
    articles
}

fn is_deleted_article_title(title: &str) -> bool {
    let clean = title.trim();
    if clean.is_empty() || clean == "-" || clean == "批踢踢實業坊" {
        return true;
    }
    if clean.contains("本文已被刪除")
        || clean.contains("本文已經被刪除")
        || clean.contains("本文已被版主刪除")
        || clean.contains("本文已被板主刪除")
    {
        return true;
    }
    let s = clean.trim_start_matches(|c| c == '(' || c == '[' || c == '<');
    if (s.starts_with("本文") || s.starts_with("此文") || s.starts_with("此篇"))
        && s.contains("刪除")
        && (s.contains("已被") || s.contains("已經被"))
    {
        return true;
    }
    if (s.starts_with("已被") || s.starts_with("已經被")) && s.contains("刪除") {
        return true;
    }
    false
}

fn extract_tag_content(text: &str, open: &str, close: &str) -> Option<String> {
    let start = text.find(open)? + open.len();
    let end = text[start..].find(close)? + start;
    Some(text[start..end].trim().to_string())
}

fn strip_tags(text: &str) -> String {
    let mut result = String::new();
    let mut in_tag = false;
    for ch in text.chars() {
        if ch == '<' {
            in_tag = true;
        } else if ch == '>' {
            in_tag = false;
        } else if !in_tag {
            result.push(ch);
        }
    }
    result
}

fn unescape_html(text: &str) -> String {
    text.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&apos;", "'")
}

#[tauri::command]
async fn fetch_ptt_board_articles(board: String) -> Result<Vec<PttArticleItem>, String> {
    let clean_board = board.trim();
    if clean_board.is_empty() {
        return Err("看板名稱不能為空".to_string());
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(8))
        .build()
        .map_err(|e| format!("無法建立 HTTP 客戶端: {}", e))?;

    let url = format!("https://www.ptt.cc/bbs/{}/index.html", clean_board);
    let resp = client
        .get(&url)
        .header("Cookie", "over18=1")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        )
        .send()
        .await
        .map_err(|e| format!("連線 PTT 失敗: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("PTT 回應狀態碼異常: HTTP {}", resp.status()));
    }

    let html = resp.text().await.map_err(|e| format!("讀取內容失敗: {}", e))?;
    Ok(parse_ptt_articles_html(&html, clean_board))
}

fn validate_ptt_article_parts(board: &str, filename: &str) -> Result<(String, String), String> {
    let clean_board = board.trim();
    if clean_board.is_empty()
        || clean_board.len() > 32
        || !clean_board
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err("看板名稱格式無效".to_string());
    }

    let clean_file = filename.trim().strip_suffix(".html").unwrap_or(filename.trim());
    let mut parts = clean_file.split('.');
    let valid = match (parts.next(), parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some("M"), Some(ts), Some("A"), Some(hex), None) => {
            !ts.is_empty()
                && ts.len() <= 10
                && ts.bytes().all(|b| b.is_ascii_digit())
                && hex.len() == 3
                && hex.bytes().all(|b| b.is_ascii_hexdigit())
        }
        (Some("M"), Some(ts), Some("A"), None, None) => {
            !ts.is_empty() && ts.len() <= 10 && ts.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    };
    if !valid {
        return Err("文章檔名格式無效".to_string());
    }

    Ok((clean_board.to_string(), clean_file.to_string()))
}

#[tauri::command]
async fn fetch_ptt_article_html(board: String, filename: String) -> Result<String, String> {
    const MAX_ARTICLE_BYTES: usize = 12 * 1024 * 1024;
    let (clean_board, clean_file) = validate_ptt_article_parts(&board, &filename)?;

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("無法建立 HTTP 客戶端: {}", e))?;

    let url = format!("https://www.ptt.cc/bbs/{}/{}.html", clean_board, clean_file);
    let mut resp = client
        .get(&url)
        .header("Cookie", "over18=1")
        .header(
            "User-Agent",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        )
        .send()
        .await
        .map_err(|e| format!("連線 PTT 失敗: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("PTT 回應狀態碼異常: HTTP {}", resp.status()));
    }

    let mut bytes = Vec::new();
    while let Some(chunk) = resp
        .chunk()
        .await
        .map_err(|e| format!("讀取文章失敗: {}", e))?
    {
        if bytes.len() + chunk.len() > MAX_ARTICLE_BYTES {
            return Err("文章網頁大小超過 12MB 上限".to_string());
        }
        bytes.extend_from_slice(&chunk);
    }

    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct TelegramSendResult {
    pub success: bool,
    pub message: String,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
struct InlineKeyboardButton {
    text: String,
    url: String,
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
struct InlineKeyboardMarkup {
    inline_keyboard: Vec<Vec<InlineKeyboardButton>>,
}

#[derive(serde::Serialize)]
struct TelegramSendMessagePayload<'a> {
    chat_id: &'a str,
    text: &'a str,
    parse_mode: &'a str,
    disable_web_page_preview: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    disable_notification: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reply_markup: Option<InlineKeyboardMarkup>,
}

#[tauri::command]
async fn send_telegram_message(
    bot_token: String,
    chat_id: String,
    text: String,
    silent: Option<bool>,
    button_url: Option<String>,
    button_text: Option<String>,
) -> Result<TelegramSendResult, String> {
    let mut clean_token = bot_token.trim().to_string();
    let clean_chat_id = chat_id.trim();

    // Strip URL prefix if user pasted full API endpoint
    if let Some(pos) = clean_token.find("/bot") {
        clean_token = clean_token[pos + 4..].to_string();
    }
    if let Some(pos) = clean_token.find("/sendMessage") {
        clean_token = clean_token[..pos].to_string();
    }

    // Strip leading "bot" prefix if user entered e.g. bot123456:ABC...
    if clean_token.to_lowercase().starts_with("bot") {
        let remainder = &clean_token[3..];
        if remainder.chars().next().map_or(false, |c| c.is_ascii_digit()) {
            clean_token = remainder.to_string();
        }
    }

    let clean_token = clean_token.trim().trim_matches('/').to_string();

    if clean_token.is_empty() {
        return Ok(TelegramSendResult {
            success: false,
            message: "Telegram Bot Token 未填寫".to_string(),
        });
    }
    if clean_chat_id.is_empty() {
        return Ok(TelegramSendResult {
            success: false,
            message: "Telegram Chat ID 未填寫".to_string(),
        });
    }

    // Proactive format diagnostics
    if clean_token.starts_with('@') || clean_token.starts_with("t.me/") {
        return Ok(TelegramSendResult {
            success: false,
            message: "Bot Token 填寫錯誤：您似乎填寫成了機器人帳號或連結（例如 @xxx_bot），請填寫 @BotFather 發給的「HTTP API Token」（格式應為 123456789:ABCdef...）".to_string(),
        });
    }

    if !clean_token.contains(':') {
        if clean_chat_id.contains(':') {
            return Ok(TelegramSendResult {
                success: false,
                message: "您似乎把「Bot Token」和「Chat ID」的位置填反了！Bot Token 應包含冒號（例如 123456789:ABC...），而 Chat ID 通常為純數字（例如 987654321）。".to_string(),
            });
        }
        return Ok(TelegramSendResult {
            success: false,
            message: "Bot Token 格式錯誤：有效的 Telegram Bot Token 必須包含冒號「:」（格式為 數字:英數代碼，例如 123456789:AA...）。請檢查是否複製不完整或誤填為 Chat ID。".to_string(),
        });
    }

    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(|e| format!("無法建立 HTTP 客戶端: {}", e))?;

    let url = format!("https://api.telegram.org/bot{}/sendMessage", clean_token);

    let reply_markup = button_url.and_then(|u| {
        let trimmed = u.trim().to_string();
        if trimmed.is_empty() {
            None
        } else {
            let label = button_text
                .unwrap_or_else(|| "📖 開啟 PTT 好讀版".to_string());
            Some(InlineKeyboardMarkup {
                inline_keyboard: vec![vec![InlineKeyboardButton {
                    text: label,
                    url: trimmed,
                }]],
            })
        }
    });

    let payload = TelegramSendMessagePayload {
        chat_id: clean_chat_id,
        text: &text,
        parse_mode: "HTML",
        disable_web_page_preview: true,
        disable_notification: silent,
        reply_markup,
    };

    let json_body = serde_json::to_string(&payload)
        .map_err(|e| format!("序列化 Payload 失敗: {}", e))?;

    let resp = client
        .post(&url)
        .header("Content-Type", "application/json")
        .body(json_body)
        .send()
        .await
        .map_err(|e| format!("發送至 Telegram 失敗 (網路連線錯誤): {}", e.without_url()))?;

    let status = resp.status();
    let body = resp.text().await.unwrap_or_default();

    if status.is_success() && serde_json::from_str::<serde_json::Value>(&body)
        .ok().and_then(|v| v["ok"].as_bool()) == Some(true) {
        Ok(TelegramSendResult {
            success: true,
            message: "訊息發送成功！".to_string(),
        })
    } else {
        let err_detail = if let Ok(v) = serde_json::from_str::<serde_json::Value>(&body) {
            v["description"].as_str().unwrap_or(&body).to_string()
        } else {
            body
        };

        let friendly_msg = if status.as_u16() == 404 {
            "Telegram 回應錯誤 (HTTP 404 Not Found)：Telegram 伺服器找不到此機器人。請確認 Bot Token 是否完整複製自 @BotFather（Token 格式應如 123456789:ABCdef...，不可有前後多餘字元）。".to_string()
        } else if status.as_u16() == 400 && err_detail.to_lowercase().contains("chat not found") {
            "Telegram 回應錯誤：找不到 Chat ID。請先在 Telegram 的機器人對話框點擊 Start。".to_string()
        } else if status.as_u16() == 401 {
            "Telegram 回應錯誤 (HTTP 401 Unauthorized)：Bot Token 無效或已被撤銷，請向 @BotFather 重新獲取 Token。".to_string()
        } else {
            format!("Telegram 回應錯誤 (HTTP {})", status)
        };

        Ok(TelegramSendResult {
            success: false,
            message: friendly_msg,
        })
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct DiscordSendResult {
    pub success: bool,
    pub message: String,
    pub status: Option<u16>,
    pub retry_after_ms: Option<u64>,
}

fn is_valid_discord_webhook_url(raw_url: &str) -> bool {
    let Ok(url) = reqwest::Url::parse(raw_url) else { return false; };
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some()
        || url.port().is_some() || url.query().is_some() || url.fragment().is_some() {
        return false;
    }
    if !matches!(url.host_str(), Some("discord.com" | "discordapp.com" | "ptb.discord.com" | "canary.discord.com")) {
        return false;
    }
    let Some(rest) = url.path().strip_prefix("/api/webhooks/") else { return false; };
    let mut parts = rest.split('/');
    let (Some(id), Some(token)) = (parts.next(), parts.next()) else { return false; };
    !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) && !token.is_empty()
        && token.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
        && parts.next().is_none()
}

#[tauri::command]
async fn send_discord_webhook(webhook_url: String, payload_json: String) -> Result<DiscordSendResult, String> {
    let result = |success, message: &str, status, retry_after_ms| DiscordSendResult {
        success, message: message.to_string(), status, retry_after_ms,
    };
    let clean_url = webhook_url.trim();
    if !is_valid_discord_webhook_url(clean_url) {
        return Ok(result(false, "Discord Webhook 網址格式不正確", None, None));
    }
    if payload_json.len() > 65536 || serde_json::from_str::<serde_json::Value>(&payload_json).is_err() {
        return Ok(result(false, "Payload 格式無效或超過 64KB", None, None));
    }
    let client = reqwest::Client::builder().timeout(std::time::Duration::from_secs(10))
        .redirect(reqwest::redirect::Policy::none()).build()
        .map_err(|_| "無法建立 HTTP 客戶端".to_string())?;
    let mut url = reqwest::Url::parse(clean_url).map_err(|_| "Discord 網址格式不正確".to_string())?;
    url.query_pairs_mut().append_pair("wait", "true");
    let mut resp = client.post(url).header("Content-Type", "application/json").body(payload_json)
        .send().await.map_err(|_| "Discord 網路連線失敗，訊息是否送達未知".to_string())?;
    let status = resp.status().as_u16();
    let mut retry = resp.headers().get(reqwest::header::RETRY_AFTER)
        .and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite() && *v >= 0.0)
        .map(|v| (v * 1000.0).ceil().min(u64::MAX as f64) as u64);
    if status == 429 && retry.is_none() {
        let mut body = Vec::new();
        while let Ok(Some(chunk)) = resp.chunk().await {
            if body.len() + chunk.len() > 8192 { break; }
            body.extend_from_slice(&chunk);
        }
        retry = serde_json::from_slice::<serde_json::Value>(&body).ok()
            .and_then(|v| v.get("retry_after").and_then(|n| n.as_f64()))
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| (v * 1000.0).ceil().min(u64::MAX as f64) as u64);
    }
    if status == 200 {
        Ok(result(true, "訊息發送成功！", Some(status), None))
    } else if (200..300).contains(&status) {
        Ok(result(false, "Discord 未確認訊息已儲存，請至頻道確認。", Some(status), None))
    } else if status == 429 {
        Ok(result(false, "Discord 頻率限制，將稍後重試。", Some(status), retry))
    } else if status == 401 || status == 404 {
        Ok(result(false, "Discord Webhook 無效或已被刪除。", Some(status), None))
    } else {
        Ok(result(false, &format!("Discord 回應錯誤 (HTTP {})", status), Some(status), None))
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub struct CloudflareSyncResult {
    pub success: bool,
    pub message: String,
    pub token: Option<String>,
    pub rule_count: Option<usize>,
    pub updated_at: Option<u64>,
}

#[tauri::command]
async fn cloud_push_request(
    worker_url: String,
    secret_key: String,
    method: String,
    payload_json: Option<String>,
) -> Result<serde_json::Value, String> {
    let mut url = reqwest::Url::parse(worker_url.trim())
        .map_err(|_| "推播網址格式不正確".to_string())?;
    let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if url.scheme() != "https" && !(url.scheme() == "http" && local) {
        return Err("推播伺服器必須使用 HTTPS".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("推播網址不可包含帳密".to_string());
    }
    url.set_query(None);
    url.set_fragment(None);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build().map_err(|e| e.to_string())?;
    let mut request = match method.as_str() {
        "GET" => client.get(url),
        "POST" => client.post(url).header("Content-Type", "application/json")
            .body(payload_json.unwrap_or_else(|| "{}".to_string())),
        _ => return Err("不支援的推播請求方法".to_string()),
    };
    if !secret_key.is_empty() {
        request = request.header("Authorization", format!("Bearer {}", secret_key.trim()));
    }
    let mut response = request.send().await.map_err(|_| "推播伺服器網路連線失敗".to_string())?;
    let status = response.status();
    if response.content_length().unwrap_or(0) > 1024 * 1024 {
        return Err("伺服器回應超過 1 MiB 上限".to_string());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| "讀取推播伺服器回應失敗".to_string())? {
        if body.len() + chunk.len() > 1024 * 1024 {
            return Err("伺服器回應超過 1 MiB 上限".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    let mut value: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(v) => v,
        Err(_) => {
            let msg = if status.as_u16() == 502 || status.as_u16() == 504 {
                format!("伺服器連線逾時 (HTTP {})，請稍後重試", status.as_u16())
            } else if !status.is_success() {
                format!("伺服器回應異常 (HTTP {})，請稍後重試", status.as_u16())
            } else {
                "伺服器未回傳合法資料，請稍後重試".to_string()
            };
            return Err(msg);
        }
    };
    let object = value.as_object_mut().ok_or_else(|| "伺服器回應格式錯誤".to_string())?;
    if !status.is_success() || object.get("success").and_then(|v| v.as_bool()) != Some(true) {
        object.insert("success".to_string(), serde_json::Value::Bool(false));
    }
    object.insert("httpStatus".to_string(), serde_json::json!(status.as_u16()));
    Ok(value)
}

#[tauri::command]
async fn sync_to_cloudflare_worker(worker_url: String, secret_key: String, payload_json: String) -> Result<CloudflareSyncResult, String> {
    let base = worker_url.trim().trim_end_matches('/');
    let target = if base.ends_with("/sync") { base.to_string() } else { format!("{}/sync", base) };
    let value = cloud_push_request(target, secret_key, "POST".to_string(), Some(payload_json)).await?;
    Ok(CloudflareSyncResult {
        success: value["success"].as_bool() == Some(true),
        message: value["message"].as_str().unwrap_or("同步回應未確認成功").to_string(),
        token: value["token"].as_str().map(str::to_string),
        rule_count: value["rule_count"].as_u64().or_else(|| value["ruleCount"].as_u64()).map(|n| n as usize),
        updated_at: value["updated_at"].as_u64().or_else(|| value["updatedAt"].as_u64()),
    })
}

#[tauri::command]
async fn test_cloudflare_worker(worker_url: String, secret_key: String) -> Result<CloudflareSyncResult, String> {
    let base = worker_url.trim().trim_end_matches('/');
    let target = if base.ends_with("/sync") { base.to_string() } else { format!("{}/sync", base) };
    let value = cloud_push_request(target, secret_key, "GET".to_string(), None).await?;
    let success = value["success"].as_bool() == Some(true) && value.get("config").is_some();
    Ok(CloudflareSyncResult {
        success,
        message: if success { "連線與身份驗證成功".to_string() } else { value["message"].as_str().unwrap_or("連線未確認成功").to_string() },
        token: None,
        rule_count: None,
        updated_at: None,
    })
}

#[cfg(target_os = "macos")]
extern "C" {
    fn init_mac_notifications();
    fn mac_send_notification(
        title: *const std::os::raw::c_char,
        body: *const std::os::raw::c_char,
        subtitle: *const std::os::raw::c_char,
        url: *const std::os::raw::c_char,
        sound: bool,
        err_buf: *mut std::os::raw::c_char,
        err_buf_len: std::os::raw::c_int,
    ) -> bool;
    #[allow(dead_code)]
    fn is_valid_ptt_article_url_c(url: *const std::os::raw::c_char) -> bool;
}

#[tauri::command]
async fn send_system_notification(
    title: String,
    body: String,
    subtitle: Option<String>,
    url: Option<String>,
    sound: Option<bool>,
    app_handle: AppHandle,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            let _ = &app_handle;
            let c_title = std::ffi::CString::new(title).map_err(|e| e.to_string())?;
            let c_body = std::ffi::CString::new(body).map_err(|e| e.to_string())?;
            let c_subtitle = subtitle
                .as_ref()
                .map(|s| std::ffi::CString::new(s.as_str()))
                .transpose()
                .map_err(|e| e.to_string())?;
            let c_url = url
                .as_ref()
                .map(|u| std::ffi::CString::new(u.as_str()))
                .transpose()
                .map_err(|e| e.to_string())?;

            let mut err_buf = vec![0u8; 512];
            let success = unsafe {
                mac_send_notification(
                    c_title.as_ptr(),
                    c_body.as_ptr(),
                    c_subtitle.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                    c_url.as_ref().map_or(std::ptr::null(), |u| u.as_ptr()),
                    sound.unwrap_or(true),
                    err_buf.as_mut_ptr() as *mut std::os::raw::c_char,
                    err_buf.len() as std::os::raw::c_int,
                )
            };

            if success {
                Ok(())
            } else {
                let err_str = String::from_utf8_lossy(&err_buf)
                    .trim_matches(char::from(0))
                    .to_string();
                Err(if err_str.is_empty() {
                    "無法透過 UNUserNotificationCenter 發送通知".to_string()
                } else {
                    err_str
                })
            }
        }

        #[cfg(not(target_os = "macos"))]
        {
            let _ = subtitle;
            let _ = sound;
            use tauri_plugin_notification::NotificationExt;
            let mut builder = app_handle.notification().builder();
            builder = builder.title(title).body(body);
            #[cfg(target_os = "linux")]
            let builder = linux_notification::attach_article_url(builder, url);
            #[cfg(not(target_os = "linux"))]
            let _ = url;
            builder.show().map_err(|e| {
                eprintln!("[notification] Failed to queue system notification: {e}");
                e.to_string()
            })
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn upload_image_native(
    url: String,
    file_field: String,
    file_fields: Option<Vec<String>>,
    file_name: String,
    file_bytes: Vec<u8>,
    fields: Vec<(String, String)>,
    headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    image_upload::upload(url, file_field, file_fields, file_name, file_bytes, fields, headers).await
}

#[tauri::command]
async fn delete_image_native(
    url: String,
    headers: Option<HashMap<String, String>>,
) -> Result<String, String> {
    image_upload::delete(url, headers).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let connections = Arc::new(Mutex::new(HashMap::<String, BbsConnection>::new()));
    let anti_idle = Arc::new(Mutex::new(AntiIdleSettings {
        enabled: true,
        interval_secs: 45, // default 45 seconds heartbeat
        keys_suppressed: false,
    }));
    let remember_window_state = Arc::new(Mutex::new(true));

    // Start dedicated native OS background thread for Keep-Alive
    // (100% immune to browser/webview background throttling!)
    let connections_bg = connections.clone();
    let anti_idle_bg = anti_idle.clone();
    std::thread::spawn(move || {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(10));
            let (enabled, interval, global_suppressed) = {
                let s = anti_idle_bg.lock().unwrap();
                (s.enabled, s.interval_secs, s.keys_suppressed)
            };
            if !enabled {
                continue;
            }
            let map = match connections_bg.lock() {
                Ok(m) => m,
                Err(_) => continue,
            };
            for (tab_id, conn) in map.iter() {
                if conn.check_and_send_keepalive(interval, global_suppressed) {
                    println!("[Rust Anti-Idle] Heartbeat sent to Tab {} (24/7 background protected)", tab_id);
                }
            }
        }
    });

    let app_state = AppState {
        connections,
        connection_attempts: Mutex::new(HashMap::new()),
        cancelled_before_start: Mutex::new(HashSet::new()),
        anti_idle,
        remember_window_state: remember_window_state.clone(),
    };

    #[cfg(not(desktop))]
    let _ = remember_window_state;

    #[cfg_attr(not(desktop), allow(unused_mut))]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init());

    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_process::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .on_window_event(move |window, event| {
                if matches!(event, WindowEvent::CloseRequested { .. }) {
                    if window.label() == "main" {
                        if let Ok(remember) = remember_window_state.lock() {
                            if *remember {
                                save_current_window_state(window);
                            }
                        }
                    } else if window.label() == "splashscreen" {
                        let startup = window.app_handle().state::<StartupState>();
                        if !startup.revealed.load(Ordering::SeqCst) {
                            window.app_handle().exit(0);
                        }
                    }
                }
            });
    }

    builder
        .manage(app_state)
        .manage(StartupState::new())
        .setup(|_app| {
            #[cfg(target_os = "linux")]
            linux_notification::register_click_handler(_app.handle())?;

            #[cfg(all(desktop, debug_assertions))]
            if std::env::var_os("WATERBALL_OPEN_DEVTOOLS").is_some() {
                if let Some(window) = _app.get_webview_window("main") {
                    window.open_devtools();
                }
            }

            #[cfg(desktop)]
            {
                if let Some(window) = _app.get_webview_window("main") {
                    if let Some(state) = WindowState::load(_app.handle()) {
                        state.apply_geometry_to(&window);
                        if state.is_maximized {
                            _app.state::<StartupState>()
                                .pending_maximize
                                .store(true, Ordering::SeqCst);
                        }
                    }
                }

                // Failsafe: ensure main window never stays permanently hidden if frontend stalls.
                let handle = _app.handle().clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(8));
                    let handle_for_main = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        let startup = handle_for_main.state::<StartupState>();
                        reveal_main_window(&handle_for_main, &startup);
                    });
                });
            }

            #[cfg(target_os = "macos")]
            {
                unsafe {
                    init_mac_notifications();
                }
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            connect,
            set_charset,
            send_input,
            connection_session,
            send_bytes,
            set_raw_terminal_capture,
            record_activity,
            set_anti_idle,
            set_anti_idle_suppressed,
            disconnect,
            open_browser_url,
            save_window_state,
            get_saved_window_state,
            set_remember_window_state,
            set_always_on_top,
            fit_window_inner_size,
            fetch_ptt_board_articles,
            fetch_ptt_article_html,
            send_telegram_message,
            send_discord_webhook,
            sync_to_cloudflare_worker,
            cloud_push_request,
            test_cloudflare_worker,
            send_system_notification,
            upload_image_native,
            delete_image_native,
            complete_startup,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::parse_ptt_articles_html;

    #[test]
    fn test_parse_ptt_articles_html() {
        let sample_html = r#"
        <!DOCTYPE html>
        <html>
        <head><title>Stock</title></head>
        <body>
        <a href="https://www.ptt.cc/cdn-cgi/content?id=trap123" style="display:none !important"></a>
        <div id="topbar"><a id="logo" href="/bbs/">批踢踢實業坊</a></div>
        <div class="r-ent">
            <div class="nrec"><span class="hl f2">9</span></div>
            <div class="title">
                <a href="/bbs/Stock/M.1791535001.A.2E5.html">[情報] 4938 和碩 9月營收 &amp; 獲利</a>
            </div>
            <div class="meta">
                <div class="author">q1a1</div>
                <div class="date"> 10/09</div>
            </div>
        </div>
        <div class="r-ent">
            <div class="nrec"><span class="hl f1">爆</span></div>
            <div class="title">
                <a href="/bbs/Stock/M.1791536586.A.177.html">[新聞] 台積電最新法說會資訊整理</a>
            </div>
            <div class="meta">
                <div class="author">analyst</div>
                <div class="date"> 10/09</div>
            </div>
        </div>
        <div class="r-ent">
            <div class="nrec"></div>
            <div class="title">
                (本文已被刪除) [spammer]
            </div>
            <div class="meta">
                <div class="author">-</div>
                <div class="article-menu">
                    <div class="dropdown">
                        <div class="item"><a href="/bbs/Stock/search?q=author%3Aspammer">搜尋看板內文章</a></div>
                    </div>
                </div>
                <div class="date"> 10/09</div>
            </div>
        </div>
        "#;

        let articles = parse_ptt_articles_html(sample_html, "Stock");
        assert_eq!(articles.len(), 2);

        assert_eq!(articles[0].id, "M.1791535001.A.2E5");
        assert_eq!(articles[0].title, "[情報] 4938 和碩 9月營收 & 獲利");
        assert_eq!(articles[0].author, "q1a1");
        assert_eq!(articles[0].nrec, "9");
        assert_eq!(articles[0].date, "10/09");
        assert_eq!(articles[0].link, "/bbs/Stock/M.1791535001.A.2E5.html");
        assert_eq!(articles[0].board, "Stock");

        assert_eq!(articles[1].id, "M.1791536586.A.177");
        assert_eq!(articles[1].title, "[新聞] 台積電最新法說會資訊整理");
        assert_eq!(articles[1].author, "analyst");
        assert_eq!(articles[1].nrec, "爆");
    }

    #[test]
    fn test_telegram_payload_serialization() {
        let payload = super::TelegramSendMessagePayload {
            chat_id: "12345678",
            text: "Hello <b>PTT</b>",
            parse_mode: "HTML",
            disable_web_page_preview: true,
            disable_notification: Some(true),
            reply_markup: Some(super::InlineKeyboardMarkup {
                inline_keyboard: vec![vec![super::InlineKeyboardButton {
                    text: "📖 開啟 PTT 好讀版".to_string(),
                    url: "https://www.ptt.cc/bbs/Stock/M.123.html".to_string(),
                }]],
            }),
        };
        let json = serde_json::to_string(&payload).unwrap();
        assert!(json.contains("\"chat_id\":\"12345678\""));
        assert!(json.contains("\"parse_mode\":\"HTML\""));
        assert!(json.contains("\"disable_web_page_preview\":true"));
        assert!(json.contains("\"disable_notification\":true"));
        assert!(json.contains("\"inline_keyboard\""));
        assert!(json.contains("開啟 PTT 好讀版"));
    }

    #[test]
    fn test_is_valid_discord_webhook_url() {
        assert!(super::is_valid_discord_webhook_url("https://discord.com/api/webhooks/123456789/abcdef"));
        assert!(super::is_valid_discord_webhook_url("https://discordapp.com/api/webhooks/987654321/fedcba"));
        assert!(super::is_valid_discord_webhook_url("https://ptb.discord.com/api/webhooks/111222333/xyz_123-abc"));
        assert!(super::is_valid_discord_webhook_url("https://canary.discord.com/api/webhooks/444555666/token"));

        // Invalid: non-https
        assert!(!super::is_valid_discord_webhook_url("http://discord.com/api/webhooks/123/abc"));
        // Invalid: wrong host
        assert!(!super::is_valid_discord_webhook_url("https://evil-discord.com/api/webhooks/123/abc"));
        assert!(!super::is_valid_discord_webhook_url("https://discord.evil.com/api/webhooks/123/abc"));
        // Invalid: wrong path
        assert!(!super::is_valid_discord_webhook_url("https://discord.com/api/users/@me"));
        assert!(!super::is_valid_discord_webhook_url("https://discord.com/api/webhooks/"));
        // Invalid: malformed url
        assert!(!super::is_valid_discord_webhook_url("not_a_url"));
        for url in ["https://discord.com:8443/api/webhooks/123/token", "https://user@discord.com/api/webhooks/123/token", "https://discord.com/api/webhooks/123/token/slack", "https://discord.com/api/webhooks/123/token?wait=true", "https://discord.com/api/webhooks/abc", "https://discord.com/api/webhooks/123/token#fragment"] {
            assert!(!super::is_valid_discord_webhook_url(url), "{}", url);
        }
    }

    #[test]
    #[cfg(target_os = "macos")]
    fn test_is_valid_ptt_article_url() {
        use std::ffi::CString;
        unsafe {
            let valid1 = CString::new("https://www.ptt.cc/bbs/Stock/M.1791535001.A.2E5.html").unwrap();
            assert!(super::is_valid_ptt_article_url_c(valid1.as_ptr()));

            let valid2 = CString::new("https://ptt.cc/bbs/Gossiping/M.1234567890.A.BC1.html").unwrap();
            assert!(super::is_valid_ptt_article_url_c(valid2.as_ptr()));

            let valid_query = CString::new("https://www.ptt.cc/bbs/C_Chat/M.123.A.456.html?from=board#target").unwrap();
            assert!(super::is_valid_ptt_article_url_c(valid_query.as_ptr()));

            let http = CString::new("http://www.ptt.cc/bbs/Stock/M.123.A.456.html").unwrap();
            assert!(!super::is_valid_ptt_article_url_c(http.as_ptr()));

            let evil_host = CString::new("https://evil.com/bbs/Stock/M.123.A.456.html").unwrap();
            assert!(!super::is_valid_ptt_article_url_c(evil_host.as_ptr()));

            let traversal = CString::new("https://www.ptt.cc/bbs/Stock/../../evil.html").unwrap();
            assert!(!super::is_valid_ptt_article_url_c(traversal.as_ptr()));

            let not_article = CString::new("https://www.ptt.cc/bbs/index.html").unwrap();
            assert!(!super::is_valid_ptt_article_url_c(not_article.as_ptr()));

            let js_scheme = CString::new("javascript:alert(1)").unwrap();
            assert!(!super::is_valid_ptt_article_url_c(js_scheme.as_ptr()));

            // Verify mac_send_notification rejects invalid URLs before attempting delivery
            let title = CString::new("Test").unwrap();
            let body = CString::new("Body").unwrap();
            let mut err_buf = vec![0u8; 512];
            let ok = super::mac_send_notification(
                title.as_ptr(),
                body.as_ptr(),
                std::ptr::null(),
                evil_host.as_ptr(),
                false,
                err_buf.as_mut_ptr() as *mut std::os::raw::c_char,
                err_buf.len() as std::os::raw::c_int,
            );
            assert!(!ok);
            let err_msg = String::from_utf8_lossy(&err_buf).trim_matches(char::from(0)).to_string();
            assert!(err_msg.contains("不合法的 PTT 文章網址"), "unexpected err_msg: {}", err_msg);
        }
    }

    #[test]
    fn test_startup_state_flags() {
        use std::sync::atomic::Ordering;
        let state = super::StartupState::new();
        assert!(!state.revealed.load(Ordering::SeqCst));
        assert!(!state.pending_maximize.load(Ordering::SeqCst));
        state.pending_maximize.store(true, Ordering::SeqCst);
        assert!(state.pending_maximize.swap(false, Ordering::SeqCst));
        assert!(!state.pending_maximize.load(Ordering::SeqCst));
        assert!(!state.revealed.swap(true, Ordering::SeqCst));
        assert!(state.revealed.swap(true, Ordering::SeqCst));
    }

    #[test]
    fn test_validate_ptt_article_parts() {
        assert_eq!(
            super::validate_ptt_article_parts("Stock", "M.1729600000.A.123").unwrap(),
            ("Stock".to_string(), "M.1729600000.A.123".to_string())
        );
        assert_eq!(
            super::validate_ptt_article_parts(" C_Chat ", "M.123.A.html").unwrap(),
            ("C_Chat".to_string(), "M.123.A".to_string())
        );
        assert!(super::validate_ptt_article_parts("", "M.123.A").is_err());
        assert!(super::validate_ptt_article_parts("Stock/evil", "M.123.A").is_err());
        assert!(super::validate_ptt_article_parts("Stock", "M.123.A?x=1").is_err());
        assert!(super::validate_ptt_article_parts("Stock", "../M.123.A").is_err());
        assert!(super::validate_ptt_article_parts("Stock", "G.123.A.123").is_err());
        assert!(super::validate_ptt_article_parts("Stock", "M.123.A.ZZZ").is_err());
    }

    #[test]
    fn test_clamp_fit_window_inner_size() {
        assert_eq!(
            super::clamp_fit_window_inner_size(804.6, 540.4, 1920.0, 1080.0),
            Some((805.0, 540.0))
        );
        assert_eq!(
            super::clamp_fit_window_inner_size(200.0, 250.0, 1920.0, 1080.0),
            Some((360.0, 360.0))
        );
        assert_eq!(
            super::clamp_fit_window_inner_size(2400.0, 1400.0, 1600.0, 900.0),
            Some((1600.0, 900.0))
        );
        assert!(super::clamp_fit_window_inner_size(f64::NAN, 500.0, 1920.0, 1080.0).is_none());
        assert!(super::clamp_fit_window_inner_size(800.0, f64::INFINITY, 1920.0, 1080.0).is_none());
    }
}


