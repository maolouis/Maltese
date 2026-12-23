//! 非 Windows 平台的媒体控制降级实现。
//!
//! Windows 版使用 SMTC（SystemMediaTransportControls）与系统音量峰值接口。
//! 非 Windows 上只读状态如实返回 `available = false`（前端轮询不弹错），
//! 所有播放控制/进度/音量写操作返回明确错误，绝不伪造成功。

#![allow(dead_code)]

use serde::Serialize;
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaSessionInfo {
    id: String,
    label: String,
    playing: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaState {
    available: bool,
    audio_active: bool,
    audio_peak: f32,
    playback_status: &'static str,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    thumbnail: Option<String>,
    position_ms: i64,
    duration_ms: i64,
    can_seek: bool,
    can_next: bool,
    can_previous: bool,
    shuffle_active: Option<bool>,
    can_shuffle: bool,
    repeat_mode: &'static str,
    can_repeat: bool,
    volume: f32,
    source_app: Option<String>,
    media_kind: &'static str,
    active_session_id: Option<String>,
    sessions: Vec<MediaSessionInfo>,
    updated_at: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AudioLevel {
    active: bool,
    peak: f32,
    updated_at: i64,
}

#[derive(Clone, Copy)]
pub(crate) enum MediaCommand {
    PlayPause,
    Next,
    Previous,
    ToggleShuffle,
    CycleRepeat,
}

const UNSUPPORTED_REASON: &str = "系统媒体控制依赖 Windows SMTC 接口，macOS 首版暂不支持（网易云媒体键亦未接入）";

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|value| value.as_millis() as i64)
        .unwrap_or(0)
}

fn unavailable_state() -> MediaState {
    MediaState {
        available: false,
        audio_active: false,
        audio_peak: 0.0,
        playback_status: "unavailable",
        title: None,
        artist: None,
        album: None,
        thumbnail: None,
        position_ms: 0,
        duration_ms: 0,
        can_seek: false,
        can_next: false,
        can_previous: false,
        shuffle_active: None,
        can_shuffle: false,
        repeat_mode: "none",
        can_repeat: false,
        volume: 0.0,
        source_app: None,
        media_kind: "unknown",
        active_session_id: None,
        sessions: Vec::new(),
        updated_at: now_ms(),
    }
}

pub(crate) fn get_state(_target: Option<String>) -> Result<MediaState, String> {
    Ok(unavailable_state())
}

pub(crate) fn get_audio_level() -> Result<AudioLevel, String> {
    Ok(AudioLevel {
        active: false,
        peak: 0.0,
        updated_at: now_ms(),
    })
}

pub(crate) fn run_command(
    _command: MediaCommand,
    _target: Option<String>,
) -> Result<MediaState, String> {
    Err(UNSUPPORTED_REASON.to_string())
}

pub(crate) fn seek(_position_ms: i64, _target: Option<String>) -> Result<MediaState, String> {
    Err(UNSUPPORTED_REASON.to_string())
}

pub(crate) fn set_volume(_level: f32) -> Result<MediaState, String> {
    Err(UNSUPPORTED_REASON.to_string())
}
