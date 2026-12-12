//! Mapeamento único de canal MIDI da 01V96 para índice local.
//!
//! A mesma conversão aparecia espalhada em `state.rs` e `ramp.rs`. Ter uma
//! fonte única evita que chaves de estado e chaves de rampa/eco divirjam.
//!
//! - Inputs: canais 60..=67 são os canais 33..40 → 32..=39.
//! - AUX (mixes): canais 36..=43 → 0..=7.
//! - Bus: canais 44..=51 → 0..=7.
//!
//! Master (52) e Stereo não são remapeados aqui: quem chama decide.

/// Canal de entrada local: `60..=67` vira `32..=39`; o resto passa direto.
pub fn input_local(channel: usize) -> usize {
    if (60..=67).contains(&channel) {
        32 + (channel - 60)
    } else {
        channel
    }
}

/// AUX/mix local: `36..=43` vira `0..=7`; o resto passa direto.
pub fn aux_local(channel: usize) -> usize {
    if (36..=43).contains(&channel) {
        channel - 36
    } else {
        channel
    }
}

/// Bus local: `44..=51` vira `0..=7`; o resto passa direto.
pub fn bus_local(channel: usize) -> usize {
    if (44..=51).contains(&channel) {
        channel - 44
    } else {
        channel
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_channel_ranges() {
        assert_eq!(input_local(0), 0);
        assert_eq!(input_local(31), 31);
        assert_eq!(input_local(60), 32);
        assert_eq!(input_local(67), 39);
        assert_eq!(input_local(32), 32);
        assert_eq!(input_local(52), 52);

        assert_eq!(aux_local(36), 0);
        assert_eq!(aux_local(43), 7);
        assert_eq!(aux_local(7), 7);

        assert_eq!(bus_local(44), 0);
        assert_eq!(bus_local(51), 7);
        assert_eq!(bus_local(9), 9);
    }
}
