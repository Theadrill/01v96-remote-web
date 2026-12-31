//! Módulo de Delay da Yamaha 01V96 (Input Delay CH 1–32 e Output Delay AUX/BUS/Master).
//!
//! Endereços SysEx validados em hardware real (`docs/mapeamento_de_comandos.md`):
//! - Change:  `F0 43 10 3E 7F 01 {elem} {param} {chIdx} {V3} {V2} {V1} {V0} F7` (14 bytes)
//! - Request: `F0 43 30 3E 7F 01 {elem} {param} {chIdx} F7` (10 bytes)
//!
//! - Input Delay (`0x21` / `33`): CH 1–32 (`0..=31`), `0..=43402` samples (`904.2 ms`).
//!   ST IN 1–4 não possuem Delay na 01V96.
//! - AUX Delay (`0x3D` / `61`): AUX 1–8 (`0..=7`, globais `36..=43`), `0..=29102` (`606.3 ms`).
//! - BUS Delay (`0x2F` / `47`): BUS 1–8 (`0..=7`, globais `44..=51`), `0..=29102` (`606.3 ms`).
//! - Stereo/Master Delay (`0x53` / `83`): `0` = L, `1` = R (`On` individual, `Time` compartilhado).

use super::protocol::{
    Converter, ParsedMidi, build_request, bytes_to_fader, bytes_to_on, bytes_to_signed, cc,
};

pub const INPUT_DELAY_SECTION: u8 = 127;
pub const INPUT_DELAY_GROUP: u8 = 1;
pub const INPUT_DELAY_ELEMENT: u8 = 33; // 0x21
pub const BUS_DELAY_ELEMENT: u8 = 47; // 0x2F
pub const AUX_DELAY_ELEMENT: u8 = 61; // 0x3D
pub const STEREO_DELAY_ELEMENT: u8 = 83; // 0x53

pub const CMD_ON: &str = "kInputDelay/kInDelayOn";
pub const CMD_MIX: &str = "kInputDelay/kInDelayMix";
pub const CMD_FB_GAIN: &str = "kInputDelay/kInDelayFBGain";
pub const CMD_TIME: &str = "kInputDelay/kInDelayTime";

pub const CMD_AUX_ON: &str = "kAUXDelay/kOutDelayOn";
pub const CMD_AUX_TIME: &str = "kAUXDelay/kOutDelayTime";
pub const CMD_BUS_ON: &str = "kBusDelay/kOutDelayOn";
pub const CMD_BUS_TIME: &str = "kBusDelay/kOutDelayTime";
pub const CMD_STEREO_ON: &str = "kStereoDelay/kOutDelayOn";
pub const CMD_STEREO_TIME: &str = "kStereoDelay/kOutDelayTime";

pub const INPUT_DELAY_COMMANDS: [&str; 4] = [CMD_ON, CMD_MIX, CMD_FB_GAIN, CMD_TIME];
pub const OUTPUT_DELAY_COMMANDS: [&str; 6] = [
    CMD_AUX_ON,
    CMD_AUX_TIME,
    CMD_BUS_ON,
    CMD_BUS_TIME,
    CMD_STEREO_ON,
    CMD_STEREO_TIME,
];

pub const MIX_MIN: f64 = -100.0;
pub const MIX_MAX: f64 = 100.0;
pub const FB_GAIN_MIN: f64 = -99.0;
pub const FB_GAIN_MAX: f64 = 99.0;
pub const TIME_MIN_SAMPLES: f64 = 0.0;
/// `904.2 ms * 48 kHz = 43401.6` → `43402` samples.
pub const TIME_MAX_SAMPLES: f64 = 43402.0;
/// `606.3 ms * 48 kHz = 29102.4` → `29102` samples (AUX, BUS e Master).
pub const OUT_TIME_MAX_SAMPLES: f64 = 29102.0;

pub const MAX_INPUT_DELAY_CHANNEL: usize = 31;

pub fn is_input_delay(msg_type: &str) -> bool {
    INPUT_DELAY_COMMANDS.contains(&msg_type)
}

pub fn is_output_delay(msg_type: &str) -> bool {
    OUTPUT_DELAY_COMMANDS.contains(&msg_type)
}

pub fn is_delay(msg_type: &str) -> bool {
    is_input_delay(msg_type) || is_output_delay(msg_type)
}

pub fn is_delay_time(msg_type: &str) -> bool {
    matches!(
        msg_type,
        CMD_TIME | CMD_AUX_TIME | CMD_BUS_TIME | CMD_STEREO_TIME
    )
}

pub fn is_valid_channel(channel: usize) -> bool {
    channel <= MAX_INPUT_DELAY_CHANNEL
}

pub fn is_valid_channel_for(msg_type: &str, channel: usize) -> bool {
    if is_input_delay(msg_type) {
        return is_valid_channel(channel);
    }
    match msg_type {
        CMD_AUX_ON | CMD_AUX_TIME => channel <= 7 || (36..=43).contains(&channel),
        CMD_BUS_ON | CMD_BUS_TIME => channel <= 7 || (44..=51).contains(&channel),
        CMD_STEREO_ON | CMD_STEREO_TIME => channel == 0 || channel == 1 || channel == 52,
        _ => false,
    }
}

/// Normaliza aliases aceitos (`0..=7` em AUX/BUS, `52` em Master L e `1`/`52` em Master Time)
/// para o mesmo ID canônico emitido pelo parser físico (`36..=43`, `44..=51`, `0`/`1`).
pub fn canonical_channel(msg_type: &str, channel: usize) -> usize {
    match msg_type {
        CMD_AUX_ON | CMD_AUX_TIME if channel <= 7 => 36 + channel,
        CMD_BUS_ON | CMD_BUS_TIME if channel <= 7 => 44 + channel,
        CMD_STEREO_ON if channel == 52 => 0,
        CMD_STEREO_TIME => 0,
        _ => channel,
    }
}

/// Conversor SysEx apropriado para cada comando de Input/Output Delay.
///
/// `Converter::Fader` mascara apenas 10 bits (`0..=1023`), portanto tempos
/// (até `43402` / `29102` samples) precisam de `Converter::Signed` (28 bits completos).
pub fn converter(msg_type: &str) -> Option<Converter> {
    match msg_type {
        CMD_ON | CMD_AUX_ON | CMD_BUS_ON | CMD_STEREO_ON => Some(Converter::On),
        CMD_MIX
        | CMD_FB_GAIN
        | CMD_TIME
        | CMD_AUX_TIME
        | CMD_BUS_TIME
        | CMD_STEREO_TIME => Some(Converter::Signed),
        _ => None,
    }
}

/// Sanitiza valores de `k*Delay/*` para as faixas válidas da 01V96.
/// Outros `msg_type` passam intactos.
pub fn clamp_value(msg_type: &str, value: f64) -> f64 {
    if !is_delay(msg_type) {
        return value;
    }
    if !value.is_finite() {
        return 0.0;
    }
    let clamped = match msg_type {
        CMD_ON | CMD_AUX_ON | CMD_BUS_ON | CMD_STEREO_ON => {
            if value > 0.0 {
                1.0
            } else {
                0.0
            }
        }
        CMD_MIX => value.round().clamp(MIX_MIN, MIX_MAX),
        CMD_FB_GAIN => value.round().clamp(FB_GAIN_MIN, FB_GAIN_MAX),
        CMD_TIME => value.round().clamp(TIME_MIN_SAMPLES, TIME_MAX_SAMPLES),
        CMD_AUX_TIME | CMD_BUS_TIME | CMD_STEREO_TIME => {
            value.round().clamp(TIME_MIN_SAMPLES, OUT_TIME_MAX_SAMPLES)
        }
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

/// Parseia mensagens SysEx de Input Delay (`7F 01 21`) e Output Delay (`3D` AUX, `2F` BUS, `53` Stereo).
pub fn parse_delay_message(
    section: u8,
    group: u8,
    element: u8,
    parameter: u8,
    channel: usize,
    data_bytes: &[u8],
) -> Option<ParsedMidi> {
    if section != INPUT_DELAY_SECTION || group != INPUT_DELAY_GROUP || data_bytes.len() != 4 {
        return None;
    }

    match element {
        INPUT_DELAY_ELEMENT => {
            parse_input_delay_message(section, group, element, parameter, channel, data_bytes)
        }
        AUX_DELAY_ELEMENT if channel <= 7 => {
            parse_output_delay_pair(CMD_AUX_ON, CMD_AUX_TIME, 36 + channel, parameter, data_bytes)
        }
        BUS_DELAY_ELEMENT if channel <= 7 => {
            parse_output_delay_pair(CMD_BUS_ON, CMD_BUS_TIME, 44 + channel, parameter, data_bytes)
        }
        STEREO_DELAY_ELEMENT if channel <= 1 => {
            let target_ch = if parameter == 1 { 0 } else { channel };
            parse_output_delay_pair(CMD_STEREO_ON, CMD_STEREO_TIME, target_ch, parameter, data_bytes)
        }
        _ => None,
    }
}

fn parse_output_delay_pair(
    on_cmd: &str,
    time_cmd: &str,
    global_ch: usize,
    parameter: u8,
    data_bytes: &[u8],
) -> Option<ParsedMidi> {
    match parameter {
        0 => cc(
            on_cmd,
            global_ch,
            if bytes_to_on(data_bytes) { 1.0 } else { 0.0 },
        ),
        1 => cc(time_cmd, global_ch, bytes_to_fader(data_bytes) as f64),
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

/// Monta os 2 requests SysEx de Output Delay para um AUX (`0..=7`).
pub fn build_aux_requests(aux_local: u8) -> Vec<Vec<u8>> {
    if aux_local > 7 {
        return Vec::new();
    }
    [CMD_AUX_ON, CMD_AUX_TIME]
        .iter()
        .filter_map(|cmd| build_request(cmd, aux_local))
        .collect()
}

/// Monta os 2 requests SysEx de Output Delay para um BUS (`0..=7`).
pub fn build_bus_requests(bus_local: u8) -> Vec<Vec<u8>> {
    if bus_local > 7 {
        return Vec::new();
    }
    [CMD_BUS_ON, CMD_BUS_TIME]
        .iter()
        .filter_map(|cmd| build_request(cmd, bus_local))
        .collect()
}

/// Monta os 3 requests SysEx de Output Delay para o Master LR (`On L`, `On R`, `Time`).
pub fn build_master_requests() -> Vec<Vec<u8>> {
    [
        build_request(CMD_STEREO_ON, 0),
        build_request(CMD_STEREO_ON, 1),
        build_request(CMD_STEREO_TIME, 0),
    ]
    .into_iter()
    .flatten()
    .collect()
}

/// Monta os requests SysEx de Delay para os dois canais de um par recém-alterado.
/// Aceita `kInputPair/kPair` (`0..=31`), `kAUXPair/kPair` (`0..=7`) e `kBusPair/kPair` (`0..=7`).
pub fn build_pair_requests(pair_msg_type: &str, channel: u8) -> Vec<Vec<u8>> {
    let ch_a = channel & !1;
    let ch_b = ch_a.saturating_add(1);
    match pair_msg_type {
        "kInputPair/kPair" if ch_b <= MAX_INPUT_DELAY_CHANNEL as u8 => {
            let mut reqs = build_channel_requests(ch_a);
            reqs.extend(build_channel_requests(ch_b));
            reqs
        }
        "kAUXPair/kPair" if ch_b <= 7 => {
            let mut reqs = build_aux_requests(ch_a);
            reqs.extend(build_aux_requests(ch_b));
            reqs
        }
        "kBusPair/kPair" if ch_b <= 7 => {
            let mut reqs = build_bus_requests(ch_a);
            reqs.extend(build_bus_requests(ch_b));
            reqs
        }
        _ => Vec::new(),
    }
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

    #[test]
    fn output_delay_roundtrip_matches_real_01v96_monitor_dumps() {
        let cases: &[(&str, u8, f64, Converter, [u8; 14], usize)] = &[
            // AUX 2 (chIdx=0x01, global=37): 11.6 ms (0x04 0x2D = 557) & ON=1
            (
                CMD_AUX_TIME,
                1,
                557.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x3D, 0x01, 0x01, 0x00, 0x00, 0x04, 0x2D, 0xF7],
                37,
            ),
            (
                CMD_AUX_ON,
                1,
                1.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x3D, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0xF7],
                37,
            ),
            // AUX 4 (chIdx=0x03, global=39): 0.1 ms (5)
            (
                CMD_AUX_TIME,
                3,
                5.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x3D, 0x01, 0x03, 0x00, 0x00, 0x00, 0x05, 0xF7],
                39,
            ),
            // BUS 8 (chIdx=0x07, global=51): 1.0 ms (0x30 = 48) & ON=1
            (
                CMD_BUS_TIME,
                7,
                48.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x2F, 0x01, 0x07, 0x00, 0x00, 0x00, 0x30, 0xF7],
                51,
            ),
            (
                CMD_BUS_ON,
                7,
                1.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x2F, 0x00, 0x07, 0x00, 0x00, 0x00, 0x01, 0xF7],
                51,
            ),
            // Master L (0) e Master R (1): Time 12.8 ms (0x04 0x66 = 614, normalizado para ch=0) & On individual (0/1)
            (
                CMD_STEREO_TIME,
                0,
                614.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x01, 0x00, 0x00, 0x00, 0x04, 0x66, 0xF7],
                0,
            ),
            (
                CMD_STEREO_TIME,
                1,
                614.0,
                Converter::Signed,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x01, 0x01, 0x00, 0x00, 0x04, 0x66, 0xF7],
                0,
            ),
            (
                CMD_STEREO_ON,
                0,
                1.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7],
                0,
            ),
            (
                CMD_STEREO_ON,
                1,
                1.0,
                Converter::On,
                [0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, 0x53, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0xF7],
                1,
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

        // Teto 606.3 ms (@ 48 kHz) = 29102 samples
        for cmd in [CMD_AUX_TIME, CMD_BUS_TIME, CMD_STEREO_TIME] {
            assert_eq!(clamp_value(cmd, 99999.0), OUT_TIME_MAX_SAMPLES);
            assert_eq!(clamp_value(cmd, -10.0), 0.0);
            let max_pkt = build_change(cmd, 0, OUT_TIME_MAX_SAMPLES, Converter::Signed)
                .expect("max out time packet");
            match parse_message(&max_pkt).expect("parse max out time") {
                ParsedMidi::ControlChange { msg_type, value, .. } => {
                    assert_eq!(msg_type, cmd);
                    assert_eq!(value, OUT_TIME_MAX_SAMPLES);
                }
                other => panic!("unexpected parsed variant: {:?}", other),
            }
        }

        // Builders (bytes exatos) e validações de canais inválidos
        assert_eq!(
            build_aux_requests(0),
            vec![
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x3D, 0x00, 0x00, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x3D, 0x01, 0x00, 0xF7],
            ]
        );
        assert!(build_aux_requests(8).is_empty());
        assert_eq!(
            build_bus_requests(7),
            vec![
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x2F, 0x00, 0x07, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x2F, 0x01, 0x07, 0xF7],
            ]
        );
        assert!(build_bus_requests(8).is_empty());
        assert_eq!(
            build_master_requests(),
            vec![
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x53, 0x00, 0x00, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x53, 0x00, 0x01, 0xF7],
                vec![0xF0, 0x43, 0x30, 0x3E, 0x7F, 0x01, 0x53, 0x01, 0x00, 0xF7],
            ]
        );
        assert!(parse_delay_message(127, 1, AUX_DELAY_ELEMENT, 0, 8, &[0, 0, 0, 1]).is_none());
        assert!(parse_delay_message(127, 1, BUS_DELAY_ELEMENT, 0, 8, &[0, 0, 0, 1]).is_none());
        assert!(parse_delay_message(127, 1, STEREO_DELAY_ELEMENT, 0, 2, &[0, 0, 0, 1]).is_none());
        assert!(parse_delay_message(127, 1, AUX_DELAY_ELEMENT, 1, 0, &[0, 0, 1]).is_none());

        // Output Delay só aceita parameters 0 (On) e 1 (Time)
        for elem in [AUX_DELAY_ELEMENT, BUS_DELAY_ELEMENT, STEREO_DELAY_ELEMENT] {
            let invalid_param = [
                0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x01, elem, 0x02, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7,
            ];
            assert!(parse_message(&invalid_param).is_none());
        }

        // Output Solo (group=3, element=47/0x2F) NÃO deve colidir com kBusDelay (group=1, element=47)
        let bus1_solo = [
            0xF0, 0x43, 0x10, 0x3E, 0x7F, 0x03, 0x2F, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0xF7,
        ];
        match parse_message(&bus1_solo).expect("parse bus solo") {
            ParsedMidi::ControlChange {
                msg_type,
                channel,
                value,
            } => {
                assert_eq!(msg_type, "kSetupSoloChOn/kSoloChOn");
                assert_eq!(channel, 48);
                assert_eq!(value, 1.0);
            }
            other => panic!("bus solo parsed unexpectedly: {:?}", other),
        }

        // Validação e normalização canônica de canais
        assert!(is_valid_channel_for(CMD_AUX_TIME, 36));
        assert!(!is_valid_channel_for(CMD_AUX_TIME, 44));
        assert!(is_valid_channel_for(CMD_BUS_TIME, 51));
        assert!(!is_valid_channel_for(CMD_BUS_TIME, 36));
        assert!(is_valid_channel_for(CMD_STEREO_ON, 52));
        assert!(is_valid_channel_for(CMD_STEREO_ON, 1));
        assert!(!is_valid_channel_for(CMD_STEREO_ON, 2));
        assert!(!is_valid_channel_for(CMD_STEREO_ON, 53));

        assert_eq!(canonical_channel(CMD_AUX_TIME, 0), 36);
        assert_eq!(canonical_channel(CMD_AUX_ON, 7), 43);
        assert_eq!(canonical_channel(CMD_AUX_TIME, 36), 36);
        assert_eq!(canonical_channel(CMD_BUS_TIME, 0), 44);
        assert_eq!(canonical_channel(CMD_BUS_ON, 7), 51);
        assert_eq!(canonical_channel(CMD_BUS_TIME, 51), 51);
        assert_eq!(canonical_channel(CMD_STEREO_ON, 52), 0);
        assert_eq!(canonical_channel(CMD_STEREO_ON, 0), 0);
        assert_eq!(canonical_channel(CMD_STEREO_ON, 1), 1);
        assert_eq!(canonical_channel(CMD_STEREO_TIME, 0), 0);
        assert_eq!(canonical_channel(CMD_STEREO_TIME, 1), 0);
        assert_eq!(canonical_channel(CMD_STEREO_TIME, 52), 0);
        assert_eq!(canonical_channel(CMD_TIME, 5), 5);

        // Requests de releitura ao parear/desparear
        assert_eq!(build_pair_requests("kInputPair/kPair", 1).len(), 8);
        assert_eq!(build_pair_requests("kInputPair/kPair", 0), build_pair_requests("kInputPair/kPair", 1));
        assert!(build_pair_requests("kInputPair/kPair", 32).is_empty());
        assert_eq!(build_pair_requests("kAUXPair/kPair", 3).len(), 4);
        assert!(build_pair_requests("kAUXPair/kPair", 8).is_empty());
        assert_eq!(build_pair_requests("kBusPair/kPair", 6).len(), 4);
        assert!(build_pair_requests("kBusPair/kPair", 8).is_empty());
        assert!(build_pair_requests("kOther/kPair", 0).is_empty());
    }
}
