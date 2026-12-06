use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::Mutex;
use tokio::time::MissedTickBehavior;

/// Limite rígido da fila de telemetria (meters, prioridade 2) para impedir
/// crescimento ilimitado de memória quando o produtor é mais rápido que o tick.
const MAX_Q2_LEN: usize = 16;

pub struct SchedulerState {
    pub q0: VecDeque<Vec<u8>>,
    pub q1: VecDeque<Vec<u8>>,
    pub q2: VecDeque<Vec<u8>>,
    pub is_running: bool,
    pub total_processed: usize,
    pub tick_ms: u64,
}

impl SchedulerState {
    pub fn new(tick_ms: u64) -> Self {
        Self {
            q0: VecDeque::new(),
            q1: VecDeque::new(),
            q2: VecDeque::new(),
            is_running: false,
            total_processed: 0,
            tick_ms,
        }
    }
}

pub struct MidiScheduler {
    pub state: Arc<Mutex<SchedulerState>>,
    output: super::MidiOutput,
    #[allow(dead_code)]
    sync_counter: Arc<super::SyncCounter>,
}

impl MidiScheduler {
    pub fn new(
        tick_ms: u64,
        output: super::MidiOutput,
        sync_counter: Arc<super::SyncCounter>,
    ) -> Self {
        Self {
            state: Arc::new(Mutex::new(SchedulerState::new(tick_ms))),
            output,
            sync_counter,
        }
    }

    pub async fn enqueue_batch(&self, items: Vec<Vec<u8>>, priority: u8) {
        if items.is_empty() {
            return;
        }
        let mut state = self.state.lock().await;
        match priority {
            0 => {
                for bytes in items {
                    if let Some(addr) = Self::extract_address(&bytes)
                        && let Some(idx) = state
                            .q0
                            .iter()
                            .position(|i| Self::extract_address(i) == Some(addr.clone()))
                    {
                        state.q0[idx] = bytes;
                        continue;
                    }
                    state.q0.push_back(bytes);
                }
            }
            1 => {
                state.q1.extend(items);
            }
            2 if state.q0.is_empty() && state.q1.is_empty() && state.q2.is_empty() => {
                state.q2.extend(items.into_iter().take(MAX_Q2_LEN));
            }
            _ => {}
        }
    }

    pub async fn enqueue(&self, bytes: Vec<u8>, priority: u8) -> bool {
        if bytes.is_empty() {
            return false;
        }
        let mut state = self.state.lock().await;
        match priority {
            0 => {
                if let Some(addr) = Self::extract_address(&bytes)
                    && let Some(idx) = state
                        .q0
                        .iter()
                        .position(|i| Self::extract_address(i) == Some(addr.clone()))
                {
                    state.q0[idx] = bytes;
                    return true;
                }
                state.q0.push_back(bytes);
                true
            }
            1 => {
                state.q1.push_back(bytes);
                true
            }
            2 => {
                if !state.q0.is_empty() || !state.q1.is_empty() || state.q2.len() >= MAX_Q2_LEN {
                    return false;
                }
                state.q2.push_back(bytes);
                true
            }
            _ => false,
        }
    }

    /// Enfileira o lote completo de telemetria (`q2`) apenas se `q0`, `q1` e `q2` estiverem vazias.
    /// Retorna `true` quando o lote foi aceito, evitando que um envio bloqueado por `q0`/`q1`
    /// faça o caller aguardar um ciclo inteiro de renovação sem enviar.
    pub async fn enqueue_q2_batch(&self, items: Vec<Vec<u8>>) -> bool {
        if items.is_empty() {
            return true;
        }
        let mut state = self.state.lock().await;
        if state.q0.is_empty() && state.q1.is_empty() && state.q2.is_empty() {
            state.q2.extend(items.into_iter().take(MAX_Q2_LEN));
            true
        } else {
            false
        }
    }

    fn extract_address(bytes: &[u8]) -> Option<String> {
        if bytes.len() >= 6 && bytes[0] == 0xF0 && bytes[1] == 0x43 {
            let sub_status = bytes[2] & 0xF0;
            let dev = bytes[3] & 0x0F;
            if (sub_status == 0x10 || sub_status == 0x30) && bytes.len() >= 9 {
                let addr = &bytes[4..9];
                return Some(format!("P-{}-{:?}", dev, addr));
            }
            let addr = &bytes[4..7];
            return Some(format!("O-{}-{:?}", dev, addr));
        }
        None
    }

    pub async fn start(&self) {
        let mut state_lock = self.state.lock().await;
        if state_lock.is_running {
            return;
        }
        state_lock.is_running = true;
        let tick_ms = state_lock.tick_ms;
        drop(state_lock);

        let state_clone = Arc::clone(&self.state);
        let output = self.output.clone();

        tokio::spawn(async move {
            let mut interval = tokio::time::interval(Duration::from_millis(tick_ms));
            // Garante intervalo real mínimo de `tick_ms` entre pacotes consecutivos,
            // impedindo rajadas (Burst) após atrasos de CPU/I/O ou longo uptime.
            interval.set_missed_tick_behavior(MissedTickBehavior::Delay);

            loop {
                interval.tick().await;
                let mut state = state_clone.lock().await;
                if !state.is_running {
                    break;
                }

                let packet = if let Some(p) = state.q0.pop_front() {
                    Some(p)
                } else if let Some(p) = state.q1.pop_front() {
                    Some(p)
                } else {
                    state.q2.pop_front()
                };

                if let Some(p) = packet {
                    drop(state);
                    // A Yamaha 01V96 não ecoa Parameter Changes (0x10) via USB-MIDI;
                    // não incrementar sync_counter evita descartar respostas legítimas no RX.
                    output.send(&p).await;
                    let mut st = state_clone.lock().await;
                    st.total_processed += 1;
                    if st.total_processed % 100 == 0 {
                        // tracing::info!("📤 [Scheduler] {} processados (Q0:{}, Q1:{}, Q2:{})",
                        //    st.total_processed, st.q0.len(), st.q1.len(), st.q2.len());
                    }
                }
            }
        });
    }

    pub async fn clear(&self, priority: Option<u8>) {
        let mut state = self.state.lock().await;
        match priority {
            Some(0) => state.q0.clear(),
            Some(1) => state.q1.clear(),
            Some(2) => state.q2.clear(),
            _ => {
                state.q0.clear();
                state.q1.clear();
                state.q2.clear();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn test_scheduler_priority() {
        let engine = Arc::new(Mutex::new(super::super::MidiEngine::new()));
        let output = super::super::MidiOutput::Local(engine);
        let sync_counter = Arc::new(super::super::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter);

        scheduler.enqueue(vec![0x02], 2).await;
        scheduler.enqueue(vec![0x01], 1).await;
        scheduler
            .enqueue(
                vec![0xF0, 0x43, 0x10, 0x3E, 0x01, 0x02, 0x03, 0x04, 0x05, 0xF7],
                0,
            )
            .await;

        scheduler.start().await;
        tokio::time::sleep(Duration::from_millis(100)).await;
        {
            let mut st = scheduler.state.lock().await;
            st.is_running = false;
        }
    }

    #[tokio::test]
    async fn test_q2_respects_max_capacity() {
        let engine = Arc::new(Mutex::new(super::super::MidiEngine::new()));
        let output = super::super::MidiOutput::Local(engine);
        let sync_counter = Arc::new(super::super::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter);

        for i in 0..100u8 {
            scheduler.enqueue(vec![0xF0, i, 0xF7], 2).await;
        }

        let st = scheduler.state.lock().await;
        assert_eq!(st.q2.len(), MAX_Q2_LEN);
    }

    #[tokio::test]
    async fn test_enqueue_q2_batch_respects_q0_q1_priority() {
        let engine = Arc::new(Mutex::new(super::super::MidiEngine::new()));
        let output = super::super::MidiOutput::Local(engine);
        let sync_counter = Arc::new(super::super::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter);

        scheduler.enqueue(vec![0xF0, 0x01, 0xF7], 0).await;
        assert!(!scheduler.enqueue_q2_batch(vec![vec![0xF0, 0x02, 0xF7]]).await);

        scheduler.clear(Some(0)).await;
        assert!(scheduler.enqueue_q2_batch(vec![vec![0xF0, 0x02, 0xF7], vec![0xF0, 0x03, 0xF7]]).await);
        // Não sobrepõe enquanto q2 ainda tem itens pendentes
        assert!(!scheduler.enqueue_q2_batch(vec![vec![0xF0, 0x04, 0xF7]]).await);

        let st = scheduler.state.lock().await;
        assert_eq!(st.q2.len(), 2);
    }

    #[tokio::test]
    async fn test_scheduler_delay_prevents_burst_after_stall() {
        let engine = Arc::new(Mutex::new(super::super::MidiEngine::new()));
        let output = super::super::MidiOutput::Local(engine);
        let sync_counter = Arc::new(super::super::SyncCounter::new());
        let scheduler = MidiScheduler::new(10, output, sync_counter.clone());

        scheduler.start().await;

        // Simula contenção de lock por 200ms (20 ticks atrasados)
        {
            let _guard = scheduler.state.lock().await;
            tokio::time::sleep(Duration::from_millis(200)).await;
        }

        // Enfileira 10 pacotes em q1 e mede o tempo mínimo de drenagem
        let batch: Vec<Vec<u8>> = (0..10u8)
            .map(|i| vec![0xF0, 0x43, 0x10, 0x3E, i, 0xF7])
            .collect();
        let start = std::time::Instant::now();
        scheduler.enqueue_batch(batch, 1).await;

        loop {
            tokio::time::sleep(Duration::from_millis(5)).await;
            let st = scheduler.state.lock().await;
            if st.q1.is_empty() {
                break;
            }
        }
        let elapsed = start.elapsed();

        {
            let mut st = scheduler.state.lock().await;
            st.is_running = false;
        }

        // Em modo Burst, 10 pacotes sairiam em < 5ms; em modo Delay, levam >= 80ms
        assert!(
            elapsed >= Duration::from_millis(70),
            "Scheduler drenou rápido demais ({:?}), indicando Burst indevido",
            elapsed
        );
        // Envios 0x10 não devem mais incrementar sync_counter
        assert!(!sync_counter.should_ignore());
    }
}
