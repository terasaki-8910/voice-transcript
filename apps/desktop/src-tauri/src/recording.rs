// Audio recording, unlimited duration (SPEC.md > Audio recording).
//
// Captures natively via `cpal` rather than the webview's getUserMedia --
// researched before choosing: WebKitGTK (Linux) has no released Tauri
// version that enables media-stream capture (wry never turns on
// WebKitSettings:enable-media-stream nor wires a permission-request
// handler; still true in wry's unreleased 0.56 dev branch), so a
// webview-capture recorder would silently not work on Linux, one of this
// app's three formal targets. cpal (ALSA/WASAPI/CoreAudio) is the one
// implementation that is uniformly correct across macOS/Windows/Linux, and
// costs no extra macOS setup versus the webview route -- CoreAudio capture
// is gated by the exact same TCC/hardened-runtime mechanism either way (see
// Info.plist/Entitlements.plist next to this crate's Cargo.toml).
//
// Three sources (SPEC.md > Audio recording > Audio source): the microphone,
// the system's own output ("what you hear"), or both mixed into one track.
// System audio is not a second cpal API -- cpal turns an OUTPUT device into
// a capture device when you call build_input_stream on it: WASAPI loopback
// mode on Windows, a Core Audio process tap feeding a private aggregate
// device on macOS 14.6+. ALSA has no such path, so Linux is microphone-only
// and says so up front rather than opening a stream that returns silence.
//
// Design: capture happens entirely in Rust, on a dedicated thread the
// cpal::Stream never leaves (cpal::Stream is not Send on every backend, so
// it cannot be stored in Tauri-managed state directly) -- samples are
// written into an open hound::WavWriter as they arrive, never buffered
// whole in memory, so duration is bounded only by disk space. No new
// capabilities.json grant is needed: these are app-defined commands like
// ping/transcribe, not a plugin ACL surface.
//
// No raw audio bytes cross the webview/IPC boundary during recording
// (2026-09-30: still true after adding the live level meter below) --
// only one small derived f32 per 50ms mixer tick, via the same
// app.emit()/listen() event pattern menu.rs already uses for native menu
// events. That single number is loudness, not sound: it can't reconstruct
// anything resembling the actual audio.
//
// Every source runs through the same mixer, including the single-source
// cases -- one path, no "is this the two-source build?" branching. The
// output is always 16-bit mono PCM, because that is what the pipeline
// downstream actually consumes (packages/core/src/audio.ts re-encodes every
// input to 16 kHz mono before upload), and because two capture devices
// cannot be summed without first agreeing on a rate and a channel count
// anyway.
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
use cpal::{Device, FromSample, Host, Sample, SizedSample};
use hound::{SampleFormat as HoundSampleFormat, WavSpec, WavWriter};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::File;
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{Emitter, Manager};

/// How often the mixer wakes to convert whatever the callbacks have handed
/// it into output frames. Small enough that a stop lands promptly, large
/// enough not to spin.
const MIX_TICK: Duration = Duration::from_millis(50);

/// Live level meter (SPEC.md > Audio recording, added 2026-09-30,
/// user-requested): one event per mixer tick while a recording is active,
/// carrying that tick's loudest sample as a bare f32. Mirrored in
/// lib/tauri.ts as RECORDING_LEVEL_EVENT -- keep the two in sync.
pub const EVENT_RECORDING_LEVEL: &str = "recording-level";

/// Sent once when the mixer ends a recording itself on the silence timeout.
/// The webview then finishes it through stop_recording, same as a button press.
/// Mirrored in lib/tauri.ts as RECORDING_AUTO_STOPPED_EVENT.
pub const EVENT_RECORDING_AUTO_STOPPED: &str = "recording-auto-stopped";

/// Tick loudness that counts as sound: about -50 dBFS, above a quiet
/// microphone's room tone and far below speech. Digital silence from system
/// capture (nothing playing) reads as zero.
const AUDIBLE_LEVEL: f32 = 0.003_162;

/// Sent when system audio goes silent mid-recording, and again with silent:false
/// once it is audible. Mirrored in lib/tauri.ts as RECORDING_SOURCE_SILENCE_EVENT.
pub const EVENT_SOURCE_SILENCE: &str = "recording-source-silence";

/// Sent when the microphone disappears and when capture resumes.
/// Mirrored in lib/tauri.ts as RECORDING_MIC_UNAVAILABLE_EVENT.
pub const EVENT_MIC_UNAVAILABLE: &str = "recording-mic-unavailable";

const SYSTEM_LABEL: &str = "system audio";

/// How often the mixer checks capture devices and formats.
const SOURCE_POLL: Duration = Duration::from_secs(1);
const MIC_STALL_AFTER: Duration = Duration::from_secs(3);

/// Silence on system audio this long, mid-recording, is worth telling the user about.
const SOURCE_SILENCE_WARN_AFTER: Duration = Duration::from_secs(10);
const MIC_SILENCE_WARN_AFTER: Duration = Duration::from_secs(30);

#[derive(Clone, Serialize)]
struct SourceSilenceEvent {
    label: &'static str,
    silent: bool,
}

/// Notices when a source has gone quiet mid-recording and when it comes back.
struct SourceSilence {
    silent: bool,
    last_audible: Instant,
    threshold: f32,
    warn_after: Duration,
}

impl SourceSilence {
    fn new(started: Instant, threshold: f32, warn_after: Duration) -> Self {
        Self { silent: false, last_audible: started, threshold, warn_after }
    }

    /// Some(true) once when the source goes silent, Some(false) once when it is
    /// audible again, None otherwise.
    fn observe(&mut self, peak: f32, now: Instant) -> Option<bool> {
        if peak >= self.threshold {
            self.last_audible = now;
            return std::mem::replace(&mut self.silent, false).then_some(false);
        }
        if !self.silent && now.duration_since(self.last_audible) >= self.warn_after {
            self.silent = true;
            return Some(true);
        }
        None
    }

    fn clear(&mut self, now: Instant) -> bool {
        self.last_audible = now;
        std::mem::replace(&mut self.silent, false)
    }
}

/// This tick's loudest absolute sample in the already-mixed output buffer
/// -- deliberately computed from `mix` itself (the same buffer about to be
/// written to the WAV file) rather than touching Resampler::peak, which is
/// a DIFFERENT, cumulative-for-the-whole-recording value read once at the
/// end to build `silent_sources` below. Clamped to 1.0: summing two
/// full-scale sources in "both" mode can exceed it (see the WAV-write
/// loop's own clamp). f32::max ignores NaN, so one can never reach the
/// webview.
fn tick_level(mix: &[f32]) -> f32 {
    mix.iter().fold(0.0f32, |peak, sample| peak.max(sample.abs())).min(1.0)
}

#[cfg(test)]
mod tick_level_tests {
    use super::tick_level;

    #[test]
    fn the_loudest_sample_wins() {
        assert_eq!(tick_level(&[0.1, -0.5, 0.3]), 0.5);
    }

    #[test]
    fn a_summed_overshoot_clamps_to_1() {
        assert_eq!(tick_level(&[1.5, -1.2]), 1.0);
    }

    #[test]
    fn silence_or_empty_reads_as_zero() {
        assert_eq!(tick_level(&[0.0, 0.0, 0.0]), 0.0);
        assert_eq!(tick_level(&[]), 0.0);
    }

    #[test]
    fn nan_is_ignored_rather_than_propagated() {
        assert_eq!(tick_level(&[f32::NAN, 0.2, f32::NAN]), 0.2);
    }
}

/// Longest run of captured-but-not-yet-mixed audio a source may hold before
/// the oldest is dropped. A device whose clock runs fast relative to the
/// wall clock would otherwise grow this buffer for the whole session.
const MAX_BACKLOG_SECONDS: f64 = 1.0;

/// Peak below which a source is reported as having contributed nothing.
/// -80 dBFS: quiet enough that real room tone still counts as signal, loud
/// enough that a denied permission (which yields digital silence, not noise)
/// does not.
const SILENCE_PEAK: f32 = 1e-4;

/// What to capture. Mirrors the webview's AudioSource union.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AudioSource {
    // A webview that sends no source, and any stored setting predating this
    // field, must not start capturing the system's output on its own.
    #[default]
    Microphone,
    System,
    Both,
}

impl AudioSource {
    fn captures_microphone(self) -> bool {
        matches!(self, Self::Microphone | Self::Both)
    }

    fn captures_system(self) -> bool {
        matches!(self, Self::System | Self::Both)
    }
}

/// Whether this platform can capture its own output at all. Windows has
/// WASAPI loopback and macOS 14.6+ has Core Audio process taps, both of
/// which cpal drives through build_input_stream on an output device; ALSA
/// has no equivalent, and PulseAudio/PipeWire monitor sources are not
/// visible to cpal's ALSA host.
#[cfg(target_os = "linux")]
fn system_capture_supported() -> bool {
    false
}

#[cfg(not(target_os = "linux"))]
fn system_capture_supported() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct InputDeviceDto {
    pub id: String,
    pub name: String,
}

fn describe_devices(devices: impl Iterator<Item = Device>) -> Vec<InputDeviceDto> {
    let mut out = Vec::new();
    for device in devices {
        let id = match device.id() {
            Ok(id) => id.to_string(),
            Err(_) => continue, // device disappeared mid-enumeration; skip it, don't fail the whole list
        };
        let name = device
            .description()
            .map(|d| d.name().to_string())
            .unwrap_or_else(|_| id.clone());
        out.push(InputDeviceDto { id, name });
    }
    out
}

/// Enumerates input-capable devices by (stable) id and display name. Needs
/// no prior microphone permission on any of the three platforms -- only
/// actually opening an input stream (start_recording) does.
#[tauri::command]
pub fn list_input_devices() -> Result<Vec<InputDeviceDto>, String> {
    let host = cpal::default_host();
    let devices = host.input_devices().map_err(|e| format!("failed to enumerate input devices: {e}"))?;
    Ok(describe_devices(devices))
}

/// Enumerates output devices -- the things whose playback can be captured.
/// Returns an empty list on platforms with no loopback path rather than an
/// error, so the GUI can render "not available here" without special-casing
/// a failure.
#[tauri::command]
pub fn list_output_devices() -> Result<Vec<InputDeviceDto>, String> {
    if !system_capture_supported() {
        return Ok(Vec::new());
    }
    let host = cpal::default_host();
    let devices = host.output_devices().map_err(|e| format!("failed to enumerate output devices: {e}"))?;
    Ok(describe_devices(devices))
}

fn resolve_device(host: &Host, device_id: Option<&str>) -> Result<Device, String> {
    if let Some(id_str) = device_id {
        if let Ok(id) = id_str.parse() {
            if let Some(device) = host.device_by_id(&id) {
                return Ok(device);
            }
        }
        // Stored device id no longer resolves (unplugged, or a fresh
        // install with a stale localStorage value) -- fall back to the
        // system default input device rather than failing the recording.
    }
    host.default_input_device()
        .filter(|device| device.id().is_ok())
        .ok_or_else(|| "No input (microphone) device available.".to_string())
}

fn resolve_output_device(host: &Host, device_id: Option<&str>) -> Result<Device, String> {
    if let Some(id_str) = device_id {
        if let Ok(id) = id_str.parse() {
            if let Some(device) = host.device_by_id(&id) {
                return Ok(device);
            }
        }
        // Same stale-id fallback as resolve_device above.
    }
    host.default_output_device()
        .filter(|device| device.id().is_ok())
        .ok_or_else(|| "No system audio (output) device available.".to_string())
}

struct ResolvedDevice {
    device: Device,
    label: &'static str,
}

/// The microphone (when captured) is always first, so callers can take the
/// first entry's rate as the mixer's rate.
fn resolve_sources(
    host: &Host,
    source: AudioSource,
    device_id: Option<&str>,
    output_device_id: Option<&str>,
) -> Result<Vec<ResolvedDevice>, String> {
    let mut resolved = Vec::new();
    if source.captures_microphone() {
        let device = resolve_device(host, device_id)?;
        resolved.push(ResolvedDevice { device, label: "microphone" });
    }
    if source.captures_system() {
        let device = resolve_output_device(host, output_device_id)?;
        resolved.push(ResolvedDevice { device, label: SYSTEM_LABEL });
    }
    Ok(resolved)
}

fn capture_config(device: &Device, label: &'static str) -> Result<cpal::SupportedStreamConfig, String> {
    if label == SYSTEM_LABEL {
        // An output device has no input config to read; what it can be
        // captured at is what it plays at.
        device
            .default_output_config()
            .map_err(|e| format!("failed to read default output config: {e}"))
    } else {
        device
            .default_input_config()
            .map_err(|e| format!("failed to read default input config: {e}"))
    }
}

fn open_sources(resolved: Vec<ResolvedDevice>, mut target_rate: Option<u32>) -> Result<(Vec<Source>, u32), String> {
    let mut sources = Vec::new();
    for r in resolved {
        // Building the microphone stream can switch a Bluetooth profile:
        // AirPods output goes from 48000 stereo to 24000 mono when this app
        // or Zoom opens its mic. Read each config just before building, or
        // cpal can fail with "timeout waiting for sample rate update for device".
        let config = capture_config(&r.device, r.label)?;
        // Mix at the microphone's own rate when it is in play, so the
        // signal that matters most is the one that is not resampled.
        let rate = *target_rate.get_or_insert(config.sample_rate());
        sources.push(open_source(&r.device, config, r.label, rate)?);
    }
    let rate = target_rate
        .filter(|_| !sources.is_empty())
        .ok_or_else(|| "No audio source selected.".to_string())?;
    Ok((sources, rate))
}

fn start_sources(sources: &[Source]) -> Result<(), String> {
    for src in sources {
        src._stream
            .play()
            .map_err(|e| format!("failed to start the {} stream: {e}", src.label))?;
    }
    Ok(())
}

/// Replaces the live sources with the requested ones. Microphone streams open
/// and start before the old ones are released; system audio must be released
/// first. A failed switch keeps the active selection, so the next poll restores
/// its system audio within about a second (plus the time needed to reopen).
fn swap_sources(
    host: &Host,
    change: &SourceChange,
    target_rate: u32,
    sources: &mut Vec<Source>,
    peaks: &mut PeakLog,
) -> Result<(), String> {
    let resolved = resolve_sources(
        host,
        change.source,
        change.device_id.as_deref(),
        change.output_device_id.as_deref(),
    )?;
    if change.source.captures_system() {
        release_system_source(sources, peaks);
    }
    let (mut next, _) = open_sources(resolved, Some(target_rate))?;
    start_sources(&next)?;
    for old in sources.drain(..) {
        peaks.record(old.label, old.resampler.peak);
    }
    sources.append(&mut next);
    Ok(())
}

fn ensure_source_supported(source: AudioSource) -> Result<(), String> {
    if source.captures_system() && !system_capture_supported() {
        return Err(
            "System audio capture is not available on Linux. Record the microphone instead, or \
             route playback through a PulseAudio/PipeWire monitor source and select it as the \
             microphone."
                .to_string(),
        );
    }
    Ok(())
}

/// Samples handed from an audio callback to the mixer. Already downmixed to
/// mono so the callback -- the one place that knows the device's channel
/// count -- is the only code that has to care about it.
type SharedBuffer = Arc<Mutex<Vec<f32>>>;

// The audio thread must never block or panic, so a lock it cannot take
// immediately means dropping that callback's samples rather than waiting on
// the mixer. The mixer only ever holds this lock for a mem::take, so the
// window is a few nanoseconds wide.
fn push_mono<T>(input: &[T], channels: usize, buffer: &SharedBuffer)
where
    T: Sample,
    f32: FromSample<T>,
{
    if channels == 0 {
        return;
    }
    if let Ok(mut guard) = buffer.try_lock() {
        guard.reserve(input.len() / channels);
        for frame in input.chunks_exact(channels) {
            let sum: f32 = frame.iter().map(|&s| f32::from_sample(s)).sum();
            guard.push(sum / channels as f32);
        }
    }
}

fn build_capture_stream<T>(
    device: &Device,
    config: &cpal::StreamConfig,
    label: &'static str,
) -> Result<(cpal::Stream, SharedBuffer, Arc<AtomicBool>), String>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    let buffer: SharedBuffer = Arc::new(Mutex::new(Vec::new()));
    let buffer_cb = buffer.clone();
    let failed = Arc::new(AtomicBool::new(false));
    let failed_cb = failed.clone();
    let channels = config.channels as usize;
    let stream = device
        .build_input_stream(
            config,
            move |data: &[T], _| push_mono(data, channels, &buffer_cb),
            move |err| {
                failed_cb.store(true, Ordering::Relaxed);
                eprintln!("[recording] {label} stream error: {err}");
            },
            None,
        )
        .map_err(|e| format!("failed to open the {label} stream: {e}"))?;
    Ok((stream, buffer, failed))
}

/// Pulls one source's captured audio up to the mixer's rate, tracking the
/// loudest sample it ever produced.
///
/// Linear interpolation, not a windowed sinc: everything here is bound for
/// packages/core's 16 kHz mono re-encode, whose own low-pass discards the
/// band where the difference between the two would show.
struct Resampler {
    pending: Vec<f32>,
    /// Fractional read position within `pending`, carried across ticks so
    /// resampling is continuous rather than restarting each wake-up.
    pos: f64,
    step: f64,
    peak: f32,
    /// Loudest sample produced by the most recent mix_into call alone.
    tick_peak: f32,
    max_backlog: usize,
}

impl Resampler {
    fn new(source_rate: u32, target_rate: u32) -> Self {
        Self {
            pending: Vec::new(),
            pos: 0.0,
            step: source_rate as f64 / target_rate as f64,
            peak: 0.0,
            tick_peak: 0.0,
            max_backlog: (source_rate as f64 * MAX_BACKLOG_SECONDS) as usize,
        }
    }

    fn accept(&mut self, mut incoming: Vec<f32>) {
        self.pending.append(&mut incoming);
        if self.pending.len() > self.max_backlog {
            let excess = self.pending.len() - self.max_backlog;
            self.pending.drain(..excess);
            self.pos = (self.pos - excess as f64).max(0.0);
        }
    }

    /// Adds this source's next `out.len()` frames into `out`. Running out of
    /// captured audio leaves the remainder of `out` untouched (silence from
    /// this source) and holds the read position, so the next tick resumes
    /// exactly where this one stopped -- the output stays pinned to the wall
    /// clock instead of drifting behind a slow device.
    fn mix_into(&mut self, out: &mut [f32]) {
        self.tick_peak = 0.0;
        for slot in out.iter_mut() {
            let idx = self.pos.floor() as usize;
            if idx + 1 >= self.pending.len() {
                break;
            }
            let frac = (self.pos - idx as f64) as f32;
            let sample = self.pending[idx] * (1.0 - frac) + self.pending[idx + 1] * frac;
            if sample.abs() > self.peak {
                self.peak = sample.abs();
            }
            if sample.abs() > self.tick_peak {
                self.tick_peak = sample.abs();
            }
            *slot += sample;
            self.pos += self.step;
        }
        let consumed = (self.pos.floor() as usize).min(self.pending.len());
        if consumed > 0 {
            self.pending.drain(..consumed);
            self.pos -= consumed as f64;
        }
    }
}

struct Source {
    label: &'static str,
    /// The device this stream was opened on, to notice when the default moves.
    device_id: Option<String>,
    /// The format callbacks and the resampler expect until the stream is reopened.
    config: cpal::SupportedStreamConfig,
    buffer: SharedBuffer,
    failed: Arc<AtomicBool>,
    last_frames: Instant,
    resampler: Resampler,
    /// Each source uses its own threshold and warning delay.
    watch: Option<SourceSilence>,
    // Held only so the stream outlives the mixer loop; cpal stops capture on
    // drop. Never read.
    _stream: cpal::Stream,
}

impl Source {
    fn mix_into(&mut self, out: &mut [f32]) {
        let captured = match self.buffer.try_lock() {
            Ok(mut guard) => std::mem::take(&mut *guard),
            Err(_) => Vec::new(),
        };
        if !captured.is_empty() {
            self.last_frames = Instant::now();
        }
        self.resampler.accept(captured);
        self.resampler.mix_into(out);
    }
}

/// Messages to a running recording's mixer thread. Streams are created and
/// dropped on that thread (cpal::Stream is not Send), so a source change is
/// executed there rather than by the Tauri command that requested it.
enum Control {
    Stop,
    SetSource(SourceChange),
}

struct SourceChange {
    source: AudioSource,
    device_id: Option<String>,
    output_device_id: Option<String>,
    reply: mpsc::Sender<Result<(), String>>,
}

/// Tracks how long the mixed output has been quiet. A lecture video that has
/// ended or a call that has gone idle should not keep recording to the disk limit.
struct SilenceWatch {
    limit: Option<Duration>,
    last_audible: Instant,
}

impl SilenceWatch {
    fn new(limit: Option<Duration>, started: Instant) -> Self {
        Self { limit, last_audible: started }
    }

    /// Feeds one mixer tick's loudness; true once the output has stayed below
    /// AUDIBLE_LEVEL for the whole limit.
    fn observe(&mut self, level: f32, now: Instant) -> bool {
        if level >= AUDIBLE_LEVEL {
            self.last_audible = now;
        }
        self.limit.is_some_and(|limit| now.duration_since(self.last_audible) >= limit)
    }
}

/// Highest peak each requested source reached across every stream it had,
/// so a source switched out mid-recording still counts for the time it was live.
#[derive(Default)]
struct PeakLog(BTreeMap<&'static str, f32>);

impl PeakLog {
    fn record(&mut self, label: &'static str, peak: f32) {
        let highest = self.0.entry(label).or_insert(0.0);
        *highest = highest.max(peak);
    }

    fn silent(&self) -> Vec<String> {
        self.0
            .iter()
            .filter(|(_, &peak)| peak < SILENCE_PEAK)
            .map(|(label, _)| label.to_string())
            .collect()
    }
}

struct RecordingHandle {
    control_tx: mpsc::Sender<Control>,
    join_handle: JoinHandle<Result<RecordingOutcome, String>>,
}

pub struct RecordingManager(Mutex<Option<RecordingHandle>>);

impl RecordingManager {
    pub fn new() -> Self {
        Self(Mutex::new(None))
    }
}

#[derive(Debug, Serialize)]
pub struct RecordingOutcome {
    pub path: String,
    #[serde(rename = "durationSeconds")]
    pub duration_seconds: f64,
    /// Sources that were requested but produced nothing but digital silence
    /// for the whole recording. macOS grants system-audio capture through
    /// TCC, and a denial there is silent by design -- every Core Audio call
    /// still returns noErr, you simply get zeroes -- so this is the only
    /// signal the GUI can warn on.
    #[serde(rename = "silentSources")]
    pub silent_sources: Vec<String>,
}

pub(crate) fn recordings_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_local_data_dir()
        .map_err(|e| format!("cannot resolve app local data directory: {e}"))?
        .join("recordings");
    std::fs::create_dir_all(&dir).map_err(|e| format!("failed to create recordings directory: {e}"))?;
    Ok(dir)
}

fn open_source(
    device: &Device,
    config: cpal::SupportedStreamConfig,
    label: &'static str,
    target_rate: u32,
) -> Result<Source, String> {
    let sample_format = config.sample_format();
    let stream_config: cpal::StreamConfig = config.clone().into();
    let (stream, buffer, failed) = match sample_format {
        cpal::SampleFormat::I8 => build_capture_stream::<i8>(device, &stream_config, label),
        cpal::SampleFormat::I16 => build_capture_stream::<i16>(device, &stream_config, label),
        cpal::SampleFormat::I32 => build_capture_stream::<i32>(device, &stream_config, label),
        cpal::SampleFormat::F32 => build_capture_stream::<f32>(device, &stream_config, label),
        other => return Err(format!("Unsupported {label} sample format: {other}")),
    }?;
    Ok(Source {
        label,
        device_id: device.id().ok().map(|id| id.to_string()),
        buffer,
        failed,
        last_frames: Instant::now(),
        resampler: Resampler::new(config.sample_rate(), target_rate),
        config,
        watch: Some(if label == SYSTEM_LABEL {
            SourceSilence::new(Instant::now(), AUDIBLE_LEVEL, SOURCE_SILENCE_WARN_AFTER)
        } else {
            SourceSilence::new(Instant::now(), SILENCE_PEAK, MIC_SILENCE_WARN_AFTER)
        }),
        _stream: stream,
    })
}

fn source_matches(
    open: Option<(Option<&str>, &cpal::SupportedStreamConfig)>,
    device_id: Option<&str>,
    config: &cpal::SupportedStreamConfig,
) -> bool {
    open.is_some_and(|(open_id, open_config)| open_id == device_id && open_config == config)
}

fn source_needs_reopen(failed: bool, since_last_frames: Duration, is_microphone: bool, matches: bool) -> bool {
    failed || !matches || (is_microphone && since_last_frames >= MIC_STALL_AFTER)
}

fn release_system_source(sources: &mut Vec<Source>, peaks: &mut PeakLog) {
    if let Some(index) = sources.iter().position(|s| s.label == SYSTEM_LABEL) {
        // cpal's macOS loopback uses one fixed aggregate-device UID per
        // process. Drop the old system stream before opening another, or
        // the build fails with "Illegal operation".
        let old = sources.remove(index);
        peaks.record(old.label, old.resampler.peak);
        drop(old);
    }
}

/// Opens a replacement before releasing the old microphone, so a failed
/// attempt leaves the current capture in place for the next poll.
fn refresh_microphone(
    host: &Host,
    mic_device_id: Option<&str>,
    target_rate: u32,
    sources: &mut Vec<Source>,
    peaks: &mut PeakLog,
) -> Result<bool, String> {
    let current = sources.iter().find(|s| s.label == "microphone");
    let healthy = current.is_some_and(|s| {
        !s.failed.load(Ordering::Relaxed) && s.last_frames.elapsed() < MIC_STALL_AFTER
    });
    let resolved = resolve_device(host, mic_device_id)
        .and_then(|device| capture_config(&device, "microphone").map(|config| (device, config)));
    let (device, config) = match resolved {
        Ok(resolved) => resolved,
        Err(err) if healthy => {
            eprintln!("[recording] could not resolve microphone: {err}");
            return Ok(false);
        }
        Err(err) => return Err(err),
    };
    let device_id = device.id().ok().map(|id| id.to_string());
    let matches = source_matches(
        current.map(|s| (s.device_id.as_deref(), &s.config)),
        device_id.as_deref(),
        &config,
    );
    if current.is_some_and(|s| !source_needs_reopen(
        s.failed.load(Ordering::Relaxed), s.last_frames.elapsed(), true, matches,
    )) {
        return Ok(false);
    }
    let next = open_source(&device, config, "microphone", target_rate)?;
    next._stream
        .play()
        .map_err(|e| format!("failed to start the microphone stream: {e}"))?;
    if let Some(index) = sources.iter().position(|s| s.label == "microphone") {
        let old = sources.remove(index);
        peaks.record(old.label, old.resampler.peak);
    }
    sources.push(next);
    Ok(true)
}

/// Re-opens system audio when its device or format changes, including an
/// explicit Bluetooth output switching profiles mid-recording. A failed
/// reopen leaves no system source, so the next poll tries again.
fn refresh_system_source(
    host: &Host,
    output_device_id: Option<&str>,
    target_rate: u32,
    sources: &mut Vec<Source>,
    peaks: &mut PeakLog,
) -> Result<bool, String> {
    let device = resolve_output_device(host, output_device_id)?;
    let device_id = device.id().ok().map(|id| id.to_string());
    let config = capture_config(&device, SYSTEM_LABEL)?;
    let current = sources.iter().find(|s| s.label == SYSTEM_LABEL);
    let matches = source_matches(
        current.map(|s| (s.device_id.as_deref(), &s.config)),
        device_id.as_deref(),
        &config,
    );
    if current.is_some_and(|s| !source_needs_reopen(
        s.failed.load(Ordering::Relaxed), s.last_frames.elapsed(), false, matches,
    )) {
        return Ok(false);
    }
    release_system_source(sources, peaks);
    let next = open_source(&device, config, SYSTEM_LABEL, target_rate)?;
    next._stream
        .play()
        .map_err(|e| format!("failed to start the {SYSTEM_LABEL} stream: {e}"))?;
    sources.push(next);
    Ok(true)
}

/// Clears the GUI's silence warnings. Called whenever the captured devices
/// change, since a warning describes the device that was just replaced.
fn announce_audible(app: &tauri::AppHandle) {
    for label in [SYSTEM_LABEL, "microphone"] {
        let _ = app.emit(EVENT_SOURCE_SILENCE, SourceSilenceEvent { label, silent: false });
    }
}

fn set_mic_unavailable(app: &tauri::AppHandle, unavailable: &mut bool, next: bool, sources: &mut [Source]) {
    if *unavailable == next {
        return;
    }
    *unavailable = next;
    if next {
        if let Some(watch) = sources.iter_mut().find(|s| s.label == "microphone").and_then(|s| s.watch.as_mut()) {
            if watch.clear(Instant::now()) {
                let _ = app.emit(EVENT_SOURCE_SILENCE, SourceSilenceEvent { label: "microphone", silent: false });
            }
        }
    }
    let _ = app.emit(EVENT_MIC_UNAVAILABLE, next);
}

/// Starts capturing the chosen source(s). Setup (device/format resolution,
/// file creation, stream build) happens on a dedicated thread but is
/// reported back synchronously via a one-shot "ready" channel, so a bad
/// device/format surfaces as an Err from this command, not silently inside
/// a detached thread.
#[tauri::command]
pub fn start_recording(
    app: tauri::AppHandle,
    source: Option<AudioSource>,
    device_id: Option<String>,
    output_device_id: Option<String>,
    silence_timeout_secs: Option<u64>,
) -> Result<(), String> {
    let source = source.unwrap_or_default();
    ensure_source_supported(source)?;
    let silence_limit = silence_timeout_secs.filter(|&secs| secs > 0).map(Duration::from_secs);

    let manager = app.state::<RecordingManager>();
    {
        let guard = manager.0.lock().map_err(|_| "recording state lock poisoned".to_string())?;
        if guard.is_some() {
            return Err("A recording is already in progress.".to_string());
        }
    }

    let dir = recordings_dir(&app)?;
    let started_at_ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
    let path = dir.join(format!("recording-{started_at_ms}.wav"));
    let path_string = path.to_string_lossy().into_owned();

    let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
    let (control_tx, control_rx) = mpsc::channel::<Control>();
    // AppHandle::emit is the cross-thread-safe handle (unlike Window/
    // WebviewWindow, which may have main-thread affinity) -- cloned here so
    // the mixer thread below can push level events without borrowing the
    // outer `app` this function itself still needs (recordings_dir/
    // manager.state above already used it before this point).
    let level_app = app.clone();

    let join_handle = std::thread::spawn(move || -> Result<RecordingOutcome, String> {
        let host = cpal::default_host();
        type Setup = (Vec<Source>, WavWriter<BufWriter<File>>, u32, bool);
        let setup = (|| -> Result<Setup, String> {
            let (sources, target_rate, mic_unavailable) = if source == AudioSource::Both {
                // Start the microphone first: opening a Bluetooth mic can
                // change the output format before system audio is opened.
                let microphone = (|| -> Result<Source, String> {
                    let device = resolve_device(&host, device_id.as_deref())?;
                    let config = capture_config(&device, "microphone")?;
                    let rate = config.sample_rate();
                    let mic = open_source(&device, config, "microphone", rate)?;
                    mic._stream.play().map_err(|e| format!("failed to start the microphone stream: {e}"))?;
                    Ok(mic)
                })();
                let mut sources = Vec::new();
                let mic_unavailable = match microphone {
                    Ok(mic) => {
                        sources.push(mic);
                        false
                    }
                    Err(err) => {
                        eprintln!("[recording] could not start microphone: {err}");
                        true
                    }
                };
                let system = resolve_output_device(&host, output_device_id.as_deref())?;
                let (mut system_sources, rate) = open_sources(
                    vec![ResolvedDevice { device: system, label: SYSTEM_LABEL }],
                    sources.first().map(|mic| mic.config.sample_rate()),
                )?;
                start_sources(&system_sources)?;
                sources.append(&mut system_sources);
                (sources, rate, mic_unavailable)
            } else {
                let resolved = resolve_sources(&host, source, device_id.as_deref(), output_device_id.as_deref())?;
                let (sources, rate) = open_sources(resolved, None)?;
                start_sources(&sources)?;
                (sources, rate, false)
            };

            let spec = WavSpec {
                channels: 1,
                sample_rate: target_rate,
                bits_per_sample: 16,
                sample_format: HoundSampleFormat::Int,
            };
            let writer = WavWriter::create(&path, spec).map_err(|e| format!("failed to create WAV file: {e}"))?;
            Ok((sources, writer, target_rate, mic_unavailable))
        })();

        let (mut sources, mut writer, target_rate, mut mic_unavailable) = match setup {
            Ok(ok) => {
                if ok.3 {
                    let _ = level_app.emit(EVENT_MIC_UNAVAILABLE, true);
                }
                let _ = ready_tx.send(Ok(()));
                ok
            }
            Err(err) => {
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        };

        // The output length is driven by the wall clock, not by however many
        // samples the devices happened to deliver: a source that falls
        // behind contributes silence for that stretch rather than pushing
        // everything after it out of sync. With two devices on two
        // independent clocks that is the only alignment that stays true over
        // an hour-long session.
        let started = Instant::now();
        let mut frames_written: u64 = 0;
        let mut mix: Vec<f32> = Vec::new();
        let mut stopped = false;
        let mut auto_stopped = false;
        let mut silence = SilenceWatch::new(silence_limit, started);
        let mut peaks = PeakLog::default();
        // Keep the active selection even when a reopen temporarily loses a
        // stream. Explicit devices need format checks too.
        let mut captures_mic = source.captures_microphone();
        let mut mic_device_id = device_id;
        let mut captures_system = source.captures_system();
        let mut system_output_device_id = output_device_id;
        let mut last_source_check = started;
        while !stopped {
            match control_rx.recv_timeout(MIX_TICK) {
                // Stop signalled, or the sender was dropped (app shutting
                // down) -- either way do one last pump, then finalize.
                Ok(Control::Stop) | Err(mpsc::RecvTimeoutError::Disconnected) => stopped = true,
                Ok(Control::SetSource(change)) => {
                    let result = swap_sources(&host, &change, target_rate, &mut sources, &mut peaks);
                    if result.is_ok() {
                        captures_mic = change.source.captures_microphone();
                        mic_device_id = change.device_id;
                        captures_system = change.source.captures_system();
                        system_output_device_id = change.output_device_id;
                        set_mic_unavailable(&level_app, &mut mic_unavailable, false, &mut sources);
                        announce_audible(&level_app);
                    }
                    let _ = change.reply.send(result);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }

            if !stopped && (captures_mic || captures_system) && last_source_check.elapsed() >= SOURCE_POLL {
                last_source_check = Instant::now();
                if captures_mic {
                    match refresh_microphone(&host, mic_device_id.as_deref(), target_rate, &mut sources, &mut peaks) {
                        Ok(reopened) => {
                            if reopened { announce_audible(&level_app); }
                            set_mic_unavailable(&level_app, &mut mic_unavailable, false, &mut sources);
                        }
                        Err(err) => {
                            eprintln!("[recording] could not refresh microphone: {err}");
                            set_mic_unavailable(&level_app, &mut mic_unavailable, true, &mut sources);
                        }
                    }
                }
                if captures_system {
                    match refresh_system_source(&host, system_output_device_id.as_deref(), target_rate, &mut sources, &mut peaks) {
                        Ok(true) => announce_audible(&level_app),
                        Ok(false) => {}
                        Err(err) => eprintln!("[recording] could not refresh system audio: {err}"),
                    }
                }
            }

            let due = (started.elapsed().as_secs_f64() * target_rate as f64) as u64;
            let wanted = due.saturating_sub(frames_written) as usize;
            if wanted == 0 {
                continue;
            }

            mix.clear();
            mix.resize(wanted, 0.0);
            let now = Instant::now();
            for src in &mut sources {
                src.mix_into(&mut mix);
                let peak = src.resampler.tick_peak;
                if let Some(watch) = src.watch.as_mut().filter(|_| src.label != "microphone" || !mic_unavailable) {
                    if let Some(silent) = watch.observe(peak, now) {
                        if !stopped {
                            let _ = level_app.emit(EVENT_SOURCE_SILENCE, SourceSilenceEvent { label: src.label, silent });
                        }
                    }
                }
            }

            // Skipped on the final (post-stop) pump: stop_recording is a
            // sync command that blocks the main thread in join() below,
            // and this emit is only safe (non-blocking) as long as nothing
            // makes eval_script wait for a reply -- true today (the
            // `tracing` cargo feature, which would change that, is off),
            // but skip the very last emit anyway to narrow the window a
            // future feature flip could open, rather than rely solely on
            // that dependency staying true forever.
            if !stopped {
                let level = tick_level(&mix);
                let _ = level_app.emit(EVENT_RECORDING_LEVEL, level);
                if silence.observe(level, Instant::now()) {
                    auto_stopped = true;
                    stopped = true;
                }
            }

            for sample in &mix {
                // Summing two full-scale sources can exceed full scale.
                // Clamping (rather than halving both up front) keeps a quiet
                // microphone at its captured level, which matters more to a
                // transcript than the rare instant where both sources peak
                // together.
                let clamped = sample.clamp(-1.0, 1.0);
                writer
                    .write_sample((clamped * i16::MAX as f32) as i16)
                    .map_err(|e| format!("failed to write WAV samples: {e}"))?;
            }
            frames_written += wanted as u64;
        }

        if auto_stopped {
            let _ = level_app.emit(EVENT_RECORDING_AUTO_STOPPED, ());
        }
        // Drop the streams before finalizing so no callback can be running
        // against a buffer we are done with.
        for src in sources.drain(..) {
            peaks.record(src.label, src.resampler.peak);
        }
        writer.finalize().map_err(|e| format!("failed to finalize WAV file: {e}"))?;

        Ok(RecordingOutcome {
            path: path_string,
            duration_seconds: frames_written as f64 / target_rate as f64,
            silent_sources: peaks.silent(),
        })
    });

    // Wait for setup to finish (bounded, so a wedged thread can't hang this
    // command forever) before telling the caller recording has started.
    match ready_rx.recv_timeout(Duration::from_secs(10)) {
        Ok(Ok(())) => {
            let mut guard = manager.0.lock().map_err(|_| "recording state lock poisoned".to_string())?;
            *guard = Some(RecordingHandle { control_tx, join_handle });
            Ok(())
        }
        Ok(Err(setup_err)) => Err(setup_err),
        Err(_) => Err("Timed out starting the audio stream.".to_string()),
    }
}

/// Stops the in-progress recording, finalizes the WAV file, and returns its
/// path + duration -- the webview hands the path to the existing queue
/// (addFiles) exactly like a picked file.
#[tauri::command]
pub fn stop_recording(app: tauri::AppHandle) -> Result<RecordingOutcome, String> {
    let manager = app.state::<RecordingManager>();
    let handle = {
        let mut guard = manager.0.lock().map_err(|_| "recording state lock poisoned".to_string())?;
        guard.take().ok_or_else(|| "No recording in progress.".to_string())?
    };

    let _ = handle.control_tx.send(Control::Stop);
    handle
        .join_handle
        .join()
        .map_err(|_| "recording thread panicked".to_string())?
}

/// Switches the source and devices of the recording in progress without
/// ending it. The file keeps its sample rate, so the output stays one
/// continuous track across the switch.
#[tauri::command]
pub fn set_recording_source(
    app: tauri::AppHandle,
    source: Option<AudioSource>,
    device_id: Option<String>,
    output_device_id: Option<String>,
) -> Result<(), String> {
    let source = source.unwrap_or_default();
    ensure_source_supported(source)?;

    let manager = app.state::<RecordingManager>();
    let control_tx = {
        let guard = manager.0.lock().map_err(|_| "recording state lock poisoned".to_string())?;
        guard
            .as_ref()
            .ok_or_else(|| "No recording in progress.".to_string())?
            .control_tx
            .clone()
    };

    let (reply_tx, reply_rx) = mpsc::channel::<Result<(), String>>();
    control_tx
        .send(Control::SetSource(SourceChange { source, device_id, output_device_id, reply: reply_tx }))
        .map_err(|_| "The recording has already stopped.".to_string())?;
    match reply_rx.recv_timeout(Duration::from_secs(10)) {
        Ok(result) => result,
        Err(mpsc::RecvTimeoutError::Timeout) => Err("Timed out switching the audio source.".to_string()),
        Err(mpsc::RecvTimeoutError::Disconnected) => Err("The recording has already stopped.".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drain(resampler: &mut Resampler, n: usize) -> Vec<f32> {
        let mut out = vec![0.0; n];
        resampler.mix_into(&mut out);
        out
    }

    #[test]
    fn audio_source_selects_the_right_devices() {
        assert!(AudioSource::Microphone.captures_microphone());
        assert!(!AudioSource::Microphone.captures_system());
        assert!(!AudioSource::System.captures_microphone());
        assert!(AudioSource::System.captures_system());
        assert!(AudioSource::Both.captures_microphone());
        assert!(AudioSource::Both.captures_system());
    }

    #[test]
    fn audio_source_defaults_to_microphone_only() {
        // A webview that sends no source at all (or an older stored setting)
        // must not silently start capturing the system's output.
        assert_eq!(AudioSource::default(), AudioSource::Microphone);
    }

    fn capture_format(rate: u32, channels: u16) -> cpal::SupportedStreamConfig {
        cpal::SupportedStreamConfig::new(
            channels,
            rate,
            cpal::SupportedBufferSize::Unknown,
            cpal::SampleFormat::F32,
        )
    }

    #[test]
    fn matching_system_device_and_config_need_no_reopen() {
        let config = capture_format(48_000, 2);
        assert!(source_matches(Some((Some("airpods"), &config)), Some("airpods"), &config));
    }

    #[test]
    fn a_bluetooth_profile_change_needs_a_reopen() {
        let opened = capture_format(48_000, 2);
        let current = capture_format(24_000, 1);
        assert!(!source_matches(Some((Some("airpods"), &opened)), Some("airpods"), &current));
    }

    #[test]
    fn a_different_system_device_needs_a_reopen() {
        let config = capture_format(48_000, 2);
        assert!(!source_matches(Some((Some("airpods"), &config)), Some("speakers"), &config));
    }

    #[test]
    fn a_missing_system_source_needs_a_reopen() {
        let config = capture_format(48_000, 2);
        assert!(!source_matches(None, Some("airpods"), &config));
    }

    #[test]
    fn source_reopen_decision_covers_errors_changes_and_missing_frames() {
        let recent = Duration::from_millis(2900);
        assert!(source_needs_reopen(true, Duration::ZERO, true, true));
        assert!(source_needs_reopen(true, Duration::ZERO, false, true));
        assert!(source_needs_reopen(false, Duration::ZERO, true, false));
        assert!(source_needs_reopen(false, Duration::ZERO, false, false));
        assert!(!source_needs_reopen(false, recent, true, true));
        assert!(source_needs_reopen(false, MIC_STALL_AFTER, true, true));
        assert!(!source_needs_reopen(false, Duration::from_secs(3600), false, true));
        assert!(!source_needs_reopen(false, Duration::ZERO, true, true));
        assert!(!source_needs_reopen(false, Duration::ZERO, false, true));
    }

    #[test]
    fn matching_rates_pass_samples_through_unchanged() {
        let mut r = Resampler::new(48_000, 48_000);
        r.accept(vec![0.0, 0.25, 0.5, 0.75]);
        let out = drain(&mut r, 3);
        assert_eq!(out, vec![0.0, 0.25, 0.5]);
    }

    #[test]
    fn halving_the_rate_interpolates_between_neighbours() {
        let mut r = Resampler::new(48_000, 24_000);
        r.accept(vec![0.0, 0.1, 0.2, 0.3, 0.4]);
        let out = drain(&mut r, 2);
        assert!((out[0] - 0.0).abs() < 1e-6);
        assert!((out[1] - 0.2).abs() < 1e-6, "expected every second sample, got {out:?}");
    }

    #[test]
    fn doubling_the_rate_yields_midpoints() {
        let mut r = Resampler::new(24_000, 48_000);
        r.accept(vec![0.0, 1.0]);
        let out = drain(&mut r, 2);
        assert!((out[0] - 0.0).abs() < 1e-6);
        assert!((out[1] - 0.5).abs() < 1e-6, "expected the midpoint, got {out:?}");
    }

    #[test]
    fn resampling_stays_continuous_across_ticks() {
        // The fractional read position has to survive between mix_into
        // calls; if it reset each tick the output would stutter every 50ms.
        let mut split = Resampler::new(24_000, 48_000);
        split.accept(vec![0.0, 1.0, 2.0, 3.0]);
        let mut first = drain(&mut split, 2);
        first.extend(drain(&mut split, 2));

        let mut whole = Resampler::new(24_000, 48_000);
        whole.accept(vec![0.0, 1.0, 2.0, 3.0]);
        let expected = drain(&mut whole, 4);

        assert_eq!(first, expected);
    }

    #[test]
    fn a_starved_source_contributes_silence_and_holds_its_place() {
        let mut r = Resampler::new(48_000, 48_000);
        r.accept(vec![0.5, 0.5]);
        // Asked for more than it has: the tail must be silence, not a
        // repeat, and not a panic.
        let out = drain(&mut r, 5);
        assert_eq!(out[0], 0.5);
        assert_eq!(&out[1..], &[0.0, 0.0, 0.0, 0.0]);

        // Late samples resume the stream rather than being dropped.
        r.accept(vec![0.25, 0.25]);
        let out = drain(&mut r, 1);
        assert!(out[0] != 0.0, "expected capture to resume, got {out:?}");
    }

    #[test]
    fn mixing_sums_sources_into_the_same_buffer() {
        let mut a = Resampler::new(48_000, 48_000);
        let mut b = Resampler::new(48_000, 48_000);
        a.accept(vec![0.5, 0.5, 0.5]);
        b.accept(vec![0.25, 0.25, 0.25]);
        let mut out = vec![0.0; 2];
        a.mix_into(&mut out);
        b.mix_into(&mut out);
        assert!((out[0] - 0.75).abs() < 1e-6, "expected a sum, got {out:?}");
    }

    #[test]
    fn backlog_is_bounded_so_a_fast_device_cannot_grow_forever() {
        let mut r = Resampler::new(1_000, 1_000); // 1s cap == 1000 samples
        r.accept(vec![0.1; 4_000]);
        assert_eq!(r.pending.len(), 1_000);
    }

    #[test]
    fn peak_tracks_the_loudest_sample_seen() {
        let mut r = Resampler::new(48_000, 48_000);
        assert!(r.peak < SILENCE_PEAK, "a source that never ran must read as silent");
        r.accept(vec![0.0, -0.8, 0.3, 0.0]);
        drain(&mut r, 3);
        assert!((r.peak - 0.8).abs() < 1e-6, "peak should be absolute, got {}", r.peak);
    }

    #[test]
    fn digital_silence_stays_below_the_silence_threshold() {
        // The macOS TCC-denial case: the stream opens and delivers frames,
        // they are just all zero.
        let mut r = Resampler::new(48_000, 48_000);
        r.accept(vec![0.0; 128]);
        drain(&mut r, 64);
        assert!(r.peak < SILENCE_PEAK);
    }

    #[test]
    fn push_mono_averages_interleaved_channels() {
        let buffer: SharedBuffer = Arc::new(Mutex::new(Vec::new()));
        push_mono(&[1.0f32, 0.0, 0.5, 0.5], 2, &buffer);
        assert_eq!(*buffer.lock().unwrap(), vec![0.5, 0.5]);
    }

    #[test]
    fn resolve_device_falls_back_to_default_when_no_id_given() {
        let host = cpal::default_host();
        // This machine may or may not have an input device (e.g. a CI
        // runner); either way, resolve_device's behavior with no id must
        // match default_input_device()'s own availability, never panic.
        let expected_available = host.default_input_device().is_some_and(|device| device.id().is_ok());
        assert_eq!(resolve_device(&host, None).is_ok(), expected_available);
    }

    #[test]
    fn resolve_output_device_falls_back_to_default_when_no_id_given() {
        let host = cpal::default_host();
        let expected_available = host.default_output_device().is_some_and(|device| device.id().is_ok());
        assert_eq!(resolve_output_device(&host, None).is_ok(), expected_available);
    }

    #[test]
    fn a_source_switched_out_still_counts_toward_silence() {
        // Mic was live, system capture only ever delivered zeroes (a silently
        // denied permission) -- the switch away must not hide that.
        let mut peaks = PeakLog::default();
        peaks.record("microphone", 0.4);
        peaks.record("system audio", 0.0);
        peaks.record("microphone", 0.0);
        assert_eq!(peaks.silent(), vec!["system audio".to_string()]);
    }

    #[test]
    fn a_source_audible_before_a_switch_is_not_reported_silent() {
        // Silence after a switch-out must not erase the audio captured earlier.
        let mut peaks = PeakLog::default();
        peaks.record("system audio", 0.3);
        peaks.record("system audio", 0.0);
        assert!(peaks.silent().is_empty());
    }

    #[test]
    fn tick_peak_reports_only_the_latest_tick() {
        let mut r = Resampler::new(48_000, 48_000);
        r.accept(vec![0.9, 0.0, 0.0, 0.0]);
        drain(&mut r, 2);
        assert!((r.tick_peak - 0.9).abs() < 1e-6);
        r.accept(vec![0.0, 0.0, 0.0, 0.0]);
        drain(&mut r, 2);
        assert_eq!(r.tick_peak, 0.0, "a quiet tick must not inherit the previous tick's peak");
        assert!((r.peak - 0.9).abs() < 1e-6, "the session peak still remembers it");
    }

    #[test]
    fn system_audio_going_quiet_is_reported_once_after_the_warn_window() {
        let t0 = Instant::now();
        let mut watch = SourceSilence::new(t0, AUDIBLE_LEVEL, SOURCE_SILENCE_WARN_AFTER);
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(9)), None);
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(10)), Some(true));
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(11)), None);
    }

    #[test]
    fn audible_again_clears_the_warning_once() {
        let t0 = Instant::now();
        let mut watch = SourceSilence::new(t0, AUDIBLE_LEVEL, SOURCE_SILENCE_WARN_AFTER);
        watch.observe(0.0, t0 + Duration::from_secs(10));
        assert_eq!(watch.observe(0.5, t0 + Duration::from_secs(12)), Some(false));
        assert_eq!(watch.observe(0.5, t0 + Duration::from_secs(13)), None);
    }

    // Needs a real microphone, so it only runs on request:
    // cargo test mic_refresh_settles -- --ignored --nocapture
    #[test]
    #[ignore]
    fn mic_refresh_settles_on_real_hardware() {
        let host = cpal::default_host();
        let mut sources = Vec::new();
        let mut peaks = PeakLog::default();
        assert_eq!(refresh_microphone(&host, None, 48_000, &mut sources, &mut peaks), Ok(true));
        let mut mix = vec![0.0f32; 4_800];
        for _ in 0..8 {
            std::thread::sleep(Duration::from_secs(1));
            sources[0].mix_into(&mut mix);
            assert_eq!(refresh_microphone(&host, None, 48_000, &mut sources, &mut peaks), Ok(false));
        }
    }

    #[test]
    fn microphone_room_tone_does_not_warn() {
        let t0 = Instant::now();
        let mut watch = SourceSilence::new(t0, SILENCE_PEAK, MIC_SILENCE_WARN_AFTER);
        let room_tone = 10.0f32.powf(-70.0 / 20.0);
        assert_eq!(watch.observe(room_tone, t0 + Duration::from_secs(29)), None);
        assert_eq!(watch.observe(room_tone, t0 + Duration::from_secs(60)), None);
    }

    #[test]
    fn microphone_digital_silence_warns_at_30_seconds_and_sound_clears_once() {
        let t0 = Instant::now();
        let mut watch = SourceSilence::new(t0, SILENCE_PEAK, MIC_SILENCE_WARN_AFTER);
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(29)), None);
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(30)), Some(true));
        assert_eq!(watch.observe(0.0, t0 + Duration::from_secs(31)), None);
        assert_eq!(watch.observe(0.1, t0 + Duration::from_secs(32)), Some(false));
        assert_eq!(watch.observe(0.1, t0 + Duration::from_secs(33)), None);
    }

    #[test]
    fn no_silence_limit_never_expires() {
        let t0 = Instant::now();
        let mut watch = SilenceWatch::new(None, t0);
        assert!(!watch.observe(0.0, t0 + Duration::from_secs(3600)));
    }

    #[test]
    fn expires_once_quiet_for_the_whole_limit() {
        let t0 = Instant::now();
        let mut watch = SilenceWatch::new(Some(Duration::from_secs(60)), t0);
        assert!(!watch.observe(0.0, t0 + Duration::from_secs(59)));
        assert!(watch.observe(0.0, t0 + Duration::from_secs(60)));
    }

    #[test]
    fn audible_sound_restarts_the_clock() {
        let t0 = Instant::now();
        let mut watch = SilenceWatch::new(Some(Duration::from_secs(60)), t0);
        watch.observe(0.5, t0 + Duration::from_secs(50));
        assert!(!watch.observe(0.0, t0 + Duration::from_secs(100)));
        assert!(watch.observe(0.0, t0 + Duration::from_secs(110)));
    }

    #[test]
    fn sound_below_the_audible_level_still_counts_as_quiet() {
        let t0 = Instant::now();
        let mut watch = SilenceWatch::new(Some(Duration::from_secs(60)), t0);
        watch.observe(AUDIBLE_LEVEL / 2.0, t0 + Duration::from_secs(30));
        assert!(watch.observe(0.0, t0 + Duration::from_secs(60)));
    }

    #[test]
    fn linux_reports_system_capture_as_unavailable() {
        // Pins the platform split the GUI's copy and start_recording's error
        // message both depend on.
        assert_eq!(system_capture_supported(), !cfg!(target_os = "linux"));
    }
}
