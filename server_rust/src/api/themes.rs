use axum::{
    extract::{Path, Query},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path as FsPath, PathBuf};
use tracing::{error, info};

use crate::config::{get_project_root, AppConfig};

#[derive(Serialize, Deserialize, Debug)]
pub struct ThemeInfo {
    pub name: String,
    pub is_default: bool,
    pub is_active: bool,
}

#[derive(Deserialize, Debug)]
pub struct SaveThemePayload {
    pub content: Option<String>,
}

#[derive(Deserialize, Debug)]
pub struct UpdateActiveThemePayload {
    pub active_theme: Option<String>,
    pub ninja_sync_themes: Option<bool>,
}

#[derive(Deserialize, Debug)]
pub struct SyncDirectionPayload {
    pub direction: String,
}

#[derive(Deserialize, Debug, Default)]
pub struct ThemeSourceQuery {
    pub source: Option<String>,
}

fn public_new_themes_dir_if_present(root: &FsPath) -> Option<PathBuf> {
    let themes_dir = root.join("public_new").join("themes");
    themes_dir.is_dir().then_some(themes_dir)
}

fn normalized_theme_source(source: Option<&str>) -> &'static str {
    match source {
        Some("public_new") => "public_new",
        _ => "public",
    }
}

fn resolve_read_dirs_from_root(root: &FsPath, source: Option<&str>) -> (PathBuf, PathBuf) {
    let fallback_dir = root.join("public").join("themes");
    let primary_dir = if normalized_theme_source(source) == "public_new" {
        public_new_themes_dir_if_present(root).unwrap_or_else(|| fallback_dir.clone())
    } else {
        fallback_dir.clone()
    };
    (primary_dir, fallback_dir)
}

fn save_custom_theme_in_root(
    root: &FsPath,
    name: &str,
    yaml_content: &str,
) -> Result<String, (StatusCode, &'static str)> {
    if name == "active" {
        return Err((
            StatusCode::BAD_REQUEST,
            "Use POST /api/themes/active para definir o tema ativo",
        ));
    }

    let filename = sanitize_filename(name)
        .ok_or((StatusCode::BAD_REQUEST, "Nome de tema inválido"))?;

    // PROTEÇÃO RULE (3.5): default.yaml nunca pode ser alterado por esta rota;
    // edição administrativa ocorre exclusivamente em POST /api/themes/default/admin-save.
    if is_default_theme(&filename) {
        return Err((
            StatusCode::FORBIDDEN,
            "O tema default.yaml é protegido e não pode ser alterado.",
        ));
    }

    if yaml_content.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            "Conteúdo do tema não pode ser vazio",
        ));
    }

    let themes_dir = root.join("public").join("themes");
    if !themes_dir.exists() {
        let _ = fs::create_dir_all(&themes_dir);
    }
    let file_path = themes_dir.join(&filename);

    if let Err(e) = fs::write(&file_path, yaml_content) {
        error!("[THEMES] Erro ao salvar arquivo {:?}: {}", file_path, e);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            "Erro ao salvar o arquivo de tema",
        ));
    }

    Ok(filename)
}

fn delete_custom_theme_from_root(
    root: &FsPath,
    name: &str,
) -> Result<String, (StatusCode, &'static str)> {
    if name == "active" {
        return Err((StatusCode::BAD_REQUEST, "Nome inválido para exclusão"));
    }

    let filename = sanitize_filename(name)
        .ok_or((StatusCode::BAD_REQUEST, "Nome de tema inválido"))?;

    // PROTEÇÃO RULE (3.5): default.yaml não pode ser excluído
    if is_default_theme(&filename) {
        return Err((
            StatusCode::FORBIDDEN,
            "O tema default.yaml é protegido e não pode ser excluído.",
        ));
    }

    let public_file = root.join("public").join("themes").join(&filename);
    if public_file.exists() {
        if let Err(e) = fs::remove_file(&public_file) {
            error!("[THEMES] Erro ao excluir arquivo {:?}: {}", public_file, e);
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                "Erro ao excluir arquivo de tema",
            ));
        }
    }

    // Limpa eventual cópia residual salva em public_new/themes/ antes da migração
    // sem nunca recriar public_new/ quando ela não existe.
    if let Some(public_new_dir) = public_new_themes_dir_if_present(root) {
        let residual_file = public_new_dir.join(&filename);
        if residual_file.exists() {
            if let Err(e) = fs::remove_file(&residual_file) {
                error!(
                    "[THEMES] Erro ao excluir cópia residual {:?}: {}",
                    residual_file, e
                );
                return Err((
                    StatusCode::INTERNAL_SERVER_ERROR,
                    "Erro ao excluir arquivo de tema",
                ));
            }
        }
    }

    Ok(filename)
}

fn candidate_dirs<'a>(
    filename: &str,
    primary_dir: &'a FsPath,
    fallback_dir: &'a FsPath,
) -> [Option<&'a FsPath>; 2] {
    if fallback_dir == primary_dir {
        return [Some(primary_dir), None];
    }
    // Apenas default.yaml diferencia public_new/themes de public/themes;
    // temas customizados são gravados em public/themes, logo public/themes tem prioridade.
    if is_default_theme(filename) {
        [Some(primary_dir), Some(fallback_dir)]
    } else {
        [Some(fallback_dir), Some(primary_dir)]
    }
}

fn resolve_theme_file(
    filename: &str,
    primary_dir: &FsPath,
    fallback_dir: &FsPath,
) -> Option<PathBuf> {
    candidate_dirs(filename, primary_dir, fallback_dir)
        .into_iter()
        .flatten()
        .map(|dir| dir.join(filename))
        .find(|path| read_non_empty(path).is_some())
}

fn read_theme_from_dirs(
    filename: &str,
    primary_dir: &FsPath,
    fallback_dir: &FsPath,
) -> Option<String> {
    candidate_dirs(filename, primary_dir, fallback_dir)
        .into_iter()
        .flatten()
        .find_map(|dir| read_non_empty(&dir.join(filename)))
}

fn read_non_empty(path: &FsPath) -> Option<String> {
    if !path.is_file() {
        return None;
    }
    let content = fs::read_to_string(path).ok()?;
    (!content.trim().is_empty()).then_some(content)
}

/// POST /api/themes/default/admin-save
/// Rota administrativa para editar o default.yaml protegido em public_new/themes/
async fn save_default_admin(
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let yaml_content = if let Ok(payload) = serde_json::from_slice::<SaveThemePayload>(&body) {
        payload.content.unwrap_or_default()
    } else {
        String::from_utf8_lossy(&body).to_string()
    };

    if yaml_content.trim().is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Conteúdo do tema não pode ser vazio" })),
        ));
    }

    // Grava em public_new/themes/default.yaml se public_new/ ainda existir,
    // e mantém public/themes/default.yaml sincronizado (ou como destino único após a migração).
    let public_themes_dir = get_themes_dir();
    let public_file_path = public_themes_dir.join("default.yaml");
    if let Some(themes_dir) = public_new_themes_dir_if_present(&get_project_root()) {
        let file_path = themes_dir.join("default.yaml");

        if let Err(e) = fs::write(&file_path, &yaml_content) {
            error!("[THEMES] Erro ao salvar default admin {:?}: {}", file_path, e);
            return Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Erro ao salvar o arquivo de tema" })),
            ));
        }

        if let Err(e) = fs::write(&public_file_path, &yaml_content) {
            error!("[THEMES] Aviso: falha ao sincronizar default para public/themes: {}", e);
        }
    } else if let Err(e) = fs::write(&public_file_path, &yaml_content) {
        error!("[THEMES] Erro ao salvar default admin {:?}: {}", public_file_path, e);
        return Err((
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({ "error": "Erro ao salvar o arquivo de tema" })),
        ));
    }

    info!("[THEMES] default.yaml atualizado via admin-save");
    Ok(Json(json!({
        "success": true,
        "name": "default.yaml",
        "message": "default.yaml salvo com sucesso"
    })))
}

pub fn router() -> Router {
    Router::new()
        .route("/", get(list_themes))
        .route("/active", get(get_active_theme).post(update_active_theme))
        .route("/compare", get(compare_themes))
        .route("/sync_direction", post(set_sync_direction))
        .route("/default/admin-save", post(save_default_admin))
        .route("/{name}", get(get_theme).post(save_theme).delete(delete_theme))
}

fn get_themes_dir() -> PathBuf {
    let root = get_project_root();
    let themes_dir = root.join("public").join("themes");
    if !themes_dir.exists() {
        let _ = fs::create_dir_all(&themes_dir);
    }
    themes_dir
}

fn get_shared_themes_dir() -> PathBuf {
    let root = get_project_root();
    let shared_dir = root.join("data").join("shared").join("themes");
    if !shared_dir.exists() {
        let _ = fs::create_dir_all(&shared_dir);
    }
    shared_dir
}

fn sanitize_filename(name: &str) -> Option<String> {
    let clean = name.trim();
    if clean.is_empty()
        || clean.starts_with('.')
        || clean.ends_with('.')
        || clean.contains("..")
        || clean.contains('/')
        || clean.contains('\\')
        || clean.contains(':')
        || clean.chars().any(|c| c.is_control())
    {
        return None;
    }
    let lower = clean.to_ascii_lowercase();
    let filename = if lower.ends_with(".yaml") || lower.ends_with(".yml") {
        clean.to_string()
    } else {
        format!("{}.yaml", clean)
    };
    let mut components = FsPath::new(&filename).components();
    if !matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    ) {
        return None;
    }
    Some(filename)
}

fn is_default_theme(filename: &str) -> bool {
    let lower = filename.to_lowercase();
    lower == "default" || lower == "default.yaml" || lower == "default.yml"
}

fn is_syncable_custom_theme(filename: &str) -> bool {
    let lower = filename.to_ascii_lowercase();
    (lower.ends_with(".yaml") || lower.ends_with(".yml")) && !is_default_theme(filename)
}

fn copy_custom_themes(src_dir: &FsPath, dst_dir: &FsPath, overwrite: bool) {
    if let Ok(entries) = fs::read_dir(src_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if is_syncable_custom_theme(name) {
                        let dest = dst_dir.join(name);
                        if overwrite || !dest.exists() {
                            let _ = fs::copy(&path, &dest);
                        }
                    }
                }
            }
        }
    }
}

fn sync_themes_between_dirs(public_dir: &FsPath, shared_dir: &FsPath) {
    copy_custom_themes(public_dir, shared_dir, false);
    copy_custom_themes(shared_dir, public_dir, false);
}

fn read_custom_themes_map(dir: &FsPath) -> std::collections::HashMap<String, String> {
    let mut files = std::collections::HashMap::new();
    if let Ok(entries) = fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(name) = path.file_name().and_then(|n| n.to_str()) {
                    if is_syncable_custom_theme(name) {
                        if let Ok(content) = fs::read_to_string(&path) {
                            files.insert(name.to_string(), content);
                        }
                    }
                }
            }
        }
    }
    files
}

fn compare_themes_between_dirs(public_dir: &FsPath, shared_dir: &FsPath) -> Value {
    let local_files = read_custom_themes_map(public_dir);
    let shared_files = read_custom_themes_map(shared_dir);

    let mut all_keys: std::collections::BTreeSet<_> = local_files.keys().cloned().collect();
    all_keys.extend(shared_files.keys().cloned());

    let mut differences = Vec::new();
    for key in all_keys {
        match (local_files.get(&key), shared_files.get(&key)) {
            (Some(loc), Some(sha)) => {
                if loc.trim() != sha.trim() {
                    differences.push(json!({ "name": key, "status": "different" }));
                }
            }
            (Some(_), None) => {
                differences.push(json!({ "name": key, "status": "only_in_local" }));
            }
            (None, Some(_)) => {
                differences.push(json!({ "name": key, "status": "only_in_shared" }));
            }
            (None, None) => {}
        }
    }

    let identical = differences.is_empty();
    json!({
        "identical": identical,
        "differences": differences,
        "local_count": local_files.len(),
        "shared_count": shared_files.len()
    })
}

// Perform sync if Ninja Sync is enabled (somente temas customizados; default.yaml pertence ao sistema)
fn sync_themes_if_enabled(config: &AppConfig) {
    if !config.ninja_sync_themes {
        return;
    }
    sync_themes_between_dirs(&get_themes_dir(), &get_shared_themes_dir());
}

/// GET /api/themes
async fn list_themes() -> Result<Json<Vec<ThemeInfo>>, (StatusCode, Json<Value>)> {
    let config = AppConfig::load();
    sync_themes_if_enabled(&config);

    let themes_dir = get_themes_dir();
    let mut theme_map = std::collections::BTreeMap::new();

    if let Ok(entries) = fs::read_dir(&themes_dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file() {
                if let Some(filename_str) = path.file_name().and_then(|n| n.to_str()) {
                    if filename_str.ends_with(".yaml") || filename_str.ends_with(".yml") {
                        let is_def = is_default_theme(filename_str);
                        let is_act = filename_str == config.active_theme
                            || filename_str == format!("{}.yaml", config.active_theme)
                            || filename_str == format!("{}.yml", config.active_theme);

                        theme_map.insert(
                            filename_str.to_string(),
                            ThemeInfo {
                                name: filename_str.to_string(),
                                is_default: is_def,
                                is_active: is_act,
                            },
                        );
                    }
                }
            }
        }
    }

    // Guarantee default.yaml exists in map even if dir was empty
    if !theme_map.contains_key("default.yaml") {
        theme_map.insert(
            "default.yaml".to_string(),
            ThemeInfo {
                name: "default.yaml".to_string(),
                is_default: true,
                is_active: config.active_theme == "default.yaml" || config.active_theme == "default",
            },
        );
    }

    Ok(Json(theme_map.into_values().collect()))
}

fn resolve_active_theme_content(
    active_theme: &str,
    primary_dir: &FsPath,
    fallback_dir: &FsPath,
) -> String {
    let filename = sanitize_filename(active_theme).unwrap_or_else(|| "default.yaml".to_string());
    read_theme_from_dirs(&filename, primary_dir, fallback_dir)
        .or_else(|| read_theme_from_dirs("default.yaml", primary_dir, fallback_dir))
        .unwrap_or_default()
}

/// GET /api/themes/active
async fn get_active_theme(Query(query): Query<ThemeSourceQuery>) -> Json<Value> {
    let config = AppConfig::load();
    let source = normalized_theme_source(query.source.as_deref());
    let (primary_dir, fallback_dir) =
        resolve_read_dirs_from_root(&get_project_root(), Some(source));
    let content = resolve_active_theme_content(&config.active_theme, &primary_dir, &fallback_dir);

    Json(json!({
        "active_theme": config.active_theme,
        "ninja_sync_themes": config.ninja_sync_themes,
        "source": source,
        "content": content
    }))
}

/// POST /api/themes/active
async fn update_active_theme(
    Json(payload): Json<UpdateActiveThemePayload>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let mut config = AppConfig::load();

    if let Some(theme_name) = payload.active_theme {
        if let Some(clean_name) = sanitize_filename(&theme_name) {
            config.active_theme = clean_name;
        } else {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Nome de tema inválido" })),
            ));
        }
    }

    if let Some(sync) = payload.ninja_sync_themes {
        config.ninja_sync_themes = sync;
    }

    config.save();

    if config.ninja_sync_themes {
        sync_themes_if_enabled(&config);
        crate::api::macros::enqueue_git_sync(
            vec!["data/shared/themes".to_string()],
            "auto-sync: ninja sync themes enabled".to_string(),
            3000,
        ).await;
    }

    info!(
        "[THEMES] Tema ativo atualizado para: {}, Ninja Sync: {}",
        config.active_theme, config.ninja_sync_themes
    );

    Ok(Json(json!({
        "success": true,
        "active_theme": config.active_theme,
        "ninja_sync_themes": config.ninja_sync_themes
    })))
}

/// GET /api/themes/:name
async fn get_theme(
    Path(name): Path<String>,
    Query(query): Query<ThemeSourceQuery>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    if name == "active" {
        return Ok(get_active_theme(Query(query)).await);
    }

    let filename = match sanitize_filename(&name) {
        Some(f) => f,
        None => {
            return Err((
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "Nome de tema inválido" })),
            ));
        }
    };

    let source = normalized_theme_source(query.source.as_deref());
    let (primary_dir, fallback_dir) =
        resolve_read_dirs_from_root(&get_project_root(), Some(source));
    let file_path = match resolve_theme_file(&filename, &primary_dir, &fallback_dir) {
        Some(path) => path,
        None => {
            return Err((
                StatusCode::NOT_FOUND,
                Json(json!({ "error": format!("Tema '{}' não encontrado", filename) })),
            ));
        }
    };

    match fs::read_to_string(&file_path) {
        Ok(content) => Ok(Json(json!({
            "name": filename,
            "source": source,
            "content": content
        }))),
        Err(e) => {
            error!("[THEMES] Erro ao ler arquivo {:?}: {}", file_path, e);
            Err((
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "Erro ao ler arquivo de tema" })),
            ))
        }
    }
}

/// POST /api/themes/:name
async fn save_theme(
    Path(name): Path<String>,
    body: axum::body::Bytes,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    // Body can be plain text YAML or JSON payload {"content": "..."}
    let yaml_content = if let Ok(payload) = serde_json::from_slice::<SaveThemePayload>(&body) {
        payload.content.unwrap_or_default()
    } else {
        String::from_utf8_lossy(&body).to_string()
    };

    let filename = save_custom_theme_in_root(&get_project_root(), &name, &yaml_content)
        .map_err(|(status, msg)| (status, Json(json!({ "error": msg }))))?;

    let config = AppConfig::load();
    if config.ninja_sync_themes {
        let shared_path = get_shared_themes_dir().join(&filename);
        let _ = fs::write(&shared_path, &yaml_content);
        crate::api::macros::enqueue_git_sync(
            vec![format!("data/shared/themes/{}", filename)],
            format!("auto-sync: theme {}", filename),
            3000,
        ).await;
    }

    info!("[THEMES] Tema salvou com sucesso: {}", filename);
    Ok(Json(json!({
        "success": true,
        "name": filename
    })))
}

/// DELETE /api/themes/:name
async fn delete_theme(Path(name): Path<String>) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let filename = delete_custom_theme_from_root(&get_project_root(), &name)
        .map_err(|(status, msg)| (status, Json(json!({ "error": msg }))))?;

    let mut config = AppConfig::load();
    if config.ninja_sync_themes {
        let shared_path = get_shared_themes_dir().join(&filename);
        if shared_path.exists() {
            let _ = fs::remove_file(&shared_path);
            crate::api::macros::enqueue_git_sync(
                vec![format!("data/shared/themes/{}", filename)],
                format!("auto-sync: deleted theme {}", filename),
                3000,
            ).await;
        }
    }

    // Reset to default if deleting the active theme
    if config.active_theme == filename || config.active_theme == name {
        config.active_theme = "default.yaml".to_string();
        config.save();
        info!("[THEMES] Tema ativo excluído, resetado para default.yaml");
    }

    info!("[THEMES] Tema excluído: {}", filename);
    Ok(Json(json!({
        "success": true,
        "message": format!("Tema '{}' excluído com sucesso", filename)
    })))
}

/// GET /api/themes/compare
async fn compare_themes() -> Json<Value> {
    Json(compare_themes_between_dirs(
        &get_themes_dir(),
        &get_shared_themes_dir(),
    ))
}

/// POST /api/themes/sync_direction
async fn set_sync_direction(
    Json(payload): Json<SyncDirectionPayload>,
) -> Result<Json<Value>, (StatusCode, Json<Value>)> {
    let public_dir = get_themes_dir();
    let shared_dir = get_shared_themes_dir();
    let mut config = AppConfig::load();

    if payload.direction == "upload" {
        copy_custom_themes(&public_dir, &shared_dir, true);
        config.ninja_sync_themes = true;
        config.save();

        crate::api::macros::enqueue_git_sync(
            vec!["data/shared/themes".to_string()],
            "auto-sync: uploaded local themes to shared".to_string(),
            3000,
        ).await;

        Ok(Json(json!({ "success": true, "direction": "upload", "ninja_sync_themes": true })))
    } else if payload.direction == "download" {
        copy_custom_themes(&shared_dir, &public_dir, true);
        config.ninja_sync_themes = true;
        config.save();

        Ok(Json(json!({ "success": true, "direction": "download", "ninja_sync_themes": true })))
    } else {
        Err((
            StatusCode::BAD_REQUEST,
            Json(json!({ "error": "Direção de sincronização inválida" })),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    struct TempThemeDirs {
        root: PathBuf,
        public_new: PathBuf,
        public: PathBuf,
    }

    impl TempThemeDirs {
        fn new(label: &str) -> Self {
            let unique = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root = std::env::temp_dir().join(format!(
                "01v96_themes_test_{}_{}_{}",
                label,
                std::process::id(),
                unique
            ));
            let public_new = root.join("public_new").join("themes");
            let public = root.join("public").join("themes");
            fs::create_dir_all(&public_new).unwrap();
            fs::create_dir_all(&public).unwrap();
            Self {
                root,
                public_new,
                public,
            }
        }
    }

    impl Drop for TempThemeDirs {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.root);
        }
    }

    #[test]
    fn active_theme_prefers_public_new_default() {
        let dirs = TempThemeDirs::new("prefers_public_new");
        fs::write(dirs.public_new.join("default.yaml"), "source: public_new\n").unwrap();
        fs::write(dirs.public.join("default.yaml"), "source: public\n").unwrap();

        let content = resolve_active_theme_content("default.yaml", &dirs.public_new, &dirs.public);
        assert_eq!(content, "source: public_new\n");
    }

    #[test]
    fn active_theme_falls_back_to_public_for_custom_theme() {
        let dirs = TempThemeDirs::new("custom_fallback");
        fs::write(dirs.public_new.join("default.yaml"), "source: new_default\n").unwrap();
        fs::write(dirs.public.join("custom.yaml"), "source: public_custom\n").unwrap();

        let content = resolve_active_theme_content("custom.yaml", &dirs.public_new, &dirs.public);
        assert_eq!(content, "source: public_custom\n");
    }

    #[test]
    fn active_theme_falls_back_to_primary_default_when_missing() {
        let dirs = TempThemeDirs::new("missing_fallback");
        fs::write(dirs.public_new.join("default.yaml"), "source: new_default\n").unwrap();
        fs::write(dirs.public.join("default.yaml"), "source: public_default\n").unwrap();

        let content = resolve_active_theme_content("nonexistent.yaml", &dirs.public_new, &dirs.public);
        assert_eq!(content, "source: new_default\n");
    }

    #[test]
    fn active_theme_sanitizes_path_traversal() {
        let dirs = TempThemeDirs::new("traversal");
        fs::write(dirs.public_new.join("default.yaml"), "source: safe_default\n").unwrap();
        fs::write(dirs.root.join("secret.yaml"), "source: secret\n").unwrap();

        let content = resolve_active_theme_content("../secret", &dirs.public_new, &dirs.public);
        assert_eq!(content, "source: safe_default\n");
    }

    #[test]
    fn normalizes_theme_source_values() {
        assert_eq!(normalized_theme_source(Some("public_new")), "public_new");
        assert_eq!(normalized_theme_source(Some("public")), "public");
        assert_eq!(normalized_theme_source(Some("unknown")), "public");
        assert_eq!(normalized_theme_source(None), "public");
    }

    #[test]
    fn resolve_theme_file_prefers_primary_and_falls_back_to_public() {
        let dirs = TempThemeDirs::new("resolve_file");
        let new_default = dirs.public_new.join("default.yaml");
        let public_default = dirs.public.join("default.yaml");
        let public_custom = dirs.public.join("custom.yaml");
        fs::write(&new_default, "source: public_new\n").unwrap();
        fs::write(&public_default, "source: public\n").unwrap();
        fs::write(&public_custom, "source: public_custom\n").unwrap();

        assert_eq!(
            resolve_theme_file("default.yaml", &dirs.public_new, &dirs.public),
            Some(new_default)
        );
        assert_eq!(
            resolve_theme_file("custom.yaml", &dirs.public_new, &dirs.public),
            Some(public_custom)
        );
        assert_eq!(
            resolve_theme_file("missing.yaml", &dirs.public_new, &dirs.public),
            None
        );
    }

    #[test]
    fn read_dirs_fall_back_to_public_without_creating_public_new() {
        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "01v96_themes_test_no_public_new_{}_{}",
            std::process::id(),
            unique
        ));
        let public_dir = root.join("public").join("themes");
        fs::create_dir_all(&public_dir).unwrap();
        let public_default = public_dir.join("default.yaml");
        fs::write(&public_default, "source: public\n").unwrap();

        let (primary, fallback) = resolve_read_dirs_from_root(&root, Some("public_new"));
        assert_eq!(primary, public_dir);
        assert_eq!(fallback, public_dir);
        assert!(!root.join("public_new").exists());
        assert_eq!(
            resolve_theme_file("default.yaml", &primary, &fallback),
            Some(public_default)
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sanitize_filename_accepts_valid_and_rejects_traversal_and_windows_prefixes() {
        assert_eq!(sanitize_filename("meu_tema"), Some("meu_tema.yaml".to_string()));
        assert_eq!(sanitize_filename("meu-tema_2.yaml"), Some("meu-tema_2.yaml".to_string()));
        assert_eq!(sanitize_filename("meu_tema.yml"), Some("meu_tema.yml".to_string()));
        assert_eq!(sanitize_filename("  custom.YAML  "), Some("custom.YAML".to_string()));
        assert_eq!(sanitize_filename("custom.YML"), Some("custom.YML".to_string()));
        assert_eq!(sanitize_filename("default.YAML"), Some("default.YAML".to_string()));
        assert!(is_default_theme(&sanitize_filename("default.YAML").unwrap()));

        for invalid in [
            "",
            "   ",
            ".",
            "..",
            ".yaml",
            ".hidden",
            "foo.",
            "../secret",
            "a/b",
            "a\\b",
            "C:evil.yaml",
            "D:secret",
            "C:default.yaml",
            "foo.yaml:stream",
            "foo\0bar",
            "foo\nbar",
        ] {
            assert_eq!(
                sanitize_filename(invalid),
                None,
                "esperava rejeitar {:?}",
                invalid
            );
        }
    }

    #[test]
    fn save_custom_theme_enforces_rule_3_5_with_and_without_public_new() {
        let dirs = TempThemeDirs::new("save_rule_35");
        let saved = save_custom_theme_in_root(&dirs.root, "custom", "global:\n  bg: '#111'\n")
            .expect("custom theme must save");
        assert_eq!(saved, "custom.yaml");
        assert_eq!(
            fs::read_to_string(dirs.public.join("custom.yaml")).unwrap(),
            "global:\n  bg: '#111'\n"
        );
        assert!(!dirs.public_new.join("custom.yaml").exists());

        for protected in ["default", "default.yaml", "default.yml", "DEFAULT.YAML"] {
            let err = save_custom_theme_in_root(&dirs.root, protected, "evil: true\n").unwrap_err();
            assert_eq!(err.0, StatusCode::FORBIDDEN);
        }

        assert_eq!(
            save_custom_theme_in_root(&dirs.root, "active", "a: 1\n").unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            save_custom_theme_in_root(&dirs.root, "empty", "   \n\t").unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            save_custom_theme_in_root(&dirs.root, "C:evil.yaml", "a: 1\n").unwrap_err().0,
            StatusCode::BAD_REQUEST
        );

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root_without_new = std::env::temp_dir().join(format!(
            "01v96_themes_test_save_no_new_{}_{}",
            std::process::id(),
            unique
        ));
        let public_dir = root_without_new.join("public").join("themes");
        fs::create_dir_all(&public_dir).unwrap();
        let default_path = public_dir.join("default.yaml");
        fs::write(&default_path, "original: true\n").unwrap();

        assert_eq!(
            save_custom_theme_in_root(&root_without_new, "default.yaml", "hacked: true\n")
                .unwrap_err()
                .0,
            StatusCode::FORBIDDEN
        );
        assert_eq!(fs::read_to_string(&default_path).unwrap(), "original: true\n");
        assert!(!root_without_new.join("public_new").exists());

        let _ = fs::remove_dir_all(&root_without_new);
    }

    #[test]
    fn delete_custom_theme_removes_stale_public_new_copy_and_blocks_default() {
        let dirs = TempThemeDirs::new("delete_residual");
        fs::write(dirs.public.join("default.yaml"), "default_public: true\n").unwrap();
        fs::write(dirs.public_new.join("default.yaml"), "default_new: true\n").unwrap();
        fs::write(dirs.public.join("custom.yaml"), "custom_public: true\n").unwrap();
        fs::write(dirs.public_new.join("custom.yaml"), "custom_stale_new: true\n").unwrap();
        fs::write(dirs.public_new.join("orphan.yaml"), "orphan_stale_new: true\n").unwrap();

        let deleted = delete_custom_theme_from_root(&dirs.root, "custom").unwrap();
        assert_eq!(deleted, "custom.yaml");
        assert!(!dirs.public.join("custom.yaml").exists());
        assert!(!dirs.public_new.join("custom.yaml").exists());
        assert_eq!(
            resolve_theme_file("custom.yaml", &dirs.public_new, &dirs.public),
            None
        );
        assert_eq!(
            resolve_active_theme_content("custom.yaml", &dirs.public_new, &dirs.public),
            "default_new: true\n"
        );

        let deleted_orphan = delete_custom_theme_from_root(&dirs.root, "orphan.yaml").unwrap();
        assert_eq!(deleted_orphan, "orphan.yaml");
        assert!(!dirs.public_new.join("orphan.yaml").exists());

        for protected in ["default", "default.yaml", "DEFAULT.YAML"] {
            assert_eq!(
                delete_custom_theme_from_root(&dirs.root, protected).unwrap_err().0,
                StatusCode::FORBIDDEN
            );
        }
        assert_eq!(
            delete_custom_theme_from_root(&dirs.root, "active").unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            delete_custom_theme_from_root(&dirs.root, "C:evil.yaml").unwrap_err().0,
            StatusCode::BAD_REQUEST
        );
        assert!(dirs.public.join("default.yaml").exists());
        assert!(dirs.public_new.join("default.yaml").exists());

        let unique = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root_without_new = std::env::temp_dir().join(format!(
            "01v96_themes_test_del_no_new_{}_{}",
            std::process::id(),
            unique
        ));
        let public_dir = root_without_new.join("public").join("themes");
        fs::create_dir_all(&public_dir).unwrap();
        fs::write(public_dir.join("solo.yaml"), "solo: true\n").unwrap();
        assert_eq!(
            delete_custom_theme_from_root(&root_without_new, "solo").unwrap(),
            "solo.yaml"
        );
        assert!(!public_dir.join("solo.yaml").exists());
        assert!(!root_without_new.join("public_new").exists());

        let _ = fs::remove_dir_all(&root_without_new);
    }

    #[test]
    fn ninja_sync_ignores_default_yaml_in_sync_compare_and_overwrite() {
        let dirs = TempThemeDirs::new("ninja_sync_skip_default");
        let shared = dirs.root.join("data").join("shared").join("themes");
        fs::create_dir_all(&shared).unwrap();

        assert!(!is_syncable_custom_theme("default.yaml"));
        assert!(!is_syncable_custom_theme("DEFAULT.YML"));
        assert!(!is_syncable_custom_theme("notes.txt"));
        assert!(is_syncable_custom_theme("custom.yaml"));
        assert!(is_syncable_custom_theme("dark.YML"));

        fs::write(dirs.public.join("default.yaml"), "local_default: new\n").unwrap();
        fs::write(shared.join("default.yaml"), "shared_default: old_sept\n").unwrap();
        fs::write(dirs.public.join("custom.yaml"), "custom: same\n").unwrap();
        fs::write(shared.join("custom.yaml"), "custom: same\n").unwrap();
        fs::write(dirs.public.join("notes.txt"), "ignore\n").unwrap();

        let cmp_equal = compare_themes_between_dirs(&dirs.public, &shared);
        assert_eq!(cmp_equal["identical"], true);
        assert_eq!(cmp_equal["differences"].as_array().unwrap().len(), 0);
        assert_eq!(cmp_equal["local_count"], 1);
        assert_eq!(cmp_equal["shared_count"], 1);

        fs::write(dirs.public.join("only_local.yaml"), "a: 1\n").unwrap();
        fs::write(shared.join("only_shared.yaml"), "b: 2\n").unwrap();
        fs::write(shared.join("custom.yaml"), "custom: cloud_v2\n").unwrap();

        let cmp_diff = compare_themes_between_dirs(&dirs.public, &shared);
        assert_eq!(cmp_diff["identical"], false);
        assert_eq!(
            cmp_diff["differences"],
            json!([
                { "name": "custom.yaml", "status": "different" },
                { "name": "only_local.yaml", "status": "only_in_local" },
                { "name": "only_shared.yaml", "status": "only_in_shared" }
            ])
        );

        sync_themes_between_dirs(&dirs.public, &shared);
        assert_eq!(
            fs::read_to_string(shared.join("only_local.yaml")).unwrap(),
            "a: 1\n"
        );
        assert_eq!(
            fs::read_to_string(dirs.public.join("only_shared.yaml")).unwrap(),
            "b: 2\n"
        );
        assert_eq!(
            fs::read_to_string(dirs.public.join("custom.yaml")).unwrap(),
            "custom: same\n"
        );
        assert!(!shared.join("notes.txt").exists());
        assert_eq!(
            fs::read_to_string(dirs.public.join("default.yaml")).unwrap(),
            "local_default: new\n"
        );
        assert_eq!(
            fs::read_to_string(shared.join("default.yaml")).unwrap(),
            "shared_default: old_sept\n"
        );

        // Download overwrite: copia custom.yaml da nuvem, preserva default.yaml local
        copy_custom_themes(&shared, &dirs.public, true);
        assert_eq!(
            fs::read_to_string(dirs.public.join("custom.yaml")).unwrap(),
            "custom: cloud_v2\n"
        );
        assert_eq!(
            fs::read_to_string(dirs.public.join("default.yaml")).unwrap(),
            "local_default: new\n"
        );

        // Upload overwrite: envia custom atualizado, preserva default.yaml de shared
        fs::write(dirs.public.join("custom.yaml"), "custom: local_v3\n").unwrap();
        copy_custom_themes(&dirs.public, &shared, true);
        assert_eq!(
            fs::read_to_string(shared.join("custom.yaml")).unwrap(),
            "custom: local_v3\n"
        );
        assert_eq!(
            fs::read_to_string(shared.join("default.yaml")).unwrap(),
            "shared_default: old_sept\n"
        );
    }

    #[test]
    fn custom_theme_in_public_beats_stale_copy_in_public_new() {
        let dirs = TempThemeDirs::new("custom_priority");
        let public_custom = dirs.public.join("custom.yaml");
        let stale_new_custom = dirs.public_new.join("custom.yaml");
        fs::write(&public_custom, "source: fresh_public\n").unwrap();
        fs::write(&stale_new_custom, "source: stale_new\n").unwrap();

        assert_eq!(
            resolve_theme_file("custom.yaml", &dirs.public_new, &dirs.public),
            Some(public_custom)
        );
        assert_eq!(
            resolve_active_theme_content("custom.yaml", &dirs.public_new, &dirs.public),
            "source: fresh_public\n"
        );
    }

    #[test]
    fn resolve_theme_file_skips_empty_primary_file() {
        let dirs = TempThemeDirs::new("skip_empty_primary");
        let empty_new_default = dirs.public_new.join("default.yaml");
        let public_default = dirs.public.join("default.yaml");
        fs::write(&empty_new_default, "   \n\t").unwrap();
        fs::write(&public_default, "source: public\n").unwrap();

        assert_eq!(
            resolve_theme_file("default.yaml", &dirs.public_new, &dirs.public),
            Some(public_default)
        );
    }
}
