use crate::config::AppConfig;
use crate::midi::{self, MidiEngine, MidiScheduler, SyncCounter};
use crate::network::SyncManager;
use crate::state::GlobalState;
use socketioxide::SocketIo;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU8, AtomicU64, Ordering};
use tokio::sync::{RwLock, mpsc};
use tracing::{error, info, warn};

pub struct ConnectionManager {
    config: AppConfig,
    io: SocketIo,
    scheduler: Arc<MidiScheduler>,
    state: Arc<RwLock<GlobalState>>,
    sync_counter: Arc<SyncCounter>,
    sync_manager: Arc<SyncManager>,
    engine: Option<Arc<tokio::sync::Mutex<MidiEngine>>>,
    remote_client: Option<Arc<midi::RemoteClient>>,
    midi_in_tx: mpsc::Sender<Vec<u8>>,
    is_connected: Arc<AtomicBool>,
    is_fully_synced: Arc<AtomicBool>,
    last_activity: Arc<std::sync::Mutex<u64>>,
    detected_input_meter_section: Arc<AtomicU8>,
    last_input_meter_ms: Arc<AtomicU64>,
    busca_handle: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    meter_handle: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    demo_handle: Arc<std::sync::Mutex<Option<tokio::task::JoinHandle<()>>>>,
    pub active_views: Arc<std::sync::Mutex<std::collections::HashMap<String, String>>>,
    shutdown_tx: mpsc::Sender<()>,
}

impl ConnectionManager {
    pub fn new(
        config: AppConfig,
        io: SocketIo,
        scheduler: Arc<MidiScheduler>,
        state: Arc<RwLock<GlobalState>>,
        sync_counter: Arc<SyncCounter>,
        sync_manager: Arc<SyncManager>,
        engine: Option<Arc<tokio::sync::Mutex<MidiEngine>>>,
        remote_client: Option<Arc<midi::RemoteClient>>,
        midi_in_tx: mpsc::Sender<Vec<u8>>,
        shutdown_tx: mpsc::Sender<()>,
    ) -> Arc<Self> {
        Arc::new(Self {
            config,
            io,
            scheduler,
            state,
            sync_counter,
            sync_manager,
            engine,
            remote_client,
            midi_in_tx,
            is_connected: Arc::new(AtomicBool::new(false)),
            is_fully_synced: Arc::new(AtomicBool::new(false)),
            last_activity: Arc::new(std::sync::Mutex::new(0)),
            detected_input_meter_section: Arc::new(AtomicU8::new(0)),
            last_input_meter_ms: Arc::new(AtomicU64::new(0)),
            busca_handle: Arc::new(std::sync::Mutex::new(None)),
            meter_handle: Arc::new(std::sync::Mutex::new(None)),
            demo_handle: Arc::new(std::sync::Mutex::new(None)),
            active_views: Arc::new(std::sync::Mutex::new(std::collections::HashMap::new())),
            shutdown_tx,
        })
    }

    pub fn is_connected(&self) -> bool {
        if self.config.remote_midi {
            if let Some(ref client) = self.remote_client {
                client.is_connected()
            } else {
                false
            }
        } else {
            self.is_connected.load(Ordering::SeqCst)
        }
    }

    pub fn is_fully_synced(&self) -> bool {
        self.sync_manager.is_ready() || self.is_fully_synced.load(Ordering::SeqCst)
    }

    pub fn is_syncing(&self) -> bool {
        self.is_connected() && self.sync_manager.is_syncing()
    }

    pub fn emit_connection_state(&self) {
        let connected = self.is_connected();
        let io = self.io.clone();
        let demo = self.config.demo_mode;
        tokio::spawn(async move {
            let _ = io
                .emit(
                    "connectionState",
                    &serde_json::json!({ "connected": connected, "demo_mode": demo }),
                )
                .await;
        });
    }

    pub async fn try_boot_connect(self: &Arc<Self>, in_idx: usize, out_idx: usize) {
        if self.config.remote_midi {
            info!("🌐 Remoto MIDI ativo. Inicializando monitor de conexão de rede.");
            self.iniciar_busca_automatica();
            return;
        }

        let (inputs, outputs) = MidiEngine::get_available_ports();

        let validate = |name: &str| -> bool {
            let lower = name.to_lowercase();
            if self.config.loopmidi_monitor {
                lower.contains("monitor")
            } else {
                lower.contains("yamaha") && lower.contains("-1")
            }
        };

        let in_name = inputs
            .iter()
            .find(|(i, _)| *i == in_idx)
            .map(|(_, n)| n.clone())
            .unwrap_or_default();
        let out_name = outputs
            .iter()
            .find(|(i, _)| *i == out_idx)
            .map(|(_, n)| n.clone())
            .unwrap_or_default();

        if !validate(&in_name) || !validate(&out_name) {
            warn!("🚫 Conexao bloqueada no boot: porta nao atende criterios");
            return;
        }

        info!(
            "🎯 {} encontrada no boot: IN[{}]=\"{}\"  OUT[{}]=\"{}\"",
            if self.config.loopmidi_monitor {
                "loopMIDI"
            } else {
                "Yamaha 01V96"
            },
            in_idx,
            in_name,
            out_idx,
            out_name
        );

        self.executar_conexao(in_idx, out_idx).await;
    }

    pub fn iniciar_busca_automatica(self: &Arc<Self>) {
        if self.config.remote_midi {
            self.iniciar_monitor_conexao_remota();
            return;
        }

        if self.is_connected() {
            return;
        }

        let this = self.clone();
        let handle = tokio::spawn(async move {
            let mut interval = tokio::time::interval(std::time::Duration::from_secs(1));
            loop {
                interval.tick().await;
                if this.is_connected() {
                    break;
                }

                let (inputs, outputs) = MidiEngine::get_available_ports();

                let find_port = |ports: &[(usize, String)]| -> Option<(usize, String)> {
                    for (idx, name) in ports {
                        let lower = name.to_lowercase();
                        let m = if this.config.loopmidi_monitor {
                            lower.contains("monitor")
                        } else {
                            lower.contains("yamaha") && lower.contains("-1")
                        };
                        if m {
                            return Some((*idx, name.clone()));
                        }
                    }
                    None
                };

                if let (Some((in_idx, in_name)), Some((out_idx, out_name))) =
                    (find_port(&inputs), find_port(&outputs))
                {
                    info!(
                        "🎯 {} encontrada: IN[{}]=\"{}\"  OUT[{}]=\"{}\"",
                        if this.config.loopmidi_monitor {
                            "loopMIDI"
                        } else {
                            "Yamaha 01V96"
                        },
                        in_idx,
                        in_name,
                        out_idx,
                        out_name
                    );
                    this.executar_conexao(in_idx, out_idx).await;
                }
            }
        });

        if let Ok(mut guard) = self.busca_handle.lock() {
            if let Some(old) = guard.take() {
                old.abort();
            }
            *guard = Some(handle);
        }
    }

    pub fn iniciar_monitor_conexao_remota(self: &Arc<Self>) {
        let this = self.clone();
        let handle = tokio::spawn(async move {
            let mut last_state = false;
            let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
            loop {
                interval.tick().await;
                let current_state = this.is_connected();
                if current_state != last_state {
                    last_state = current_state;
                    if current_state {
                        info!("🌐 [Conexão Remota] Status alterado para CONECTADO.");
                        this.is_connected.store(true, Ordering::SeqCst);
                        this.emit_connection_state();

                        info!("🧹 [Conexão Remota] Solicitando flush do buffer de RX antes do cooldown...");
                        let _ = this.midi_in_tx.try_send(vec![0xFF, 0xFE, 0xFD]);

                        info!("⏳ [Conexão Remota] Cooldown de 5s antes de sincronizar...");
                        tokio::time::sleep(std::time::Duration::from_secs(5)).await;

                        if !this.is_connected() {
                            last_state = false;
                            this.is_connected.store(false, Ordering::SeqCst);
                            this.emit_connection_state();
                            continue;
                        }

                        this.is_fully_synced.store(false, Ordering::SeqCst);
                        info!("🔄 [Conexão Remota] Iniciando sincronia completa...");
                        this.sync_manager.reset();
                        this.sync_manager.fire(true, "normal", this.state.clone());
                        this.iniciar_meter_loop();
                    } else {
                        info!("🌐 [Conexão Remota] Status alterado para DESCONECTADO.");
                        this.handle_disconnection(false).await;
                    }
                }
            }
        });

        if let Ok(mut guard) = self.busca_handle.lock() {
            if let Some(old) = guard.take() {
                old.abort();
            }
            *guard = Some(handle);
        }
    }

    pub fn parar_busca(&self) {
        if let Ok(mut guard) = self.busca_handle.lock()
            && let Some(h) = guard.take()
        {
            h.abort();
        }
    }

    pub fn iniciar_meter_loop(self: &Arc<Self>) {
        {
            if let Ok(mut last) = self.last_activity.lock() {
                *last = Self::now_ms();
            }
        }
        self.reset_input_meter_detection();

        let this = self.clone();
        let interval_ms = self.config.meter_poll_interval_ms.max(33);
        let fallback_timeout_ms = input_meter_fallback_timeout_ms(interval_ms);

        let handle = tokio::spawn(async move {
            // Watchdog desacoplado do timer dos meters para manter detecção ágil (~500ms)
            // mesmo com renovação espaçada (ex.: 6000ms no padrão Studio Manager).
            let mut watchdog_interval =
                tokio::time::interval(std::time::Duration::from_millis(500));
            watchdog_interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            let mut was_ready = false;
            let mut next_meter_at = tokio::time::Instant::now();

            loop {
                let meters_allowed =
                    this.sync_manager.is_ready() && !this.sync_manager.is_syncing();
                if !meters_allowed {
                    was_ready = false;
                } else if !was_ready {
                    was_ready = true;
                    this.last_input_meter_ms
                        .store(Self::now_ms(), Ordering::SeqCst);
                    next_meter_at = tokio::time::Instant::now();
                }

                tokio::select! {
                    _ = watchdog_interval.tick() => {
                        if !this.is_connected() {
                            break;
                        }

                        if !this.config.remote_midi {
                            let expired = {
                                let timeout = if this.sync_manager.is_busy() {
                                    this.config.watchdog_sync_ms
                                } else {
                                    this.config.watchdog_normal_ms
                                };
                                let last = this.last_activity.lock().unwrap();
                                Self::now_ms() - *last > timeout
                            };
                            if expired {
                                warn!("⚠️ Watchdog: Timeout de conexao. Mesa parou de responder.");
                                warn!("🔄 Watchdog: Solicitando reinicio completo do servidor...");
                                let _ = this.shutdown_tx.try_send(());
                                break;
                            }
                        }
                    }
                    _ = tokio::time::sleep_until(next_meter_at), if meters_allowed => {
                        if !this.is_connected() {
                            break;
                        }

                        let mut detected = this.detected_input_meter_section.load(Ordering::SeqCst);
                        if detected != 0 {
                            let last_ms = this.last_input_meter_ms.load(Ordering::SeqCst);
                            let now = Self::now_ms();
                            if should_fallback_input_meter(detected, last_ms, now, fallback_timeout_ms) {
                                warn!(
                                    "⚠️ [METERS] Sem resposta de input meter (section={}) há >{}ms — voltando ao modo descoberta",
                                    detected, fallback_timeout_ms
                                );
                                this.detected_input_meter_section.store(0, Ordering::SeqCst);
                                detected = 0;
                            }
                        }

                        let batch = build_meter_batch(detected);
                        if this.scheduler.enqueue_q2_batch(batch).await {
                            next_meter_at = tokio::time::Instant::now()
                                + std::time::Duration::from_millis(interval_ms);
                        } else {
                            next_meter_at = tokio::time::Instant::now()
                                + std::time::Duration::from_millis(100);
                        }
                    }
                }
            }
        });

        if let Ok(mut guard) = self.meter_handle.lock() {
            if let Some(old) = guard.take() {
                old.abort();
            }
            *guard = Some(handle);
        }
    }

    pub async fn executar_conexao(self: &Arc<Self>, in_idx: usize, out_idx: usize) {
        let (inputs, outputs) = MidiEngine::get_available_ports();

        let validate = |name: &str| -> bool {
            let lower = name.to_lowercase();
            if self.config.loopmidi_monitor {
                lower.contains("monitor")
            } else {
                lower.contains("yamaha") && lower.contains("-1")
            }
        };

        let in_name = inputs
            .iter()
            .find(|(i, _)| *i == in_idx)
            .map(|(_, n)| n.clone())
            .unwrap_or_default();
        let out_name = outputs
            .iter()
            .find(|(i, _)| *i == out_idx)
            .map(|(_, n)| n.clone())
            .unwrap_or_default();

        if !validate(&in_name) || !validate(&out_name) {
            warn!("🚫 Conexao bloqueada: porta nao atende criterios");
            return;
        }

        if self.is_connected() {
            return;
        }

        if let Some(ref engine) = self.engine {
            let mut engine_guard = engine.lock().await;
            let tx = self.midi_in_tx.clone();
            match engine_guard.connect_ports(in_idx, out_idx, tx) {
                Ok(name) => info!("✅ Conexao MIDI estabelecida: {}", name),
                Err(e) => {
                    error!("Erro ao conectar MIDI: {}", e);
                    self.handle_disconnection(false).await;
                    return;
                }
            }
        }

        self.is_connected.store(true, Ordering::SeqCst);
        self.emit_connection_state();

        info!("🧹 Solicitando flush do buffer de RX antes do cooldown...");
        let _ = self.midi_in_tx.try_send(vec![0xFF, 0xFE, 0xFD]);

        info!("⏳ Cooldown de 5s antes da sincronia...");
        tokio::time::sleep(std::time::Duration::from_secs(5)).await;

        if !self.is_connected() {
            return;
        }

        // Aguarda o MIDI reader processar o backlog acumulado durante o cooldown
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;

        self.is_fully_synced.store(false, Ordering::SeqCst);
        info!("🔄 Iniciando sincronia completa...");
        self.sync_manager.reset();
        self.sync_manager.fire(true, "normal", self.state.clone());

        self.iniciar_meter_loop();
    }

    pub async fn handle_disconnection(self: &Arc<Self>, retry: bool) {
        if !self.is_connected.swap(false, Ordering::SeqCst) && retry {
            return;
        }

        let stop = midi::master_meter::MasterMeter::build_stop_request();
        self.scheduler.enqueue(stop, 0).await;
        self.scheduler.clear(None).await;

        self.parar_busca();
        if let Ok(mut guard) = self.meter_handle.lock()
            && let Some(h) = guard.take()
        {
            h.abort();
        }

        self.sync_counter.reset();
        self.reset_input_meter_detection();
        self.emit_connection_state();

        if self.config.remote_midi {
            info!("🌐 [Conexão Remota] Reiniciando monitor de conexão...");
            self.iniciar_monitor_conexao_remota();
        } else if retry {
            info!("❌ Conexao perdida. Tentando reconectar...");
            self.iniciar_busca_automatica();
        }
    }

    pub fn reset_activity(&self) {
        if let Ok(mut last) = self.last_activity.lock() {
            *last = Self::now_ms();
        }
    }

    pub fn trigger_sync(&self, force_names: bool, sync_type: &str) {
        self.is_fully_synced.store(false, Ordering::SeqCst);
        self.sync_manager
            .fire(force_names, sync_type, self.state.clone());
    }

    pub fn trigger_manual_resync(&self) {
        self.reset_activity();
        self.is_fully_synced.store(false, Ordering::SeqCst);
        self.sync_manager.fire_manual_resync(self.state.clone());
    }

    pub fn sync_names(&self) {
        self.is_fully_synced.store(false, Ordering::SeqCst);
        self.sync_manager.sync_names_only();
    }

    pub fn fire_params_only(&self, force_names: bool, sync_type: &str) {
        self.is_fully_synced.store(false, Ordering::SeqCst);
        self.sync_manager
            .fire_params_only(force_names, sync_type, self.state.clone());
    }

    pub fn enable_demo(self: &Arc<Self>) {
        self.is_connected.store(true, Ordering::SeqCst);
        self.is_fully_synced.store(true, Ordering::SeqCst);
        self.emit_connection_state();

        let handle = crate::midi::meter_dummy::start_meter_simulation(self.io.clone());

        if let Ok(mut guard) = self.demo_handle.lock() {
            if let Some(old) = guard.take() {
                old.abort();
            }
            *guard = Some(handle);
        }
    }

    pub fn disable_demo(self: &Arc<Self>) {
        self.is_connected.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.demo_handle.lock()
            && let Some(h) = guard.take()
        {
            h.abort();
        }
        self.emit_connection_state();
    }

    pub fn observe_meter_packet(&self, packet: &[u8]) {
        if let Some(sec) = detect_input_meter_section(packet) {
            self.last_input_meter_ms
                .store(Self::now_ms(), Ordering::SeqCst);
            if self
                .detected_input_meter_section
                .compare_exchange(0, sec, Ordering::SeqCst, Ordering::SeqCst)
                .is_ok()
            {
                info!(
                    "🎯 [METERS] Input meter section detectada: {} (modo assinatura leve ativo)",
                    sec
                );
            }
        }
    }

    pub fn reset_input_meter_detection(&self) {
        self.detected_input_meter_section
            .store(0, Ordering::SeqCst);
        self.last_input_meter_ms.store(0, Ordering::SeqCst);
    }

    fn now_ms() -> u64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64
    }
}

const MIN_INPUT_METER_FALLBACK_TIMEOUT_MS: u64 = 2000;

/// Calcula o timeout de fallback proporcional ao intervalo de renovação dos meters,
/// exigindo mais de 2 ciclos consecutivos sem resposta antes de voltar à descoberta.
fn input_meter_fallback_timeout_ms(interval_ms: u64) -> u64 {
    interval_ms
        .saturating_mul(2)
        .saturating_add(MIN_INPUT_METER_FALLBACK_TIMEOUT_MS)
        .max(MIN_INPUT_METER_FALLBACK_TIMEOUT_MS)
}

/// Extrai o byte `section` apenas se o pacote for inequivocamente um meter de Inputs 1-32
/// da família Yamaha 01V96 (section 13, 26 ou 127; group 33; element 0; param 0; channel 0; len > 20).
fn detect_input_meter_section(packet: &[u8]) -> Option<u8> {
    if packet.len() > 20
        && matches!(packet[4], 13 | 26 | 127)
        && packet[5] == 33
        && packet[6] == 0
        && packet[7] == 0
        && packet[8] == 0
    {
        Some(packet[4])
    } else {
        None
    }
}

/// Retorna `true` se o modo otimizado ficou sem resposta de Input meter por mais que o timeout
/// configurado, exigindo retorno automático ao modo descoberta.
fn should_fallback_input_meter(
    detected_section: u8,
    last_input_meter_ms: u64,
    now_ms: u64,
    timeout_ms: u64,
) -> bool {
    detected_section != 0
        && last_input_meter_ms > 0
        && now_ms.saturating_sub(last_input_meter_ms) > timeout_ms
}

/// Monta o lote determinístico de pedidos de meter para renovação periódica.
/// - Modo otimizado (`detected_section` ∈ {13, 26, 127}): 6 pacotes completos dos bancos reais
///   (Master + Inputs 1-32 + Bus 1-8 + Aux 1-8 + ST IN 1-4 + FX Returns 1-4), evitando que
///   a alternância deixe algum banco expirar o streaming nativo da 01V96 em intervalos de ~6s.
/// - Modo descoberta (`0` ou qualquer valor fora da whitelist): 8 pacotes completos (com `13` primeiro).
fn build_meter_batch(detected_section: u8) -> Vec<Vec<u8>> {
    match detected_section {
        13 | 26 | 127 => vec![
            midi::master_meter::MasterMeter::build_request(),
            vec![
                240,
                67,
                48,
                62,
                detected_section,
                33,
                0,
                0,
                0,
                0,
                32,
                247,
            ], // Inputs 1-32 (section validada)
            vec![240, 67, 48, 62, 13, 33, 1, 0, 0, 0, 16, 247], // Bus 1-8
            vec![240, 67, 48, 62, 13, 33, 2, 0, 0, 0, 16, 247], // Aux 1-8
            vec![240, 67, 48, 62, 13, 33, 0, 0, 32, 0, 16, 247], // ST IN 1-4 L/R
            vec![240, 67, 48, 62, 13, 33, 0, 5, 32, 0, 16, 247], // FX Returns 1-4 L/R
        ],
        _ => vec![
            midi::master_meter::MasterMeter::build_request(),
            vec![240, 67, 48, 62, 13, 33, 0, 0, 0, 0, 32, 247], // Inputs 1-32 (01V96 nativo primeiro)
            vec![240, 67, 48, 62, 26, 33, 0, 0, 0, 0, 32, 247], // Inputs 1-32 (variante 26)
            vec![240, 67, 48, 62, 127, 33, 0, 0, 0, 0, 32, 247], // Inputs 1-32 (universal 127)
            vec![240, 67, 48, 62, 13, 33, 0, 0, 32, 0, 16, 247], // ST IN 1-4 L/R
            vec![240, 67, 48, 62, 13, 33, 0, 5, 32, 0, 16, 247], // FX Returns 1-4 L/R
            vec![240, 67, 48, 62, 13, 33, 1, 0, 0, 0, 16, 247], // Bus 1-8
            vec![240, 67, 48, 62, 13, 33, 2, 0, 0, 0, 16, 247], // Aux 1-8
        ],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_discovery_mode_sends_all_8_packets_with_section_13_first() {
        let batch = build_meter_batch(0);
        assert_eq!(batch.len(), 8);
        assert_eq!(batch[0], midi::master_meter::MasterMeter::build_request());
        assert_eq!(batch[1][4], 13);
        assert_eq!(batch[2][4], 26);
        assert_eq!(batch[3][4], 127);
    }

    #[test]
    fn test_invalid_section_falls_back_to_discovery_mode() {
        for invalid in [1u8, 12, 99, 255] {
            let batch = build_meter_batch(invalid);
            assert_eq!(
                batch.len(),
                8,
                "invalid section {} must fallback to 8 packets",
                invalid
            );
        }
    }

    #[test]
    fn test_optimized_mode_includes_all_6_meter_banks() {
        for sec in [13u8, 26, 127] {
            let batch = build_meter_batch(sec);
            assert_eq!(batch.len(), 6);

            assert_eq!(batch[0], midi::master_meter::MasterMeter::build_request());
            assert_eq!(batch[1], vec![240, 67, 48, 62, sec, 33, 0, 0, 0, 0, 32, 247]);
            assert_eq!(batch[2][6], 1); // Bus 1-8
            assert_eq!(batch[3][6], 2); // Aux 1-8
            assert_eq!(batch[4][8], 32); // ST IN (param=0, ch=32)
            assert_eq!(batch[4][7], 0);
            assert_eq!(batch[5][8], 32); // FX Returns (param=5, ch=32)
            assert_eq!(batch[5][7], 5);
        }
    }

    #[test]
    fn test_detect_input_meter_section_strict_whitelist() {
        // Pacote válido de Inputs 1-32 (len > 20)
        for sec in [13u8, 26, 127] {
            let mut pkt = vec![0xF0, 0x43, 0x10, 0x3E, sec, 33, 0, 0, 0];
            pkt.extend(std::iter::repeat_n(0u8, 20));
            pkt.push(0xF7);
            assert_eq!(detect_input_meter_section(&pkt), Some(sec));
        }

        // Rejeita Master (element=4), Bus (element=1), Aux (element=2), ST IN (ch=32), FX Return (param=5)
        let mut bus_pkt = vec![0xF0, 0x43, 0x10, 0x3E, 13, 33, 1, 0, 0];
        bus_pkt.extend(std::iter::repeat_n(0u8, 20));
        assert_eq!(detect_input_meter_section(&bus_pkt), None);

        let mut st_in_pkt = vec![0xF0, 0x43, 0x10, 0x3E, 13, 33, 0, 0, 32];
        st_in_pkt.extend(std::iter::repeat_n(0u8, 20));
        assert_eq!(detect_input_meter_section(&st_in_pkt), None);

        // Rejeita section fora da whitelist
        let mut unknown_sec = vec![0xF0, 0x43, 0x10, 0x3E, 42, 33, 0, 0, 0];
        unknown_sec.extend(std::iter::repeat_n(0u8, 20));
        assert_eq!(detect_input_meter_section(&unknown_sec), None);

        // Rejeita pacote curto (ex: GR meter de 12 bytes)
        let short_pkt = vec![0xF0, 0x43, 0x10, 0x3E, 13, 33, 0, 0, 0, 0, 0, 0xF7];
        assert_eq!(detect_input_meter_section(&short_pkt), None);
    }

    #[test]
    fn test_auto_healing_fallback_timeout_scales_with_interval() {
        assert_eq!(input_meter_fallback_timeout_ms(33), 2066);
        assert_eq!(input_meter_fallback_timeout_ms(6000), 14000);

        assert!(!should_fallback_input_meter(0, 1000, 20000, 14000));
        assert!(!should_fallback_input_meter(13, 0, 20000, 14000));
        assert!(!should_fallback_input_meter(13, 1000, 15000, 14000)); // exatamente 14000ms não dispara
        assert!(should_fallback_input_meter(13, 1000, 15001, 14000)); // > 14000ms dispara fallback
    }
}
