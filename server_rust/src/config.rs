use serde::{Deserialize, Serialize};
use std::fs;
use tracing::{error, info};


#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppConfig {
    #[serde(rename = "inIdx")]
    pub in_idx: usize,

    #[serde(rename = "outIdx")]
    pub out_idx: usize,

    #[serde(rename = "loopmidi-monitor")]
    pub loopmidi_monitor: bool,

    pub open_browser_startup: bool,
    #[serde(default)]
    pub use_canvas: bool,
    pub demo_mode: bool,
    pub lumikit_ips: Vec<String>,

    pub meter_fps_desktop: u32,
    pub meter_fps_mobile: u32,

    pub watchdog_normal_ms: u64,
    pub watchdog_sync_ms: u64,
    #[serde(default = "default_meter_poll_interval_ms")]
    pub meter_poll_interval_ms: u64,
    #[serde(default = "default_dynamics_meter_poll_interval_ms")]
    pub dynamics_meter_poll_interval_ms: u64,
    #[serde(default = "default_fx_meter_poll_interval_ms")]
    pub fx_meter_poll_interval_ms: u64,

    #[serde(default = "default_sync_chunk_size")]
    pub sync_chunk_size: u32,
    #[serde(default = "default_sync_chunk_delay_ms")]
    pub sync_chunk_delay_ms: u64,
    #[serde(default = "default_wasm_throttle_ms")]
    pub wasm_throttle_ms: u64,

    pub name_save_debounce_ms: u64,
    pub scene_recall_delay_ms: u64,
    pub scene_save_delay_ms: u64,
    pub scene_resync_delay_ms: u64,
    pub name_update_char_delay_ms: u64,
    pub scheduler_tick_ms: u64,
    pub boot_delay_ms: u64,
    pub dmx_boot_delay_ms: u64,

    pub sistema_iluminacao: bool,
    pub disable_systray: bool,

    #[serde(default)]
    pub remote_midi: bool,

    #[serde(default)]
    pub remote_midi_networks: Vec<String>,

    #[serde(default = "default_remote_midi_port")]
    pub remote_midi_port: u16,

    #[serde(default)]
    pub remote_midi_last_host: String,

    #[serde(default = "default_port")]
    pub port: u16,

    #[serde(default = "default_meter_opacity")]
    pub meter_opacity: f64,

    #[serde(default = "default_rta_decay_rate")]
    pub rta_decay_rate: f64,

    #[serde(default = "default_rta_peak_hold_time")]
    pub rta_peak_hold_time: u32,

    #[serde(default = "default_rta_smoothing")]
    pub rta_smoothing: u32,

    #[serde(default = "default_rta_fft_size")]
    pub rta_fft_size: u32,

    #[serde(default)]
    pub eq_flat_skip_hpf_lpf: bool,

    #[serde(default = "default_monitoring_buffer_size")]
    pub monitoring_buffer_size: u32,

    #[serde(default = "default_monitoring_format")]
    pub monitoring_format: String,

    #[serde(default = "default_time_between_fxs_requests")]
    pub time_between_fxs_requests: u64,

    #[serde(default = "default_active_theme")]
    pub active_theme: String,

    #[serde(default)]
    pub ninja_sync_themes: bool,

    // Tuning de controle (pacotes/rampa) — Fase 1, hot-reload em control_config.rs
    #[serde(default = "crate::control_config::default_control_outbox_ttl_ms")]
    pub control_outbox_ttl_ms: u64,

    #[serde(default = "crate::control_config::default_control_batch_interval_ms")]
    pub control_batch_interval_ms: u64,

    #[serde(default = "crate::control_config::default_midi_ramp_enabled")]
    pub midi_ramp_enabled: bool,

    #[serde(default = "crate::control_config::default_midi_ramp_always")]
    pub midi_ramp_always: bool,

    #[serde(default = "crate::control_config::default_midi_ramp_on_decrease")]
    pub midi_ramp_on_decrease: bool,

    #[serde(default = "crate::control_config::default_midi_ramp_min_jump_db")]
    pub midi_ramp_min_jump_db: f64,

    #[serde(default = "crate::control_config::default_midi_ramp_step_db")]
    pub midi_ramp_step_db: f64,

    #[serde(default = "crate::control_config::default_midi_ramp_max_steps")]
    pub midi_ramp_max_steps: usize,

    #[serde(default = "crate::control_config::default_midi_ramp_step_interval_ms")]
    pub midi_ramp_step_interval_ms: u64,

    // Dados carregados dos outros JSONs
    #[serde(skip)]
    pub steps: serde_json::Value,
}

fn default_active_theme() -> String {
    "default.yaml".to_string()
}

fn default_port() -> u16 {
    4000
}

fn default_sync_chunk_size() -> u32 {
    50
}

fn default_sync_chunk_delay_ms() -> u64 {
    25
}

fn default_wasm_throttle_ms() -> u64 {
    16
}

fn default_meter_poll_interval_ms() -> u64 {
    6000
}

fn default_dynamics_meter_poll_interval_ms() -> u64 {
    6000
}

fn default_fx_meter_poll_interval_ms() -> u64 {
    6000
}

fn default_time_between_fxs_requests() -> u64 {
    150
}


fn default_meter_opacity() -> f64 {
    1.0
}

fn default_remote_midi_port() -> u16 {
    4200
}

fn default_rta_decay_rate() -> f64 {
    0.10
}

fn default_rta_peak_hold_time() -> u32 {
    8
}

fn default_rta_smoothing() -> u32 {
    90
}

fn default_rta_fft_size() -> u32 {
    4096
}

fn default_monitoring_buffer_size() -> u32 {
    960
}

fn default_monitoring_format() -> String {
    "pcm".to_string()
}

impl AppConfig {
    pub fn save_last_remote_host(&mut self, host: &str) {
        self.remote_midi_last_host = host.to_string();
        self.save();
    }

    pub fn load() -> Self {
        // Tenta ler o arquivo config.json
        let root = get_project_root();
        let config_path = root.join("config.json");

        // Migração automática: tecnico_pass legado (config.json) → SERVER_PASSWORD (.env)
        // Só roda se o .env ainda NÃO tem SERVER_PASSWORD (preserva configuração do usuário).
        if crate::env_config::load_password().is_none()
            && let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
        {
            let legacy_pass = json
                .get("tecnico_pass")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            if let Some(pass) = legacy_pass {
                if !pass.is_empty() {
                    match crate::env_config::load_server_name() {
                        Some(name) if !name.is_empty() => {
                            if let Err(e) = crate::env_config::save_env(&name, &pass) {
                                error!("[CONFIG] Falha ao migrar tecnico_pass para .env: {}", e);
                            } else {
                                info!("[CONFIG] tecnico_pass migrado para .env (nome + senha)");
                            }
                        }
                        _ => {
                            let env_path = crate::env_config::get_env_path();
                            if let Err(e) =
                                fs::write(&env_path, format!("SERVER_PASSWORD={}\n", pass))
                            {
                                error!("[CONFIG] Falha ao migrar tecnico_pass para .env: {}", e);
                            } else {
                                info!("[CONFIG] tecnico_pass migrado para .env (apenas senha)");
                            }
                        }
                    }
                }
                if let Some(obj) = json.as_object_mut() {
                    obj.remove("tecnico_pass");
                }
                if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                    if let Err(e) = fs::write(&config_path, pretty) {
                        error!(
                            "[CONFIG] Falha ao regravar config.json sem tecnico_pass: {}",
                            e
                        );
                    } else {
                        info!("[CONFIG] tecnico_pass removido do config.json");
                    }
                }
            }
        }

        // Migração: adicionar eq_flat_skip_hpf_lpf se ausente
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
            && !json.get("eq_flat_skip_hpf_lpf").is_some()
        {
            if let Some(obj) = json.as_object_mut() {
                obj.insert("eq_flat_skip_hpf_lpf".to_string(), serde_json::Value::Bool(false));
            }
            if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                if let Err(e) = fs::write(&config_path, pretty) {
                    error!("[CONFIG] Falha ao adicionar eq_flat_skip_hpf_lpf ao config.json: {}", e);
                } else {
                    info!("[CONFIG] eq_flat_skip_hpf_lpf adicionado ao config.json");
                }
            }
        }

        // Migração: adicionar monitoring_buffer_size se ausente
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
            && !json.get("monitoring_buffer_size").is_some()
        {
            if let Some(obj) = json.as_object_mut() {
                obj.insert("monitoring_buffer_size".to_string(), serde_json::Value::Number(960.into()));
            }
            if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                if let Err(e) = fs::write(&config_path, pretty) {
                    error!("[CONFIG] Falha ao adicionar monitoring_buffer_size ao config.json: {}", e);
                } else {
                    info!("[CONFIG] monitoring_buffer_size adicionado ao config.json");
                }
            }
        }

        // Migração: adicionar monitoring_format se ausente
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
            && !json.get("monitoring_format").is_some()
        {
            if let Some(obj) = json.as_object_mut() {
                obj.insert("monitoring_format".to_string(), serde_json::Value::String("pcm".to_string()));
            }
            if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                if let Err(e) = fs::write(&config_path, pretty) {
                    error!("[CONFIG] Falha ao adicionar monitoring_format ao config.json: {}", e);
                } else {
                    info!("[CONFIG] monitoring_format adicionado ao config.json");
                }
            }
        }

        // Migração: adicionar time_between_fxs_requests se ausente
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
            && !json.get("time_between_fxs_requests").is_some()
        {
            if let Some(obj) = json.as_object_mut() {
                obj.insert("time_between_fxs_requests".to_string(), serde_json::Value::Number(150.into()));
            }
            if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                if let Err(e) = fs::write(&config_path, pretty) {
                    error!("[CONFIG] Falha ao adicionar time_between_fxs_requests ao config.json: {}", e);
                } else {
                    info!("[CONFIG] time_between_fxs_requests adicionado ao config.json");
                }
            }
        }

        // Migração: adicionar dynamics_meter_poll_interval_ms e fx_meter_poll_interval_ms se ausentes
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
        {
            let missing_dyn = json.get("dynamics_meter_poll_interval_ms").is_none();
            let missing_fx = json.get("fx_meter_poll_interval_ms").is_none();
            if missing_dyn || missing_fx {
                if let Some(obj) = json.as_object_mut() {
                    if missing_dyn {
                        obj.insert(
                            "dynamics_meter_poll_interval_ms".to_string(),
                            serde_json::Value::Number(default_dynamics_meter_poll_interval_ms().into()),
                        );
                    }
                    if missing_fx {
                        obj.insert(
                            "fx_meter_poll_interval_ms".to_string(),
                            serde_json::Value::Number(default_fx_meter_poll_interval_ms().into()),
                        );
                    }
                }
                if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                    if let Err(e) = fs::write(&config_path, pretty) {
                        error!(
                            "[CONFIG] Falha ao adicionar intervalos de polling de meters ao config.json: {}",
                            e
                        );
                    } else {
                        info!(
                            "[CONFIG] Intervalos de polling de meters (dynamics/fx) adicionados ao config.json"
                        );
                    }
                }
            }
        }


        // Migração (Fase 1): adicionar os parâmetros de tuning de controle se ausentes
        if let Ok(contents) = fs::read_to_string(&config_path)
            && let Ok(mut json) = serde_json::from_str::<serde_json::Value>(&contents)
        {
            let inserted = {
                let defaults = serde_json::to_value(
                    crate::control_config::ControlTuningConfig::default(),
                )
                .ok();
                match (json.as_object_mut(), defaults) {
                    (Some(obj), Some(serde_json::Value::Object(defaults_map))) => {
                        let mut count = 0usize;
                        for (key, value) in defaults_map {
                            if !obj.contains_key(&key) {
                                obj.insert(key, value);
                                count += 1;
                            }
                        }
                        count
                    }
                    _ => 0,
                }
            };

            if inserted > 0 {
                if let Ok(pretty) = serde_json::to_string_pretty(&json) {
                    if let Err(e) = fs::write(&config_path, pretty) {
                        error!(
                            "[CONFIG] Falha ao adicionar parâmetros de tuning de controle ao config.json: {}",
                            e
                        );
                    } else {
                        info!(
                            "[CONFIG] {} parâmetros de tuning de controle adicionados ao config.json",
                            inserted
                        );
                    }
                }
            }
        }

        let mut config = match fs::read_to_string(&config_path) {
            Ok(contents) => match serde_json::from_str::<AppConfig>(&contents) {
                Ok(c) => c,
                Err(e) => {
                    error!("❌ Erro ao parsear config.json: {}. Usando fallback.", e);
                    Self::default_config()
                }
            },
            Err(e) => {
                error!(
                    "❌ Não foi possível ler {:?}: {}. Usando fallback.",
                    config_path, e
                );
                Self::default_config()
            }
        };

        // Ler steps.json
        let steps_path = root.join("public/steps.json");
        if let Ok(contents) = fs::read_to_string(&steps_path)
            && let Ok(steps) = serde_json::from_str(&contents)
        {
            config.steps = steps;
            info!("✅ steps.json carregado.");
        }

        // Overrides via argumentos de linha de comando (CLI flags)
        let args: Vec<String> = std::env::args().collect();
        if args.iter().any(|arg| arg == "--demo" || arg == "--demo-mode") {
            config.demo_mode = true;
            info!("🧪 [CONFIG] Modo DEMO ativado via linha de comando (--demo).");
        }
        if args.iter().any(|arg| arg == "--loopmidi" || arg == "--loopmidi-monitor") {
            config.loopmidi_monitor = true;
            info!("🔍 [CONFIG] Monitor loopMIDI ativado via linha de comando (--loopmidi).");
        }

        config
    }

    pub fn save(&self) {
        let config_path = get_project_root().join("config.json");
        match serde_json::to_string_pretty(self) {
            Ok(json_str) => {
                if let Err(e) = fs::write(&config_path, json_str) {
                    error!("❌ [CONFIG] Erro ao salvar config.json: {}", e);
                } else {
                    info!("💾 [CONFIG] config.json salvo com sucesso.");
                }
            }
            Err(e) => {
                error!("❌ [CONFIG] Erro ao serializar config: {}", e);
            }
        }
    }

    fn default_config() -> Self {
        AppConfig {
            in_idx: 0,
            out_idx: 1,
            loopmidi_monitor: false,
            open_browser_startup: false,
            use_canvas: false,
            demo_mode: false,
            lumikit_ips: vec![],
            meter_fps_desktop: 30,
            meter_fps_mobile: 30,
            watchdog_normal_ms: 5000,
            watchdog_sync_ms: 20000,
            meter_poll_interval_ms: default_meter_poll_interval_ms(),
            dynamics_meter_poll_interval_ms: default_dynamics_meter_poll_interval_ms(),
            fx_meter_poll_interval_ms: default_fx_meter_poll_interval_ms(),
            sync_chunk_size: default_sync_chunk_size(),
            sync_chunk_delay_ms: default_sync_chunk_delay_ms(),
            wasm_throttle_ms: default_wasm_throttle_ms(),
            name_save_debounce_ms: 1000,
            scene_recall_delay_ms: 2000,
            scene_save_delay_ms: 500,
            scene_resync_delay_ms: 700,
            name_update_char_delay_ms: 60,
            scheduler_tick_ms: 8,
            boot_delay_ms: 1500,
            dmx_boot_delay_ms: 3000,
            sistema_iluminacao: false,
            disable_systray: false,
            remote_midi: false,
            remote_midi_networks: vec![],
            remote_midi_port: default_remote_midi_port(),
            remote_midi_last_host: "".to_string(),
            port: default_port(),
            meter_opacity: 1.0,
            rta_decay_rate: default_rta_decay_rate(),
            rta_peak_hold_time: default_rta_peak_hold_time(),
            rta_smoothing: default_rta_smoothing(),
            rta_fft_size: default_rta_fft_size(),
            eq_flat_skip_hpf_lpf: false,
            monitoring_buffer_size: default_monitoring_buffer_size(),
            monitoring_format: default_monitoring_format(),
            time_between_fxs_requests: default_time_between_fxs_requests(),
            active_theme: default_active_theme(),
            ninja_sync_themes: false,
            control_outbox_ttl_ms: crate::control_config::default_control_outbox_ttl_ms(),
            control_batch_interval_ms:
                crate::control_config::default_control_batch_interval_ms(),
            midi_ramp_enabled: crate::control_config::default_midi_ramp_enabled(),
            midi_ramp_always: crate::control_config::default_midi_ramp_always(),
            midi_ramp_on_decrease: crate::control_config::default_midi_ramp_on_decrease(),
            midi_ramp_min_jump_db: crate::control_config::default_midi_ramp_min_jump_db(),
            midi_ramp_step_db: crate::control_config::default_midi_ramp_step_db(),
            midi_ramp_max_steps: crate::control_config::default_midi_ramp_max_steps(),
            midi_ramp_step_interval_ms:
                crate::control_config::default_midi_ramp_step_interval_ms(),
            steps: serde_json::Value::Null,
        }

    }
}


pub fn get_project_root() -> std::path::PathBuf {
    if let Ok(exe_path) = std::env::current_exe()
        && let Some(exe_dir) = exe_path.parent()
    {
        // Candidato 1: exe na raiz (config.json está ao lado)
        if exe_dir.join("config.json").exists() {
            return exe_dir.to_path_buf();
        }
        // Candidato 2: exe em subpastas de build (sobe até 4 níveis para achar config.json)
        let mut current = exe_dir.to_path_buf();
        for _ in 0..4 {
            if let Some(parent) = current.parent() {
                current = parent.to_path_buf();
                if current.join("config.json").exists() {
                    return current;
                }
            } else {
                break;
            }
        }
    }
    std::path::PathBuf::from("..")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_meter_poll_intervals_default_when_missing() {
        let mut base = serde_json::to_value(AppConfig::default_config()).unwrap();
        let obj = base.as_object_mut().unwrap();
        obj.remove("meter_poll_interval_ms");
        obj.remove("dynamics_meter_poll_interval_ms");
        obj.remove("fx_meter_poll_interval_ms");

        let parsed: AppConfig = serde_json::from_value(base).unwrap();
        assert_eq!(parsed.meter_poll_interval_ms, 6000);
        assert_eq!(parsed.dynamics_meter_poll_interval_ms, 6000);
        assert_eq!(parsed.fx_meter_poll_interval_ms, 6000);
    }

    #[test]
    fn test_meter_poll_intervals_preserve_distinct_values() {
        let mut base = serde_json::to_value(AppConfig::default_config()).unwrap();
        let obj = base.as_object_mut().unwrap();
        obj.insert("meter_poll_interval_ms".to_string(), 4000.into());
        obj.insert("dynamics_meter_poll_interval_ms".to_string(), 1500.into());
        obj.insert("fx_meter_poll_interval_ms".to_string(), 8000.into());

        let parsed: AppConfig = serde_json::from_value(base).unwrap();
        assert_eq!(parsed.meter_poll_interval_ms, 4000);
        assert_eq!(parsed.dynamics_meter_poll_interval_ms, 1500);
        assert_eq!(parsed.fx_meter_poll_interval_ms, 8000);

        let reserialized = serde_json::to_value(&parsed).unwrap();
        assert_eq!(reserialized["meter_poll_interval_ms"], 4000);
        assert_eq!(reserialized["dynamics_meter_poll_interval_ms"], 1500);
        assert_eq!(reserialized["fx_meter_poll_interval_ms"], 8000);
    }

    #[test]
    fn test_workspace_config_json_parses_three_meter_intervals() {
        let cfg_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../config.json");
        let contents = fs::read_to_string(&cfg_path).expect("config.json must exist");
        let parsed: AppConfig = serde_json::from_str(&contents).expect("config.json must parse");
        assert_eq!(parsed.meter_poll_interval_ms, 6000);
        assert_eq!(parsed.dynamics_meter_poll_interval_ms, 6000);
        assert_eq!(parsed.fx_meter_poll_interval_ms, 6000);
    }

    #[test]
    fn test_control_tuning_defaults_when_missing() {
        let mut base = serde_json::to_value(AppConfig::default_config()).unwrap();
        let obj = base.as_object_mut().unwrap();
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
            obj.remove(key);
        }

        let parsed: AppConfig = serde_json::from_value(base).unwrap();
        assert_eq!(
            crate::control_config::ControlTuningConfig::from(&parsed),
            crate::control_config::ControlTuningConfig::default()
        );
    }

    #[test]
    fn test_control_tuning_roundtrip_preserves_values() {
        let mut cfg = AppConfig::default_config();
        cfg.control_outbox_ttl_ms = 6000;
        cfg.control_batch_interval_ms = 100;
        cfg.midi_ramp_on_decrease = true;
        cfg.midi_ramp_max_steps = 7;

        let serialized = serde_json::to_value(&cfg).unwrap();
        assert_eq!(serialized["control_outbox_ttl_ms"], 6000);
        assert_eq!(serialized["control_batch_interval_ms"], 100);

        let reparsed: AppConfig = serde_json::from_value(serialized).unwrap();
        assert_eq!(
            crate::control_config::ControlTuningConfig::from(&reparsed),
            crate::control_config::ControlTuningConfig::from(&cfg)
        );
    }
}
