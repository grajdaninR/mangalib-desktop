//! Скачивание глав для чтения офлайн.
//!
//! Структура хранилища (`app_local_data_dir/downloads`):
//! ```text
//! <slug>/
//!   manifest.json        — сведения о тайтле, список глав и что скачано
//!   cover.jpg            — обложка для офлайн-списка
//!   <chapterId>/chapter.json — метаданные главы и список файлов страниц (или текст)
//!   <chapterId>/p001.jpg …
//! ```

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, State, ipc::Response};
use tokio::sync::{Mutex, Semaphore};

use crate::{AppState, ORIGIN, build_url, now};

const CHAPTERS_PARALLEL: usize = 2;
const PAGES_PARALLEL: usize = 3;
const FETCH_ATTEMPTS: u32 = 3;

pub struct Inner {
    root: PathBuf,
    http: reqwest::Client,
    cancel: Mutex<HashMap<String, Arc<AtomicBool>>>,
    locks: Mutex<HashMap<String, Arc<Mutex<()>>>>,
    active: Mutex<HashMap<String, Vec<i64>>>,
}

#[derive(Clone)]
pub struct DownloadState(pub Arc<Inner>);

impl DownloadState {
    pub fn new(root: PathBuf, http: reqwest::Client) -> Self {        Self(Arc::new(Inner {
            root,
            http,
            cancel: Mutex::new(HashMap::new()),
            locks: Mutex::new(HashMap::new()),
            active: Mutex::new(HashMap::new()),
        }))
    }
}

#[derive(Clone, Deserialize)]
pub struct DownloadChapter {
    pub id: i64,
    #[serde(default)]
    pub volume: String,
    #[serde(default)]
    pub number: String,
    #[serde(default)]
    pub branch_id: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub index: i64,
    #[serde(default)]
    pub team: Option<String>,
}

fn label_of(c: &DownloadChapter) -> String {
    let base = if c.volume != "0" && !c.volume.is_empty() {
        format!("Том {} · Глава {}", c.volume, c.number)
    } else {
        format!("Глава {}", c.number)
    };
    match &c.name {
        Some(n) if !n.is_empty() => format!("{base} — {n}"),
        _ => base,
    }
}

fn safe_name(s: &str) -> String {
    s.chars()
        .map(|ch| if matches!(ch, 'a'..='z' | 'A'..='Z' | '0'..='9' | '-' | '_' | '.') { ch } else { '_' })
        .collect()
}

fn read_json(path: &std::path::Path) -> Value {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(Value::Null)
}

fn write_json(path: &std::path::Path, v: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = path.with_extension("tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v).unwrap_or_else(|_| "{}".into())).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())
}

fn dir_size(path: &std::path::Path) -> u64 {
    let mut total = 0;
    if let Ok(entries) = std::fs::read_dir(path) {
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                total += dir_size(&p);
            } else if let Ok(m) = e.metadata() {
                total += m.len();
            }
        }
    }
    total
}

/// GET с повторами и экспоненциальной паузой; уважает флаг отмены.
async fn fetch_bytes(
    http: &reqwest::Client,
    url: &str,
    extra_headers: &[(&str, String)],
    cancel: &AtomicBool,
) -> Result<(Vec<u8>, Option<String>), String> {
    let mut delay = 1u64;
    let mut last = String::new();
    for attempt in 1..=FETCH_ATTEMPTS {
        if cancel.load(Ordering::Relaxed) {
            return Err("cancelled".into());
        }
        let mut req = http.get(url).header("User-Agent", crate::USER_AGENT);
        for (k, v) in extra_headers {
            req = req.header(*k, v);
        }
        match req.send().await {
            Ok(resp) => {
                let status = resp.status();
                let ctype = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                if status.is_success() {
                    match resp.bytes().await {
                        Ok(b) => return Ok((b.to_vec(), ctype)),
                        Err(e) => last = e.to_string(),
                    }
                } else if status.as_u16() == 404 {
                    return Err(format!("HTTP 404: {url}"));
                } else {
                    last = format!("HTTP {}", status.as_u16());
                }
            }
            Err(e) => last = e.to_string(),
        }
        if attempt < FETCH_ATTEMPTS {
            let pause = if last.starts_with("HTTP 4") || last.starts_with("HTTP 5") { delay * 3 } else { delay };
            tokio::time::sleep(Duration::from_secs(pause)).await;
            delay = (delay * 2).min(15);
        }
    }
    Err(format!("Не удалось загрузить ({last}): {url}"))
}

fn ext_of(url: &str, ctype: Option<&str>) -> String {
    if let Ok(u) = tauri::Url::parse(url) {
        let path = u.path();
        if let Some(ext) = path.rsplit('.').next() {
            if ext.len() <= 4 && ext.chars().all(|c| c.is_ascii_alphanumeric()) && path.contains('.') {
                return ext.to_lowercase();
            }
        }
    }
    match ctype {
        Some(t) if t.contains("png") => "png".into(),
        Some(t) if t.contains("webp") => "webp".into(),
        Some(t) if t.contains("gif") => "gif".into(),
        Some(t) if t.contains("avif") => "avif".into(),
        _ => "jpg".into(),
    }
}

fn page_full_url(page: &Value, server_url: &str) -> Option<String> {
    let u = page.get("url").and_then(Value::as_str).or_else(|| page.get("image").and_then(Value::as_str))?;
    if u.is_empty() {
        return None;
    }
    if u.starts_with("http://") || u.starts_with("https://") {
        Some(u.to_string())
    } else {
        Some(format!("{server_url}{u}"))
    }
}

fn emit(app: &AppHandle, event: &str, payload: Value) {
    let _ = app.emit(event, payload);
}

/// Скачивает одну главу: метаданные + страницы (или текст) + запись в manifest.
async fn download_one(
    app: AppHandle,
    inner: Arc<Inner>,
    token: Option<String>,
    slug: String,
    site: u8,
    ch: DownloadChapter,
    server_url: String,
    cancel: Arc<AtomicBool>,
    permit: tokio::sync::OwnedSemaphorePermit,
) -> Result<(), String> {
    let _permit = permit;
    let label = label_of(&ch);
    let base_payload = json!({"slug": slug, "chapterId": ch.id, "label": label});
    let progress = |phase: &str, current: usize, total: usize, extra: Value| {
        let mut p = base_payload.clone();
        p["phase"] = json!(phase);
        p["current"] = json!(current);
        p["total"] = json!(total);
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            p[k] = v;
        }
        emit(&app, "download-progress", p);
    };

    progress("fetch", 0, 0, json!({}));

    // 1. Метаданные главы
    let mut query = json!({ "volume": ch.volume, "number": ch.number });
    if let Some(b) = &ch.branch_id {
        query["branch_id"] = json!(b);
    }
    let url = build_url(&format!("/manga/{}/chapter", urlencode_slug(&slug)), Some(&query))?.to_string();
    let mut headers: Vec<(&str, String)> = vec![("Site-Id", site.max(1).to_string()), ("Referer", format!("{ORIGIN}/"))];
    if let Some(t) = &token {
        headers.push(("Authorization", format!("Bearer {t}")));
    }
    let (body, _) = fetch_bytes(&inner.http, &url, &headers, &cancel).await?;
    let parsed: Value = serde_json::from_slice(&body).map_err(|e| format!("ответ API не JSON: {e}"))?;
    if !parsed.get("ok").map(|v| v == &Value::Bool(true)).unwrap_or(true) {
        let msg = parsed.get("error").and_then(Value::as_str).unwrap_or("API вернул ошибку");
        return Err(msg.to_string());
    }
    let data = parsed.get("data").cloned().unwrap_or(Value::Null);
    if !data.is_object() {
        return Err("Глава недоступна (нет данных)".into());
    }

    let dir = inner.root.join(safe_name(&slug)).join(ch.id.to_string());
    if cancel.load(Ordering::Relaxed) {
        return Err("cancelled".into());
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;

    let meta = json!({
        "id": ch.id,
        "index": ch.index,
        "volume": ch.volume,
        "number": ch.number,
        "name": ch.name,
        "branch_id": ch.branch_id,
        "team": ch.team,
        "site": site,
        "slug": slug,
    });

    // 2a. Страницы-картинки
    let pages = data.get("pages").and_then(Value::as_array).cloned().unwrap_or_default();
    let (chapter_json, is_text, size) = if !pages.is_empty() {
        let total = pages.len();
        let sem = Arc::new(Semaphore::new(PAGES_PARALLEL));
        // События прогресса прореживаем: не чаще раза в 250 мс на главу
        let last_emit = Arc::new(Mutex::new(std::time::Instant::now() - Duration::from_secs(1)));
        let mut handles = Vec::with_capacity(total);
        for (i, page) in pages.iter().enumerate() {
            let full = match page_full_url(page, &server_url) {
                Some(u) => u,
                None => continue,
            };
            let permit = sem.clone().acquire_owned().await.map_err(|e| e.to_string())?;
            let http = inner.http.clone();
            let dir = dir.clone();
            let cancel = cancel.clone();
            let app = app.clone();
            let payload_base = base_payload.clone();
            let last_emit = last_emit.clone();
            let w = page.get("width").cloned().unwrap_or(Value::Null);
            let hgt = page.get("height").cloned().unwrap_or(Value::Null);
            handles.push(tokio::spawn(async move {
                let _p = permit;
                let hdr: Vec<(&str, String)> = vec![("Referer", format!("{ORIGIN}/"))];
                let (bytes, ctype) = fetch_bytes(&http, &full, &hdr, &cancel).await?;
                let ext = ext_of(&full, ctype.as_deref());
                let file = format!("p{:03}.{ext}", i + 1);
                let size = bytes.len() as u64;
                std::fs::write(dir.join(&file), &bytes).map_err(|e| e.to_string())?;
                let mut last = last_emit.lock().await;
                if last.elapsed() >= Duration::from_millis(250) {
                    *last = std::time::Instant::now();
                    drop(last);
                    emit(&app, "download-progress", {
                        let mut p = payload_base;
                        p["phase"] = json!("page");
                        p["index"] = json!(i);
                        p["size"] = json!(size);
                        p
                    });
                }
                Ok::<(String, u64, Value, Value), String>((file, size, w, hgt))
            }));
        }
        let mut files = Vec::new();
        let mut size = 0u64;
        for h in handles {
            match h.await {
                Ok(Ok((file, s, w, hgt))) => {
                    size += s;
                    files.push(json!({ "file": file, "width": w, "height": hgt, "size": s }));
                }
                Ok(Err(e)) => {
                    let _ = std::fs::remove_dir_all(&dir);
                    if e == "cancelled" {
                        progress("cancelled", 0, total, json!({}));
                    } else {
                        progress("error", 0, total, json!({ "message": e }));
                    }
                    return Err(e);
                }
                Err(e) => {
                    let _ = std::fs::remove_dir_all(&dir);
                    return Err(e.to_string());
                }
            }
        }
        progress("done", total, total, json!({ "size": size }));
        (json!({ "meta": meta, "pages": files }), false, size)
    } else {
        // 2b. Текстовая глава (ранобе): содержимое хранится как есть — строка HTML или JSON-документ
        let content = data.get("content").cloned().filter(|c| !c.is_null());
        match content {
            Some(c) => {
                let size = c.as_str().map(|s| s.len()).unwrap_or_else(|| c.to_string().len()) as u64;
                progress("done", 1, 1, json!({ "size": size }));
                (json!({ "meta": meta, "content": c }), true, size)
            }
            None => {
                let _ = std::fs::remove_dir_all(&dir);
                let msg = data
                    .get("bundle")
                    .filter(|b| !b.is_null())
                    .map(|_| "Глава входит в платный набор и открывается ключом на сайте".to_string())
                    .unwrap_or_else(|| "В главе нет страниц и текста".to_string());
                progress("error", 0, 0, json!({ "message": msg }));
                return Err(msg);
            }
        }
    };

    // 3. chapter.json и manifest
    write_json(&dir.join("chapter.json"), &chapter_json)?;
    let lock = {
        let mut map = inner.locks.lock().await;
        map.entry(slug.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    };
    let _g = lock.lock().await;
    let mpath = inner.root.join(safe_name(&slug)).join("manifest.json");
    let mut manifest = read_json(&mpath);
    if !manifest.is_object() {
        manifest = json!({});
    }
    if !manifest["chapters"].is_object() {
        manifest["chapters"] = json!({});
    }
    manifest["chapters"][ch.id.to_string()] = json!({
        "id": ch.id,
        "index": ch.index,
        "volume": ch.volume,
        "number": ch.number,
        "name": ch.name,
        "branchId": ch.branch_id,
        "team": ch.team,
        "pages": chapter_json.get("pages").and_then(Value::as_array).map(|a| a.len()).unwrap_or(0),
        "isText": is_text,
        "size": size,
        "addedAt": now(),
    });
    manifest["updatedAt"] = json!(now());
    write_json(&mpath, &manifest)?;
    Ok(())
}

fn urlencode_slug(slug: &str) -> String {
    slug.split('/').next().unwrap_or(slug).to_string()
}

// ---------------------------------------------------------------------------
// Команды
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn download_start(
    app: AppHandle,
    dl: State<'_, DownloadState>,
    api: State<'_, AppState>,
    slug: String,
    site: u8,
    title: Value,
    chapters_list: Value,
    chapters: Vec<DownloadChapter>,
    server_url: String,
) -> Result<Value, String> {
    if chapters.is_empty() {
        return Err("Не выбрано ни одной главы".into());
    }
    let inner = dl.0.clone();
    let slug_dir = inner.root.join(safe_name(&slug));
    std::fs::create_dir_all(&slug_dir).map_err(|e| e.to_string())?;

    // Обложка для офлайн-списка (best effort)
    let has_cover = std::fs::read_dir(&slug_dir)
        .map(|rd| rd.flatten().any(|e| e.file_name().to_string_lossy().starts_with("cover.")))
        .unwrap_or(false);
    if !has_cover {
        if let Some(cover) = title.get("cover").and_then(Value::as_str) {
            if cover.starts_with("http") {
                let flag = AtomicBool::new(false);
                if let Ok((bytes, ctype)) = fetch_bytes(&inner.http, cover, &[("Referer", format!("{ORIGIN}/"))], &flag).await {
                    let ext = ext_of(cover, ctype.as_deref());
                    let _ = std::fs::write(slug_dir.join(format!("cover.{ext}")), &bytes);
                }
            }
        }
    }

    // manifest: сведения о тайтле и полный список глав (для офлайн-страницы)
    let lock = {
        let mut map = inner.locks.lock().await;
        map.entry(slug.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    };
    {
        let _g = lock.lock().await;
        let mpath = slug_dir.join("manifest.json");
        let mut manifest = read_json(&mpath);
        if !manifest.is_object() {
            manifest = json!({});
        }
        if !manifest["chapters"].is_object() {
            manifest["chapters"] = json!({});
        }
        manifest["slug"] = json!(slug);
        manifest["site"] = json!(site);
        manifest["title"] = title;
        manifest["chaptersList"] = chapters_list;
        manifest["updatedAt"] = json!(now());
        write_json(&mpath, &manifest)?;
    }

    // Отмена предыдущей задачи того же тайтла не трогается: у каждой свой флаг,
    // но храним один флаг на тайтл, чтобы кнопка «Отменить» останавливала всё.
    let cancel = Arc::new(AtomicBool::new(false));
    if let Some(old) = dl.0.cancel.lock().await.insert(slug.clone(), cancel.clone()) {
        old.store(true, Ordering::Relaxed);
    }
    dl.0.active.lock().await.insert(slug.clone(), chapters.iter().map(|c| c.id).collect());

    let token = api.access_token().await;
    let total = chapters.len();
    let app2 = app.clone();
    let inner2 = inner.clone();
    let slug2 = slug.clone();
    tokio::spawn(async move {
        let sem = Arc::new(Semaphore::new(CHAPTERS_PARALLEL));
        let mut handles = Vec::with_capacity(total);
        for ch in chapters {
            let permit = match sem.clone().acquire_owned().await {
                Ok(p) => p,
                Err(e) => {
                    emit(&app2, "download-progress", json!({ "slug": slug2, "chapterId": ch.id, "phase": "error", "message": e.to_string() }));
                    continue;
                }
            };
            handles.push(tokio::spawn(download_one(
                app2.clone(),
                inner2.clone(),
                token.clone(),
                slug2.clone(),
                site,
                ch,
                server_url.clone(),
                cancel.clone(),
                permit,
            )));
        }
        let mut ok = 0usize;
        let mut failed = 0usize;
        for h in handles {
            match h.await {
                Ok(Ok(())) => ok += 1,
                _ => failed += 1,
            }
        }
        {
            let mut active = inner2.active.lock().await;
            active.remove(&slug2);
        }
        inner2.cancel.lock().await.remove(&slug2);
        emit(&app2, "download-summary", json!({ "slug": slug2, "ok": ok, "failed": failed, "total": ok + failed }));
    });

    emit(&app, "download-started", json!({ "slug": slug, "total": total }));
    Ok(json!({ "queued": total }))
}

#[tauri::command]
pub async fn download_cancel(dl: State<'_, DownloadState>, slug: String) -> Result<(), String> {
    if let Some(flag) = dl.0.cancel.lock().await.get(&slug) {
        flag.store(true, Ordering::Relaxed);
    }
    Ok(())
}

#[tauri::command]
pub async fn download_active(dl: State<'_, DownloadState>) -> Result<Value, String> {
    let active = dl.0.active.lock().await;
    Ok(json!(active.keys().cloned().collect::<Vec<_>>()))
}

#[tauri::command]
pub async fn download_list(dl: State<'_, DownloadState>) -> Result<Value, String> {
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&dl.0.root) {
        Ok(e) => e,
        Err(_) => return Ok(json!([])),
    };
    for entry in entries.flatten() {
        let dir = entry.path();
        let mpath = dir.join("manifest.json");
        if !mpath.is_file() {
            continue;
        }
        let m = read_json(&mpath);
        if !m.is_object() {
            continue;
        }
        let chapters: Vec<Value> = m["chapters"]
            .as_object()
            .map(|o| o.values().cloned().collect())
            .unwrap_or_default();
        let count = chapters.len();
        if count == 0 {
            continue;
        }
        let size: u64 = chapters.iter().filter_map(|c| c["size"].as_u64()).sum();
        let cover = std::fs::read_dir(&dir)
            .map(|rd| {
                rd.flatten()
                    .map(|e| e.file_name().to_string_lossy().to_string())
                    .find(|n| n.starts_with("cover."))
            })
            .unwrap_or(None);
        out.push(json!({
            "slug": m["slug"],
            "site": m["site"],
            "title": m["title"],
            "count": count,
            "size": size,
            "bytesOnDisk": dir_size(&dir),
            "cover": cover,
            "updatedAt": m["updatedAt"],
            "chapters": chapters,
        }));
    }
    out.sort_by(|a, b| b["updatedAt"].as_i64().cmp(&a["updatedAt"].as_i64()));
    Ok(json!(out))
}

#[tauri::command]
pub async fn download_manifest(dl: State<'_, DownloadState>, slug: String) -> Result<Value, String> {
    let mpath = dl.0.root.join(safe_name(&slug)).join("manifest.json");
    if !mpath.is_file() {
        return Ok(Value::Null);
    }
    Ok(read_json(&mpath))
}

#[tauri::command]
pub async fn download_read(dl: State<'_, DownloadState>, slug: String, chapter_id: i64) -> Result<Value, String> {
    let path = dl.0.root.join(safe_name(&slug)).join(chapter_id.to_string()).join("chapter.json");
    if !path.is_file() {
        return Err("Глава не скачана".into());
    }
    Ok(read_json(&path))
}

/// Бинарное содержимое файла (страницы или обложки). Пустой ответ = файл не найден.
#[tauri::command]
pub fn download_file(dl: State<'_, DownloadState>, slug: String, chapter_id: Option<i64>, file: String) -> Response {
    if file.contains('/') || file.contains('\\') || file.contains("..") {
        return Response::new(Vec::new());
    }
    let mut path = dl.0.root.join(safe_name(&slug));
    path = match chapter_id {
        Some(id) => path.join(id.to_string()).join(&file),
        None => path.join(&file),
    };
    match std::fs::read(&path) {
        Ok(bytes) => Response::new(bytes),
        Err(_) => Response::new(Vec::new()),
    }
}

#[tauri::command]
pub async fn download_remove(dl: State<'_, DownloadState>, slug: String, chapter_ids: Option<Vec<i64>>) -> Result<Value, String> {
    let dir = dl.0.root.join(safe_name(&slug));
    let mpath = dir.join("manifest.json");
    let lock = {
        let mut map = dl.0.locks.lock().await;
        map.entry(slug.clone()).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    };
    let _g = lock.lock().await;
    let mut manifest = read_json(&mpath);
    match chapter_ids {
        None => {
            if dir.exists() {
                std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
            }
            Ok(json!({ "removed": "all" }))
        }
        Some(ids) => {
            for id in &ids {
                let cdir = dir.join(id.to_string());
                if cdir.exists() {
                    std::fs::remove_dir_all(&cdir).map_err(|e| e.to_string())?;
                }
                if let Some(obj) = manifest["chapters"].as_object_mut() {
                    obj.remove(&id.to_string());
                }
            }
            let left = manifest["chapters"].as_object().map(|o| o.len()).unwrap_or(0);
            if left == 0 {
                if dir.exists() {
                    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
                }
            } else {
                manifest["updatedAt"] = json!(now());
                write_json(&mpath, &manifest)?;
            }
            Ok(json!({ "removed": ids.len(), "left": left }))
        }
    }
}
