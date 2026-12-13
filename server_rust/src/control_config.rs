//! Fase 1 — Configuração dinâmica de controle (pacotes/rampa) com hot-reload.
//!
//! Centraliza os 9 parâmetros de *tuning* consumidos pelo transporte de comandos
//! (`ControlOutbox`, Fase 5) e pelo motor de rampa econômica (Fase 2). O valor vive
//! em um `Arc<RwLock<ControlTuningConfig>>` compartilhado e é relido de
//! `config.json` a cada 2 s: salvar o arquivo no editor aplica o novo tuning ao
//! vivo, sem reiniciar o servidor e sem derrubar conexões WebSocket nem MIDI.
//!
//! Regras de segurança:
//! - Nenhum campo ausente quebra o boot (`#[serde(default = ...)]`).
//! - Todo valor passa por `.sanitized()` (clamps da tabela da Fase 1).
//! - JSON inválido (ex.: vírgula sobrando durante a edição) nunca aborta o
//!   servidor: apenas loga um aviso e mantém a configuração anterior.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};

use socketioxide::SocketIo;
use tokio::sync::RwLock;
use tracing::{info, warn};

use crate::config::AppConfig;

/// Intervalo de verificação do `config.json` (sem novas crates no `Cargo.toml`).
pub const HOT_RELOAD_INTERVAL: Duration = Duration::from_secs(2);

/// Espera após detectar mudança, para não ler no meio da escrita do editor.
pub const HOT_RELOAD_SETTLE_DELAY: Duration = Duration::from_millis(50);

pub const CONTROL_OUTBOX_TTL_MS_RANGE: (u64, u64) = (1_000, 15_000);
pub const CONTROL_BATCH_INTERVAL_MS_RANGE: (u64, u64) = (16, 500);
pub const MIDI_RAMP_MIN_JUMP_DB_RANGE: (f64, f64) = (0.5, 20.0);
pub const MIDI_RAMP_STEP_DB_RANGE: (f64, f64) = (0.25, 10.0);
pub const MIDI_RAMP_MAX_STEPS_RANGE: (usize, usize) = (1, 20);
pub const MIDI_RAMP_STEP_INTERVAL_MS_RANGE: (u64, u64) = (20, 300);

pub fn default_control_outbox_ttl_ms() -> u64 {
    4_000
}

pub fn default_control_batch_interval_ms() -> u64 {
    60
}

pub fn default_midi_ramp_enabled() -> bool {
    false
}

pub fn default_midi_ramp_always() -> bool {
    true
}

pub fn default_midi_ramp_on_decrease() -> bool {
    false
}

pub fn default_midi_ramp_min_jump_db() -> f64 {
    2.0
}

pub fn default_midi_ramp_step_db() -> f64 {
    1.0
}

pub fn default_midi_ramp_max_steps() -> usize {
    5
}

pub fn default_midi_ramp_step_interval_ms() -> u64 {
    60
}

/// Subconjunto de `AppConfig` que pode ser alterado ao vivo via `config.json`.
///
/// Os nomes dos campos são exatamente as chaves JSON (snake_case) e são enviados
/// ao frontend no payload `portsList.controlConfig` / evento `controlConfigUpdated`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ControlTuningConfig {
    #[serde(default = "default_control_outbox_ttl_ms")]
    pub control_outbox_ttl_ms: u64,

    #[serde(default = "default_control_batch_interval_ms")]
    pub control_batch_interval_ms: u64,

    #[serde(default = "default_midi_ramp_enabled")]
    pub midi_ramp_enabled: bool,

    #[serde(default = "default_midi_ramp_always")]
    pub midi_ramp_always: bool,

    #[serde(default = "default_midi_ramp_on_decrease")]
    pub midi_ramp_on_decrease: bool,

    #[serde(default = "default_midi_ramp_min_jump_db")]
    pub midi_ramp_min_jump_db: f64,

    #[serde(default = "default_midi_ramp_step_db")]
    pub midi_ramp_step_db: f64,

    #[serde(default = "default_midi_ramp_max_steps")]
    pub midi_ramp_max_steps: usize,

    #[serde(default = "default_midi_ramp_step_interval_ms")]
    pub midi_ramp_step_interval_ms: u64,
}

impl Default for ControlTuningConfig {
    fn default() -> Self {
        Self {
            control_outbox_ttl_ms: default_control_outbox_ttl_ms(),
            control_batch_interval_ms: default_control_batch_interval_ms(),
            midi_ramp_enabled: default_midi_ramp_enabled(),
            midi_ramp_always: default_midi_ramp_always(),
            midi_ramp_on_decrease: default_midi_ramp_on_decrease(),
            midi_ramp_min_jump_db: default_midi_ramp_min_jump_db(),
            midi_ramp_step_db: default_midi_ramp_step_db(),
            midi_ramp_max_steps: default_midi_ramp_max_steps(),
            midi_ramp_step_interval_ms: default_midi_ramp_step_interval_ms(),
        }
    }
}

impl ControlTuningConfig {
    /// Aplica os clamps da tabela da Fase 1. Valores ausentes já viram default no
    /// `Deserialize`; aqui só normalizamos o que veio fora da faixa (ou não finito).
    pub fn sanitized(self) -> Self {
        Self {
            control_outbox_ttl_ms: clamp_u64(
                self.control_outbox_ttl_ms,
                CONTROL_OUTBOX_TTL_MS_RANGE,
                default_control_outbox_ttl_ms(),
            ),
            control_batch_interval_ms: clamp_u64(
                self.control_batch_interval_ms,
                CONTROL_BATCH_INTERVAL_MS_RANGE,
                default_control_batch_interval_ms(),
            ),
            midi_ramp_enabled: self.midi_ramp_enabled,
            midi_ramp_always: self.midi_ramp_always,
            midi_ramp_on_decrease: self.midi_ramp_on_decrease,
            midi_ramp_min_jump_db: clamp_f64(
                self.midi_ramp_min_jump_db,
                MIDI_RAMP_MIN_JUMP_DB_RANGE,
                default_midi_ramp_min_jump_db(),
            ),
            midi_ramp_step_db: clamp_f64(
                self.midi_ramp_step_db,
                MIDI_RAMP_STEP_DB_RANGE,
                default_midi_ramp_step_db(),
            ),
            midi_ramp_max_steps: self
                .midi_ramp_max_steps
                .clamp(MIDI_RAMP_MAX_STEPS_RANGE.0, MIDI_RAMP_MAX_STEPS_RANGE.1),
            midi_ramp_step_interval_ms: clamp_u64(
                self.midi_ramp_step_interval_ms,
                MIDI_RAMP_STEP_INTERVAL_MS_RANGE,
                default_midi_ramp_step_interval_ms(),
            ),
        }
    }
}

impl From<&AppConfig> for ControlTuningConfig {
    fn from(cfg: &AppConfig) -> Self {
        Self {
            control_outbox_ttl_ms: cfg.control_outbox_ttl_ms,
            control_batch_interval_ms: cfg.control_batch_interval_ms,
            midi_ramp_enabled: cfg.midi_ramp_enabled,
            midi_ramp_always: cfg.midi_ramp_always,
            midi_ramp_on_decrease: cfg.midi_ramp_on_decrease,
            midi_ramp_min_jump_db: cfg.midi_ramp_min_jump_db,
            midi_ramp_step_db: cfg.midi_ramp_step_db,
            midi_ramp_max_steps: cfg.midi_ramp_max_steps,
            midi_ramp_step_interval_ms: cfg.midi_ramp_step_interval_ms,
        }
    }
}

fn clamp_u64(value: u64, range: (u64, u64), fallback: u64) -> u64 {
    if value == 0 {
        return fallback;
    }
    value.clamp(range.0, range.1)
}

fn clamp_f64(value: f64, range: (f64, f64), fallback: f64) -> f64 {
    if !value.is_finite() {
        return fallback;
    }
    value.clamp(range.0, range.1)
}

/// Parseia o conteúdo bruto de `config.json` para o tuning de controle.
///
/// Campos ausentes usam os defaults; chaves desconhecidas são ignoradas. Erros de
/// sintaxe são devolvidos para o chamador decidir (o watcher mantém o estado atual).
pub fn parse_tuning_config(contents: &str) -> Result<ControlTuningConfig, serde_json::Error> {
    serde_json::from_str::<ControlTuningConfig>(contents).map(|cfg| cfg.sanitized())
}

/// Aplica um JSON de configuração ao estado compartilhado, de forma atômica.
///
/// Retorna `Ok(true)` se o valor efetivo mudou, `Ok(false)` se é idêntico ao atual
/// e `Err` se o JSON está inválido — nesse caso o estado anterior permanece
/// intacto (comportamento obrigatório durante edições manuais do arquivo).
pub async fn apply_tuning_config(
    shared: &Arc<RwLock<ControlTuningConfig>>,
    contents: &str,
) -> Result<bool, serde_json::Error> {
    let parsed = parse_tuning_config(contents)?;
    let mut guard = shared.write().await;
    if *guard == parsed {
        Ok(false)
    } else {
        *guard = parsed;
        Ok(true)
    }
}

/// Sobe a task de hot-reload do `config.json`.
///
/// Nunca aborta o servidor: erros de leitura/parse apenas geram `warn!` e mantêm
/// a configuração anterior. Quando o valor efetivo muda, faz broadcast de
/// `controlConfigUpdated` para todos os clientes conectados.
pub fn spawn_hot_reload_watcher(
    shared: Arc<RwLock<ControlTuningConfig>>,
    io: SocketIo,
    config_path: PathBuf,
) {
    tokio::spawn(async move {
        let mut last_modified = file_modified(&config_path);
        let mut ticker = tokio::time::interval(HOT_RELOAD_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        info!(
            "🔧 [CONFIG HOT-RELOAD] Observando {:?} a cada {:?}",
            config_path, HOT_RELOAD_INTERVAL
        );

        loop {
            ticker.tick().await;

            let modified = file_modified(&config_path);
            if modified.is_none() || modified == last_modified {
                continue;
            }

            // Pequena espera: evita ler o arquivo no meio da gravação do editor.
            tokio::time::sleep(HOT_RELOAD_SETTLE_DELAY).await;
            last_modified = modified;

            let contents = match std::fs::read_to_string(&config_path) {
                Ok(c) => c,
                Err(e) => {
                    warn!(
                        "⚠️ [CONFIG HOT-RELOAD] Falha ao ler config.json, mantendo configuração anterior: {}",
                        e
                    );
                    continue;
                }
            };

            match apply_tuning_config(&shared, &contents).await {
                Ok(false) => {}
                Ok(true) => {
                    let snapshot = shared.read().await.clone();
                    info!(
                        "🔧 [CONFIG HOT-RELOAD] Novos parâmetros de controle aplicados: {:?}",
                        snapshot
                    );
                    let _ = io.emit("controlConfigUpdated", &snapshot).await;
                }
                Err(e) => {
                    warn!(
                        "⚠️ [CONFIG HOT-RELOAD] config.json inválido temporariamente, mantendo configuração anterior: {}",
                        e
                    );
                }
            }
        }
    });
}

fn file_modified(path: &Path) -> Option<SystemTime> {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_defaults_and_partial_deserialization() {
        // JSON sem nenhum dos 9 campos (config.json antigo) cai nos defaults.
        let cfg: ControlTuningConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(cfg, ControlTuningConfig::default());
        assert_eq!(cfg.control_outbox_ttl_ms, 4000);
        assert_eq!(cfg.control_batch_interval_ms, 60);
        assert!(!cfg.midi_ramp_enabled);
        assert!(cfg.midi_ramp_always);
        assert!(!cfg.midi_ramp_on_decrease);
        assert_eq!(cfg.midi_ramp_min_jump_db, 2.0);
        assert_eq!(cfg.midi_ramp_step_db, 1.0);
        assert_eq!(cfg.midi_ramp_max_steps, 5);
        assert_eq!(cfg.midi_ramp_step_interval_ms, 60);

        // JSON parcial: só o campo informado muda, o resto continua no default.
        let partial: ControlTuningConfig =
            serde_json::from_str(r#"{"control_outbox_ttl_ms": 5000}"#).unwrap();
        assert_eq!(partial.control_outbox_ttl_ms, 5000);
        assert_eq!(partial.control_batch_interval_ms, 60);
        assert_eq!(partial.midi_ramp_max_steps, 5);
    }

    #[test]
    fn test_clamp_out_of_bounds_values() {
        let raw = r#"{
            "control_outbox_ttl_ms": 10,
            "control_batch_interval_ms": 1,
            "midi_ramp_min_jump_db": 0.01,
            "midi_ramp_step_db": 99.0,
            "midi_ramp_max_steps": 500,
            "midi_ramp_step_interval_ms": 1
        }"#;
        let cfg = serde_json::from_str::<ControlTuningConfig>(raw)
            .unwrap()
            .sanitized();

        assert_eq!(cfg.control_outbox_ttl_ms, 1000);
        assert_eq!(cfg.control_batch_interval_ms, 16);
        assert_eq!(cfg.midi_ramp_min_jump_db, 0.5);
        assert_eq!(cfg.midi_ramp_step_db, 10.0);
        assert_eq!(cfg.midi_ramp_max_steps, 20);
        assert_eq!(cfg.midi_ramp_step_interval_ms, 20);

        // Valor não finito cai no default em vez de propagar NaN.
        let mut nan_cfg = ControlTuningConfig::default();
        nan_cfg.midi_ramp_step_db = f64::NAN;
        nan_cfg.midi_ramp_min_jump_db = f64::INFINITY;
        let sanitized = nan_cfg.sanitized();
        assert_eq!(sanitized.midi_ramp_step_db, 1.0);
        assert_eq!(sanitized.midi_ramp_min_jump_db, 2.0);

        // Faixa válida é preservada intacta.
        let ok = ControlTuningConfig {
            control_outbox_ttl_ms: 7000,
            control_batch_interval_ms: 120,
            midi_ramp_max_steps: 8,
            midi_ramp_step_interval_ms: 80,
            ..ControlTuningConfig::default()
        };
        assert_eq!(ok.clone().sanitized(), ok);
    }

    #[tokio::test]
    async fn test_hot_reload_ignores_malformed_json() {
        let shared = Arc::new(RwLock::new(ControlTuningConfig::default()));
        let before = shared.read().await.clone();

        let result = apply_tuning_config(&shared, r#"{ "control_outbox_ttl_ms": 5000, }"#).await;

        assert!(result.is_err(), "JSON malformado deve retornar Err");
        assert_eq!(
            *shared.read().await,
            before,
            "estado anterior deve permanecer intacto após JSON inválido"
        );
    }

    #[tokio::test]
    async fn test_apply_tuning_config_updates_and_detects_unchanged() {
        let shared = Arc::new(RwLock::new(ControlTuningConfig::default()));

        let changed = apply_tuning_config(&shared, r#"{"control_batch_interval_ms": 120}"#)
            .await
            .unwrap();
        assert!(changed, "primeira aplicação deve reportar mudança");
        assert_eq!(shared.read().await.control_batch_interval_ms, 120);
        assert_eq!(
            shared.read().await.control_outbox_ttl_ms,
            4000,
            "campos não informados usam default"
        );

        let same = apply_tuning_config(&shared, r#"{"control_batch_interval_ms": 120}"#)
            .await
            .unwrap();
        assert!(!same, "releitura idêntica não deve reportar mudança");

        let clamped = apply_tuning_config(&shared, r#"{"midi_ramp_max_steps": 500}"#)
            .await
            .unwrap();
        assert!(clamped);
        assert_eq!(shared.read().await.midi_ramp_max_steps, 20);
    }

    #[test]
    fn test_serializes_with_config_json_keys() {
        // Contrato com o frontend (Fases 5/6): chaves snake_case em controlConfig.
        let value = serde_json::to_value(ControlTuningConfig::default()).unwrap();
        for key in [
            "control_outbox_ttl_ms",
            "control_batch_interval_ms",
            "midi_ramp_enabled",
            "midi_ramp_always",
            "midi_ramp_on_decrease",
            "midi_ramp_min_jump_db",
            "midi_ramp_step_db",
            "midi_ramp_max_steps",
            "midi_ramp_step_interval_ms",
        ] {
            assert!(value.get(key).is_some(), "chave ausente na serialização: {}", key);
        }
    }
}
