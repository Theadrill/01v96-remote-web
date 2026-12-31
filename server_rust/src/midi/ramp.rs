//! Fase 2 — Motor genérico de rampa econômica e cancelamento seguro.
//!
//! Regras estruturais:
//! - Toggles / parâmetros discretos **nunca** rampeiam (1 pacote).
//! - Faders/AUX: curva oficial da 01V96 em dB; saltos `>= min_jump` viram no
//!   máximo `max_steps` pacotes espaçados (~1 dB cada por padrão).
//! - Reduções vão em **1 pacote imediato** por padrão (corte de microfonia).
//! - Saída de `-∞` (raw 0) começa em `-55 dB` para não desperdiçar passos na
//!   faixa muda.
//! - Cada comando novo na mesma `RampKey` gera um `token` novo e invalida o
//!   anterior; um toque físico na mesa (leituras divergentes do eco esperado)
//!   cancela a rampa após confirmações seguidas, nunca com uma única leitura.
//!
//! O módulo é puro/testável: `plan_ramp_steps` não conhece I/O, estado nem
//! scheduler. A aplicação dos passos (estado + WebSocket + MidiScheduler) fica
//! nos handlers de `socket_handlers.rs`.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use tokio::sync::{Mutex, RwLock};
use tracing::info;

use crate::control_config::ControlTuningConfig;

/// Tolerância (em unidades raw) para reconhecer o eco da própria rampa.
pub const ECHO_TOLERANCE: f64 = 1.5;

/// Leituras divergentes seguidas antes de assumir toque humano e cancelar.
/// Uma única leitura estranha (eco impreciso, fader ruidoso) não mata a rampa.
pub const CANCEL_CONFIRMATIONS: u32 = 2;

/// Curva oficial da 01V96 (mesma de `public_new/modules/core/globals.js`).
const FADER_CURVE: [(f64, f64); 12] = [
    (1.0, -138.0),
    (50.0, -74.6),
    (75.0, -69.6),
    (100.0, -64.6),
    (200.0, -44.6),
    (403.0, -22.0),
    (423.0, -20.0),
    (523.0, -15.0),
    (603.0, -11.0),
    (723.0, -5.0),
    (823.0, 0.0),
    (1023.0, 10.0),
];

/// Piso de áudio útil ao sair de `-∞` (raw 0).
const SILENCE_FLOOR_DB: f64 = -55.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum RampKind {
    Control,
    Pan,
    FxParam,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub struct RampKey {
    pub kind: RampKind,
    pub param_type: String,
    /// Sempre normalizado: input 0..=39, mix 0..=7, bus 0..=7, master 0
    /// (para pan, master continua 52; para FX, o índice do slot).
    pub channel: usize,
}

impl RampKey {
    pub fn control(msg_type: &str, channel: usize) -> Self {
        Self {
            kind: RampKind::Control,
            param_type: msg_type.to_string(),
            channel: normalize_channel(msg_type, channel),
        }
    }

    pub fn pan(channel: usize) -> Self {
        Self {
            kind: RampKind::Pan,
            param_type: "kPan".to_string(),
            // Mesma normalização do caminho `control`, para a chave não
            // divergir entre `setPan` e um `control` com type "kPan".
            channel: normalize_channel("kPan", channel),
        }
    }

    pub fn fx_param(slot: usize, param: usize) -> Self {
        Self {
            kind: RampKind::FxParam,
            param_type: format!("fx_{}", param),
            channel: slot,
        }
    }
}

/// Escala do parâmetro, usada para decidir como converter passos em dB.
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum ParamScale {
    /// Toggle / chave discreta — nunca rampeia.
    Toggle,
    /// Fader/AUX raw `0..=1023` (curva própria em dB).
    FaderRaw,
    /// Valor raw em décimos de dB (`-540` = `-54.0 dB`).
    TenthsDb,
    /// Valor raw em dB inteiros (`-70` = `-70 dB`).
    IntegerDb,
    /// Parâmetro contínuo sem unidade em dB (pan, freq, Q, ratio, mix...).
    Unitless { min_jump: f64, step_unit: f64 },
}

/// Classifica um `msg_type` contínuo da mesa.
pub fn classify_control_scale(msg_type: &str) -> ParamScale {
    if msg_type.starts_with("kInputAUX/") && msg_type.ends_with("Level") {
        return ParamScale::FaderRaw;
    }
    if is_discrete(msg_type) {
        return ParamScale::Toggle;
    }
    match msg_type {
        "kInputFader/kFader"
        | "kStereoFader/kFader"
        | "kAUXFader/kFader"
        | "kBusFader/kFader" => ParamScale::FaderRaw,
        "kPan" => ParamScale::Unitless {
            min_jump: 10.0,
            step_unit: 10.0,
        },
        _ => {
            if crate::midi::delay::is_input_delay(msg_type) {
                ParamScale::Unitless {
                    min_jump: 10.0,
                    step_unit: 10.0,
                }
            } else if msg_type.contains("Attenuator/") || msg_type.contains("Attenuator") {
                ParamScale::TenthsDb
            } else if msg_type.contains("EQ/") {
                classify_eq(msg_type)
            } else if msg_type.contains("Comp/") {
                classify_comp(msg_type)
            } else if msg_type.contains("Gate/") {
                classify_gate(msg_type)
            } else {
                ParamScale::Toggle
            }
        }
    }
}

/// Classifica um parâmetro de FX (`changeFxParam`).
pub fn classify_fx_scale(param: usize) -> ParamScale {
    match param {
        // Bypass e FX Type ID são discretos.
        49 | 52 => ParamScale::Toggle,
        // Mix e demais parâmetros contínuos: saltos >= 10 unidades rampeiam.
        _ => ParamScale::Unitless {
            min_jump: 10.0,
            step_unit: 10.0,
        },
    }
}

pub fn is_discrete(msg_type: &str) -> bool {
    const MARKERS: &[&str] = &[
        "On",
        "Solo",
        "Phase",
        "Global",
        "PrePoint",
        "AUXTypeIndex",
        "ChannelIn",
        "Insert",
        "OutputPatch",
        "MeterSetup",
        "Pair",
        "BusAssign",
        "StereoAssign",
        "EQMode",
    ];
    if MARKERS.iter().any(|marker| msg_type.contains(marker)) {
        return true;
    }
    if crate::midi::delay::is_delay_time(msg_type) {
        return true;
    }
    msg_type.starts_with("kInputBus/") || msg_type.ends_with("Pre")
}

fn classify_eq(msg_type: &str) -> ParamScale {
    if msg_type.ends_with('G') {
        ParamScale::TenthsDb
    } else if msg_type.ends_with('F') {
        ParamScale::Unitless {
            min_jump: 10.0,
            step_unit: 10.0,
        }
    } else if msg_type.ends_with('Q') {
        ParamScale::Unitless {
            min_jump: 6.0,
            step_unit: 6.0,
        }
    } else {
        ParamScale::Toggle
    }
}

fn classify_comp(msg_type: &str) -> ParamScale {
    if msg_type.ends_with("kCompGain") || msg_type.ends_with("kCompThreshold") {
        ParamScale::TenthsDb
    } else if msg_type.ends_with("kCompOn") {
        ParamScale::Toggle
    } else {
        ParamScale::Unitless {
            min_jump: 10.0,
            step_unit: 10.0,
        }
    }
}

fn classify_gate(msg_type: &str) -> ParamScale {
    if msg_type.ends_with("kGateThreshold") {
        ParamScale::TenthsDb
    } else if msg_type.ends_with("kGateRange") {
        ParamScale::IntegerDb
    } else if msg_type.ends_with("kGateOn") {
        ParamScale::Toggle
    } else {
        ParamScale::Unitless {
            min_jump: 10.0,
            step_unit: 10.0,
        }
    }
}

/// Normaliza o canal para a chave da rampa, usando o mesmo mapa do estado.
///
/// Master (52) é preservado: mapeá-lo para 0 colidiria com o canal de entrada 1.
pub fn normalize_channel(msg_type: &str, channel: usize) -> usize {
    use crate::midi::channel::{aux_local, bus_local, input_local};

    if msg_type.starts_with("kInput") || msg_type == "kPan" {
        return input_local(channel);
    }
    if msg_type.starts_with("kAUX") {
        return aux_local(channel);
    }
    if msg_type.starts_with("kBus") {
        return bus_local(channel);
    }
    if msg_type.starts_with("kStereo") {
        return 0;
    }
    channel
}

/// Converte valor raw de fader para dB (curva oficial da 01V96).
pub fn raw_to_db(raw: f64) -> f64 {
    if raw <= 0.0 {
        return -138.0;
    }
    for window in FADER_CURVE.windows(2) {
        let (r1, d1) = window[0];
        let (r2, d2) = window[1];
        if raw >= r1 && raw <= r2 {
            return d1 + (raw - r1) * ((d2 - d1) / (r2 - r1));
        }
    }
    if raw > 1023.0 { 10.0 } else { -138.0 }
}

/// Converte dB para valor raw de fader (arredondado).
pub fn db_to_raw(db: f64) -> f64 {
    if db <= -138.0 {
        return 0.0;
    }
    if db >= 10.0 {
        return 1023.0;
    }
    for window in FADER_CURVE.windows(2) {
        let (r1, d1) = window[0];
        let (r2, d2) = window[1];
        if db >= d1 && db <= d2 {
            return (r1 + (db - d1) * ((r2 - r1) / (d2 - d1))).round();
        }
    }
    0.0
}

/// Calcula a trajetória econômica de um comando contínuo.
///
/// Retorna sempre pelo menos `vec![target]`. Quando `len() == 1`, o comando
/// deve ser enviado como 1 único pacote MIDI imediato.
pub fn plan_ramp_steps(
    scale: ParamScale,
    current: f64,
    target: f64,
    smooth_hint: bool,
    cfg: &ControlTuningConfig,
) -> Vec<f64> {
    if scale == ParamScale::Toggle
        || !cfg.midi_ramp_enabled
        || (!cfg.midi_ramp_always && !smooth_hint)
    {
        return vec![target];
    }
    if (target - current).abs() < 0.5 || cfg.midi_ramp_max_steps < 2 {
        // `max_steps < 2` significa "sem rampa": nunca montar uma trajetória
        // de 2+ passos (e evita o panic de `clamp(2, max)` com max < 2).
        return vec![target];
    }

    match scale {
        ParamScale::Toggle => vec![target],
        ParamScale::FaderRaw => plan_fader(current, target, cfg),
        ParamScale::TenthsDb => plan_linear_db(current, target, 10.0, cfg),
        ParamScale::IntegerDb => plan_linear_db(current, target, 1.0, cfg),
        ParamScale::Unitless {
            min_jump,
            step_unit,
        } => plan_unitless(current, target, min_jump, step_unit, cfg),
    }
}

fn plan_fader(current: f64, target: f64, cfg: &ControlTuningConfig) -> Vec<f64> {
    let current_db = raw_to_db(current);
    let target_db = raw_to_db(target);

    let (start_db, delta_db) = if current_db <= -137.9 {
        // Saída de -∞: só percorre faixa audível (evita queimar passos no mudo).
        if target_db <= SILENCE_FLOOR_DB {
            return vec![target];
        }
        let start = SILENCE_FLOOR_DB.min(target_db - cfg.midi_ramp_min_jump_db);
        (start, target_db - start)
    } else {
        (current_db, target_db - current_db)
    };

    if delta_db.abs() < cfg.midi_ramp_min_jump_db {
        return vec![target];
    }
    if delta_db < 0.0 && !cfg.midi_ramp_on_decrease {
        return vec![target];
    }

    let steps = step_count(delta_db, cfg.midi_ramp_step_db, cfg);
    build_steps(steps, target, |i| {
        db_to_raw(start_db + delta_db * i as f64 / steps as f64)
    })
}

fn plan_linear_db(
    current: f64,
    target: f64,
    units_per_db: f64,
    cfg: &ControlTuningConfig,
) -> Vec<f64> {
    let current_db = current / units_per_db;
    let target_db = target / units_per_db;
    let delta_db = target_db - current_db;

    if delta_db.abs() < cfg.midi_ramp_min_jump_db {
        return vec![target];
    }
    // Subir threshold/ganho é a direção de risco acústico; descer corta na hora.
    if delta_db < 0.0 && !cfg.midi_ramp_on_decrease {
        return vec![target];
    }

    let steps = step_count(delta_db, cfg.midi_ramp_step_db, cfg);
    build_steps(steps, target, |i| {
        ((current_db + delta_db * i as f64 / steps as f64) * units_per_db).round()
    })
}

fn plan_unitless(
    current: f64,
    target: f64,
    min_jump: f64,
    step_unit: f64,
    cfg: &ControlTuningConfig,
) -> Vec<f64> {
    let diff = target - current;
    if diff.abs() < min_jump {
        return vec![target];
    }

    let steps = step_count(diff, step_unit, cfg);
    build_steps(steps, target, |i| {
        (current + diff * i as f64 / steps as f64).round()
    })
}

/// Quantidade de passos para percorrer `delta` com `unit` por passo.
///
/// Sempre `>= 2` (quem chamou já garantiu `max_steps >= 2`) e no máximo
/// `midi_ramp_max_steps`.
fn step_count(delta: f64, unit: f64, cfg: &ControlTuningConfig) -> usize {
    ((delta.abs() / unit).round() as usize).clamp(2, cfg.midi_ramp_max_steps)
}

/// Monta a trajetória: interpola os passos intermediários, garante monotonia
/// e termina exatamente no alvo.
fn build_steps(steps: usize, target: f64, mut value_at: impl FnMut(usize) -> f64) -> Vec<f64> {
    let mut out = Vec::with_capacity(steps);
    for i in 1..=steps {
        let raw = if i == steps { target } else { value_at(i) };
        push_monotonic(&mut out, raw);
    }
    ensure_target(&mut out, target);
    out
}

fn push_monotonic(out: &mut Vec<f64>, value: f64) {
    if let Some(&last) = out.last() {
        if (value - last).abs() < 0.5 {
            return;
        }
    }
    out.push(value);
}

fn ensure_target(out: &mut Vec<f64>, target: f64) {
    if let Some(last) = out.last_mut() {
        if (*last - target).abs() < 0.5 {
            *last = target;
            return;
        }
    }
    out.push(target);
}

/// Estado de uma rampa ativa em uma chave.
struct ActiveRamp {
    token: u64,
    /// Valores já enviados nesta rampa. Um eco da mesa casa com qualquer um
    /// deles (o eco pode chegar atrasado em relação ao último passo).
    sent: Vec<f64>,
    /// Leituras seguidas divergentes do eco (toque físico provável).
    divergent: u32,
}

/// Gerencia tokens de cancelamento e o reconhecimento de ecos da rampa.
///
/// Tudo vive num único mutex: o token e o histórico de ecos são atualizados
/// juntos, sem corrida entre locks.
pub struct RampManager {
    config: Arc<RwLock<ControlTuningConfig>>,
    next_token: AtomicU64,
    active: Mutex<HashMap<RampKey, ActiveRamp>>,
}

impl RampManager {
    pub fn new(config: Arc<RwLock<ControlTuningConfig>>) -> Self {
        Self {
            config,
            next_token: AtomicU64::new(1),
            active: Mutex::new(HashMap::new()),
        }
    }

    pub async fn tuning(&self) -> ControlTuningConfig {
        self.config.read().await.clone()
    }

    /// Planeja a rampa e registra o novo token (cancelando o anterior da chave).
    pub async fn plan(
        &self,
        key: &RampKey,
        current: f64,
        target: f64,
        scale: ParamScale,
        smooth_hint: bool,
    ) -> (u64, Vec<f64>) {
        let cfg = self.tuning().await;
        let token = self.next_token.fetch_add(1, Ordering::SeqCst);
        let steps = plan_ramp_steps(scale, current, target, smooth_hint, &cfg);
        if steps.len() > 1 {
            info!(
                "🪜 [RAMP] {:?} {} -> {} em {} passos {:?}",
                key, current, target, steps.len(), steps
            );
        }

        let mut active = self.active.lock().await;
        if steps.len() > 1 {
            active.insert(
                key.clone(),
                ActiveRamp {
                    token,
                    sent: vec![steps[0]],
                    divergent: 0,
                },
            );
        } else {
            active.remove(key);
        }
        (token, steps)
    }

    pub async fn is_active(&self, key: &RampKey, token: u64) -> bool {
        self.active.lock().await.get(key).map(|r| r.token) == Some(token)
    }

    /// Registra um passo enviado para reconhecer o eco da própria rampa.
    pub async fn note_step(&self, key: &RampKey, value: f64) {
        if let Some(ramp) = self.active.lock().await.get_mut(key) {
            ramp.sent.push(value);
        }
    }

    /// Chamado pelo `midi_receiver` para cada parâmetro contínuo vindo da mesa.
    ///
    /// Retorna `true` quando a rampa foi **cancelada** (toque físico humano).
    /// Um valor que casa com qualquer passo já enviado é tratado como eco e
    /// zera as divergências. Só cancela após `CANCEL_CONFIRMATIONS` leituras
    /// divergentes seguidas, para não matar a rampa por ruído do fader.
    pub async fn on_physical_midi_in(&self, key: &RampKey, value: f64) -> bool {
        let mut active = self.active.lock().await;
        let Some(ramp) = active.get_mut(key) else {
            return false;
        };

        if ramp.sent.iter().any(|v| (v - value).abs() <= ECHO_TOLERANCE) {
            ramp.divergent = 0;
            return false;
        }

        ramp.divergent += 1;
        if ramp.divergent < CANCEL_CONFIRMATIONS {
            return false;
        }

        active.remove(key);
        info!(
            "🛑 [RAMP] Cancelada por toque físico na mesa: {:?} (novo valor {})",
            key, value
        );
        true
    }

    /// Encerra a rampa se o token ainda for o dono da chave.
    pub async fn finish(&self, key: &RampKey, token: u64) {
        let mut active = self.active.lock().await;
        if active.get(key).map(|r| r.token) == Some(token) {
            active.remove(key);
            info!("✅ [RAMP] concluída: {:?}", key);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cfg() -> ControlTuningConfig {
        ControlTuningConfig {
            midi_ramp_enabled: true,
            ..ControlTuningConfig::default()
        }
    }

    #[test]
    fn test_toggles_never_ramp() {
        let cfg = cfg();
        for msg_type in [
            "kInputChannelOn/kChannelOn",
            "kSetupSoloChOn/kSoloChOn",
            "kInputEQ/kEQOn",
            "kInputComp/kCompOn",
            "kInputGate/kGateOn",
            "kInputPhase/kPhase",
            "kInputEQ/kEQHPFOn",
            crate::midi::delay::CMD_ON,
            crate::midi::delay::CMD_TIME,
            crate::midi::delay::CMD_AUX_ON,
            crate::midi::delay::CMD_AUX_TIME,
            crate::midi::delay::CMD_BUS_ON,
            crate::midi::delay::CMD_BUS_TIME,
            crate::midi::delay::CMD_STEREO_ON,
            crate::midi::delay::CMD_STEREO_TIME,
        ] {
            let scale = classify_control_scale(msg_type);
            assert_eq!(scale, ParamScale::Toggle, "{} deveria ser toggle", msg_type);
            let steps = plan_ramp_steps(scale, 0.0, 1.0, true, &cfg);
            assert_eq!(steps, vec![1.0], "{} nunca deve rampear", msg_type);
        }

        // FX bypass (param 52) e FX type id (49) também são discretos.
        for param in [49, 52] {
            let scale = classify_fx_scale(param);
            assert_eq!(scale, ParamScale::Toggle);
            assert_eq!(plan_ramp_steps(scale, 0.0, 1.0, true, &cfg), vec![1.0]);
        }

        // Mix e Feedback Gain de Input Delay são contínuos (Unitless).
        for msg_type in [crate::midi::delay::CMD_MIX, crate::midi::delay::CMD_FB_GAIN] {
            assert!(!is_discrete(msg_type));
            assert_eq!(
                classify_control_scale(msg_type),
                ParamScale::Unitless {
                    min_jump: 10.0,
                    step_unit: 10.0,
                }
            );
        }
    }

    #[test]
    fn test_small_jump_below_threshold_is_single_packet() {
        let cfg = cfg();

        // Fader: +1.0 dB e +1.5 dB.
        for target in [db_to_raw(-4.0), db_to_raw(-3.5)] {
            let steps = plan_ramp_steps(ParamScale::FaderRaw, 723.0, target, true, &cfg);
            assert_eq!(steps.len(), 1, "salto < 2 dB deve ir em 1 pacote");
            assert_eq!(steps[0], target);
        }

        // Comp gain +15 (1.5 dB), EQ G +10 (1.0 dB), Att +15 (1.5 dB).
        assert_eq!(
            plan_ramp_steps(ParamScale::TenthsDb, 0.0, 15.0, true, &cfg),
            vec![15.0]
        );
        assert_eq!(
            plan_ramp_steps(ParamScale::TenthsDb, -20.0, -10.0, true, &cfg),
            vec![-10.0]
        );
        assert_eq!(
            plan_ramp_steps(ParamScale::IntegerDb, -20.0, -19.0, true, &cfg).len(),
            1
        );
    }

    #[test]
    fn test_fader_5db_and_12db_ramps() {
        let cfg = cfg();

        // -5 dB (723) → 0 dB (823): ~5 passos de 1 dB.
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 723.0, 823.0, true, &cfg);
        assert_eq!(steps.len(), 5, "salto de +5 dB deve gerar 5 pacotes");
        assert_eq!(*steps.last().unwrap(), 823.0);
        let first_db = raw_to_db(steps[0]);
        assert!(
            (first_db - -4.0).abs() < 0.2,
            "primeiro passo deveria estar perto de -4 dB, veio {}",
            first_db
        );
        for pair in steps.windows(2) {
            assert!(pair[1] > pair[0], "passos devem ser estritamente crescentes");
        }

        // Salto grande (15 dB) trava no teto de 5 passos e termina exato.
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 523.0, 823.0, true, &cfg);
        assert_eq!(steps.len(), cfg.midi_ramp_max_steps);
        assert_eq!(*steps.last().unwrap(), 823.0);

        // Saída de -∞ (raw 0 → 823) não desperdiça passos abaixo de -55 dB.
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 0.0, 823.0, true, &cfg);
        assert_eq!(*steps.last().unwrap(), 823.0);
        assert!(steps.len() >= 2);
        for step in &steps {
            assert!(
                raw_to_db(*step) >= -55.0 - 0.5,
                "passo desperdiçado na faixa muda: raw={} ({:.1} dB)",
                step,
                raw_to_db(*step)
            );
        }
    }

    #[test]
    fn test_comp_gain_and_eq_gain_and_threshold_ramps() {
        let cfg = cfg();

        // Comp gain 0 → 60 (0 → +6 dB): 5 passos exatos de 12.
        let steps = plan_ramp_steps(ParamScale::TenthsDb, 0.0, 60.0, true, &cfg);
        assert_eq!(steps, vec![12.0, 24.0, 36.0, 48.0, 60.0]);

        // EQ Low G -20 → +30 (-2 → +3 dB): 5 passos.
        let steps = plan_ramp_steps(ParamScale::TenthsDb, -20.0, 30.0, true, &cfg);
        assert_eq!(steps.len(), 5);
        assert_eq!(*steps.last().unwrap(), 30.0);

        // Threshold subindo (+20 dB) rampeia.
        let steps = plan_ramp_steps(ParamScale::TenthsDb, -300.0, -100.0, true, &cfg);
        assert_eq!(steps.len(), 5);
        assert_eq!(*steps.last().unwrap(), -100.0);

        // Threshold descendo: 1 pacote quando on_decrease = false.
        let steps = plan_ramp_steps(ParamScale::TenthsDb, -100.0, -300.0, true, &cfg);
        assert_eq!(steps, vec![-300.0]);
    }

    #[test]
    fn test_decrease_is_immediate_by_default_and_ramped_when_enabled() {
        let mut cfg = cfg();
        assert!(!cfg.midi_ramp_on_decrease);

        // Fader -10 dB deve ir em 1 pacote.
        let target = db_to_raw(-15.0);
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 823.0, target, true, &cfg);
        assert_eq!(steps, vec![target]);

        cfg.midi_ramp_on_decrease = true;
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 823.0, target, true, &cfg);
        assert!(steps.len() > 1, "com on_decrease=true deve rampear");
        assert_eq!(*steps.last().unwrap(), target);
    }

    #[test]
    fn test_ramp_only_on_smooth_when_always_is_false() {
        let mut cfg = cfg();
        cfg.midi_ramp_always = false;

        let target = db_to_raw(2.0);
        let steps = plan_ramp_steps(ParamScale::FaderRaw, 823.0, target, false, &cfg);
        assert_eq!(steps, vec![target]);

        let steps = plan_ramp_steps(ParamScale::FaderRaw, 823.0, target, true, &cfg);
        assert!(steps.len() > 1);
    }

    #[tokio::test]
    async fn test_cancellation_on_new_command_and_physical_midi() {
        let shared = Arc::new(RwLock::new(cfg()));
        let manager = RampManager::new(shared);

        let key = RampKey::control("kInputFader/kFader", 0);
        let (token_a, steps) = manager
            .plan(&key, 723.0, 823.0, ParamScale::FaderRaw, true)
            .await;
        assert!(steps.len() > 1);
        assert!(manager.is_active(&key, token_a).await);

        // Novo comando na mesma chave invalida o token anterior.
        let (token_b, _) = manager
            .plan(&key, 723.0, 803.0, ParamScale::FaderRaw, true)
            .await;
        assert_ne!(token_a, token_b);
        assert!(!manager.is_active(&key, token_a).await);
        assert!(manager.is_active(&key, token_b).await);

        // Eco esperado não cancela.
        let step = steps[1];
        manager.note_step(&key, step).await;
        assert!(!manager.on_physical_midi_in(&key, step).await);
        assert!(manager.is_active(&key, token_b).await);

        // Uma única leitura divergente NÃO cancela (protege contra ruído).
        manager.note_step(&key, 803.0).await;
        assert!(!manager.on_physical_midi_in(&key, 300.0).await);
        assert!(manager.is_active(&key, token_b).await);

        // A segunda leitura divergente seguida confirma o toque físico.
        assert!(manager.on_physical_midi_in(&key, 300.0).await);
        assert!(!manager.is_active(&key, token_b).await);

        // Um eco entre as divergências zera o contador.
        let (token_c, _) = manager
            .plan(&key, 723.0, 823.0, ParamScale::FaderRaw, true)
            .await;
        manager.note_step(&key, 803.0).await;
        assert!(!manager.on_physical_midi_in(&key, 300.0).await);
        assert!(!manager.on_physical_midi_in(&key, 803.0).await);
        assert!(!manager.on_physical_midi_in(&key, 300.0).await);
        assert!(manager.is_active(&key, token_c).await);

        // Chave sem rampa ativa nunca "cancela".
        let idle = RampKey::control("kInputComp/kCompGain", 1);
        assert!(!manager.on_physical_midi_in(&idle, 42.0).await);
    }

    #[test]
    fn test_max_steps_below_two_never_panics_and_is_single_packet() {
        let mut cfg = cfg();
        cfg.midi_ramp_max_steps = 1;
        let target = db_to_raw(0.0);
        // Não deve panicar (clamp(2, 1)) e deve virar 1 pacote.
        let steps = plan_ramp_steps(ParamScale::FaderRaw, db_to_raw(-20.0), target, true, &cfg);
        assert_eq!(steps, vec![target]);
        let steps = plan_ramp_steps(ParamScale::TenthsDb, -300.0, -100.0, true, &cfg);
        assert_eq!(steps, vec![-100.0]);
    }

    #[test]
    fn test_fader_curve_roundtrip() {
        for raw in [0.0, 1.0, 100.0, 723.0, 823.0, 1023.0] {
            let db = raw_to_db(raw);
            if raw == 0.0 {
                assert_eq!(db, -138.0);
            } else {
                let back = db_to_raw(db);
                assert!(
                    (back - raw).abs() <= 1.0,
                    "roundtrip raw {} → {} dB → {}",
                    raw,
                    db,
                    back
                );
            }
        }
    }

    #[tokio::test]
    async fn test_disabled_ramp_always_returns_single_target() {
        let cfg = ControlTuningConfig::default();
        assert!(!cfg.midi_ramp_enabled);
        assert!(cfg.midi_ramp_always);

        // Mesmo com midi_ramp_always=true e smooth_hint=true, rampa desligada
        // nunca gera passos intermediários em nenhuma escala contínua.
        assert_eq!(
            plan_ramp_steps(ParamScale::FaderRaw, 0.0, 823.0, true, &cfg),
            vec![823.0]
        );
        assert_eq!(
            plan_ramp_steps(ParamScale::TenthsDb, -300.0, 60.0, true, &cfg),
            vec![60.0]
        );
        assert_eq!(
            plan_ramp_steps(ParamScale::IntegerDb, -70.0, 0.0, true, &cfg),
            vec![0.0]
        );
        assert_eq!(
            plan_ramp_steps(
                ParamScale::Unitless {
                    min_jump: 10.0,
                    step_unit: 10.0
                },
                -63.0,
                63.0,
                true,
                &cfg
            ),
            vec![63.0]
        );

        let shared = Arc::new(RwLock::new(cfg));
        let manager = RampManager::new(shared);
        let key = RampKey::control("kInputFader/kFader", 0);
        let (token, steps) = manager
            .plan(&key, 0.0, 823.0, ParamScale::FaderRaw, true)
            .await;
        assert_eq!(steps, vec![823.0]);
        assert!(!manager.is_active(&key, token).await);
    }

    #[test]
    fn test_input_delay_mix_and_fb_gain_ramp_across_zero() {
        use crate::midi::delay::{CMD_FB_GAIN, CMD_MIX};

        let cfg = cfg();
        let mix_scale = classify_control_scale(CMD_MIX);
        let fb_scale = classify_control_scale(CMD_FB_GAIN);

        let up_mix = plan_ramp_steps(mix_scale, -100.0, 100.0, true, &cfg);
        assert_eq!(up_mix.len(), cfg.midi_ramp_max_steps);
        assert_eq!(*up_mix.last().unwrap(), 100.0);
        for pair in up_mix.windows(2) {
            assert!(pair[1] > pair[0], "mix subindo deve ser estritamente crescente");
        }

        let down_mix = plan_ramp_steps(mix_scale, 100.0, -100.0, true, &cfg);
        assert_eq!(down_mix.len(), cfg.midi_ramp_max_steps);
        assert_eq!(*down_mix.last().unwrap(), -100.0);
        for pair in down_mix.windows(2) {
            assert!(pair[1] < pair[0], "mix descendo deve ser estritamente decrescente");
        }

        let down_fb = plan_ramp_steps(fb_scale, 0.0, -99.0, true, &cfg);
        assert_eq!(down_fb.len(), cfg.midi_ramp_max_steps);
        assert_eq!(*down_fb.last().unwrap(), -99.0);
        for pair in down_fb.windows(2) {
            assert!(pair[1] < pair[0], "fbGain descendo deve ser estritamente decrescente");
        }

        let up_fb = plan_ramp_steps(fb_scale, -50.0, 50.0, true, &cfg);
        assert_eq!(up_fb.len(), cfg.midi_ramp_max_steps);
        assert_eq!(*up_fb.last().unwrap(), 50.0);
        for pair in up_fb.windows(2) {
            assert!(pair[1] > pair[0], "fbGain subindo deve ser estritamente crescente");
        }
    }
}
