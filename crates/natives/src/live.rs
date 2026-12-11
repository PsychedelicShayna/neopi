//! N-API bindings for the Codex live WebRTC peer.
//!
//! The TypeScript host owns authenticated signaling and the sideband protocol;
//! the realtime peer, Opus media, and speaker playback live in
//! `omp_voice::live`. This class adapts its callbacks to non-blocking
//! threadsafe functions and its PCM input to `Float32Array`.

use std::sync::Arc;

use napi::{
	bindgen_prelude::{Float32Array, Result},
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
};
use napi_derive::napi;
use omp_voice::live::{DEFAULT_OPEN_TIMEOUT_MS, LiveCallbacks, LivePeerCore};

/// Speaker backlog still waiting to play, and audio already dropped to keep it
/// near two seconds.
#[napi(object)]
pub struct PlaybackQueueStats {
	/// Milliseconds of audio still queued for the speaker.
	pub queued_ms:  u32,
	/// Milliseconds of audio dropped so playback could catch up to live.
	pub dropped_ms: u32,
}

type StringCallback = ThreadsafeFunction<String, UnknownReturnValue>;
type LevelCallback = ThreadsafeFunction<f64, UnknownReturnValue>;

/// WebRTC peer that accepts 16 kHz mono PCM and renders remote Opus audio.
#[napi]
pub struct LiveWebRtcPeer {
	inner: Arc<LivePeerCore>,
}

#[napi]
impl LiveWebRtcPeer {
	/// Create an idle peer and register its event, output-level, and failure
	/// callbacks.
	#[napi(constructor)]
	pub fn new(
		#[napi(ts_arg_type = "(error: Error | null, payload: string) => void")]
		on_event: StringCallback,
		#[napi(ts_arg_type = "(error: Error | null, level: number) => void")] on_level: LevelCallback,
		#[napi(ts_arg_type = "(error: Error | null, message: string) => void")]
		on_failure: StringCallback,
	) -> Self {
		Self {
			inner: Arc::new(LivePeerCore::new(LiveCallbacks {
				event:   Box::new(move |payload| {
					on_event.call(Ok(payload), ThreadsafeFunctionCallMode::NonBlocking);
				}),
				level:   Box::new(move |level| {
					on_level.call(Ok(level), ThreadsafeFunctionCallMode::NonBlocking);
				}),
				failure: Box::new(move |message| {
					on_failure.call(Ok(message), ThreadsafeFunctionCallMode::NonBlocking);
				}),
			})),
		}
	}

	/// Start the native media peer and return its SDP offer.
	#[napi]
	pub async fn create_offer(&self) -> Result<String> {
		self
			.inner
			.create_offer()
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Apply the remote SDP answer returned by Codex signaling.
	#[napi]
	pub async fn accept_answer(&self, sdp: String) -> Result<()> {
		self
			.inner
			.accept_answer(sdp)
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Wait until the `oai-events` data channel is open.
	#[napi]
	pub async fn wait_for_open(&self, timeout_ms: Option<u32>) -> Result<()> {
		self
			.inner
			.wait_for_open(timeout_ms.unwrap_or(DEFAULT_OPEN_TIMEOUT_MS))
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Queued speaker backlog and audio dropped to stay within about two
	/// seconds.
	#[napi]
	pub fn playback_queue_stats(&self) -> PlaybackQueueStats {
		let stats = self.inner.playback_queue_stats();
		PlaybackQueueStats { queued_ms: stats.queued_ms, dropped_ms: stats.dropped_ms }
	}

	/// Queue 16 kHz mono floating-point PCM; false means the queue dropped it.
	#[napi]
	pub fn push_audio(&self, samples: Float32Array) -> Result<bool> {
		self
			.inner
			.push_audio(&samples)
			.map_err(napi::Error::from_reason)
	}

	/// Enable or disable microphone transmission, discarding partial muted
	/// frames.
	#[napi]
	pub fn set_muted(&self, muted: bool) -> Result<()> {
		self
			.inner
			.set_muted(muted)
			.map_err(napi::Error::from_reason)
	}

	/// Silence queued audio and discard new remote audio without muting the
	/// microphone.
	#[napi]
	pub fn set_output_suppressed(&self, suppressed: bool) -> Result<()> {
		self
			.inner
			.set_output_suppressed(suppressed)
			.map_err(napi::Error::from_reason)
	}

	/// Send one client event as `oai-events` data-channel text.
	#[napi]
	pub async fn send_event(&self, payload: String) -> Result<()> {
		self
			.inner
			.send_event(payload)
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Close media, the data channel, the peer connection, and speaker playback.
	#[napi]
	pub async fn close(&self) {
		self.inner.close().await;
	}
}

impl Drop for LiveWebRtcPeer {
	fn drop(&mut self) {
		if self.inner.is_closing() {
			return;
		}
		let inner = Arc::clone(&self.inner);
		if let Ok(runtime) = tokio::runtime::Handle::try_current() {
			runtime.spawn(async move {
				inner.close().await;
			});
		}
	}
}
