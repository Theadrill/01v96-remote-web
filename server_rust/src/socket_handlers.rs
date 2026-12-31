use socketioxide::SocketIo;
use socketioxide::extract::{Data, SocketRef};
use std::sync::Arc;
use tokio::sync::RwLock;
use tracing::info;

use crate::control_config::ControlTuningConfig;
use crate::custom_scenes::{ChannelId, CustomSceneManager};
use crate::midi::MidiScheduler;
use crate::midi::ramp::{ParamScale, RampKey, RampManager, classify_control_scale, classify_fx_scale};
use crate::network::{ConnectionManager, SyncManager};
use crate::state::GlobalState;

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct ControlData {
    #[serde(rename = "type")]
    pub msg_type: String,
    pub channel: usize,
    pub value: f64,
    /// Opcional: força rampa mesmo com `midi_ramp_always = false`. Default `None`.
    #[serde(default)]
    pub smooth: Option<bool>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct PanData {
    pub channel: serde_json::Value,
    pub value: f64,
    /// Opcional: força rampa mesmo com `midi_ramp_always = false`.
    #[serde(default)]
    pub smooth: Option<bool>,
}

#[derive(serde::Serialize, serde::Deserialize, Debug)]
pub struct SetupServerData {
    pub name: String,
    pub password: String,
}

fn require_setup(socket: &SocketRef) -> bool {
    if crate::env_config::is_setup_complete() {
        return true;
    }
    let status = crate::env_config::detect_env_status();
    tracing::warn!(
        "🚫 [AUTH] Comando bloqueado: setup incompleto (status={})",
        status.as_str()
    );
    let _ = socket.emit(
        "setupRequired",
        &serde_json::json!({
            "error": "Configuração inicial do servidor não foi concluída",
            "env_status": status.as_str()
        }),
    );
    false
}

fn is_valid_lock_channel(channel_id: &str) -> bool {
    let ch = channel_id.trim().to_uppercase();
    if ch == "MASTER" {
        return true;
    }
    if let Some(num_str) = ch.strip_prefix("CH") {
        if let Ok(num) = num_str.parse::<u32>() {
            return (1..=32).contains(&num);
        }
    }
    if let Some(num_str) = ch.strip_prefix("MIX") {
        if let Ok(num) = num_str.parse::<u32>() {
            return (1..=8).contains(&num);
        }
    }
    if let Some(num_str) = ch.strip_prefix("BUS") {
        if let Ok(num) = num_str.parse::<u32>() {
            return (1..=8).contains(&num);
        }
    }
    false
}

pub fn register_handlers(
    io: SocketIo,
    scheduler: Arc<MidiScheduler>,
    global_state: Arc<RwLock<GlobalState>>,
    conn_mgr: Arc<ConnectionManager>,
    sync_manager: Arc<SyncManager>,
    custom_scene_manager: Arc<RwLock<CustomSceneManager>>,
    rta_manager: Arc<tokio::sync::Mutex<crate::rta_manager::RtaManager>>,
    control_tuning: Arc<RwLock<ControlTuningConfig>>,
    ramp_manager: Arc<RampManager>,
) {
    let sync_manager_socket = sync_manager.clone();
    let scheduler_socket = scheduler.clone();
    let global_state_socket = global_state.clone();
    let conn_mgr_handler = conn_mgr.clone();
    let csm_socket = custom_scene_manager.clone();
    let rta_socket_main = rta_manager.clone();
    let control_tuning_socket = control_tuning.clone();
    let ramp_socket = ramp_manager.clone();
    let io_for_ns = io.clone();

    io.ns("/", move |socket: SocketRef| async move {
        let io = io_for_ns.clone();
        info!("Cliente web conectado: {}", socket.id);

        let state_arc_connect = global_state_socket.clone();
        let socket_initial = socket.clone();
        let conn_mgr_connect = conn_mgr_handler.clone();
        let csm_connect = csm_socket.clone();
        let rta_handler = rta_socket_main.clone();
        let sync_manager_connect = sync_manager_socket.clone();
        let control_tuning_connect = control_tuning_socket.clone();
        tokio::spawn(async move {
            let config_arc = crate::config::AppConfig::load();
            let is_syncing = conn_mgr_connect.is_syncing();
            
            // Send the resolved names BEFORE the sync event so the frontend is prepared
            {
                let resolved = crate::name_resolver::resolve_all(&state_arc_connect, &csm_connect).await;
                let payload: Vec<serde_json::Value> = resolved
                    .iter()
                    .map(|r| {
                        serde_json::json!({
                            "ch":     r.ch,
                            "name":   r.name,
                            "short":  r.short,
                            "source": r.source,
                        })
                    })
                    .collect();
                socket_initial.emit("resolvedNamesUpdated", &serde_json::json!({ "channels": payload })).ok();
            }

            if !is_syncing {
                let (state_json, scenes_state) = {
                    let current_state = state_arc_connect.read().await;
                    let sj = serde_json::to_value(&*current_state).unwrap_or_default();
                    let ss = current_state.scene_manager.get_state();
                    (sj, ss)
                };
                socket_initial.emit("sync", &state_json).ok();
                let _ = socket_initial.emit("scenesUpdated", &scenes_state);

                // Emit FX types separately for the efeitos module
                {
                    let current_state = state_arc_connect.read().await;
                    let fx_json =
                        serde_json::to_value(&current_state.fx_types).unwrap_or_default();
                    socket_initial.emit("fxTypesUpdate", &fx_json).ok();
                }
                // Emit FX inputs for the efeitos module
                {
                    let current_state = state_arc_connect.read().await;
                    let fx_in_json =
                        serde_json::to_value(&current_state.fx_inputs).unwrap_or_default();
                    socket_initial.emit("fxInputsUpdate", &fx_in_json).ok();
                }
                // Emit locked channels state
                {
                    let current_state = state_arc_connect.read().await;
                    let locked = current_state.locked_channels.read().unwrap();
                    let locked_vec: Vec<String> = locked.iter().cloned().collect();
                    socket_initial.emit("lockedChannelsUpdate", &serde_json::json!({ "lockedChannels": locked_vec })).ok();
                }
            }

            let (inputs, outputs) = crate::midi::MidiEngine::get_available_ports();
            let inputs_json: Vec<serde_json::Value> = inputs
                .into_iter()
                .map(|(id, name)| serde_json::json!({ "id": id, "name": name }))
                .collect();
            let outputs_json: Vec<serde_json::Value> = outputs
                .into_iter()
                .map(|(id, name)| serde_json::json!({ "id": id, "name": name }))
                .collect();
            let ts_url = { state_arc_connect.read().await.tailscale_url.clone() };
            // Fase 1: snapshot do tuning de controle (hot-reload) + estado real do MIDI.
            // Chaves aditivas: clientes antigos simplesmente as ignoram.
            let control_config_snapshot = control_tuning_connect.read().await.clone();
            let midi_connected = conn_mgr_connect.is_connected();
            socket_initial
                .emit(
                    "portsList",
                    &serde_json::json!({
                        "available": {
                            "inputs": inputs_json,
                            "outputs": outputs_json
                        },
                        "savedConfig": config_arc,
                        "tecnicoPasswordPresent": crate::env_config::load_password().is_some(),
                        "serverName": crate::env_config::load_server_name(),
                        "envStatus": crate::env_config::detect_env_status().as_str(),
                        "tailscaleUrl": ts_url,
                        "midiConnected": midi_connected,
                        "controlConfig": control_config_snapshot
                    }),
                )
                .ok();

            {
                let current_state = state_arc_connect.read().await;
                socket_initial
                    .emit("scenesUpdated", &current_state.scene_manager.get_state())
                    .ok();
            }

            socket_initial
                .emit(
                    "syncStatus",
                    &serde_json::json!({ "active": conn_mgr_connect.is_syncing() }),
                )
                .ok();

            socket_initial
                .emit(
                    "fxSyncStatus",
                    &serde_json::json!({ "active": sync_manager_connect.is_syncing_fx() }),
                )
                .ok();

            socket_initial
                .emit(
                    "connectionState",
                    &serde_json::json!({
                    "connected": conn_mgr_connect.is_connected(),
                    "demo_mode": config_arc.demo_mode
                    }),
                )
                .ok();
        });

        let scheduler_control = scheduler_socket.clone();
        let state_arc_control = global_state_socket.clone();
        let ramp_control = ramp_socket.clone();
        let io_control = io.clone();
        socket.on(
            "control",
            move |socket: SocketRef, data: Data<ControlData>| async move {
                if !require_setup(&socket) {
                    return;
                }
                info!("Controle recebido: {:?}", *data);

                execute_control_command(
                    &state_arc_control,
                    &scheduler_control,
                    &io_control,
                    &ramp_control,
                    &data.msg_type,
                    data.channel,
                    data.value,
                    data.smooth.unwrap_or(false),
                )
                .await;
            },
        );

        // --- CONTROL BATCH (Fase 2; consumido pelo ControlOutbox da Fase 5) ---
        let scheduler_batch = scheduler_socket.clone();
        let state_batch = global_state_socket.clone();
        let ramp_batch = ramp_socket.clone();
        let io_batch = io.clone();
        socket.on(
            "controlBatch",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let batch_id = data
                    .get("batchId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let raw_items = data
                    .get("items")
                    .and_then(|v| v.as_array())
                    .cloned()
                    .unwrap_or_default();

                // Dedupe por chave: a última ocorrência vence.
                let items = dedupe_batch_items(raw_items);
                let accepted = items.len();

                // ACK sempre, inclusive sem setup ou lote vazio, para o
                // ControlOutbox (Fase 5) nunca ficar esperando resposta.
                if !require_setup(&socket) {
                    socket
                        .emit(
                            "controlBatchAck",
                            &serde_json::json!({
                                "batchId": batch_id,
                                "ok": false,
                                "accepted": 0,
                                "applied": 0
                            }),
                        )
                        .ok();
                    return;
                }

                let mut applied = 0usize;
                let mut summaries: Vec<String> = Vec::with_capacity(items.len());
                for item in &items {
                    let kind = item
                        .get("kind")
                        .and_then(|v| v.as_str())
                        .unwrap_or("control");
                    let value = item.get("value").and_then(|v| v.as_f64()).unwrap_or(0.0);
                    let smooth = item
                        .get("smooth")
                        .and_then(|v| v.as_bool())
                        .unwrap_or(false);

                    // Resumo legível para o log do servidor (paridade com o
                    // "Controle recebido" do handler legado, 1 linha por lote).
                    summaries.push(match kind {
                        "control" => format!(
                            "{}:{}={}{}",
                            item.get("type").and_then(|v| v.as_str()).unwrap_or("?"),
                            item.get("channel").map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                            value,
                            if smooth { " (smooth)" } else { "" }
                        ),
                        "setPan" => format!(
                            "kPan:{}={}{}",
                            item.get("channel").map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                            value,
                            if smooth { " (smooth)" } else { "" }
                        ),
                        "changeFxParam" => format!(
                            "fx{}.{}={}{}",
                            item.get("slot").map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                            item.get("param").map(|v| v.to_string()).unwrap_or_else(|| "?".into()),
                            value,
                            if smooth { " (smooth)" } else { "" }
                        ),
                        other => format!("{}?", other),
                    });

                    match kind {
                        "control" => {
                            let Some(msg_type) = item.get("type").and_then(|v| v.as_str()) else {
                                continue;
                            };
                            let channel = item
                                .get("channel")
                                .and_then(|v| v.as_u64())
                                .unwrap_or(0) as usize;
                            execute_control_command(
                                &state_batch,
                                &scheduler_batch,
                                &io_batch,
                                &ramp_batch,
                                msg_type,
                                channel,
                                value,
                                smooth,
                            )
                            .await;
                            applied += 1;
                        }
                        "setPan" => {
                            let ch = parse_pan_channel(item.get("channel"));
                            execute_pan_command(
                                &state_batch,
                                &scheduler_batch,
                                &io_batch,
                                &ramp_batch,
                                ch,
                                value,
                                smooth,
                            )
                            .await;
                            applied += 1;
                        }
                        "changeFxParam" => {
                            let Some(slot) =
                                item.get("slot").and_then(|v| v.as_u64()).map(|v| v as usize)
                            else {
                                continue;
                            };
                            let Some(param) =
                                item.get("param").and_then(|v| v.as_u64()).map(|v| v as usize)
                            else {
                                continue;
                            };
                            if slot < 4 {
                                execute_fx_param_command(
                                    &state_batch,
                                    &scheduler_batch,
                                    &io_batch,
                                    &ramp_batch,
                                    slot,
                                    param,
                                    value,
                                    smooth,
                                )
                                .await;
                                applied += 1;
                            }
                        }
                        _ => {}
                    }
                }

                if summaries.is_empty() {
                    tracing::info!("📦 [controlBatch] id={} lote vazio", batch_id);
                } else {
                    tracing::info!(
                        "📦 [controlBatch] id={} aplicado {}/{} :: {}",
                        batch_id,
                        applied,
                        accepted,
                        summaries.join(" | ")
                    );
                }

                // ACK explícito sempre, inclusive para lote vazio: `accepted`
                // são os itens recebidos após dedupe; `applied`, os despachados.
                socket
                    .emit(
                        "controlBatchAck",
                        &serde_json::json!({
                            "batchId": batch_id,
                            "ok": true,
                            "accepted": accepted,
                            "applied": applied
                        }),
                    )
                    .ok();
            },
        );

        let state_lock = global_state_socket.clone();
        socket.on(
            "toggle_channel_lock",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let raw_channel = data.get("channel")
                    .or_else(|| data.get("channelId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .trim()
                    .to_uppercase();

                if raw_channel.is_empty() || !is_valid_lock_channel(&raw_channel) {
                    tracing::warn!("⚠️ [LOCK] Tentativa de lock com ID de canal inválido: '{}'", raw_channel);
                    return;
                }

                let (updated_list, changed) = {
                    let state = state_lock.read().await;
                    let mut locked = state.locked_channels.write().unwrap();
                    let was_present = locked.contains(&raw_channel);
                    if was_present {
                        locked.remove(&raw_channel);
                        info!("🔓 [LOCK] Canal destravado: {}", raw_channel);
                    } else {
                        locked.insert(raw_channel.clone());
                        info!("🔒 [LOCK] Canal travado: {}", raw_channel);
                    }
                    let list: Vec<String> = locked.iter().cloned().collect();
                    (list, true)
                };

                if changed {
                    let payload = serde_json::json!({ "lockedChannels": updated_list });
                    socket.emit("lockedChannelsUpdate", &payload).ok();
                    socket.broadcast().emit("lockedChannelsUpdate", &payload).await.ok();
                }
            },
        );

        let scheduler_sysex = scheduler_socket.clone();
        socket.on(
            "sendSysex",
            move |socket: SocketRef, data: Data<Vec<u8>>| async move {
                if !require_setup(&socket) {
                    return;
                }
                info!("SysEx raw recebido: {:?}", *data);
                scheduler_sysex.enqueue((*data).clone(), 0).await;
            },
        );

        let conn_mgr_view = conn_mgr_handler.clone();
        socket.on(
            "set_active_view",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if let Some(view) = data.get("view").and_then(|v| v.as_str()) {
                    tracing::info!("🔄 View change: client {} is now in {}", socket.id, view);
                    let mut current_views = conn_mgr_view.active_views.lock().unwrap();
                    current_views.insert(socket.id.to_string(), view.to_string());
                } else {
                    tracing::warn!("⚠️ Invalid view data received from client {}", socket.id);
                }
            },
        );

        let conn_mgr_disconnect = conn_mgr_handler.clone();
        socket.on_disconnect(move |socket: SocketRef| async move {
            info!("Cliente desconectado: {}", socket.id);
            let mut current_views = conn_mgr_disconnect.active_views.lock().unwrap();
            current_views.remove(&socket.id.to_string());
        });

        let rta_manager_socket = rta_handler.clone();
        let io_rta = io.clone();
        socket.on(
            "rtaControl",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                let action = data.get("action").and_then(|v| v.as_str()).unwrap_or("");
                if action == "start_server_mic" {
                    tracing::info!("🎤 [RTA] Recebido comando para iniciar microfone do servidor");
                    let mut rta = rta_manager_socket.lock().await;
                    let device_name = data.get("deviceName").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let is_output = data.get("isOutput").and_then(|v| v.as_bool()).unwrap_or(false);
                    let fft_size = data.get("fftSize").and_then(|v| v.as_u64()).unwrap_or(4096) as usize;
                    rta.start(io_rta.clone(), device_name, is_output, fft_size);
                } else if action == "stop_server_mic" {
                    tracing::info!("🎤 [RTA] Recebido comando para parar microfone do servidor");
                    let mut rta = rta_manager_socket.lock().await;
                    rta.stop();
                }
            },
        );

        let rta_heartbeat = rta_handler.clone();
        socket.on(
            "rtaHeartbeat",
            move |_socket: SocketRef| async move {
                let rta = rta_heartbeat.lock().await;
                rta.receive_heartbeat();
            },
        );

        // --- MONITORING DE ÁUDIO (rtaAudio) ---
        let rta_audio_control = rta_handler.clone();
        let io_audio = io.clone();
        socket.on(
            "rtaAudioControl",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let action = data.get("action").and_then(|v| v.as_str()).unwrap_or("");
                match action {
                    "start" => {
                        tracing::info!("[MONITORING] start");
                        let rta = rta_audio_control.lock().await;
                        let device_name = data.get("deviceName").and_then(|v| v.as_str()).map(|s| s.to_string());
                        let fmt = crate::monitoring::MonitoringFormat::from_str(data.get("format").and_then(|v| v.as_str()).unwrap_or("pcm"));
                        let buf_size = data.get("bufferSize").and_then(|v| v.as_u64()).unwrap_or(960) as usize;

                        if rta.current_device().is_some() && rta.current_device() == device_name {
                            rta.monitoring.attach(fmt, buf_size, io_audio.clone());
                        } else {
                            rta.monitoring.start_standalone(device_name, fmt, buf_size, io_audio.clone());
                        }
                        let _ = socket.emit("rtaAudioStatus", &serde_json::json!({"status": "started", "format": fmt.as_str(), "bufferSize": buf_size}));
                    }
                    "stop" => {
                        tracing::info!("[MONITORING] stop");
                        let rta = rta_audio_control.lock().await;
                        rta.monitoring.stop();
                        let _ = socket.emit("rtaAudioStatus", &serde_json::json!({"status": "stopped"}));
                    }
                    "reconfigure" => {
                        tracing::info!("[MONITORING] reconfigure");
                        let rta = rta_audio_control.lock().await;
                        let fmt = crate::monitoring::MonitoringFormat::from_str(data.get("format").and_then(|v| v.as_str()).unwrap_or("pcm"));
                        let buf_size = data.get("bufferSize").and_then(|v| v.as_u64()).unwrap_or(960) as usize;
                        rta.monitoring.reconfigure(fmt, buf_size);
                        let _ = socket.emit("rtaAudioStatus", &serde_json::json!({"status": "reconfigured", "format": fmt.as_str(), "bufferSize": buf_size}));
                    }
                    "getStatus" => {
                        let rta = rta_audio_control.lock().await;
                        let active = rta.monitoring.is_active();
                        let _ = socket.emit("rtaAudioStatus", &serde_json::json!({"status": if active { "active" } else { "inactive" }}));
                    }
                    _ => {
                        tracing::warn!("[MONITORING] Unknown action: {}", action);
                    }
                }
            },
        );

        let rta_audio_hb = rta_handler.clone();
        socket.on(
            "rtaAudioHeartbeat",
            move |_socket: SocketRef| async move {
                let rta = rta_audio_hb.lock().await;
                rta.monitoring.receive_heartbeat();
            },
        );

        socket.on(
            "requestRtaDevices",
            move |socket: SocketRef| async move {
                let host = cpal::default_host();
                use cpal::traits::{HostTrait, DeviceTrait};
                
                let mut inputs = Vec::new();
                if let Ok(devices) = host.input_devices() {
                    for d in devices {
                        if let Ok(name) = d.name() {
                            inputs.push(name);
                        }
                    }
                }
                
                let mut outputs = Vec::new();
                if let Ok(devices) = host.output_devices() {
                    for d in devices {
                        if let Ok(name) = d.name() {
                            outputs.push(name);
                        }
                    }
                }
                
                let _ = socket.emit("rtaDevicesList", &serde_json::json!({
                    "inputs": inputs,
                    "outputs": outputs
                }));
            }
        );

        let scheduler_pan = scheduler_socket.clone();
        let state_pan = global_state_socket.clone();
        let ramp_pan = ramp_socket.clone();
        let io_pan = io.clone();
        socket.on(
            "setPan",
            move |socket: SocketRef, data: Data<PanData>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let ch_num: usize = match &data.channel {
                    serde_json::Value::Number(n) => n.as_u64().unwrap_or(0) as usize,
                    serde_json::Value::String(s) => {
                        if s == "master" {
                            52
                        } else {
                            s.parse::<usize>().unwrap_or(0)
                        }
                    }
                    _ => 0,
                };
                info!("Pan recebido: CH={} (raw={:?}) Val={}", ch_num, data.channel, data.value);

                execute_pan_command(
                    &state_pan,
                    &scheduler_pan,
                    &io_pan,
                    &ramp_pan,
                    ch_num,
                    data.value,
                    data.smooth.unwrap_or(false),
                )
                .await;
            },
        );

        // --- PAREAMENTO DE CANAIS (stereo link) ---
        let scheduler_pair = scheduler_socket.clone();
        let state_pair = global_state_socket.clone();
        let io_pair = io.clone();
        let sync_mgr_pair = sync_manager_socket.clone();
        socket.on(
            "pairChannel",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let action = data.get("action").and_then(|v| v.as_str()).unwrap_or("");
                let ch_a = data.get("chA").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let ch_b = data.get("chB").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let source_ch = data.get("sourceCh").and_then(|v| v.as_u64()).unwrap_or(0) as u8;

                let (paired_value, should_broadcast) = match action {
                    "pair" => {
                        let (aux, state) = crate::midi::pair::build_pair(ch_a, ch_b, source_ch);
                        scheduler_pair.enqueue(aux, 0).await;
                        scheduler_pair.enqueue(state, 0).await;
                        let mut s = state_pair.write().await;
                        let p = crate::midi::protocol::ParsedMidi::ControlChange {
                            msg_type: "kInputPair/kPair".to_string(),
                            channel: ch_a as usize,
                            value: 1.0,
                        };
                        s.apply_midi(&p);
                        (1.0f64, true)
                    }
                    "unpair" => {
                        let state = crate::midi::pair::build_unpair(ch_a, ch_b);
                        scheduler_pair.enqueue(state, 0).await;
                        let mut s = state_pair.write().await;
                        let p = crate::midi::protocol::ParsedMidi::ControlChange {
                            msg_type: "kInputPair/kPair".to_string(),
                            channel: ch_a as usize,
                            value: 0.0,
                        };
                        s.apply_midi(&p);
                        (0.0f64, true)
                    }
                    "reset" => {
                        let (aux, state) = crate::midi::pair::build_reset(ch_a, ch_b);
                        scheduler_pair.enqueue(aux, 0).await;
                        scheduler_pair.enqueue(state, 0).await;
                        let mut s = state_pair.write().await;
                        let p = crate::midi::protocol::ParsedMidi::ControlChange {
                            msg_type: "kInputPair/kPair".to_string(),
                            channel: ch_a as usize,
                            value: 1.0,
                        };
                        s.apply_midi(&p);
                        (1.0f64, true)
                    }
                    _ => (0.0f64, false),
                };

                // Broadcast kInputPair/kPair para todos os clientes (ch_a e ch_b)
                if should_broadcast {
                    let update_a = serde_json::json!({
                        "type": "kInputPair/kPair",
                        "channel": ch_a,
                        "value": paired_value
                    });
                    let update_b = serde_json::json!({
                        "type": "kInputPair/kPair",
                        "channel": ch_b,
                        "value": paired_value
                    });
                    socket.emit("update", &update_a).ok();
                    socket.broadcast().emit("update", &update_a).await.ok();
                    socket.emit("update", &update_b).ok();
                    socket.broadcast().emit("update", &update_b).await.ok();

                    // Também emite pelo io global para clientes que possam não estar no mesmo namespace
                    let _ = io_pair.emit("update", &update_a).await;
                    let _ = io_pair.emit("update", &update_b).await;

                    if !sync_mgr_pair.is_syncing() {
                        let delay_reqs =
                            crate::midi::delay::build_pair_requests("kInputPair/kPair", ch_a);
                        if !delay_reqs.is_empty() {
                            scheduler_pair.enqueue_batch(delay_reqs, 1).await;
                        }
                    }
                }
            },
        );

        let state_dyn = global_state_socket.clone();
        let scheduler_dyn = scheduler_socket.clone();
        let sync_mgr_dyn = sync_manager_socket.clone();
        socket.on(
            "requestDynamics",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let ch_val = data.get("channel");
                if should_emit_dynamics_state(&data.0) {
                    let is_master = ch_val.and_then(|v| v.as_str()) == Some("master")
                        || ch_val.and_then(|v| v.as_u64()) == Some(52);
                    if !is_master
                        && let Some(ch) = ch_val.and_then(|v| v.as_u64())
                    {
                        let ch = ch as usize;
                        let state = state_dyn.read().await;
                        let ch_state = if ch <= 31 {
                            state.channels.get(&ch)
                        } else if (60..=67).contains(&ch) {
                            state.channels.get(&(32 + (ch - 60)))
                        } else {
                            None
                        };
                        if let Some(cs) = ch_state {
                            let _ = socket.emit(
                                "dynamicsState",
                                &serde_json::json!({
                                    "channel": ch,
                                    "gate": cs.gate,
                                    "comp": cs.comp
                                }),
                            );
                        }
                    }
                }

                if sync_mgr_dyn.is_syncing() {
                    return;
                }

                let reqs = build_gr_meter_requests(ch_val);
                if !reqs.is_empty() {
                    scheduler_dyn.enqueue_batch(reqs, 1).await;
                }
            },
        );

        let state_delay = global_state_socket.clone();
        let scheduler_delay = scheduler_socket.clone();
        let sync_mgr_delay = sync_manager_socket.clone();
        socket.on(
            "requestDelay",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let Some(target) = resolve_delay_target(data.get("channel")) else {
                    return;
                };

                {
                    let state = state_delay.read().await;
                    let payload = match target {
                        DelayTarget::Input(ch) => state.channels.get(&ch).map(|cs| {
                            serde_json::json!({ "channel": ch, "delay": cs.delay })
                        }),
                        DelayTarget::Aux(idx) => state.mixes.get(&idx).map(|m| {
                            serde_json::json!({ "channel": 36 + idx, "delay": m.delay })
                        }),
                        DelayTarget::Bus(idx) => state.buses.get(&idx).map(|b| {
                            serde_json::json!({ "channel": 44 + idx, "delay": b.delay })
                        }),
                        DelayTarget::Master => Some(serde_json::json!({
                            "channel": 52,
                            "delay": state.master.delay
                        })),
                    };
                    if let Some(p) = payload {
                        let _ = socket.emit("delayState", &p);
                    }
                }

                let refresh = data
                    .get("refresh")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);
                if refresh && !sync_mgr_delay.is_syncing() {
                    let reqs = match target {
                        DelayTarget::Input(ch) => {
                            crate::midi::delay::build_channel_requests(ch as u8)
                        }
                        DelayTarget::Aux(idx) => {
                            crate::midi::delay::build_aux_requests(idx as u8)
                        }
                        DelayTarget::Bus(idx) => {
                            crate::midi::delay::build_bus_requests(idx as u8)
                        }
                        DelayTarget::Master => crate::midi::delay::build_master_requests(),
                    };
                    if !reqs.is_empty() {
                        scheduler_delay.enqueue_batch(reqs, 1).await;
                    }
                }
            },
        );

        let scheduler_eq = scheduler_socket.clone();
        socket.on(
            "requestEqAtt",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                let ch_val = data.get("channel");
                let is_master = ch_val.and_then(|v| v.as_str()) == Some("master")
                    || ch_val.and_then(|v| v.as_u64()) == Some(52);
                let ch_num = ch_val.and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let att_type = if is_master {
                    "kStereoAttenuator/kAtt"
                } else if (36..=43).contains(&ch_num) {
                    "kAUXAttenuator/kAtt"
                } else if (44..=51).contains(&ch_num) {
                    "kBusAttenuator/kAtt"
                } else {
                    "kInputAttenuator/kAtt"
                };
                if let Some(sysex) =
                    crate::midi::protocol::build_request(att_type, ch_num)
                {
                    scheduler_eq.enqueue(sysex, 0).await;
                }
            },
        );

        let scheduler_scene = scheduler_socket.clone();
        let state_scene = global_state_socket.clone();
        let conn_mgr_scene = conn_mgr_handler.clone();
        let io_scene = io.clone();
        let csm_scene = csm_socket.clone();
        socket.on(
            "recallScene",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(index) = data.get("index").and_then(|v| v.as_u64()) {
                    tracing::info!("SCENE Comando recebido: RECALL Cena {}", index);
                    scheduler_scene.clear(Some(2)).await;
                    let sysex = vec![
                        0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x10, 0x00, 0x00, index as u8, 0x02, 0x00,
                        0xF7,
                    ];
                    scheduler_scene.enqueue(sysex, 0).await;

                    {
                        let mut state = state_scene.write().await;
                        state.scene_manager.set_active_scene(index as u8);
                        state.fx_params.clear();
                    }

                    tokio::time::sleep(std::time::Duration::from_millis(2000)).await;

                    let (scene_state, current_scene_json) = {
                        let state = state_scene.read().await;
                        let cs_json = state.scene_manager.current_scene.as_ref().map(|cs| serde_json::json!(cs));
                        (state.scene_manager.get_state(), cs_json)
                    };
                    let _ = io_scene.emit("scenesUpdated", &scene_state).await;
                    if let Some(ref cs_json) = current_scene_json {
                        let _ = io_scene.emit("currentScene", cs_json).await;
                    }

                    // --- Custom Scene: enqueue name application ---
                    {
                        let mut csm = csm_scene.write().await;
                        let token = csm.prepare_op();
                        let csm_clone = csm_scene.clone();
                        let io_clone = io_scene.clone();
                        let state_clone = state_scene.clone();
                        let _mesa_nome = csm.mesa_nome().to_string();
                        let _data_dir = csm.data_dir().to_path_buf();
                        drop(csm);

                        tokio::spawn(async move {
                            tokio::select! {
                                _ = tokio::time::sleep(std::time::Duration::from_secs(1)) => {}
                                _ = token.cancelled() => {
                                    tracing::info!("aplicação de nomes cancelada (nova cena)");
                                    return;
                                }
                            }

                            let scene_opt = {
                                let state = state_clone.read().await;
                                let scene_number = state.scene_manager.active_scene_index;
                                let scene_name = state
                                    .scene_manager
                                    .current_scene
                                    .as_ref()
                                    .map(|s| s.name.clone())
                                    .unwrap_or_default();
                                drop(state);

                                let mut csm = csm_clone.write().await;
                                csm.find_scene_for_physical(scene_number, &scene_name)
                            };

                            let scene = match scene_opt {
                                Some(s) => {
                                    tracing::info!("[CUSTOM] recallScene: custom scene '{}' (id={}) encontrada com {} canais", s.scene_name, s.scene_id, s.channels.len());
                                    s
                                }
                                None => {
                                    tracing::info!("[CUSTOM] recallScene: nenhuma custom scene para esta cena física");
                                    let _ = io_clone
                                        .emit(
                                            "customSceneLoaded",
                                            &serde_json::json!({ "active": false }),
                                        )
                                        .await;
                                    return;
                                }
                            };

                            let channels_arr: Vec<serde_json::Value> = scene
                                .channels
                                .iter()
                                .map(|(ch_id, entry)| {
                                    serde_json::json!({
                                        "ch": ch_id.to_global_channel(),
                                        "name": entry.name,
                                        "short": entry.short
                                    })
                                })
                                .collect();

                            let _ = io_clone
                                .emit(
                                    "customSceneLoaded",
                                    &serde_json::json!({
                                        "active": true,
                                        "scene_name": scene.scene_name,
                                        "scene_id": scene.scene_id,
                                        "channels": channels_arr
                                    })
                                )
                                .await;
                            
                            // Os nomes serão enviados para a mesa pelo sync_manager automaticamente
                            // após o sync da cena física terminar, evitando colisão de mensagens e travamentos.            .await;
                        });
                    }

                    tokio::time::sleep(std::time::Duration::from_millis(1200)).await;

                    conn_mgr_scene.fire_params_only(false, "is_scene");
                }
            },
        );

        // --- SAVE CUSTOM NAME ---
        let csm_save = csm_socket.clone();
        let state_save_name = global_state_socket.clone();
        let io_save_name = io.clone();
        let sched_save_name = scheduler_socket.clone();
        socket.on(
            "saveCustomName",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let channel = data.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let name = data
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let normalized = crate::custom_scenes::normalize_name(&name);
                tracing::info!("[CUSTOM] saveCustomName: ch={}, raw='{}', normalized='{}'", channel, name, normalized);

                let (scene_number, scene_name, mesa_nome, _data_dir) = {
                    let state = state_save_name.read().await;
                    let sn = state.scene_manager.active_scene_index;
                    let sname = state
                        .scene_manager
                        .current_scene
                        .as_ref()
                        .map(|s| s.name.clone())
                        .unwrap_or_default();
                    drop(state);
                    let csm = csm_save.read().await;
                    (
                        sn,
                        sname.clone(),
                        csm.mesa_nome().to_string(),
                        csm.data_dir().to_path_buf(),
                    )
                };

                let base_name = if let Some(pos) = scene_name.find(" - ") {
                    scene_name[pos + 3..].to_string()
                } else {
                    scene_name.clone()
                };

                if base_name.is_empty() {
                    let _ = socket.emit(
                        "saveNameResult",
                        &serde_json::json!({ "success": false, "error": "cena física não identificada" }),
                    );
                    return;
                }

                let filename = format!("custom_names_scene-{}-{}.json", base_name, mesa_nome);

                let channel_id = match ChannelId::from_global_channel(channel) {
                    Some(id) => id,
                    None => {
                        let _ = socket.emit(
                            "saveNameResult",
                            &serde_json::json!({ "success": false, "error": "canal inválido" }),
                        );
                        return;
                    }
                };

                let csm_clone_save = csm_save.clone();
                let io_save_event = io_save_name.clone();
                let sched_save = sched_save_name.clone();
                let state_clone_save = state_save_name.clone();
                let short = crate::custom_scenes::to_short_name(&normalized);
                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);

                // Se a cena ainda não existe em cache/disco, coleta snapshot dos canais físicos
                // ANTES de adquirir csm.write() para nunca aninhar locks (state + csm).
                let initial_channels = {
                    let needs_create = {
                        let mut csm_r = csm_clone_save.write().await;
                        csm_r.get_scene(&filename).is_none()
                    };
                    if needs_create {
                        let state_guard = state_clone_save.read().await;
                        Some(collect_current_channels_as_entries(&state_guard))
                    } else {
                        None
                    }
                };

                // Atualiza CSM de forma síncrona (awaited) ANTES do broadcast:
                // 1) Se o canal estava como GLOBAL, remove o global para o custom da cena prevalecer.
                // 2) Salva o nome customizado (preservando vazio "" quando proposital) e persiste.
                let token = {
                    let mut mgr = csm_clone_save.write().await;
                    let token = mgr.prepare_op();
                    if mgr.remove_global_name(&channel_id) {
                        tracing::info!("[CUSTOM] saveCustomName: removido override GLOBAL do ch={}", channel);
                    }
                    if mgr.get_scene(&filename).is_none() {
                        if let Some(channels) = initial_channels {
                            mgr.create_scene(&filename, &base_name, scene_number, channels);
                        }
                    }
                    mgr.upsert_channel(&filename, channel_id, &normalized);
                    mgr.ensure_registry_entry(&scene_name, scene_number, &filename);
                    mgr.mark_dirty(&filename);
                    mgr.persist(sync_shared);
                    token
                };

                // Broadcast de nomes resolvidos SEMPRE após a atualização do CSM (sem race condition)
                crate::name_resolver::broadcast(&io_save_event, &state_clone_save, &csm_clone_save).await;

                // Envio MIDI para a mesa fica assíncrono (4 chars × 30ms) com cancelamento via token
                tokio::spawn(async move {
                    let current_name = {
                        let state_guard = state_clone_save.read().await;
                        get_channel_short_name(&state_guard, channel)
                    };

                    if current_name.as_deref() != Some(&short) {
                        let short_bytes: Vec<u8> = short.bytes().take(4).collect();
                        for (ci, &byte) in short_bytes.iter().enumerate() {
                            if token.is_cancelled() {
                                return;
                            }
                            for req in crate::midi::protocol::build_name_change(
                                channel, ci as u8, byte,
                            ) {
                                sched_save.enqueue(req, 0).await;
                            }
                            if ci < short_bytes.len() - 1 {
                                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                            }
                        }
                    }
                });

                let _ = socket.emit(
                    "saveNameResult",
                    &serde_json::json!({ "success": true }),
                );
            },
        );

        // --- REMOVE CUSTOM NAME ---
        let csm_remove = csm_socket.clone();
        let state_remove_name = global_state_socket.clone();
        let io_remove_name = io.clone();
        let scheduler_remove_name = scheduler_socket.clone();
        socket.on(
            "removeCustomName",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let channel = data.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let channel_id = match ChannelId::from_global_channel(channel) {
                    Some(id) => id,
                    None => return,
                };
                let remove_all = data.get("removeAll").and_then(|v| v.as_bool()).unwrap_or(false);

                let (mesa_nome, scene_number, scene_name) = {
                    let csm = csm_remove.read().await;
                    let mesa = csm.mesa_nome().to_string();
                    drop(csm);
                    let state = state_remove_name.read().await;
                    let sn = state.scene_manager.active_scene_index;
                    let sname = state
                        .scene_manager
                        .current_scene
                        .as_ref()
                        .map(|s| s.name.clone())
                        .unwrap_or_default();
                    (mesa, sn, sname)
                };

                let base_name = if let Some(pos) = scene_name.find(" - ") {
                    scene_name[pos + 3..].to_string()
                } else {
                    scene_name
                };

                let fallback_filename = if base_name.is_empty() {
                    None
                } else {
                    Some(format!("custom_names_scene-{}-{}.json", base_name, mesa_nome))
                };

                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                {
                    let mut csm = csm_remove.write().await;
                    let removed_global = if remove_all {
                        csm.remove_global_name(&channel_id)
                    } else {
                        false
                    };
                    let removed_custom = csm.remove_channel_for_physical(
                        scene_number,
                        fallback_filename.as_deref(),
                        &channel_id,
                    );
                    if removed_global || removed_custom {
                        csm.persist(sync_shared);
                    }
                }

                // Enviar para a mesa se o nome resolvido agora for diferente
                let resolved = crate::name_resolver::resolve_all(&state_remove_name, &csm_remove).await;
                if let Some(r) = resolved.iter().find(|res| res.ch == channel) {
                    let current_name = {
                        let state = state_remove_name.read().await;
                        get_channel_short_name(&state, channel)
                    };
                    if current_name.as_deref() != Some(&r.short) {
                        let sched_clone = scheduler_remove_name.clone();
                        let short_bytes: Vec<u8> = r.short.bytes().take(4).collect();
                        tokio::spawn(async move {
                            for (ci, &byte) in short_bytes.iter().enumerate() {
                                for req in crate::midi::protocol::build_name_change(channel, ci as u8, byte) {
                                    sched_clone.enqueue(req, 0).await;
                                }
                                if ci < short_bytes.len() - 1 {
                                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                                }
                            }
                        });
                    }
                }

                // Broadcast de nomes resolvidos (fonte de verdade única)
                crate::name_resolver::broadcast(&io_remove_name, &state_remove_name, &csm_remove).await;
            },
        );


        // --- GET GLOBAL NAMES ---
        let csm_global_get = csm_socket.clone();
        let state_global_get = global_state_socket.clone();
        let io_global_get = io.clone();
        socket.on(
            "getGlobalNames",
            move |_socket: SocketRef| async move {
                // Reenvia o mapa completo de nomes resolvidos
                crate::name_resolver::broadcast(&io_global_get, &state_global_get, &csm_global_get).await;
            },
        );

        // --- SAVE GLOBAL NAME ---
        let csm_global_save = csm_socket.clone();
        let state_global_save = global_state_socket.clone();
        let io_global_save = io.clone();
        let sched_global_save = scheduler_socket.clone();
        socket.on(
            "saveGlobalName",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let channel = data.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let name = data
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let normalized = crate::custom_scenes::normalize_name(&name);
                tracing::info!("[GLOBAL] saveGlobalName: ch={}, raw='{}', normalized='{}'", channel, name, normalized);

                let channel_id = match ChannelId::from_global_channel(channel) {
                    Some(id) => id,
                    None => {
                        let _ = socket.emit(
                            "saveNameResult",
                            &serde_json::json!({ "success": false, "error": "canal inválido" }),
                        );
                        return;
                    }
                };

                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);

                {
                    let mut csm = csm_global_save.write().await;
                    csm.upsert_global_name(channel_id, &normalized);
                    csm.persist(sync_shared);
                }

                // Resolve todos os nomes para obter a fonte de verdade atual (respeitando hierarquia)
                let resolved = crate::name_resolver::resolve_all(&state_global_save, &csm_global_save).await;
                
                // Encontrar o nome resolvido para este canal
                if let Some(r) = resolved.iter().find(|res| res.ch == channel) {
                    let current_name = {
                        let state = state_global_save.read().await;
                        get_channel_short_name(&state, channel)
                    };

                    // Só manda para a mesa se o NOME RESOLVIDO for diferente do NOME FÍSICO atual
                    if current_name.as_deref() != Some(&r.short) {
                        let sched_clone = sched_global_save.clone();
                        let short_bytes: Vec<u8> = r.short.bytes().take(4).collect();
                        for (ci, &byte) in short_bytes.iter().enumerate() {
                            for req in crate::midi::protocol::build_name_change(
                                channel, ci as u8, byte,
                            ) {
                                sched_clone.enqueue(req, 0).await;
                            }
                            if ci < short_bytes.len() - 1 {
                                tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                            }
                        }
                    }
                }

                // Broadcast de nomes resolvidos (fonte de verdade única)
                crate::name_resolver::broadcast(&io_global_save, &state_global_save, &csm_global_save).await;

                let _ = socket.emit(
                    "saveNameResult",
                    &serde_json::json!({ "success": true }),
                );
            },
        );

        // --- REMOVE GLOBAL NAME ---
        let csm_global_remove = csm_socket.clone();
        let state_global_remove = global_state_socket.clone();
        let io_global_remove = io.clone();
        let scheduler_global_remove = scheduler_socket.clone();
        socket.on(
            "removeGlobalName",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let channel = data.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let channel_id = match ChannelId::from_global_channel(channel) {
                    Some(id) => id,
                    None => return,
                };
                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);

                {
                    let mut csm = csm_global_remove.write().await;
                    csm.remove_global_name(&channel_id);
                    csm.persist(sync_shared);
                }

                // Enviar para a mesa se o nome resolvido agora for diferente
                let resolved = crate::name_resolver::resolve_all(&state_global_remove, &csm_global_remove).await;
                if let Some(r) = resolved.iter().find(|res| res.ch == channel) {
                    let current_name = {
                        let state = state_global_remove.read().await;
                        get_channel_short_name(&state, channel)
                    };
                    if current_name.as_deref() != Some(&r.short) {
                        let sched_clone = scheduler_global_remove.clone();
                        let short_bytes: Vec<u8> = r.short.bytes().take(4).collect();
                        tokio::spawn(async move {
                            for (ci, &byte) in short_bytes.iter().enumerate() {
                                for req in crate::midi::protocol::build_name_change(channel, ci as u8, byte) {
                                    sched_clone.enqueue(req, 0).await;
                                }
                                if ci < short_bytes.len() - 1 {
                                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                                }
                            }
                        });
                    }
                }

                // Broadcast de nomes resolvidos (fonte de verdade única)
                crate::name_resolver::broadcast(&io_global_remove, &state_global_remove, &csm_global_remove).await;
            },
        );

        // --- RENAME CUSTOM SCENE FILE ---
        let csm_rename_file = csm_socket.clone();
        socket.on(
            "renameCustomSceneFile",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let old_file = data
                    .get("old_file")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let new_name = data
                    .get("new_name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                if old_file.is_empty() || new_name.is_empty() {
                    return;
                }

                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);

                {
                    let mut csm = csm_rename_file.write().await;
                    match csm.rename_custom_scene(&old_file, &new_name, sync_shared) {
                        Ok(_) => {
                            tracing::info!("[CUSTOM] Successfully renamed scene file {} to {}", old_file, new_name);
                            // emit updated list
                            let list = csm.list_scenes();
                            let _ = socket.emit(
                                "customScenesList",
                                &serde_json::json!({ "scenes": list }),
                            );
                        }
                        Err(e) => {
                            tracing::error!("[CUSTOM] Failed to rename scene file: {}", e);
                            let _ = socket.emit(
                                "customSceneRenameError",
                                &serde_json::json!({ "error": e }),
                            );
                        }
                    }
                }
            },
        );

        // --- LIST CUSTOM SCENES ---
        let csm_list = csm_socket.clone();
        socket.on(
            "listCustomScenes",
            move |socket: SocketRef| async move {
                tracing::info!("[CUSTOM] listCustomScenes HANDLER EXECUTING");
                let (scenes, mesa_nome) = {
                    let csm = csm_list.read().await;
                    let list = csm.list_scenes();
                    let m_nome = csm.mesa_nome().to_string();
                    tracing::info!("[CUSTOM] listCustomScenes: {} scene(s) in registry", list.len());
                    for s in &list {
                        tracing::info!("[CUSTOM]   scene: physical_scene={:?}, physical_id={}, file={:?}", s.physical_scene, s.physical_id, s.file);
                    }
                    (list, m_nome)
                };
                let _ = socket.emit(
                    "customScenesList",
                    &serde_json::json!({ "scenes": scenes, "mesa_nome": mesa_nome }),
                );
            },
        );

        // --- ASSIGN CUSTOM SCENE ---
        let csm_assign = csm_socket.clone();
        let state_assign = global_state_socket.clone();
        let io_assign = io.clone();
        socket.on(
            "assignCustomScene",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let file = data
                    .get("file")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let physical_id = data.get("physical_id").and_then(|v| v.as_u64()).unwrap_or(0) as u8;
                let physical_scene = data
                    .get("physical_scene")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();

                if file.is_empty() {
                    return;
                }

                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);

                {
                    let mut csm = csm_assign.write().await;
                    csm.ensure_registry_entry(&physical_scene, physical_id, &file);
                    csm.persist(sync_shared);
                }

                // Broadcast de nomes resolvidos e customSceneLoaded para atualizar o frontend
                let io_broadcast = io_assign.clone();
                let state_bcast = state_assign.clone();
                let csm_bcast = csm_assign.clone();
                tokio::spawn(async move {
                    crate::name_resolver::broadcast(&io_broadcast, &state_bcast, &csm_bcast).await;

                    // Também emite customSceneLoaded se o ID atribuído for o ID da cena ativa atual
                    let active_id = {
                        let state = state_bcast.read().await;
                        state.scene_manager.active_scene_index
                    };
                    if physical_id == active_id {
                        let scene_opt = {
                            let mut csm = csm_bcast.write().await;
                            csm.find_scene_for_physical(physical_id, &physical_scene)
                        };
                        if let Some(scene) = scene_opt {
                            let channels_arr: Vec<serde_json::Value> = scene
                                .channels
                                .iter()
                                .map(|(ch_id, entry)| {
                                    serde_json::json!({
                                        "ch": ch_id.to_global_channel(),
                                        "name": entry.name,
                                        "short": entry.short
                                    })
                                })
                                .collect();

                            let _ = io_broadcast
                                .emit(
                                    "customSceneLoaded",
                                    &serde_json::json!({
                                        "active": true,
                                        "scene_name": scene.scene_name,
                                        "scene_id": scene.scene_id,
                                        "channels": channels_arr
                                    })
                                )
                                .await;
                        }
                    }
                });

                let _ = socket.emit(
                    "assignResult",
                    &serde_json::json!({ "success": true }),
                );
            },
        );

        // --- GET ACTIVE CUSTOM CHANNELS ---
        let csm_active = csm_socket.clone();
        let state_active = global_state_socket.clone();
        let io_active = io.clone();
        socket.on(
            "getActiveCustomChannels",
            move |_socket: SocketRef| async move {
                tracing::info!("[CUSTOM] getActiveCustomChannels → resolvedNamesUpdated");
                // Reenvia o mapa completo de nomes resolvidos
                crate::name_resolver::broadcast(&io_active, &state_active, &csm_active).await;
            },
        );

        // --- PREVIEW CUSTOM SCENE ---
        let csm_preview = csm_socket.clone();
        let state_preview = global_state_socket.clone();
        socket.on(
            "previewCustomScene",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let file = data
                    .get("file")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if file.is_empty() {
                    return;
                }
                tracing::info!("[CUSTOM] previewCustomScene: file='{}'", file);
                let scene_opt = {
                    let mut csm = csm_preview.write().await;
                    csm.get_scene(&file).cloned()
                };
                if scene_opt.is_none() {
                    tracing::info!("[CUSTOM] previewCustomScene: cena '{}' nao encontrada", file);
                }
                let mesa_entries = {
                    let state = state_preview.read().await;
                    collect_current_channels_as_entries(&state)
                };
                let channels = match scene_opt {
                    Some(scene) => {
                        let mut result = Vec::new();
                        let scene_ch_ids: std::collections::HashSet<_> =
                            scene.channels.keys().cloned().collect();
                        for (ch_id, entry) in &scene.channels {
                            let global_ch = ch_id.to_global_channel();
                            let mesa_name = mesa_entries
                                .get(ch_id)
                                .map(|m| m.name.clone())
                                .unwrap_or_default();
                            result.push(serde_json::json!({
                                "ch": global_ch,
                                "name": entry.name,
                                "short": entry.short,
                                "mesa_name": mesa_name,
                            }));
                        }
                        for (ch_id, mesa_entry) in &mesa_entries {
                            if !scene_ch_ids.contains(ch_id) {
                                let global_ch = ch_id.to_global_channel();
                                result.push(serde_json::json!({
                                    "ch": global_ch,
                                    "name": "",
                                    "short": "",
                                    "mesa_name": mesa_entry.name,
                                }));
                            }
                        }
                        result
                    }
                    None => Vec::new(),
                };

                // Sort by channel index so they are in sequential order
                let mut channels = channels;
                channels.sort_by_key(|v| v.get("ch").and_then(|c| c.as_u64()).unwrap_or(0));

                let _ = socket.emit(
                    "previewResult",
                    &serde_json::json!({ "channels": channels }),
                );
            },
        );

        // --- SAVE SCENE ---
        let scheduler_save = scheduler_socket.clone();
        let state_save = global_state_socket.clone();
        let io_save = io.clone();
        let csm_save = csm_socket.clone();
        socket.on(
            "saveScene",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(index) = data.get("index").and_then(|v| v.as_u64()) {
                    let index = index as u8;
                    tracing::info!("SCENE Comando recebido: SALVAR Cena {}", index);
                    let t_start = std::time::Instant::now();

                    let store_sysex = vec![
                        0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x10, 0x20, 0x00, index, 0x02, 0x00, 0xF7,
                    ];
                    scheduler_save.enqueue(store_sysex, 0).await;
                    tracing::info!("[TIMING] store enqueue: {:?}", t_start.elapsed());

                    let (original_scene_index, active_scene_name) = {
                        let state = state_save.read().await;
                        let active_idx = state.scene_manager.active_scene_index;
                        let active_name = state
                            .scene_manager
                            .current_scene
                            .as_ref()
                            .map(|s| s.name.clone())
                            .unwrap_or_else(|| {
                                state.scene_manager.scenes[active_idx as usize]
                                    .as_ref()
                                    .map(|s| s.name.clone())
                                    .unwrap_or_default()
                            });
                        (active_idx, active_name)
                    };

                    let target_name = data
                        .get("newName")
                        .and_then(|v| v.as_str())
                        .map(|n| n.trim().to_uppercase())
                        .unwrap_or_else(|| active_scene_name.clone())
                        .chars()
                        .take(16)
                        .collect::<String>();
                    let target_name_padded = format!("{: <16}", target_name);

                    if target_name_padded.trim().to_uppercase()
                        != active_scene_name.trim().to_uppercase()
                    {
                        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
                        tracing::info!("[TIMING] after 500ms sleep: {:?}", t_start.elapsed());

                        let mut rename_sysex =
                            vec![0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x10, 0x40, 0x00, index];
                        rename_sysex.extend_from_slice(target_name_padded.as_bytes());
                        rename_sysex.push(0xF7);
                        scheduler_save.enqueue(rename_sysex, 0).await;
                        tracing::info!("[TIMING] rename enqueue: {:?}", t_start.elapsed());

                        tokio::time::sleep(std::time::Duration::from_millis(700)).await;
                        tracing::info!("[TIMING] after 700ms sleep: {:?}", t_start.elapsed());
                    } else {
                        tracing::info!("[TIMING] nome igual a cena ativa, sem delays: {:?}", t_start.elapsed());
                    }

                    // Update state and emit events only after MIDI commands completed
                    let (current_scene_val, scene_state_val) = {
                        let mut state = state_save.write().await;
                        state.scene_manager.scenes[index as usize] =
                            Some(crate::scene_manager::SceneData {
                                index,
                                name: target_name.clone(),
                            });
                        state.scene_manager.set_active_scene(index);
                        (
                            state.scene_manager.current_scene.clone(),
                            state.scene_manager.get_state(),
                        )
                    };
                    // Emite fora do lock e com .await para garantir entrega a todos os clientes
                    let _ = io_save.emit("currentScene", &current_scene_val).await;
                    let _ = io_save.emit("scenesUpdated", &scene_state_val).await;

                    // Update Custom Scenes Registry to reflect the new physical scene name
                    let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                    let (custom_list, custom_mesa) = {
                        let mut csm = csm_save.write().await;

                        let name_changed = {
                            csm.registry().scenes.iter()
                                .find(|e| e.physical_id == index)
                                .map(|e| e.physical_scene.trim().to_uppercase() != target_name.trim().to_uppercase())
                                .unwrap_or(true)
                        };

                        // Se estamos salvando em um slot diferente do atual, ou se o nome mudou, duplicamos/atualizamos a cena
                        if index != original_scene_index || name_changed {
                            csm.duplicate_scene_by_id(original_scene_index, index, &target_name, sync_shared);
                        } else {
                            csm.update_physical_scene_name(index, &target_name, sync_shared);
                        }

                        let list = csm.list_scenes();
                        let m_nome = csm.mesa_nome().to_string();
                        (list, m_nome)
                    };
                    let _ = io_save.emit("customScenesList", &serde_json::json!({ "scenes": custom_list, "mesa_nome": custom_mesa })).await;

                    // Broadcast de nomes resolvidos e customSceneLoaded para atualizar todo o frontend (id, nome da cena e canais)
                    let io_broadcast = io_save.clone();
                    let state_bcast = state_save.clone();
                    let csm_bcast = csm_save.clone();
                    let target_name_for_spawn = target_name.clone();
                    tokio::spawn(async move {
                        crate::name_resolver::broadcast(&io_broadcast, &state_bcast, &csm_bcast).await;

                        let scene_opt = {
                            let mut csm = csm_bcast.write().await;
                            csm.find_scene_for_physical(index, &target_name_for_spawn)
                        };
                        if let Some(scene) = scene_opt {
                            let channels_arr: Vec<serde_json::Value> = scene
                                .channels
                                .iter()
                                .map(|(ch_id, entry)| {
                                    serde_json::json!({
                                        "ch": ch_id.to_global_channel(),
                                        "name": entry.name,
                                        "short": entry.short
                                    })
                                })
                                .collect();

                            let _ = io_broadcast
                                .emit(
                                    "customSceneLoaded",
                                    &serde_json::json!({
                                        "active": true,
                                        "scene_name": scene.scene_name,
                                        "scene_id": scene.scene_id,
                                        "channels": channels_arr
                                    })
                                )
                                .await;
                        } else {
                            let _ = io_broadcast
                                .emit(
                                    "customSceneLoaded",
                                    &serde_json::json!({ "active": false }),
                                )
                                .await;
                        }
                    });

                    let _ = socket.emit(
                        "saveSceneResult",
                        &serde_json::json!({
                            "success": true,
                            "index": index,
                            "scene_name": target_name
                        }),
                    );
                    tracing::info!("SCENE Cena {} salva com sucesso (total: {:?})", index, t_start.elapsed());
                }
            },
        );

        // --- DELETE SCENE ---
        let scheduler_delete = scheduler_socket.clone();
        let state_delete = global_state_socket.clone();
        let io_delete = io.clone();
        socket.on(
            "deleteScene",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(index) = data.get("index").and_then(|v| v.as_u64()) {
                    tracing::info!("SCENE Comando recebido: DELETAR Cena {}", index);
                    let delete_sysex = vec![
                        0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x10, 0x60, 0x00, index as u8, 0xF7,
                    ];
                    scheduler_delete.enqueue(delete_sysex, 0).await;

                    let scenes_state = {
                        let mut state = state_delete.write().await;
                        state.scene_manager.scenes[index as usize] = None;
                        state.scene_manager.get_state()
                    };
                    let _ = io_delete.emit("scenesUpdated", &scenes_state).await;
                }
            },
        );

        // --- REQUEST CONNECT ---
        let conn_mgr_rcon = conn_mgr_handler.clone();
        let state_rcon = global_state_socket.clone();
        socket.on(
            "requestConnect",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let in_idx = data.get("inIdx").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let out_idx = data.get("outIdx").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let skip_sync = data
                    .get("skipSync")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                if conn_mgr_rcon.is_connected() {
                    // Fase 6: cliente já sincronizado pede reconexão sem sync duplicado.
                    if skip_sync {
                        let _ = socket
                            .emit("connectResult", &serde_json::json!({ "success": true }));
                        return;
                    }
                    // Sempre emite o estado atual (parcial ou completo).
                    // Se o sync MIDI ainda está em andamento, o SyncManager emitirá
                    // outro sync completo quando terminar — sobrescrevendo este.
                    let state = state_rcon.read().await;
                    let _ = socket.emit("sync", &serde_json::to_value(&*state).unwrap_or_default());
                    let _ = socket.emit("scenesUpdated", &state.scene_manager.get_state());
                    let _ = socket.emit("connectResult", &serde_json::json!({ "success": true }));
                    return;
                }

                conn_mgr_rcon.executar_conexao(in_idx, out_idx).await;
                let _ = socket.emit("connectResult", &serde_json::json!({ "success": true }));
            },
        );

        // --- UPDATE NAME ---
        let state_name = global_state_socket.clone();
        let io_name = io.clone();
        let sched_name = scheduler_socket.clone();
        let csm_name = csm_socket.clone();
        socket.on(
            "updateName",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let channel = data.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
                let name = data
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                let limited = if name.len() > 4 {
                    name[..4].to_string()
                } else {
                    name
                };
                let padded = format!("{: <4}", limited);
                let chars: Vec<String> = padded.chars().map(|c| c.to_string()).collect();

                {
                    let mut state = state_name.write().await;
                    if channel <= 31 {
                        if let Some(ch) = state.channels.get_mut(&channel) {
                            ch.name = limited.clone();
                            ch.name_chars = chars.clone();
                        }
                    } else if (60..=67).contains(&channel) {
                        let local = 32 + (channel - 60);
                        if let Some(ch) = state.channels.get_mut(&local) {
                            ch.name = limited.clone();
                            if ch.name_chars.len() < 4 {
                                ch.name_chars.resize(4, " ".to_string());
                            }
                            for (i, c) in chars.iter().take(4).enumerate() {
                                ch.name_chars[i] = c.clone();
                            }
                        }
                    } else if (36..=43).contains(&channel) {
                        let local = channel - 36;
                        if let Some(m) = state.mixes.get_mut(&local) {
                            m.name = limited.clone();
                            m.name_chars = chars.clone();
                        }
                    } else if (44..=51).contains(&channel) {
                        let local = channel - 44;
                        if let Some(b) = state.buses.get_mut(&local) {
                            b.name = limited.clone();
                            b.name_chars = chars.clone();
                        }
                    } else if channel == 52 {
                        state.master.name = limited.clone();
                        state.master.name_chars = chars;
                    }
                }

                // Ao salvar nome físico diretamente na mesa (sem Global/Custom), limpa overrides
                // existentes (Global + Custom da cena ativa) para que o nome físico prevaleça.
                if let Some(channel_id) = ChannelId::from_global_channel(channel as u8) {
                    let (scene_number, scene_name) = {
                        let state = state_name.read().await;
                        let sn = state.scene_manager.active_scene_index;
                        let sname = state
                            .scene_manager
                            .current_scene
                            .as_ref()
                            .map(|s| s.name.clone())
                            .unwrap_or_default();
                        (sn, sname)
                    };
                    let base_name = if let Some(pos) = scene_name.find(" - ") {
                        scene_name[pos + 3..].to_string()
                    } else {
                        scene_name
                    };
                    let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                    let mut csm = csm_name.write().await;
                    let fallback_filename = if base_name.is_empty() {
                        None
                    } else {
                        Some(format!("custom_names_scene-{}-{}.json", base_name, csm.mesa_nome()))
                    };
                    let removed_global = csm.remove_global_name(&channel_id);
                    let removed_custom = csm.remove_channel_for_physical(
                        scene_number,
                        fallback_filename.as_deref(),
                        &channel_id,
                    );
                    if removed_global || removed_custom {
                        csm.persist(sync_shared);
                    }
                }

                // The state is updated, now broadcast the fully resolved names
                crate::name_resolver::broadcast(&io_name, &state_name, &csm_name).await;

                // MIDI write-back: send each char to the mesa with 30ms spacing
                let padded_bytes: Vec<u8> = padded.bytes().take(4).collect();
                for (ci, &code) in padded_bytes.iter().enumerate() {
                    for req in crate::midi::protocol::build_name_change(channel as u8, ci as u8, code) {
                        sched_name.enqueue(req, 0).await;
                    }
                    if ci < padded_bytes.len() - 1 {
                        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                    }
                }
                // Request confirmation
                for ci in 0..4u8 {
                    if let Some(req) = crate::midi::protocol::build_name_request(channel as u8, ci)
                    {
                        sched_name.enqueue(req, 0).await;
                    }
                }

            },
        );

        // --- FORCE SYNC ---
        let conn_mgr_fsync = conn_mgr_handler.clone();
        socket.on(
            "forceSync",
            move |socket: SocketRef| async move {
                tracing::info!("🔄 [SOCKET] Comando forceSync recebido no backend! Disparando manual resync...");
                if !require_setup(&socket) {
                    tracing::warn!("🚫 [SOCKET] forceSync bloqueado: setup incompleto.");
                    return;
                }
                conn_mgr_fsync.trigger_manual_resync();
            },
        );

        // --- REFRESH NAMES ---
        let conn_mgr_rname = conn_mgr_handler.clone();
        socket.on(
            "refreshNames",
            move |_socket: SocketRef, _data: Data<serde_json::Value>| async move {
                conn_mgr_rname.sync_names();
            },
        );

        // --- ENSURE CURRENT CUSTOM SCENE ---
        let csm_ensure = csm_socket.clone();
        let state_ensure = global_state_socket.clone();
        let io_ensure = io.clone();
        let sched_ensure = scheduler_socket.clone();
        socket.on(
            "ensureCurrentCustomScene",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                let (scene_number, scene_name, mesa_nome, current_names) = {
                    let state = state_ensure.read().await;
                    let sn = state.scene_manager.active_scene_index;
                    let sname = state
                        .scene_manager
                        .current_scene
                        .as_ref()
                        .map(|s| s.name.clone())
                        .unwrap_or_default();
                    let names = collect_current_names(&state);
                    drop(state);
                    let csm = csm_ensure.read().await;
                    (sn, sname, csm.mesa_nome().to_string(), names)
                };

                let base_name = if let Some(pos) = scene_name.find(" - ") {
                    scene_name[pos + 3..].to_string()
                } else {
                    scene_name.clone()
                };

                if base_name.is_empty() {
                    return;
                }

                let fname = format!("custom_names_scene-{}-{}.json", base_name, mesa_nome);

                let mut scene_created = false;
                let mut needs_shared_sync = false;
                {
                    let mut mgr = csm_ensure.write().await;
                    if mgr.get_scene(&fname).is_none() {
                        let state_guard = state_ensure.read().await;
                        let channels = collect_current_channels_as_entries(&state_guard);
                        drop(state_guard);
                        mgr.create_scene(&fname, &base_name, scene_number, channels);
                        mgr.ensure_registry_entry(&scene_name, scene_number, &fname);
                        mgr.persist(sync_shared);
                        scene_created = true;
                    } else if sync_shared {
                        let shared_path = mgr.data_dir().join("shared").join(&fname);
                        if !shared_path.exists() {
                            mgr.mark_dirty(&fname);
                            mgr.mark_registry_dirty();
                            needs_shared_sync = true;
                        }
                    }
                    if needs_shared_sync {
                        mgr.persist(sync_shared);
                    }
                }

                let scene_opt = {
                    let mut csm = csm_ensure.write().await;
                    csm.find_scene_for_physical(scene_number, &scene_name)
                };

                if let Some(scene) = scene_opt {
                    let mut csm = csm_ensure.write().await;
                    let token = csm.prepare_op();
                    let sched_clone = sched_ensure.clone();
                    let io_clone = io_ensure.clone();
                    drop(csm);

                    tokio::spawn(async move {
                        let mut applied = 0u32;
                        let mut skipped = 0u32;
                        for (channel_id, entry) in &scene.channels {
                            if token.is_cancelled() {
                                return;
                            }
                            let global_ch = channel_id.to_global_channel();
                            let current_short = current_names
                                .get(channel_id)
                                .map(|n| crate::custom_scenes::to_short_name(n))
                                .unwrap_or_default();

                            if current_short == entry.short {
                                skipped += 1;
                                continue;
                            }

                            let short_bytes: Vec<u8> = entry.short.bytes().take(4).collect();
                            for (ci, &byte) in short_bytes.iter().enumerate() {
                                if token.is_cancelled() {
                                    return;
                                }
                                for req in crate::midi::protocol::build_name_change(
                                    global_ch, ci as u8, byte,
                                ) {
                                    sched_clone.enqueue(req, 0).await;
                                }
                                if ci < short_bytes.len() - 1 {
                                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                                }
                            }
                            applied += 1;
                        }
                        tracing::info!("[CUSTOM] ensureCurrentCustomScene: aplicados={}, ignorados={}", applied, skipped);

                        let channels_arr: Vec<serde_json::Value> = scene
                            .channels
                            .iter()
                            .map(|(ch_id, entry)| {
                                serde_json::json!({
                                    "ch": ch_id.to_global_channel(),
                                    "name": entry.name,
                                    "short": entry.short
                                })
                            })
                            .collect();

                        let _ = io_clone
                            .emit(
                                "customSceneLoaded",
                                &serde_json::json!({
                                    "active": true,
                                    "scene_name": scene.scene_name,
                                    "scene_id": scene.scene_id,
                                    "channels": channels_arr,
                                }),
                            )
                            .await;
                    });

                    if scene_created {
                        let csm = csm_ensure.read().await;
                        let list = csm.list_scenes();
                        let m_nome = csm.mesa_nome().to_string();
                        let _ = io_ensure.emit("customScenesList", &serde_json::json!({ "scenes": list, "mesa_nome": m_nome }));
                    }
                }
            }
        );

        // --- COPY CUSTOM SCENE TO CURRENT ---
        let csm_copy = csm_socket.clone();
        let state_copy = global_state_socket.clone();
        let io_copy = io.clone();
        let sched_copy = scheduler_socket.clone();
        socket.on(
            "copyCustomSceneToCurrent",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                let source_file = data.get("source_file").and_then(|v| v.as_str()).unwrap_or("").to_string();
                if source_file.is_empty() {
                    return;
                }

                let (scene_number, scene_name, mesa_nome, current_names) = {
                    let state = state_copy.read().await;
                    let sn = state.scene_manager.active_scene_index;
                    let sname = state
                        .scene_manager
                        .current_scene
                        .as_ref()
                        .map(|s| s.name.clone())
                        .unwrap_or_default();
                    let names = collect_current_names(&state);
                    drop(state);
                    let csm = csm_copy.read().await;
                    (sn, sname, csm.mesa_nome().to_string(), names)
                };

                let base_name = if let Some(pos) = scene_name.find(" - ") {
                    scene_name[pos + 3..].to_string()
                } else {
                    scene_name.clone()
                };

                if base_name.is_empty() {
                    return;
                }

                let target_fname = format!("custom_names_scene-{}-{}.json", base_name, mesa_nome);

                let target_scene_opt = {
                    let mut csm = csm_copy.write().await;
                    
                    let source_channels = if let Some(src) = csm.get_scene(&source_file) {
                        Some(src.channels.clone())
                    } else {
                        None
                    };

                    if let Some(chans) = source_channels {
                        csm.create_scene(&target_fname, &base_name, scene_number, chans);
                        csm.ensure_registry_entry(&scene_name, scene_number, &target_fname);
                        csm.persist(sync_shared);
                    }
                    csm.get_scene(&target_fname).cloned()
                };

                if let Some(scene) = target_scene_opt {
                    let mut csm = csm_copy.write().await;
                    let token = csm.prepare_op();
                    let sched_clone = sched_copy.clone();
                    let io_clone = io_copy.clone();
                    drop(csm);

                    let state_broadcast = state_copy.clone();
                    let csm_broadcast = csm_copy.clone();

                    tokio::spawn(async move {
                        let mut applied = 0u32;
                        let mut skipped = 0u32;
                        for (channel_id, entry) in &scene.channels {
                            if token.is_cancelled() {
                                return;
                            }
                            let global_ch = channel_id.to_global_channel();
                            let current_short = current_names
                                .get(channel_id)
                                .map(|n| crate::custom_scenes::to_short_name(n))
                                .unwrap_or_default();

                            if current_short == entry.short {
                                skipped += 1;
                                continue;
                            }

                            let short_bytes: Vec<u8> = entry.short.bytes().take(4).collect();
                            for (ci, &byte) in short_bytes.iter().enumerate() {
                                if token.is_cancelled() {
                                    return;
                                }
                                for req in crate::midi::protocol::build_name_change(
                                    global_ch, ci as u8, byte,
                                ) {
                                    sched_clone.enqueue(req, 0).await;
                                }
                                if ci < short_bytes.len() - 1 {
                                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                                }
                            }
                            applied += 1;
                        }
                        tracing::info!("[CUSTOM] copyCustomSceneToCurrent: aplicados={}, ignorados={}", applied, skipped);

                        let channels_arr: Vec<serde_json::Value> = scene
                            .channels
                            .iter()
                            .map(|(ch_id, entry)| {
                                serde_json::json!({
                                    "ch": ch_id.to_global_channel(),
                                    "name": entry.name,
                                    "short": entry.short
                                })
                            })
                            .collect();

                        let _ = io_clone
                            .emit(
                                "customSceneLoaded",
                                &serde_json::json!({
                                    "active": true,
                                    "scene_name": scene.scene_name,
                                    "scene_id": scene.scene_id,
                                    "channels": channels_arr,
                                }),
                            )
                            .await;

                        crate::name_resolver::broadcast(&io_clone, &state_broadcast, &csm_broadcast).await;
                    });
                }
            }
        );

        // --- SYNC NAMES ONLY ---
        let sync_mgr_names = sync_manager_socket.clone();
        socket.on(
            "syncNamesOnly",
            move |_socket: SocketRef, _data: Data<serde_json::Value>| async move {
                sync_mgr_names.sync_names_only();
            },
        );

        // --- TOGGLE DEMO ---
        let conn_mgr_demo = conn_mgr_handler.clone();
        socket.on(
            "toggleDemo",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(enabled) = data.get("enabled").and_then(|v| v.as_bool()) {
                    if enabled {
                        conn_mgr_demo.enable_demo();
                    } else {
                        conn_mgr_demo.disable_demo();
                        conn_mgr_demo.iniciar_busca_automatica();
                    }
                }
            },
        );

        // --- UPDATE METER CONFIG ---
        socket.on(
            "updateMeterConfig",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(opacity) = data.get("opacity").and_then(|v| v.as_f64()) {
                    let mut config = crate::config::AppConfig::load();
                    config.meter_opacity = opacity;
                    config.save();
                }
            },
        );

        // --- UPDATE OPEN BROWSER ---
        socket.on(
            "updateOpenBrowser",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(enabled) = data.get("enabled").and_then(|v| v.as_bool()) {
                    let mut config = crate::config::AppConfig::load();
                    config.open_browser_startup = enabled;
                    config.save();
                }
            },
        );

        // --- UPDATE CANVAS MODE ---
        socket.on(
            "updateCanvasMode",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                if let Some(enabled) = data.get("enabled").and_then(|v| v.as_bool()) {
                    let mut config = crate::config::AppConfig::load();
                    config.use_canvas = enabled;
                    config.save();
                }
            },
        );

        // --- RESTART SERVER ---
        socket.on(
            "restartServer",
            move |socket: SocketRef, _data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                info!("🔄 Reiniciando servidor...");
                if let Ok(exe) = std::env::current_exe()
                    && let Err(e) = std::process::Command::new(exe).spawn() {
                        tracing::error!("Falha ao reiniciar: {}", e);
                    }
                std::process::exit(0);
            },
        );

        // --- RESET DMX ---
        socket.on(
            "resetDmx",
            move |socket: SocketRef, _data: Data<serde_json::Value>| async move {
                if !require_setup(&socket) {
                    return;
                }
                let root = std::env::current_dir()
                    .unwrap()
                    .parent()
                    .unwrap()
                    .to_string_lossy()
                    .to_string();
                crate::dmx::reset_dmx_system(root);
            },
        );

        // --- SYSEX RAW INJECTOR ---
        let scheduler_sysex = scheduler_socket.clone();
        socket.on(
            "sysex",
            move |socket: SocketRef, data: Data<Vec<u8>>| async move {
                if !require_setup(&socket) {
                    return;
                }
                scheduler_sysex.enqueue(data.0, 0).await;
            },
        );

        // --- SYNC PAN ---
        let scheduler_syncpan = scheduler_socket.clone();
        socket.on(
            "syncPan",
            move |_socket: SocketRef, _data: Data<serde_json::Value>| async move {
                let requests = crate::midi::pan::build_pan_sync_requests();
                for req in requests {
                    scheduler_syncpan.enqueue(req, 0).await;
                }
            },
        );

        // --- DISCONNECT ---
        socket.on("disconnect", |socket: SocketRef| async move {
            info!("Cliente desconectado: {}", socket.id);
        });

        // --- CHECK SETUP STATUS ---
        socket.on(
            "checkSetupStatus",
            move |socket: SocketRef| async move {
                let status = crate::env_config::detect_env_status();
                let _ = socket.emit(
                    "setupStatus",
                    &serde_json::json!({
                        "env_status": status.as_str(),
                        "complete": status.is_complete(),
                        "server_name": crate::env_config::load_server_name(),
                        "tecnico_password_present": crate::env_config::load_password().is_some()
                    }),
                );
            },
        );

        // --- VERIFY TECNICO PASSWORD ---
        socket.on(
            "verifyTecnicoPassword",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let candidate = data
                    .0
                    .get("password")
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                match crate::env_config::verify_password(candidate) {
                    Ok(true) => {
                        let _ = socket.emit(
                            "verifyTecnicoPasswordResult",
                            &serde_json::json!({ "valid": true }),
                        );
                    }
                    Ok(false) => {
                        let _ = socket.emit(
                            "verifyTecnicoPasswordResult",
                            &serde_json::json!({ "valid": false, "error": "SENHA INCORRETA!" }),
                        );
                    }
                    Err(msg) => {
                        let _ = socket.emit(
                            "verifyTecnicoPasswordResult",
                            &serde_json::json!({
                                "valid": false,
                                "not_configured": true,
                                "error": msg
                            }),
                        );
                    }
                }
            },
        );

        // --- GET SERVER NAME ---
        socket.on(
            "getServerName",
            move |socket: SocketRef, _data: Data<serde_json::Value>| async move {
                let _ = socket.emit(
                    "serverName",
                    &serde_json::json!({
                        "server_name": crate::env_config::load_server_name()
                    }),
                );
            },
        );

        // --- RENAME SERVER ---
        // Não chama require_setup: o renameServer é justamente a operação que
        // completa o setup quando só falta o nome (envStatus == missing_name).
        let io_rename = io.clone();
        let csm_rename = csm_socket.clone();
        socket.on(
            "renameServer",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let new_name = match data.get("new_name").and_then(|v| v.as_str()) {
                    Some(n) => n.trim().to_string(),
                    None => {
                        let _ = socket.emit(
                            "renameResult",
                            &serde_json::json!({ "success": false, "error": "new_name ausente" }),
                        );
                        return;
                    }
                };
                if let Err(e) = crate::env_config::validate_server_name(&new_name) {
                    let _ = socket.emit(
                        "renameResult",
                        &serde_json::json!({ "success": false, "error": e }),
                    );
                    return;
                }
                let current_pass = match crate::env_config::load_password() {
                    Some(p) => p,
                    None => {
                        let _ = socket.emit(
                            "renameResult",
                            &serde_json::json!({
                                "success": false,
                                "error": "Senha TÉCNICO não está configurada"
                            }),
                        );
                        return;
                    }
                };
                let old_name = {
                    let csm = csm_rename.read().await;
                    csm.mesa_nome().to_string()
                };
                if let Err(e) = crate::env_config::save_env(&new_name, &current_pass) {
                    let _ = socket.emit(
                        "renameResult",
                        &serde_json::json!({ "success": false, "error": e }),
                    );
                    return;
                }
                let sync_shared = data.get("syncShared").and_then(|v| v.as_bool()).unwrap_or(false);
                if old_name != new_name {
                    let mut csm = csm_rename.write().await;
                    if let Err(e) = csm.rename_mesa(&old_name, &new_name, sync_shared) {
                        tracing::error!("[RENAME] Erro ao renomear custom scenes: {}", e);
                    }
                }
                info!("✏️ [RENAME] Servidor renomeado para: {}", new_name);
                let _ = io_rename.emit(
                    "serverRenamed",
                    &serde_json::json!({ "server_name": new_name }),
                );
                let _ = socket.emit(
                    "renameResult",
                    &serde_json::json!({
                        "success": true,
                        "server_name": new_name
                    }),
                );
            },
        );

        // --- RESET CONFIG ---
        let io_reset = io.clone();
        socket.on(
            "resetConfig",
            move |socket: SocketRef, _data: Data<serde_json::Value>| async move {
                match crate::env_config::delete_env() {
                    Ok(_) => {
                        info!("🗑️ [RESET] .env deletado — configuração resetada");
                        let _ = io_reset.emit("configReset", &serde_json::json!({}));
                        let _ = socket.emit(
                            "resetResult",
                            &serde_json::json!({ "success": true }),
                        );
                    }
                    Err(e) => {
                        let _ = socket.emit(
                            "resetResult",
                            &serde_json::json!({ "success": false, "error": e }),
                        );
                    }
                }
            },
        );

        // --- SETUP SERVER (cria/atualiza .env) ---
        let io_setup = io.clone();
        socket.on(
            "setupServer",
            move |socket: SocketRef, data: Data<SetupServerData>| async move {
                let name = data.name.trim();
                let password = data.password.trim();

                if let Err(e) = crate::env_config::validate_server_name(name) {
                    let _ = socket.emit(
                        "setupResult",
                        &serde_json::json!({ "success": false, "field": "name", "error": e }),
                    );
                    return;
                }
                if let Err(e) = crate::env_config::validate_password(password) {
                    let _ = socket.emit(
                        "setupResult",
                        &serde_json::json!({ "success": false, "field": "password", "error": e }),
                    );
                    return;
                }

                match crate::env_config::save_env(name, password) {
                    Ok(_) => {
                        info!("✅ [SETUP] Servidor cadastrado: name={}", name);
                        let _ = io_setup.emit(
                            "setupCompleted",
                            &serde_json::json!({
                                "env_status": "complete",
                                "server_name": name
                            }),
                        );
                        let _ = socket.emit(
                            "setupResult",
                            &serde_json::json!({
                                "success": true,
                                "env_status": "complete",
                                "server_name": name,
                                "tecnico_password_present": true
                            }),
                        );
                    }
                    Err(e) => {
                        let _ = socket.emit(
                            "setupResult",
                            &serde_json::json!({ "success": false, "field": "global", "error": e }),
                        );
                    }
                }
            }
        );

        socket.on(
            "updateRtaConfig",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                tracing::info!("🎤 [RTA] Received updateRtaConfig: {:?}", data.0);
                let mut config = crate::config::AppConfig::load();
                let mut updated = false;

                if let Some(decay) = data.get("rta_decay_rate").and_then(|v| v.as_f64()) {
                    config.rta_decay_rate = decay;
                    updated = true;
                }
                if let Some(peak) = data.get("rta_peak_hold_time").and_then(|v| v.as_u64()) {
                    config.rta_peak_hold_time = peak as u32;
                    updated = true;
                }
                if let Some(smoothing) = data.get("rta_smoothing").and_then(|v| v.as_u64()) {
                    config.rta_smoothing = smoothing as u32;
                    updated = true;
                }
                if let Some(fft) = data.get("rta_fft_size").and_then(|v| v.as_u64()) {
                    config.rta_fft_size = fft as u32;
                    updated = true;
                }

                if updated {
                    config.save();
                    let _ = socket.broadcast().emit("rtaConfigUpdated", &serde_json::json!({
                        "rta_decay_rate": config.rta_decay_rate,
                        "rta_peak_hold_time": config.rta_peak_hold_time,
                        "rta_smoothing": config.rta_smoothing,
                        "rta_fft_size": config.rta_fft_size
                    })).await;
                }
            }
        );

        socket.on(
            "updateEqFlatConfig",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                let skip = data.get("skip_hpf_lpf").and_then(|v| v.as_bool()).unwrap_or(false);
                let mut config = crate::config::AppConfig::load();
                config.eq_flat_skip_hpf_lpf = skip;
                config.save();
                let _ = socket.emit("eqFlatConfigUpdated", &serde_json::json!({
                    "skip_hpf_lpf": config.eq_flat_skip_hpf_lpf
                }));
            }
        );

        // --- REQUEST FX TYPES ---
        let state_fx_types = global_state_socket.clone();
        socket.on(
            "requestFxTypes",
            move |socket: SocketRef| async move {
                let state = state_fx_types.read().await;
                let fx_types_json = serde_json::to_value(&state.fx_types).unwrap_or_default();
                socket.emit("fxTypesUpdate", &fx_types_json).ok();
            },
        );

        // --- REQUEST FX INPUTS ---
        let state_fx_in = global_state_socket.clone();
        socket.on(
            "requestFxInputs",
            move |socket: SocketRef| async move {
                let state = state_fx_in.read().await;
                let fx_in_json = serde_json::to_value(&state.fx_inputs).unwrap_or_default();
                socket.emit("fxInputsUpdate", &fx_in_json).ok();
            },
        );

        // --- REQUEST FX OUTPUTS ---
        let state_fx_out = global_state_socket.clone();
        socket.on(
            "requestFxOutputs",
            move |socket: SocketRef| async move {
                let state = state_fx_out.read().await;
                let fx_out_json = serde_json::to_value(state.get_fx_outputs()).unwrap_or_default();
                socket.emit("fxOutputsUpdate", &fx_out_json).ok();
            },
        );

        // --- REQUEST FX SLOT PARAMS ---
        let sched_fx_slot = scheduler_socket.clone();
        let state_fx_slot = global_state_socket.clone();
        socket.on(
            "requestFxSlotParams",
            move |socket: SocketRef, data: Data<serde_json::Value>| async move {
                if let Some(slot) = data.get("slot").and_then(|v| v.as_u64()).map(|v| v as u8) {
                    if slot < 4 {
                        let force = data.get("force").and_then(|v| v.as_bool()).unwrap_or(false);
                        let state = state_fx_slot.read().await;
                        let already_synced = state
                            .fx_params
                            .get(&(slot as usize))
                            .map_or(false, |m| m.len() >= 14);

                        if already_synced && !force {
                            if let Some(params_map) = state.fx_params.get(&(slot as usize)) {
                                let _ = socket.emit("fxSlotParamsUpdate", &serde_json::json!({
                                    "slot": slot,
                                    "params": params_map
                                }));
                            }
                        } else {
                            let sched = sched_fx_slot.clone();
                            let state_inner = state_fx_slot.clone();
                            let socket_inner = socket.clone();
                            let params_to_request: Vec<u8> = data
                                .get("params")
                                .and_then(|v| v.as_array())
                                .map(|arr| {
                                    arr.iter()
                                        .filter_map(|v| v.as_u64().map(|n| n as u8))
                                        .collect()
                                })
                                .unwrap_or_else(|| {
                                    vec![
                                        0x31, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16, 0x17,
                                        0x18, 0x19, 0x1A, 0x1B, 0x1C, 0x1D, 48, 52,
                                    ]
                                });
                            
                            tokio::spawn(async move {
                                let config = crate::config::AppConfig::load();
                                let throttle_ms = config.time_between_fxs_requests;
                                
                                for &p in &params_to_request {
                                    if let Some(req) = crate::midi::protocol::build_fx_param_request(slot, p) {
                                        sched.enqueue(req, 0).await;
                                    }
                                    tokio::time::sleep(std::time::Duration::from_millis(throttle_ms)).await;
                                }
                                tokio::time::sleep(std::time::Duration::from_millis(throttle_ms)).await;
                                let state = state_inner.read().await;
                                if let Some(params_map) = state.fx_params.get(&(slot as usize)) {
                                    let _ = socket_inner.emit("fxSlotParamsUpdate", &serde_json::json!({
                                        "slot": slot,
                                        "params": params_map
                                    }));
                                }
                            });
                        }
                    }
                }
            },
        );

        // --- CHANGE FX PARAM ---
        let sched_change_fx_param = scheduler_socket.clone();
        let state_change_fx_param = global_state_socket.clone();
        let io_change_fx_param = io.clone();
        let ramp_change_fx_param = ramp_socket.clone();
        socket.on(
            "changeFxParam",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                let slot = data.get("slot").and_then(|v| v.as_u64()).map(|v| v as usize);
                let param = data.get("param").and_then(|v| v.as_u64()).map(|v| v as usize);
                let value = data.get("value").and_then(|v| v.as_f64());
                let smooth = data
                    .get("smooth")
                    .and_then(|v| v.as_bool())
                    .unwrap_or(false);

                if let (Some(slot), Some(param), Some(value)) = (slot, param, value) {
                    if slot < 4 {
                        execute_fx_param_command(
                            &state_change_fx_param,
                            &sched_change_fx_param,
                            &io_change_fx_param,
                            &ramp_change_fx_param,
                            slot,
                            param,
                            value,
                            smooth,
                        )
                        .await;
                    }
                }
            },
        );

        // --- REQUEST FX METERS (READ-ONLY 0x30 SYSEX — NENHUM WRITE) ---
        let sched_fx_meters = scheduler_socket.clone();
        let sync_mgr_fx_meters = sync_manager_socket.clone();
        socket.on(
            "requestFxMeters",
            move |_socket: SocketRef| async move {
                if sync_mgr_fx_meters.is_busy() {
                    return;
                }
                let channels = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x10, 0x11, 0x12];
                for ch in channels {
                    let req = crate::midi::protocol::build_fx_meter_request(ch);
                    sched_fx_meters.enqueue(req, 0).await;
                }
            },
        );

        // --- FOCUS FX SLOT (mantém o foco do editor p/ os meters 0x06 streamarem) ---
        // A 01V96 só envia os meters de Elemento 0x06 do FX cujo editor está em edição.
        // Fazer o foco uma única vez ao abrir não basta; re-lemos a seção de Effect
        // (0x7F, group 0x01, element 0x58) do slot periodicamente, como no gr_monitor.
        let sched_fx_focus = scheduler_socket.clone();
        let sync_mgr_fx_focus = sync_manager_socket.clone();
        socket.on(
            "focusFxSlot",
            move |_socket: SocketRef, data: Data<serde_json::Value>| async move {
                if sync_mgr_fx_focus.is_busy() {
                    return;
                }
                if let Some(slot) = data.get("slot").and_then(|v| v.as_u64()).map(|v| v as u8) {
                    if slot < 4 {
                        let req = crate::midi::protocol::build_fx_editor_focus(slot);
                        sched_fx_focus.enqueue(req, 0).await;
                    }
                }
            },
        );

        // --- SET FX INPUT PATCH ---
        // Payload: { slot: 0-3, lr: 0|1, source_id: u32 }
        let sched_set_fx_in = scheduler_socket.clone();
        let state_set_fx_in = global_state_socket.clone();
        let io_fx_in = io.clone();
        socket.on(
            "setFxInput",
            move |_socket: SocketRef, Data::<serde_json::Value>(data)| async move {
                let slot = data["slot"].as_u64().unwrap_or(99) as u8;
                let lr = data["lr"].as_u64().unwrap_or(99) as u8;
                let source_id = data["source_id"].as_u64().unwrap_or(0) as u32;

                if slot > 3 || lr > 1 {
                    tracing::warn!("⚠️ [setFxInput] Payload inválido: slot={} lr={}", slot, lr);
                    return;
                }

                tracing::info!("🎛️ [setFxInput] FX{} {} → source_id={}", slot + 1, if lr == 0 { "L" } else { "R" }, source_id);

                // Update state locally first (optimistic update)
                let idx = (slot as usize) * 2 + (lr as usize);
                {
                    let mut state = state_set_fx_in.write().await;
                    state.fx_inputs.insert(idx, source_id as f64);
                    // Manter paridade: mapa global de output patches (porta -> source_id)
                    state.out_patches_fx.insert(idx, source_id as f64);
                }

                if let Some(pkt) = crate::midi::protocol::build_fx_input_change(slot, lr, source_id) {
                    sched_set_fx_in.enqueue(pkt, 0).await;
                }

                // Re-emit updated state immediately to all clients to update the UI
                let state = state_set_fx_in.read().await;
                let fx_in_json = serde_json::to_value(&state.fx_inputs).unwrap_or_default();
                let _ = io_fx_in.emit("fxInputsUpdate", &fx_in_json).await;
            },
        );

        // --- SET FX OUTPUT PATCH ---
        // Payload: { slot: 0-3, lr: 0|1, element: u8|null, dest_channel: u8|null }
        // element+dest_channel = null means NONE (clear the route)
        let sched_set_fx_out = scheduler_socket.clone();
        let state_set_fx_out = global_state_socket.clone();
        let io_fx_out = io.clone();
        socket.on(
            "setFxOutput",
            move |_socket: SocketRef, Data::<serde_json::Value>(data)| async move {
                let slot = data["slot"].as_u64().unwrap_or(99) as u8;
                let lr = data["lr"].as_u64().unwrap_or(99) as u8;
                let element = data["element"].as_u64().map(|v| v as u8);
                let dest_channel = data["dest_channel"].as_u64().map(|v| v as u8);

                if slot > 3 || lr > 1 {
                    tracing::warn!("⚠️ [setFxOutput] Payload inválido: slot={} lr={}", slot, lr);
                    return;
                }

                // Compute the FX output slot value for this slot+lr
                // FX1=121/122, FX2=129/130, FX3=137/138, FX4=145/146
                let fx_slot_val: u32 = match (slot, lr) {
                    (0, 0) => 121,
                    (0, 1) => 122,
                    (1, 0) => 129,
                    (1, 1) => 130,
                    (2, 0) => 137,
                    (2, 1) => 138,
                    (3, 0) => 139,
                    (3, 1) => 140,
                    _ => return,
                };

                tracing::info!("🎛️ [setFxOutput] FX{} {} (val={}) → el={:?} ch={:?}",
                        slot + 1, if lr == 0 { "L" } else { "R" }, fx_slot_val, element, dest_channel);

                // Step 1: Clear current routes for this FX output locally and collect clear packets
                let mut clear_packets = Vec::new();
                {
                    let mut state = state_set_fx_out.write().await;
                    
                    let routes = state.get_fx_outputs();
                    // DEBUG: log all FX output routes
                    tracing::info!("🔍 [FX OUT DEBUG] === FX Output Mapping State ===");
                    tracing::info!("🔍 [FX OUT DEBUG] Total fx_outputs entries: {}", routes.len());
                    for (&key, &val) in routes.iter() {
                        let v = val.round() as u32;
                        if v > 0 { // Print any active route
                            tracing::info!("🔍 [FX OUT DEBUG] Dest el={} ch={} has source ID = {}", key / 100, key % 100, v);
                        }
                    }

                    for (&key, &val) in routes.iter() {
                        if val.round() as u32 == fx_slot_val {
                            let el = (key / 100) as u8;
                            let ch = (key % 100) as usize;
                            if Some(el) != element || Some(ch as u8) != dest_channel {
                                match el {
                                    1 => {
                                        if let Some(c) = state.channels.get_mut(&ch) {
                                            c.patch = 0.0;
                                        }
                                    }
                                    2 => {
                                        if let Some(c) = state.channels.get_mut(&ch) {
                                            c.insert.patch_in = 0.0;
                                        }
                                    }
                                    7 => {
                                        if let Some(b) = state.buses.get_mut(&ch) {
                                            b.insert.patch_in = 0.0;
                                        }
                                    }
                                    8 => {
                                        if let Some(m) = state.mixes.get_mut(&ch) {
                                            m.insert.patch_in = 0.0;
                                        }
                                    }
                                    10 => {
                                        if ch == 0 {
                                            state.master.insert.patch_in = 0.0;
                                        } else if ch == 1 {
                                            state.master.insert.patch_in_r = 0.0;
                                        }
                                    }
                                    _ => {}
                                }
                                if let Some(clear_pkt) = crate::midi::protocol::build_fx_output_change(el, ch as u8, 0) {
                                    clear_packets.push(clear_pkt);
                                }
                            }
                        }
                    }

                    // ✅ SSOT PURA: Validar que o valor é FX (121..140) antes de escrever.
                    // Por construção do match (slot, lr) acima, fx_slot_val SEMPRE é
                    // um valor FX válido. Este guard é defensivo — protege contra
                    // refactoring futuro que possa bypassar a tabela de slots.
                    let is_fx = (121..=140).contains(&fx_slot_val);
                    if !is_fx {
                        tracing::warn!("⚠️ [setFxOutput] Valor não-FX ({}) ignorado — SSOT não modificado", fx_slot_val);
                        return;
                    }

                    // Step 2: Set the new destination locally (optimistic update)
                    if let (Some(el), Some(ch_u8)) = (element, dest_channel) {
                        let ch = ch_u8 as usize;
                        match el {
                            1 => {
                                if ch < 40 {
                                    if let Some(channel_state) = state.channels.get_mut(&ch) {
                                        channel_state.patch = fx_slot_val as f64;
                                    }
                                }
                            }
                            2 => {
                                if ch < 32 {
                                    if let Some(channel_state) = state.channels.get_mut(&ch) {
                                        channel_state.insert.patch_in = fx_slot_val as f64;
                                    }
                                }
                            }
                            7 => {
                                if ch < 8 {
                                    if let Some(bus_state) = state.buses.get_mut(&ch) {
                                        bus_state.insert.patch_in = fx_slot_val as f64;
                                    }
                                }
                            }
                            8 => {
                                if ch < 8 {
                                    if let Some(mix_state) = state.mixes.get_mut(&ch) {
                                        mix_state.insert.patch_in = fx_slot_val as f64;
                                    }
                                }
                            }
                            10 => {
                                if ch == 0 {
                                    state.master.insert.patch_in = fx_slot_val as f64;
                                } else if ch == 1 {
                                    state.master.insert.patch_in_r = fx_slot_val as f64;
                                }
                            }
                            _ => {}
                        }
                    }
                }

                // Send clear packets in background
                for clear_pkt in clear_packets {
                    sched_set_fx_out.enqueue(clear_pkt, 0).await;
                    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
                }

                // Send new route packet
                if let (Some(el), Some(ch)) = (element, dest_channel) {
                    if let Some(pkt) = crate::midi::protocol::build_fx_output_change(el, ch, fx_slot_val) {
                        tracing::info!("🚀 [setFxOutput] ENQUEUING: {:02X?}", pkt);
                        sched_set_fx_out.enqueue(pkt, 0).await;
                    } else {
                        tracing::error!("❌ [setFxOutput] build_fx_output_change returned None for el={} ch={} val={}", el, ch, fx_slot_val);
                    }
                } else {
                    tracing::warn!("⚠️ [setFxOutput] Missing element or dest_channel: el={:?} ch={:?}", element, dest_channel);
                }

                // Re-emit updated state immediately to all clients to update the UI
                let state = state_set_fx_out.read().await;
                let fx_out_json = serde_json::to_value(state.get_fx_outputs()).unwrap_or_default();
                let _ = io_fx_out.emit("fxOutputsUpdate", &fx_out_json).await;
            },
        );
    });
}

// ===========================================================================
// Fase 2 — Execução de comandos contínuos com rampa econômica
// ===========================================================================

fn control_converter(msg_type: &str) -> crate::midi::protocol::Converter {
    if let Some(conv) = crate::midi::delay::converter(msg_type) {
        return conv;
    }
    if msg_type.contains("On") || msg_type.contains("Solo") {
        return crate::midi::protocol::Converter::On;
    }
    let lower_type = msg_type.to_lowercase();
    if lower_type.contains("att")
        || (msg_type.contains("EQ/") && msg_type.ends_with('G'))
        || msg_type.contains("Gain")
        || msg_type.contains("Threshold")
        || msg_type.contains("Range")
    {
        crate::midi::protocol::Converter::Signed
    } else {
        crate::midi::protocol::Converter::Fader
    }
}

fn meter_mode(value: f64) -> &'static str {
    match value as i64 {
        0 => "pre_eq",
        2 => "post",
        _ => "pre",
    }
}

fn parse_pan_channel(value: Option<&serde_json::Value>) -> usize {
    match value {
        Some(serde_json::Value::Number(n)) => n.as_u64().unwrap_or(0) as usize,
        Some(serde_json::Value::String(s)) => {
            if s == "master" {
                52
            } else {
                s.parse::<usize>().unwrap_or(0)
            }
        }
        _ => 0,
    }
}

fn batch_item_key(item: &serde_json::Value) -> String {
    let kind = item
        .get("kind")
        .and_then(|v| v.as_str())
        .unwrap_or("control");
    match kind {
        "control" => {
            let msg_type = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
            let raw_ch = item.get("channel").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
            let ch = if crate::midi::delay::is_delay(msg_type) {
                crate::midi::delay::canonical_channel(msg_type, raw_ch)
            } else {
                raw_ch
            };
            format!("control:{}:{}", msg_type, ch)
        }
        "setPan" => format!(
            "setPan:{}",
            item.get("channel")
                .map(|v| v.to_string())
                .unwrap_or_default()
        ),
        "changeFxParam" => format!(
            "fx:{}:{}",
            item.get("slot").and_then(|v| v.as_u64()).unwrap_or(0),
            item.get("param").and_then(|v| v.as_u64()).unwrap_or(0)
        ),
        other => format!("other:{}", other),
    }
}

/// Remove duplicatas do lote mantendo a posição da primeira ocorrência e o
/// valor da última (contrato de coalescing do `ControlOutbox`).
fn dedupe_batch_items(items: Vec<serde_json::Value>) -> Vec<serde_json::Value> {
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut out: Vec<serde_json::Value> = Vec::with_capacity(items.len());
    for item in items {
        let key = batch_item_key(&item);
        if let Some(&idx) = seen.get(&key) {
            out[idx] = item;
        } else {
            seen.insert(key, out.len());
            out.push(item);
        }
    }
    out
}

async fn apply_control_step(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    msg_type: &str,
    channel: usize,
    value: f64,
) -> Option<usize> {
    let mirrored_partner = {
        let mut st = state.write().await;
        st.apply_midi(&crate::midi::protocol::ParsedMidi::ControlChange {
            msg_type: msg_type.to_string(),
            channel,
            value,
        });
        if crate::midi::delay::is_delay_time(msg_type) {
            st.mirror_paired_delay_time(msg_type, channel, value, false)
        } else {
            None
        }
    };
    let conv = control_converter(msg_type);
    if msg_type == crate::midi::delay::CMD_STEREO_TIME {
        for lr in [0u8, 1u8] {
            if let Some(sysex) = crate::midi::protocol::build_change(msg_type, lr, value, conv) {
                scheduler.enqueue(sysex, 0).await;
            }
        }
    } else if let Some(sysex) =
        crate::midi::protocol::build_change(msg_type, channel as u8, value, conv)
    {
        scheduler.enqueue(sysex, 0).await;
    }
    mirrored_partner
}

async fn emit_control_update(io: &SocketIo, msg_type: &str, channel: usize, value: f64) {
    let update = serde_json::json!({
        "type": msg_type,
        "channel": channel,
        "value": value
    });
    let _ = io.emit("update", &update).await;
}

/// Planeja um comando contínuo: sem valor atual conhecido, manda o alvo direto.
async fn plan_command(
    ramp: &Arc<RampManager>,
    key: &RampKey,
    current: Option<f64>,
    target: f64,
    scale: ParamScale,
    smooth: bool,
) -> (u64, Vec<f64>) {
    match current {
        Some(cur) => ramp.plan(key, cur, target, scale, smooth).await,
        None => (0, vec![target]),
    }
}

/// Agenda os passos 2..N de uma rampa já aplicada no passo 1.
///
/// Cada passo só sai se o token ainda for o dono da chave (novo comando ou
/// toque físico cancelam). `apply` é a única parte específica do parâmetro.
async fn run_ramp_steps<F, Fut>(
    ramp: &Arc<RampManager>,
    key: RampKey,
    token: u64,
    steps: Vec<f64>,
    apply: F,
) where
    F: Fn(f64) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = ()> + Send,
{
    if steps.len() <= 1 {
        return;
    }
    let interval =
        std::time::Duration::from_millis(ramp.tuning().await.midi_ramp_step_interval_ms);
    let ramp_task = ramp.clone();
    let key_task = key.clone();
    tokio::spawn(async move {
        for step in steps.into_iter().skip(1) {
            tokio::time::sleep(interval).await;
            if !ramp_task.is_active(&key_task, token).await {
                return;
            }
            ramp_task.note_step(&key_task, step).await;
            apply(step).await;
        }
        ramp_task.finish(&key_task, token).await;
    });
}

async fn execute_control_command(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    io: &SocketIo,
    ramp: &Arc<RampManager>,
    msg_type: &str,
    channel: usize,
    value: f64,
    smooth: bool,
) {
    if crate::midi::delay::is_delay(msg_type)
        && !crate::midi::delay::is_valid_channel_for(msg_type, channel)
    {
        return;
    }
    let channel = if crate::midi::delay::is_delay(msg_type) {
        crate::midi::delay::canonical_channel(msg_type, channel)
    } else {
        channel
    };
    let value = crate::midi::delay::clamp_value(msg_type, value);
    // Posição global de medidores (0D 03 0C): a mesa não ecoa writes, então
    // propagamos a mudança para todos os clientes manualmente.
    let meter_target = if msg_type == "kSetupMeterSetup/kMeterSetupInpPoint" {
        Some(("channels", meter_mode(value)))
    } else if msg_type == "kSetupMeterSetup/kMeterSetupOutPoint" {
        Some(("master", meter_mode(value)))
    } else {
        None
    };

    if let Some((target, mode)) = meter_target {
        {
            let mut st = state.write().await;
            if target == "master" {
                st.global_meter_pos_master = mode.to_string();
            } else {
                st.global_meter_pos_channels = mode.to_string();
            }
        }
        let payload = serde_json::json!({ "target": target, "mode": mode });
        let _ = io.emit("globalMeterPositionUpdated", &payload).await;
    }

    let key = RampKey::control(msg_type, channel);
    let current = state.read().await.get_control_value(msg_type, channel);
    let scale = classify_control_scale(msg_type);
    let (token, steps) = plan_command(ramp, &key, current, value, scale, smooth).await;

    // Passo 1 é aplicado imediatamente (leading edge).
    let partner = apply_control_step(state, scheduler, msg_type, channel, steps[0]).await;
    emit_control_update(io, msg_type, channel, steps[0]).await;
    if let Some(p) = partner {
        emit_control_update(io, msg_type, p, steps[0]).await;
    }

    let state_task = state.clone();
    let scheduler_task = scheduler.clone();
    let io_task = io.clone();
    let msg_type_task = msg_type.to_string();
    run_ramp_steps(ramp, key, token, steps, move |step| {
        let state = state_task.clone();
        let scheduler = scheduler_task.clone();
        let io = io_task.clone();
        let msg_type = msg_type_task.clone();
        async move {
            let partner =
                apply_control_step(&state, &scheduler, &msg_type, channel, step).await;
            emit_control_update(&io, &msg_type, channel, step).await;
            if let Some(p) = partner {
                emit_control_update(&io, &msg_type, p, step).await;
            }
        }
    })
    .await;
}

async fn apply_pan_step(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    io: &SocketIo,
    ch_num: usize,
    value: f64,
) {
    {
        let mut st = state.write().await;
        st.apply_midi(&crate::midi::protocol::ParsedMidi::ControlChange {
            msg_type: "kPan".to_string(),
            channel: ch_num,
            value,
        });
    }

    let update_ch = if ch_num == 52 {
        serde_json::json!("master")
    } else {
        serde_json::json!(ch_num)
    };
    let update = serde_json::json!({
        "type": "kPan",
        "channel": update_ch,
        "value": value
    });
    let _ = io.emit("update", &update).await;

    if let Some(sysex) = crate::midi::pan::build_pan_change(ch_num as i64, value) {
        scheduler.enqueue(sysex, 0).await;
    }
}

async fn execute_pan_command(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    io: &SocketIo,
    ramp: &Arc<RampManager>,
    ch_num: usize,
    value: f64,
    smooth: bool,
) {
    let key = RampKey::pan(ch_num);
    let current = state.read().await.get_control_value("kPan", ch_num);
    let scale = ParamScale::Unitless {
        min_jump: 10.0,
        step_unit: 10.0,
    };
    let (token, steps) = plan_command(ramp, &key, current, value, scale, smooth).await;

    apply_pan_step(state, scheduler, io, ch_num, steps[0]).await;

    let state_task = state.clone();
    let scheduler_task = scheduler.clone();
    let io_task = io.clone();
    run_ramp_steps(ramp, key, token, steps, move |step| {
        let state = state_task.clone();
        let scheduler = scheduler_task.clone();
        let io = io_task.clone();
        async move {
            apply_pan_step(&state, &scheduler, &io, ch_num, step).await;
        }
    })
    .await;
}

async fn apply_fx_param_step(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    io: &SocketIo,
    slot: usize,
    param: usize,
    value: f64,
) {
    if let Some(req) =
        crate::midi::protocol::build_fx_param_change(slot as u8, param as u8, value)
    {
        scheduler.enqueue(req, 0).await;
    }
    {
        let mut st = state.write().await;
        let entry = st.fx_params.entry(slot).or_default();
        entry.insert(param, value);
        if param == 48 {
            if let Some(fx) = st.fx_types.get_mut(&slot) {
                fx.mix = value;
            }
        } else if param == 52 {
            if let Some(fx) = st.fx_types.get_mut(&slot) {
                fx.bypass = value > 0.0;
            }
        }
    }
    let _ = io
        .emit(
            "fxParamUpdate",
            &serde_json::json!({
                "slot": slot,
                "param": param,
                "value": value
            }),
        )
        .await;
}

async fn execute_fx_param_command(
    state: &Arc<RwLock<GlobalState>>,
    scheduler: &Arc<MidiScheduler>,
    io: &SocketIo,
    ramp: &Arc<RampManager>,
    slot: usize,
    param: usize,
    value: f64,
    smooth: bool,
) {
    let key = RampKey::fx_param(slot, param);
    let current = state.read().await.get_fx_param_value(slot, param);
    let (token, steps) =
        plan_command(ramp, &key, current, value, classify_fx_scale(param), smooth).await;

    apply_fx_param_step(state, scheduler, io, slot, param, steps[0]).await;

    let state_task = state.clone();
    let scheduler_task = scheduler.clone();
    let io_task = io.clone();
    run_ramp_steps(ramp, key, token, steps, move |step| {
        let state = state_task.clone();
        let scheduler = scheduler_task.clone();
        let io = io_task.clone();
        async move {
            apply_fx_param_step(&state, &scheduler, &io, slot, param, step).await;
        }
    })
    .await;
}

// ===========================================================================
// Helper functions for custom scenes (module level)
// ===========================================================================

fn collect_current_names(
    state: &crate::state::GlobalState,
) -> std::collections::HashMap<ChannelId, String> {
    let mut names = std::collections::HashMap::new();

    for (global_ch, ch_state) in &state.channels {
        if *global_ch <= 31
            && let Ok(cid) = ChannelId::try_from(format!("{}", global_ch + 1).as_str())
        {
            names.insert(cid, ch_state.name.clone());
        }
    }

    for (global_ch, ch_state) in &state.channels {
        if (32..=39).contains(global_ch) {
            let json_id = *global_ch - 32 + 33;
            if let Ok(cid) = ChannelId::try_from(format!("{}", json_id).as_str()) {
                names.insert(cid, ch_state.name.clone());
            }
        }
    }

    names.insert(ChannelId::Master, state.master.name.clone());
    names
}

fn collect_current_channels_as_entries(
    state: &crate::state::GlobalState,
) -> std::collections::HashMap<ChannelId, crate::custom_scenes::ChannelNameEntry> {
    let mut entries = std::collections::HashMap::new();

    for (global_ch, ch_state) in &state.channels {
        if *global_ch <= 31
            && let Ok(cid) = ChannelId::try_from(format!("{}", global_ch + 1).as_str())
        {
            let short = crate::custom_scenes::to_short_name(&ch_state.name);
            entries.insert(
                cid,
                crate::custom_scenes::ChannelNameEntry {
                    name: ch_state.name.clone(),
                    short,
                },
            );
        }
    }

    for (global_ch, ch_state) in &state.channels {
        if (32..=39).contains(global_ch) {
            let json_id = *global_ch - 32 + 33;
            if let Ok(cid) = ChannelId::try_from(format!("{}", json_id).as_str()) {
                let short = crate::custom_scenes::to_short_name(&ch_state.name);
                entries.insert(
                    cid,
                    crate::custom_scenes::ChannelNameEntry {
                        name: ch_state.name.clone(),
                        short,
                    },
                );
            }
        }
    }

    let master_short = crate::custom_scenes::to_short_name(&state.master.name);
    entries.insert(
        ChannelId::Master,
        crate::custom_scenes::ChannelNameEntry {
            name: state.master.name.clone(),
            short: master_short,
        },
    );

    entries
}

fn get_channel_short_name(state: &crate::state::GlobalState, channel: u8) -> Option<String> {
    let name = match channel {
        0..=31 => state
            .channels
            .get(&(channel as usize))
            .map(|c| c.name.clone()),
        60..=67 => state
            .channels
            .get(&(32 + (channel - 60) as usize))
            .map(|c| c.name.clone()),
        52 => Some(state.master.name.clone()),
        _ => None,
    };
    name.map(|n| {
        let s: String = n
            .chars()
            .filter(|c| c.is_ascii_alphanumeric())
            .take(4)
            .collect();
        format!("{: <4}", s.to_uppercase())
    })
}

fn should_emit_dynamics_state(data: &serde_json::Value) -> bool {
    data.get("metersOnly").and_then(|v| v.as_bool()) != Some(true)
}

fn build_gr_meter_requests(ch_val: Option<&serde_json::Value>) -> Vec<Vec<u8>> {
    let Some(val) = ch_val else {
        return Vec::new();
    };

    if val.as_str() == Some("master") || val.as_u64() == Some(52) {
        return vec![vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x04, 0x03, 0x00, 0x00, 0x01, 0xF7,
        ]];
    }

    let Some(ch_u64) = val.as_u64() else {
        return Vec::new();
    };
    let Ok(ch) = usize::try_from(ch_u64) else {
        return Vec::new();
    };

    if ch <= 31 {
        let req_gate = vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x05, ch as u8, 0x00, 0x01, 0xF7,
        ];
        let req_comp = vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x03, ch as u8, 0x00, 0x01, 0xF7,
        ];
        vec![req_gate, req_comp]
    } else if (36..=43).contains(&ch) {
        // AUX 1-8: Elemento 0x02, Sub 0x03 (Comp GR), canal local ch - 36
        vec![vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x02, 0x03, (ch - 36) as u8, 0x00, 0x01, 0xF7,
        ]]
    } else if (44..=51).contains(&ch) {
        // BUS 1-8: Elemento 0x01, Sub 0x03 (Comp GR), canal local ch - 44
        vec![vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x01, 0x03, (ch - 44) as u8, 0x00, 0x01, 0xF7,
        ]]
    } else {
        Vec::new()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DelayTarget {
    Input(usize),
    Aux(usize),
    Bus(usize),
    Master,
}

fn resolve_delay_target(value: Option<&serde_json::Value>) -> Option<DelayTarget> {
    let val = value?;
    if val.as_str() == Some("master") {
        return Some(DelayTarget::Master);
    }
    let ch = usize::try_from(val.as_u64()?).ok()?;
    if ch <= 31 {
        Some(DelayTarget::Input(ch))
    } else if (36..=43).contains(&ch) {
        Some(DelayTarget::Aux(ch - 36))
    } else if (44..=51).contains(&ch) {
        Some(DelayTarget::Bus(ch - 44))
    } else if ch == 52 {
        Some(DelayTarget::Master)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::Mutex;

    #[test]
    fn test_should_emit_dynamics_state() {
        assert!(should_emit_dynamics_state(&serde_json::json!({ "channel": 0 })));
        assert!(should_emit_dynamics_state(&serde_json::json!({
            "channel": 0,
            "metersOnly": false
        })));
        assert!(!should_emit_dynamics_state(&serde_json::json!({
            "channel": 0,
            "metersOnly": true
        })));
    }

    #[test]
    fn test_build_gr_meter_requests_inputs_aux_bus_master_and_unsupported() {
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(0))),
            vec![
                vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x05, 0x00, 0x00, 0x01, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x03, 0x00, 0x00, 0x01, 0xF7],
            ]
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(31))),
            vec![
                vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x05, 31, 0x00, 0x01, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x00, 0x03, 31, 0x00, 0x01, 0xF7],
            ]
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(36))),
            vec![vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x02, 0x03, 0, 0x00, 0x01, 0xF7]]
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(43))),
            vec![vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x02, 0x03, 7, 0x00, 0x01, 0xF7]]
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(44))),
            vec![vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x01, 0x03, 0, 0x00, 0x01, 0xF7]]
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(51))),
            vec![vec![0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x01, 0x03, 7, 0x00, 0x01, 0xF7]]
        );
        let expected_master = vec![vec![
            0xF0, 0x43, 0x30, 0x3E, 0x0D, 0x21, 0x04, 0x03, 0x00, 0x00, 0x01, 0xF7,
        ]];
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!("master"))),
            expected_master
        );
        assert_eq!(
            build_gr_meter_requests(Some(&serde_json::json!(52))),
            expected_master
        );

        assert!(build_gr_meter_requests(Some(&serde_json::json!(32))).is_empty());
        assert!(build_gr_meter_requests(Some(&serde_json::json!(60))).is_empty());
        assert!(build_gr_meter_requests(None).is_empty());
    }

    #[tokio::test]
    async fn test_gr_meter_requests_enqueue_into_q1_not_q0() {
        let engine = Arc::new(Mutex::new(crate::midi::MidiEngine::new()));
        let output = crate::midi::MidiOutput::Local(engine);
        let sync_counter = Arc::new(crate::midi::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter);

        let reqs = build_gr_meter_requests(Some(&serde_json::json!(5)));
        assert_eq!(reqs.len(), 2);
        scheduler.enqueue_batch(reqs.clone(), 1).await;

        let st = scheduler.state.lock().await;
        assert!(st.q0.is_empty());
        assert_eq!(st.q1.len(), 2);
        assert_eq!(st.q1[0], reqs[0]);
        assert_eq!(st.q1[1], reqs[1]);
    }

    #[test]
    fn test_input_delay_control_converter_and_channel_resolution() {
        use crate::midi::delay::{
            CMD_AUX_ON, CMD_AUX_TIME, CMD_BUS_ON, CMD_BUS_TIME, CMD_FB_GAIN, CMD_MIX, CMD_ON,
            CMD_STEREO_ON, CMD_STEREO_TIME, CMD_TIME,
        };
        use crate::midi::protocol::Converter;

        assert_eq!(control_converter(CMD_ON), Converter::On);
        assert_eq!(control_converter(CMD_AUX_ON), Converter::On);
        assert_eq!(control_converter(CMD_BUS_ON), Converter::On);
        assert_eq!(control_converter(CMD_STEREO_ON), Converter::On);
        assert_eq!(control_converter(CMD_MIX), Converter::Signed);
        assert_eq!(control_converter(CMD_FB_GAIN), Converter::Signed);
        assert_eq!(control_converter(CMD_TIME), Converter::Signed);
        assert_eq!(control_converter(CMD_AUX_TIME), Converter::Signed);
        assert_eq!(control_converter(CMD_BUS_TIME), Converter::Signed);
        assert_eq!(control_converter(CMD_STEREO_TIME), Converter::Signed);

        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(0))),
            Some(DelayTarget::Input(0))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(31))),
            Some(DelayTarget::Input(31))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(36))),
            Some(DelayTarget::Aux(0))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(43))),
            Some(DelayTarget::Aux(7))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(44))),
            Some(DelayTarget::Bus(0))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(51))),
            Some(DelayTarget::Bus(7))
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!(52))),
            Some(DelayTarget::Master)
        );
        assert_eq!(
            resolve_delay_target(Some(&serde_json::json!("master"))),
            Some(DelayTarget::Master)
        );
        assert_eq!(resolve_delay_target(Some(&serde_json::json!(32))), None);
        assert_eq!(resolve_delay_target(Some(&serde_json::json!(60))), None);
        assert_eq!(resolve_delay_target(Some(&serde_json::json!(67))), None);
        assert_eq!(resolve_delay_target(Some(&serde_json::json!("invalid"))), None);
        assert_eq!(resolve_delay_target(None), None);
    }

    #[tokio::test]
    async fn test_delay_requests_enqueue_into_q1_not_q0() {
        let engine = Arc::new(Mutex::new(crate::midi::MidiEngine::new()));
        let output = crate::midi::MidiOutput::Local(engine);
        let sync_counter = Arc::new(crate::midi::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter);

        let mut all = crate::midi::delay::build_channel_requests(0);
        all.extend(crate::midi::delay::build_aux_requests(0));
        all.extend(crate::midi::delay::build_bus_requests(7));
        all.extend(crate::midi::delay::build_master_requests());
        assert_eq!(all.len(), 11); // 4 input + 2 aux + 2 bus + 3 master

        scheduler.enqueue_batch(all.clone(), 1).await;

        let st = scheduler.state.lock().await;
        assert!(st.q0.is_empty());
        assert_eq!(st.q1.len(), 11);
        assert_eq!(st.q1.iter().cloned().collect::<Vec<_>>(), all);
        drop(st);

        assert!(crate::midi::delay::build_channel_requests(60).is_empty());
        assert!(crate::midi::delay::build_aux_requests(8).is_empty());
        assert!(crate::midi::delay::build_bus_requests(8).is_empty());
    }

    #[tokio::test]
    async fn test_stereo_delay_control_step_enqueues_lr_time_and_individual_on() {
        use crate::midi::delay::{CMD_STEREO_ON, CMD_STEREO_TIME};

        let state = Arc::new(RwLock::new(GlobalState::new()));
        let engine = Arc::new(Mutex::new(crate::midi::MidiEngine::new()));
        let output = crate::midi::MidiOutput::Local(engine);
        let sync_counter = Arc::new(crate::midi::SyncCounter::new());
        let scheduler = Arc::new(MidiScheduler::new(10, output, sync_counter));

        // Master Time envia L (ch=0) e R (ch=1) em Q0
        let partner = apply_control_step(&state, &scheduler, CMD_STEREO_TIME, 0, 614.0).await;
        assert_eq!(partner, None);
        {
            let st = scheduler.state.lock().await;
            assert_eq!(st.q0.len(), 2);
            assert_eq!(
                st.q0[0],
                vec![0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x01, 0x00, 0x00, 0x00, 0x04, 0x66, 0xF7]
            );
            assert_eq!(
                st.q0[1],
                vec![0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x01, 0x01, 0x00, 0x00, 0x04, 0x66, 0xF7]
            );
        }

        // Master R On envia apenas ch=1 em Q0 e não altera Master L
        apply_control_step(&state, &scheduler, CMD_STEREO_ON, 1, 1.0).await;
        {
            let st = scheduler.state.lock().await;
            assert_eq!(st.q0.len(), 3);
            assert_eq!(
                st.q0[2],
                vec![0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0xF7]
            );
        }
        let g = state.read().await;
        assert!(!g.master.delay.on);
        assert!(g.master.delay.on_r);
        assert_eq!(g.master.delay.time, 614.0);
    }

    #[test]
    fn test_dedupe_batch_items_unifies_delay_channel_aliases() {
        use crate::midi::delay::{CMD_AUX_TIME, CMD_STEREO_ON};

        let items = vec![
            serde_json::json!({ "kind": "control", "type": CMD_AUX_TIME, "channel": 0, "value": 10.0 }),
            serde_json::json!({ "kind": "control", "type": CMD_AUX_TIME, "channel": 36, "value": 48.0 }),
            serde_json::json!({ "kind": "control", "type": CMD_STEREO_ON, "channel": 52, "value": 0.0 }),
            serde_json::json!({ "kind": "control", "type": CMD_STEREO_ON, "channel": 0, "value": 1.0 }),
        ];

        let deduped = dedupe_batch_items(items);
        assert_eq!(deduped.len(), 2);
        assert_eq!(deduped[0]["value"], 48.0);
        assert_eq!(deduped[1]["value"], 1.0);
    }
}
