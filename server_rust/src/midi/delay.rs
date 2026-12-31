//! Módulo de Input Delay da Yamaha 01V96 (`kInputDelay/*`, elemento `0x21` / `33`).
//!
//! Endereço SysEx validado em hardware real (`docs/mapeamento_de_comandos.md`):
//! - Change:  `F0 43 10 3E 7F 01 21 {param} {chIdx} {V3} {V2} {V1} {V0} F7` (14 bytes)
//! - Request: `F0 43 30 3E 7F 01 21 {param} {chIdx} F7` (10 bytes)
//!
//! Canais:
//! - `0..=31`  → Inputs CH 1–32 (ST IN 1–4 não possuem Input Delay na 01V96)

use super::protocol::{
    Converter, ParsedMidi, build_request, bytes_to_fader, bytes_to_on, bytes_to_signed, cc,
};

pub const INPUT_DELAY_SECTION: u8 = 127;
pub const INPUT_DELAY_GROUP: u8 = 1;
pub const INPUT_DELAY_ELEMENT: u8 = 33; // 0x21

pub const CMD_ON: &str = "kInputDelay/kInDelayOn";
pub const CMD_MIX: &str = "kInputDelay/kInDelayMix";
pub const CMD_FB_GAIN: &str = "kInputDelay/kInDelayFBGain";
pub const CMD_TIME: &str = "kInputDelay/kInDelayTime";

pub const INPUT_DELAY_COMMANDS: [&str; 4] = [CMD_ON, CMD_MIX, CMD_FB_GAIN, CMD_TIME];

pub const MIX_MIN: f64 = -100.0;
pub const MIX_MAX: f64 = 100.0;
pub const FB_GAIN_MIN: f64 = -99.0;
pub const FB_GAIN_MAX: f64 = 99.0;
pub const TIME_MIN_SAMPLES: f64 = 0.0;
/// `904.2 ms * 48 kHz = 43401.6` → `43402` samples.
pub const TIME_MAX_SAMPLES: f64 = 43402.0;

pub const MAX_INPUT_DELAY_CHANNEL: usize = 31;

pub fn is_input_delay(msg_type: &str) -> bool {
    INPUT_DELAY_COMMANDS.contains(&msg_type)
}

pub fn is_valid_channel(channel: usize) -> bool {
    channel <= MAX_INPUT_DELAY_CHANNEL
}

/// Conversor SysEx apropriado para cada comando de Input Delay.
///
/// `Converter::Fader` mascara apenas 10 bits (`0..=1023`), portanto `kInDelayTime`
/// (até `43402` samples) precisa de `Converter::Signed` (28 bits completos).
pub fn converter(msg_type: &str) -> Option<Converter> {
    match msg_type {
        CMD_ON => Some(Converter::On),
        CMD_MIX | CMD_FB_GAIN | CMD_TIME => Some(Converter::Signed),
        _ => None,
    }
}

/// Sanitiza valores de `kInputDelay/*` para as faixas válidas da 01V96.
/// Outros `msg_type` passam intactos.
pub fn clamp_value(msg_type: &str, value: f64) -> f64 {
    if !is_input_delay(msg_type) {
        return value;
    }
    if !value.is_finite() {
        return 0.0;
    }
    let clamped = match msg_type {
        CMD_ON => {
            if value > 0.0 {
                1.0
            } else {
                0.0
            }
        }
        CMD_MIX => value.round().clamp(MIX_MIN, MIX_MAX),
        CMD_FB_GAIN => value.round().clamp(FB_GAIN_MIN, FB_GAIN_MAX),
        CMD_TIME => value.round().clamp(TIME_MIN_SAMPLES, TIME_MAX_SAMPLES),
        _ => value,
    };
    if clamped == 0.0 { 0.0 } else { clamped }
}

/// Parseia mensagens SysEx de Input Delay (`7F 01 21 00..03`).
/// Apenas canais de entrada `0..=31` (CH 1–32) possuem Input Delay na 01V96.
pub fn parse_input_delay_message(
    section: u8,
    group: u8,
    element: u8,
    parameter: u8,
    channel: usize,
    data_bytes: &[u8],
) -> Option<ParsedMidi> {
    if section != INPUT_DELAY_SECTION
        || group != INPUT_DELAY_GROUP
        || element != INPUT_DELAY_ELEMENT
        || !is_valid_channel(channel)
        || data_bytes.len() != 4
    {
        return None;
    }

    match parameter {
        0 => cc(
            CMD_ON,
            channel,
            if bytes_to_on(data_bytes) { 1.0 } else { 0.0 },
        ),
        1 => cc(CMD_MIX, channel, bytes_to_signed(data_bytes) as f64),
        2 => cc(CMD_FB_GAIN, channel, bytes_to_signed(data_bytes) as f64),
        3 => cc(CMD_TIME, channel, bytes_to_fader(data_bytes) as f64),
        _ => None,
    }
}

/// Monta os 4 requests SysEx de Input Delay para um canal (`0..=31`).
pub fn build_channel_requests(channel: u8) -> Vec<Vec<u8>> {
    if !is_valid_channel(channel as usize) {
        return Vec::new();
    }
    INPUT_DELAY_COMMANDS
        .iter()
        .filter_map(|cmd| build_request(cmd, channel))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::midi::protocol::{build_change, parse_message};

    #[test]
    fn roundtrip_matches_real_01v96_monitor_dumps() {
        let cases: &[(&str, u8, f64, Converter, [u8; 14], usize)] = &[
            (
                CMD_TIME,
                0,
                5.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x03, 0x00, 0x00, 0x00, 0x00, 0x05, 0xF7],
                0,
            ),
            (
                CMD_TIME,
                0,
                48.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x03, 0x00, 0x00, 0x00, 0x00, 0x30, 0xF7],
                0,
            ),
            (
                CMD_TIME,
                0,
                206.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x03, 0x00, 0x00, 0x00, 0x01, 0x4E, 0xF7],
                0,
            ),
            (
                CMD_MIX,
                0,
                99.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x01, 0x00, 0x00, 0x00, 0x00, 0x63, 0xF7],
                0,
            ),
            (
                CMD_MIX,
                0,
                -1.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x01, 0x00, 0x7F, 0x7F, 0x7F, 0x7F, 0xF7],
                0,
            ),
            (
                CMD_MIX,
                0,
                -100.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x01, 0x00, 0x7F, 0x7F, 0x7F, 0x1C, 0xF7],
                0,
            ),
            (
                CMD_FB_GAIN,
                0,
                -39.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x02, 0x00, 0x7F, 0x7F, 0x7F, 0x59, 0xF7],
                0,
            ),
            (
                CMD_FB_GAIN,
                0,
                99.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x02, 0x00, 0x00, 0x00, 0x00, 0x63, 0xF7],
                0,
            ),
            (
                CMD_FB_GAIN,
                0,
                0.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF7],
                0,
            ),
            (
                CMD_ON,
                0,
                1.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7],
                0,
            ),
            (
                CMD_ON,
                0,
                0.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0xF7],
                0,
            ),
        ];

        for &(cmd, ch, val, conv, expected, expected_global_ch) in cases {
            let built = build_change(cmd, ch, val, conv).expect("build_change");
            assert_eq!(built.as_slice(), &expected, "cmd={} ch={} val={}", cmd, ch, val);

            match parse_message(&expected).expect("parse_message") {
                ParsedMidi::ControlChange {
                    msg_type,
                    channel,
                    value,
                } => {
                    assert_eq!(msg_type, cmd);
                    assert_eq!(channel, expected_global_ch);
                    assert_eq!(value, val);
                }
                other => panic!("unexpected parsed variant: {:?}", other),
            }
        }

        // Teto 904.2 ms (@ 48 kHz) = 43402 samples (precisa dos 28 bits completos).
        let max_pkt = build_change(CMD_TIME, 0, TIME_MAX_SAMPLES, Converter::Signed)
            .expect("max time packet");
        match parse_message(&max_pkt).expect("parse max time") {
            ParsedMidi::ControlChange {
                msg_type,
                channel,
                value,
            } => {
                assert_eq!(msg_type, CMD_TIME);
                assert_eq!(channel, 0);
                assert_eq!(value, TIME_MAX_SAMPLES);
            }
            other => panic!("unexpected parsed variant: {:?}", other),
        }
    }

    #[test]
    fn element_33_is_delay_and_element_32_stays_eq() {
        let delay_msg = [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x01, 0x00, 0x00, 0x00, 0x00, 0x32, 0xF7];
        match parse_message(&delay_msg).expect("parse element 33") {
            ParsedMidi::ControlChange { msg_type, channel, value } => {
                assert_eq!(msg_type, CMD_MIX);
                assert_eq!(channel, 0);
                assert_eq!(value, 50.0);
            }
            other => panic!("element 33 parsed unexpectedly: {:?}", other),
        }

        let eq_msg = [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x20, 0x0F, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7];
        match parse_message(&eq_msg).expect("parse element 32") {
            ParsedMidi::ControlChange { msg_type, channel, value } => {
                assert_eq!(msg_type, "kInputEQ/kEQOn");
                assert_eq!(channel, 0);
                assert_eq!(value, 1.0);
            }
            other => panic!("element 32 parsed unexpectedly: {:?}", other),
        }
    }

    #[test]
    fn rejects_invalid_channel_truncated_payload_and_unknown_param() {
        assert!(!is_valid_channel(32));
        assert!(!is_valid_channel(60));
        assert!(is_valid_channel(0));
        assert!(is_valid_channel(31));

        // Canal 32 (ST IN) e payload truncado/longo devem ser rejeitados.
        assert!(parse_input_delay_message(127, 1, 33, 0, 32, &[0, 0, 0, 1]).is_none());
        assert!(parse_input_delay_message(127, 1, 33, 0, 0, &[0, 0, 1]).is_none());
        assert!(parse_input_delay_message(127, 1, 33, 1, 0, &[]).is_none());
        assert!(parse_input_delay_message(127, 1, 33, 3, 0, &[0, 0, 0, 0, 1]).is_none());
        assert!(parse_input_delay_message(127, 1, 33, 4, 0, &[0, 0, 0, 1]).is_none());

        // Elemento 33 com parameter=0x0F não deve voltar a ser interpretado como EQ.
        let invalid_param_msg = [
            0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x21, 0x0F, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7,
        ];
        assert!(parse_message(&invalid_param_msg).is_none());
    }

    #[test]
    fn build_channel_requests_and_clamp_value() {
        let ch0 = build_channel_requests(0);
        assert_eq!(ch0.len(), 4);
        assert_eq!(ch0[0], vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x21, 0x00, 0x00, 0xF7]);
        assert_eq!(ch0[1], vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x21, 0x01, 0x00, 0xF7]);
        assert_eq!(ch0[2], vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x21, 0x02, 0x00, 0xF7]);
        assert_eq!(ch0[3], vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x21, 0x03, 0x00, 0xF7]);

        assert!(build_channel_requests(32).is_empty());
        assert!(build_channel_requests(60).is_empty());

        assert_eq!(clamp_value(CMD_ON, 5.0), 1.0);
        assert_eq!(clamp_value(CMD_ON, -1.0), 0.0);
        assert_eq!(clamp_value(CMD_MIX, 150.0), 100.0);
        assert_eq!(clamp_value(CMD_MIX, -150.0), -100.0);
        assert_eq!(clamp_value(CMD_FB_GAIN, 120.0), 99.0);
        assert_eq!(clamp_value(CMD_FB_GAIN, -120.0), -99.0);
        assert_eq!(clamp_value(CMD_TIME, 99999.0), TIME_MAX_SAMPLES);
        assert_eq!(clamp_value(CMD_TIME, -5.0), 0.0);
        assert_eq!(clamp_value("kInputFader/kFader", 512.0), 512.0);

        for cmd in [CMD_ON, CMD_MIX, CMD_FB_GAIN, CMD_TIME] {
            assert_eq!(clamp_value(cmd, f64::NAN), 0.0);
            assert_eq!(clamp_value(cmd, f64::INFINITY), 0.0);
            assert_eq!(clamp_value(cmd, f64::NEG_INFINITY), 0.0);
        }

        for cmd in [CMD_MIX, CMD_FB_GAIN, CMD_TIME] {
            let val = clamp_value(cmd, -0.4);
            assert_eq!(val, 0.0);
            assert!(!val.is_sign_negative(), "cmd={} retornou -0.0", cmd);
        }
    }
}
