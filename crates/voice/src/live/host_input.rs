//! Microphone audio supplied by the host instead of the peer's own capture:
//! 16 kHz mono PCM, upsampled to the processing rate for [`super::MicWorker`].

use std::{
	f32::consts::PI,
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
};

use crate::{dump::SampleTap, processing::PROCESSING_SAMPLE_RATE};

/// Rate of the PCM a host pushes.
const HOST_SAMPLE_RATE: u32 = 16_000;
const FACTOR: usize = (PROCESSING_SAMPLE_RATE / HOST_SAMPLE_RATE) as usize;
/// Input samples each output sample is interpolated from.
const TAPS: usize = 16;

/// Polyphase windowed-sinc interpolator, continuous across pushes.
struct Upsampler {
	phases:  [[f32; TAPS]; FACTOR],
	history: [f32; TAPS],
	output:  Vec<f32>,
}

impl Upsampler {
	fn new() -> Self {
		let mut phases = [[0.0f32; TAPS]; FACTOR];
		let length = (TAPS * FACTOR) as f32;
		for (phase, taps) in phases.iter_mut().enumerate() {
			for (index, tap) in taps.iter_mut().enumerate() {
				let position = (index * FACTOR + phase) as f32;
				let x = (position - (length - 1.0) / 2.0) / FACTOR as f32;
				let sinc = if x.abs() < 1e-6 {
					1.0
				} else {
					(PI * x).sin() / (PI * x)
				};
				let hann = (PI * (position + 0.5) / length).sin().powi(2);
				*tap = sinc * hann;
			}
			let sum: f32 = taps.iter().sum();
			taps.iter_mut().for_each(|tap| *tap /= sum);
		}
		Self { phases, history: [0.0; TAPS], output: Vec::new() }
	}

	fn process(&mut self, samples: &[f32]) -> &[f32] {
		self.output.clear();
		for &sample in samples {
			self.history.rotate_right(1);
			self.history[0] = sample;
			for taps in &self.phases {
				self.output.push(
					taps
						.iter()
						.zip(&self.history)
						.map(|(tap, value)| tap * value)
						.sum(),
				);
			}
		}
		&self.output
	}
}

/// Producer end of a host-fed call.
pub(super) struct HostInput {
	tap:       SampleTap,
	dropped:   Arc<AtomicU64>,
	upsampler: Upsampler,
}

impl HostInput {
	/// `dropped` is the overflow counter `tap` was created with.
	pub(super) fn new(tap: SampleTap, dropped: Arc<AtomicU64>) -> Self {
		Self { tap, dropped, upsampler: Upsampler::new() }
	}

	/// Queue 16 kHz mono PCM; false when the queue dropped any of it.
	pub(super) fn push(&mut self, samples: &[f32]) -> bool {
		let before = self.dropped.load(Ordering::Relaxed);
		self.tap.push(self.upsampler.process(samples));
		self.dropped.load(Ordering::Relaxed) == before
	}
}

#[cfg(test)]
mod tests {
	use std::time::Duration;

	use super::*;
	use crate::dump::sample_channel;

	/// Amplitude of `frequency` in `samples` at the processing rate.
	fn amplitude(samples: &[f32], frequency: f32) -> f32 {
		let (mut re, mut im) = (0.0f32, 0.0f32);
		for (index, sample) in samples.iter().enumerate() {
			let angle = 2.0 * PI * frequency * index as f32 / PROCESSING_SAMPLE_RATE as f32;
			re += sample * angle.cos();
			im += sample * angle.sin();
		}
		2.0 * re.hypot(im) / samples.len() as f32
	}

	#[test]
	fn upsampling_keeps_speech_and_rejects_its_images() {
		let tone: Vec<f32> = (0..3_200)
			.map(|index| (2.0 * PI * 1_000.0 * index as f32 / HOST_SAMPLE_RATE as f32).sin() * 0.5)
			.collect();
		let mut upsampler = Upsampler::new();
		// Uneven pushes: the interpolator must carry its history across them.
		let mut output = Vec::new();
		for chunk in tone.chunks(147) {
			output.extend_from_slice(upsampler.process(chunk));
		}
		assert_eq!(output.len(), tone.len() * FACTOR);
		let steady = &output[480..480 + 8_640];
		assert!((amplitude(steady, 1_000.0) - 0.5).abs() < 0.02);
		assert!(amplitude(steady, 15_000.0) < 0.005);
		assert!(amplitude(steady, 17_000.0) < 0.005);
	}

	#[test]
	fn push_reports_overflow() {
		let dropped = Arc::new(AtomicU64::new(0));
		let (tap, source) = sample_channel(Arc::clone(&dropped));
		let mut input = HostInput::new(tap, dropped);
		assert!(input.push(&[0.25; 320]));
		assert!((0..100_000).any(|_| !input.push(&[0.25; 320])), "a stalled consumer must overflow");
		source.drain(|_| {});
		assert_eq!(
			source
				.recv_timeout(Duration::from_millis(1), |_| {})
				.is_ok(),
			false
		);
		assert!(input.push(&[0.25; 320]), "audio flows again once the consumer catches up");
	}
}
