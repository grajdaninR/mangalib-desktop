#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! MangaLib Desktop — неофициальный клиент для Windows.
//!
//! Rust-слой отвечает за:
//!  * проксирование запросов к API (обходит CORS, подставляет заголовки и токен);
//!  * OAuth2-вход (Authorization Code + PKCE) через auth.lib.social — так же, как сам сайт;
//!  * хранение и автоматическое обновление токена;
//!  * открытие внешних ссылок в браузере по умолчанию.

mod downloads;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Emitter, Manager, State, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tokio::sync::{mpsc, Mutex};

use downloads::{
    download_active, download_cancel, download_file, download_list, download_manifest, download_read,
    download_remove, download_start, DownloadState,
};

/// Базовый адрес API. Можно переопределить на этапе сборки: `ML_API_BASE=... cargo build` (для тестов).
pub(crate) const API_BASE: &str = match option_env!("ML_API_BASE") {
    Some(v) => v,
    None => "https://api.cdnlibs.org/api",
};
const SITE_ID: &str = "1";
pub(crate) const ORIGIN: &str = "https://mangalib.me";
pub(crate) const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const OAUTH_AUTHORIZE: &str = "https://auth.lib.social/auth/oauth/authorize";
const OAUTH_CLIENT_ID: &str = "1";
const OAUTH_REDIRECT_URI: &str = "https://mangalib.me/ru/front/auth/oauth/callback";
const OAUTH_CALLBACK_PATH: &str = "/ru/front/auth/oauth/callback";

const LOGIN_WINDOW: &str = "login";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
/// Маркер отмены входа (пользователь закрыл окно).
pub const ERR_CANCELLED: &str = "__cancelled__";

// ---------------------------------------------------------------------------
// Состояние
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Tokens {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    /// Unix-время (сек), когда access_token перестаёт действовать.
    expires_at: i64,
}

struct AppState {
    http: reqwest::Client,
    tokens: Mutex<Option<Tokens>>,
    /// Сериализует одновременные обновления токена.
    refresh_lock: Mutex<()>,
    tokens_path: PathBuf,
    log_path: PathBuf,
}

/// Диагностический журнал (app.log рядом с tokens.json), для разборов «а почему не грузится».
fn log_line(path: &std::path::Path, msg: &str) {
    use std::io::Write;
    if let Ok(meta) = fs::metadata(path) {
        if meta.len() > 1_000_000 {
            let _ = fs::remove_file(path);
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{} {msg}", fmt_time(now()));
    }
}

/// UTC-время в человекочитаемом виде без внешних зависимостей.
fn fmt_time(epoch: i64) -> String {
    let (days, secs) = (epoch.div_euclid(86400), epoch.rem_euclid(86400));
    let (h, mi, s) = (secs / 3600, (secs % 3600) / 60, secs % 60);
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z.rem_euclid(146097);
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let mut y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let mth = if mp < 10 { mp + 3 } else { mp - 9 };
    if mth <= 2 {
        y += 1;
    }
    format!("{y:04}-{mth:02}-{d:02} {h:02}:{mi:02}:{s:02}Z")
}

enum OAuthErr {
    /// Сервер отверг запрос — повторять бессмысленно.
    Invalid(String),
    /// Сетевая проблема / сбой сервера — можно повторить позже.
    Transient(String),
}

pub(crate) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn random_hex(len: usize) -> String {
    let mut s = String::new();
    while s.len() < len {
        s.push_str(&uuid::Uuid::new_v4().simple().to_string());
    }
    s.truncate(len);
    s
}

/// PKCE: верификатор и его S256-челлендж (base64url без паддинга).
fn pkce_pair() -> (String, String) {
    let verifier = random_hex(64);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(digest);
    (verifier, challenge)
}

fn load_tokens(path: &PathBuf) -> Option<Tokens> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .filter(|t: &Tokens| !t.access_token.is_empty())
}

fn tokens_from(data: &Value, fallback_refresh: Option<String>) -> Result<Tokens, OAuthErr> {
    let access = data
        .get("access_token")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if access.is_empty() {
        return Err(OAuthErr::Invalid(
            "сервер авторизации не вернул токен".into(),
        ));
    }
    let refresh = data
        .get("refresh_token")
        .and_then(Value::as_str)
        .map(str::to_string)
        .or(fallback_refresh);
    let expires_in = data
        .get("expires_in")
        .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok())))
        .unwrap_or(3600);
    Ok(Tokens {
        access_token: access,
        refresh_token: refresh,
        expires_at: now() + expires_in.max(60),
    })
}

fn value_to_string(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => if *b { "1" } else { "0" }.into(),
        other => other.to_string(),
    }
}

/// Собирает URL API: `query` — объект, массивы разворачиваются в `key[]=v`.
pub(crate) fn build_url(path: &str, query: Option<&Value>) -> Result<Url, String> {
    let mut url = Url::parse(&format!("{API_BASE}{path}")).map_err(|e| e.to_string())?;
    if let Some(Value::Object(map)) = query {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in map {
            match v {
                Value::Null => {}
                Value::Array(items) => {
                    for it in items {
                        if !it.is_null() {
                            pairs.append_pair(&format!("{k}[]"), &value_to_string(it));
                        }
                    }
                }
                other => {
                    pairs.append_pair(k, &value_to_string(other));
                }
            }
        }
    }
    Ok(url)
}

fn extract_error(v: &Value, fallback: &str) -> String {
    // Ошибки валидации Laravel: {"data": {"fields.22": ["текст"], ...}}
    let validation = v
        .get("data")
        .and_then(Value::as_object)
        .map(|map| {
            map.values()
                .filter_map(|x| x.as_array().and_then(|a| a.first()).and_then(Value::as_str))
                .map(str::to_string)
                .collect::<Vec<_>>()
        })
        .filter(|list| !list.is_empty())
        .map(|list| list.join("; "));
    validation
        .or_else(|| {
            v.pointer("/data/toast/message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            v.get("error_description")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| {
            v.get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_else(|| fallback.to_string())
}

fn close_login_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = w.close();
    }
}

/// Сайт сети SocialLIB по домену: 1 MangaLib, 2 SlashLib, 3 RanobeLib, 4 HentaiLib.
fn site_of_host(host: &str) -> Option<u8> {
    let h = host.trim_start_matches("www.").trim_start_matches("v2.");
    if h.ends_with("mangalib.me") {
        Some(1)
    } else if h.ends_with("slashlib.me") {
        Some(2)
    } else if h.ends_with("ranobelib.me") {
        Some(3)
    } else if h.ends_with("hentailib.me") {
        Some(4)
    } else {
        None
    }
}

/// Преобразует аргумент запуска (ссылка сайта или `#/маршрут`) во внутренний маршрут приложения.
fn route_from_arg(arg: &str) -> Option<String> {
    let a = arg.trim();
    if a.starts_with('#') {
        return Some(a.to_string());
    }
    let url = Url::parse(a).ok()?;
    let site = site_of_host(url.host_str()?)?;
    let suffix = if site == 1 { String::new() } else { format!("?site={site}") };
    let segments: Vec<&str> = url.path().trim_matches('/').split('/').collect();
    let seg = if segments.first().copied() == Some("ru") { &segments[1..] } else { &segments[..] };
    match *seg.first()? {
        "manga" | "manhwa" | "manhua" | "oel" | "comic" | "manga-run" | "manga-shot" | "ranobe" => {
            seg.get(1).map(|s| format!("#/manga/{s}{suffix}"))
        }
        "read" if seg.len() >= 5 => {
            // /ru/read/manga/{slug}/{volume}/{number}?branch_id=...
            let branch = url
                .query_pairs()
                .find(|(k, _)| k == "branch_id")
                .map(|(_, v)| v.into_owned())
                .unwrap_or_else(|| "-".into());
            Some(format!("#/read/{}/{}/{}/{}{}", seg[2], seg[3], seg[4], branch, suffix))
        }
        "catalog" => Some(format!("#/catalog{suffix}")),
        _ => None,
    }
}

impl AppState {
    async fn token(&self) -> Option<Tokens> {
        self.tokens.lock().await.clone()
    }

    /// Текущий access-токен для фоновых загрузок (без обновления).
    pub(crate) async fn access_token(&self) -> Option<String> {
        self.token().await.map(|t| t.access_token)
    }

    async fn save_tokens(&self, tokens: Option<Tokens>) {
        *self.tokens.lock().await = tokens.clone();
        if let Some(parent) = self.tokens_path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        match &tokens {
            Some(t) => {
                if let Ok(s) = serde_json::to_string_pretty(t) {
                    let _ = fs::write(&self.tokens_path, s);
                }
            }
            None => {
                let _ = fs::remove_file(&self.tokens_path);
            }
        }
    }

    /// Обновляет токен, если он вот-вот истечёт.
    async fn ensure_fresh(&self) {
        let t = match self.token().await {
            Some(t) => t,
            None => return,
        };
        if t.expires_at - now() > 90 {
            return;
        }
        let _ = self.refresh().await;
    }

    async fn refresh(&self) -> Result<(), OAuthErr> {
        let _guard = self.refresh_lock.lock().await;
        let t = match self.token().await {
            Some(t) => t,
            None => return Err(OAuthErr::Invalid("not_authorized".into())),
        };
        // Другой параллельный запрос уже обновил токен.
        if t.expires_at - now() > 90 {
            return Ok(());
        }
        let rt = t
            .refresh_token
            .clone()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| OAuthErr::Invalid("refresh_token_missing".into()))?;
        let body = json!({
            "grant_type": "refresh_token",
            "client_id": OAUTH_CLIENT_ID,
            "refresh_token": rt,
            "scope": "",
        });
        match self.oauth_token(body).await {
            Ok(data) => {
                let fresh = tokens_from(&data, Some(rt))?;
                self.save_tokens(Some(fresh)).await;
                Ok(())
            }
            Err(OAuthErr::Invalid(m)) => {
                // Токен отозван — требуется повторный вход.
                self.save_tokens(None).await;
                log_line(&self.log_path, &format!("token refresh rejected: {m}"));
                Err(OAuthErr::Invalid(m))
            }
            Err(OAuthErr::Transient(m)) => {
                log_line(&self.log_path, &format!("token refresh failed: {m}"));
                Err(OAuthErr::Transient(m))
            }
        }
    }

    async fn oauth_token(&self, body: Value) -> Result<Value, OAuthErr> {
        let url = format!("{API_BASE}/auth/oauth/token");
        let resp = self
            .http
            .post(&url)
            .header("Site-Id", SITE_ID)
            .header("Accept", "application/json")
            .header("Origin", ORIGIN)
            .header("Referer", format!("{ORIGIN}/"))
            .json(&body)
            .send()
            .await
            .map_err(|e| OAuthErr::Transient(e.to_string()))?;
        let status = resp.status();
        let text = resp.text().await.map_err(|e| OAuthErr::Transient(e.to_string()))?;
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if !status.is_success() {
            let msg = extract_error(&v, &format!("HTTP {}", status.as_u16()));
            return Err(if status.is_client_error() {
                OAuthErr::Invalid(msg)
            } else {
                OAuthErr::Transient(msg)
            });
        }
        // Эндпоинт токена отвечает объектом в корне ({"access_token": ...}),
        // а не обёрткой {"data": ...}, как остальные методы API.
        let data = match v.get("data") {
            Some(d) if d.is_object() => d.clone(),
            _ => v.clone(),
        };
        if data.get("access_token").and_then(Value::as_str).is_none() {
            let keys: Vec<&str> = data.as_object().map(|m| m.keys().map(String::as_str).collect()).unwrap_or_default();
            return Err(OAuthErr::Transient(format!(
                "в ответе нет access_token (ключи: {})",
                keys.join(", ")
            )));
        }
        Ok(data)
    }

    async fn request(
        &self,
        method: &str,
        path: &str,
        query: Option<&Value>,
        body: Option<&Value>,
        retry_on_401: bool,
        site: u8,
    ) -> Result<Value, String> {
        let first = self.request_once(method, path, query, body, site).await?;
        if retry_on_401 && first.get("status").and_then(Value::as_u64) == Some(401) && self.token().await.is_some()
        {
            if self.refresh().await.is_ok() {
                return self.request_once(method, path, query, body, site).await;
            }
        }
        Ok(first)
    }

    async fn request_once(
        &self,
        method: &str,
        path: &str,
        query: Option<&Value>,
        body: Option<&Value>,
        site: u8,
    ) -> Result<Value, String> {
        if self.token().await.is_some() {
            self.ensure_fresh().await;
        }
        let url = build_url(path, query)?;
        let url_str = url.to_string();
        let upper = method.to_uppercase();
        let m = reqwest::Method::from_bytes(upper.as_bytes()).map_err(|e| e.to_string())?;
        let mut req = self
            .http
            .request(m, url)
            .header("Site-Id", site.max(1).to_string())
            .header("Accept", "application/json")
            .header("Origin", ORIGIN)
            .header("Referer", format!("{ORIGIN}/"));
        if let Some(t) = self.token().await {
            req = req.bearer_auth(t.access_token);
        }
        let is_read = upper == "GET" || upper == "HEAD";
        req = if let Some(b) = body {
            req.header(reqwest::header::CONTENT_TYPE, "application/json").json(b)
        } else if !is_read {
            req.header(reqwest::header::CONTENT_TYPE, "application/json")
        } else {
            req
        };

        let resp = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                let msg = if e.is_connect() || e.is_timeout() || e.is_request() {
                    "Нет подключения к серверу. Проверьте интернет и повторите попытку.".to_string()
                } else {
                    format!("Ошибка сети: {e}")
                };
                log_line(&self.log_path, &format!("{upper} {url_str} -> network error: {e}"));
                return Err(msg);
            }
        };
        let status = resp.status();
        let text = resp.text().await.map_err(|e| e.to_string())?;
        if !status.is_success() {
            let snippet: String = text.chars().take(300).collect();
            log_line(&self.log_path, &format!("{upper} {url_str} -> {} {}", status.as_u16(), snippet));
        }

        let mut v: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({}));
        if !v.is_object() {
            v = json!({ "data": v });
        }
        let obj = v.as_object_mut().unwrap();
        let ok = status.is_success();
        obj.insert("ok".into(), json!(ok));
        obj.insert("status".into(), json!(status.as_u16()));
        if !ok && !obj.contains_key("error") {
            let msg = if status.as_u16() == 429 {
                "Слишком много запросов к серверу — подождите около минуты и повторите".to_string()
            } else {
                extract_error(&Value::Object(obj.clone()), &format!("HTTP {}", status.as_u16()))
            };
            obj.insert("error".into(), json!(msg));
        }
        Ok(Value::Object(obj.clone()))
    }
}

// ---------------------------------------------------------------------------
// Команды для фронтенда
// ---------------------------------------------------------------------------

/// Универсальный запрос к API. Возвращает тело ответа + `ok` и `status`.
/// `site_id` — сайт сети SocialLIB (1 MangaLib, 2 SlashLib, 3 RanobeLib, 4 HentaiLib).
#[tauri::command]
async fn api_request(
    state: State<'_, AppState>,
    method: String,
    path: String,
    query: Option<Value>,
    body: Option<Value>,
    site_id: Option<u8>,
) -> Result<Value, String> {
    state
        .request(&method, &path, query.as_ref(), body.as_ref(), true, site_id.unwrap_or(1))
        .await
}

#[tauri::command]
async fn auth_status(state: State<'_, AppState>) -> Result<Value, String> {
    let t = state.token().await;
    Ok(json!({
        "authorized": t.is_some(),
        "expires_at": t.as_ref().map(|t| t.expires_at),
    }))
}

/// Маршрут из аргумента запуска (`MangaLib.exe "#/manga/..."` или ссылка сайта).
/// Возвращается один раз — при первом обращении.
#[tauri::command]
fn launch_route() -> Option<String> {
    static ROUTE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    ROUTE
        .get_or_init(|| std::env::args().nth(1).and_then(|a| route_from_arg(&a)))
        .clone()
}

/// Открывает окно входа SocialLIB и ждёт завершения OAuth-цикла.
#[tauri::command]
async fn auth_login(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    if let Some(w) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = w.set_focus();
        return Err(ERR_CANCELLED.into());
    }

    let (verifier, challenge) = pkce_pair();
    let csrf = random_hex(32);
    let mut auth_url = Url::parse(OAUTH_AUTHORIZE).map_err(|e| e.to_string())?;
    auth_url
        .query_pairs_mut()
        .append_pair("scope", "")
        .append_pair("client_id", OAUTH_CLIENT_ID)
        .append_pair("response_type", "code")
        .append_pair("redirect_uri", OAUTH_REDIRECT_URI)
        .append_pair("state", &csrf)
        .append_pair("code_challenge", &challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("prompt", "consent");

    let (tx, mut rx) = mpsc::unbounded_channel::<Option<String>>();
    let nav_tx = tx.clone();
    let load_tx = tx.clone();

    let win = WebviewWindowBuilder::new(&app, LOGIN_WINDOW, WebviewUrl::External(auth_url))
        .title("Вход в MangaLib · SocialLIB")
        .inner_size(1100.0, 800.0)
        .min_inner_size(820.0, 620.0)
        .center()
        .on_navigation(move |url| {
            if url.path() == OAUTH_CALLBACK_PATH {
                let _ = nav_tx.send(Some(url.to_string()));
                return false;
            }
            true
        })
        .on_page_load(move |_, payload| {
            // Резервный вариант на случай, если редирект не перехвачен on_navigation.
            let url = payload.url();
            if url.path() == OAUTH_CALLBACK_PATH {
                let _ = load_tx.send(Some(url.to_string()));
            }
        })
        .build()
        .map_err(|e| format!("Не удалось открыть окно входа: {e}"))?;

    let close_tx = tx.clone();
    win.on_window_event(move |event| {
        if matches!(event, WindowEvent::Destroyed) {
            let _ = close_tx.send(None);
        }
    });
    drop(tx);

    let received = tokio::time::timeout(LOGIN_TIMEOUT, rx.recv()).await;
    let callback = match received {
        Ok(Some(Some(u))) => u,
        Ok(_) => return Err(ERR_CANCELLED.into()),
        Err(_) => {
            close_login_window(&app);
            return Err("Время ожидания входа истекло. Попробуйте ещё раз.".into());
        }
    };

    let url = Url::parse(&callback).map_err(|e| e.to_string())?;
    let params: HashMap<String, String> = url.query_pairs().into_owned().collect();

    if let Some(err) = params.get("error") {
        close_login_window(&app);
        let desc = params
            .get("error_description")
            .cloned()
            .unwrap_or_else(|| err.clone());
        return Err(format!("Вход не выполнен: {desc}"));
    }
    if params.get("state").map(String::as_str) != Some(csrf.as_str()) {
        close_login_window(&app);
        return Err("Ошибка проверки state при входе. Попробуйте ещё раз.".into());
    }
    let code = params
        .get("code")
        .cloned()
        .ok_or_else(|| "Сервер авторизации не вернул код.".to_string())?;

    let body = json!({
        "grant_type": "authorization_code",
        "client_id": OAUTH_CLIENT_ID,
        "redirect_uri": OAUTH_REDIRECT_URI,
        "code_verifier": verifier,
        "code": code,
    });

    let result = match state.oauth_token(body).await {
        Ok(data) => tokens_from(&data, None).map_err(|e| match e {
            OAuthErr::Invalid(m) | OAuthErr::Transient(m) => m,
        }),
        Err(OAuthErr::Invalid(m)) => Err(format!("Не удалось выполнить вход: {m}")),
        Err(OAuthErr::Transient(m)) => Err(format!("Ошибка сети при входе: {m}")),
    };
    close_login_window(&app);

    match result {
        Ok(tokens) => {
            state.save_tokens(Some(tokens)).await;
            let _ = app.emit("auth:changed", json!({ "authorized": true }));
            Ok(json!({ "authorized": true }))
        }
        Err(e) => {
            log_line(&state.log_path, &format!("login failed: {e}"));
            Err(e)
        }
    }
}

#[tauri::command]
async fn auth_logout(app: AppHandle, state: State<'_, AppState>) -> Result<Value, String> {
    // Отзываем токен на сервере (best effort), затем забываем локально.
    let _ = state
        .request("DELETE", "/auth/oauth/token", None, None, false, 1)
        .await;
    state.save_tokens(None).await;
    let _ = app.emit("auth:changed", json!({ "authorized": false }));
    Ok(json!({ "authorized": false }))
}

/// Открывает http(s)-ссылку в браузере по умолчанию.
#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    let u = Url::parse(&url).map_err(|e| e.to_string())?;
    if !matches!(u.scheme(), "http" | "https") {
        return Err("Недопустимая ссылка".into());
    }
    open_in_system(&u.to_string())
}

/// Платформенно-зависимый запуск ссылки системным обработчиком.
fn open_in_system(url: &str) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler").arg(url);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    cmd.spawn().map(|_| ()).map_err(|e| format!("Не удалось открыть ссылку: {e}"))
}

// ---------------------------------------------------------------------------
// Точка входа
// ---------------------------------------------------------------------------

fn main() {
    let http = reqwest::Client::builder()
        .user_agent(USER_AGENT)
        .timeout(Duration::from_secs(45))
        .build()
        .expect("не удалось создать HTTP-клиент");

    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .invoke_handler(tauri::generate_handler![
            api_request,
            auth_status,
            auth_login,
            auth_logout,
            open_external,
            launch_route,
            download_start,
            download_cancel,
            download_active,
            download_list,
            download_manifest,
            download_read,
            download_file,
            download_remove
        ])
        .setup(move |app| {
            let config_dir = app.path().app_config_dir()?;
            let _ = fs::create_dir_all(&config_dir);
            let tokens_path = config_dir.join("tokens.json");
            let log_path = config_dir.join("app.log");
            let tokens = load_tokens(&tokens_path);
            app.manage(AppState {
                http: http.clone(),
                tokens: Mutex::new(tokens),
                refresh_lock: Mutex::new(()),
                tokens_path,
                log_path,
            });
            let downloads_dir = app.path().app_local_data_dir()?.join("downloads");
            let _ = fs::create_dir_all(&downloads_dir);
            app.manage(DownloadState::new(downloads_dir, http.clone()));
            log_line(&config_dir.join("app.log"), "app started");
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("ошибка при запуске приложения");
}
