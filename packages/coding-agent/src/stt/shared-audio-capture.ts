import { AudioCapture } from "@oh-my-pi/pi-natives";

export type AudioSink = (error: Error | null, samples: Float32Array) => void;
type CaptureHandle = { stop(): void };
type CaptureFactory = (sampleRate: number, callback: AudioSink) => CaptureHandle;

function openCapture(sampleRate: number, callback: AudioSink): CaptureHandle {
	const opening = AudioCapture.open(sampleRate, callback);
	let capture: AudioCapture | undefined;
	let stopped = false;
	void opening.wait().then(
		opened => {
			if (stopped) opened.stop();
			else capture = opened;
		},
		error => {
			if (!stopped) callback(error instanceof Error ? error : new Error(String(error)), new Float32Array());
		},
	);
	return {
		stop() {
			stopped = true;
			if (capture) capture.stop();
			else opening.cancel();
		},
	};
}

/** One 16 kHz microphone stream for live voice and both composer dictation paths.
 * Subscribers receive the same frames; stopping one never closes another's mic.
 */
export function createSharedAudioCapture(
	open: CaptureFactory = openCapture,
): CaptureFactory {
	const subscribers = new Set<AudioSink>();
	let capture: CaptureHandle | undefined;
	let rate: number | undefined;
	let generation = 0;
	return (sampleRate, callback) => {
		if (capture && rate !== sampleRate) throw new Error("Shared microphone sample rate differs from active capture");
		subscribers.add(callback);
		if (!capture) {
			const activeGeneration = ++generation;
			try {
				capture = open(sampleRate, (error, samples) => {
					if (activeGeneration !== generation) return;
					for (const subscriber of subscribers) subscriber(error, samples);
				});
				rate = sampleRate;
			} catch (error) {
				subscribers.delete(callback);
				throw error;
			}
		}
		let stopped = false;
		return {
			stop() {
				if (stopped) return;
				stopped = true;
				subscribers.delete(callback);
				if (subscribers.size === 0) {
					generation++;
					const previous = capture;
					capture = undefined;
					rate = undefined;
					previous?.stop();
				}
			},
		};
	};
}

export const sharedAudioCapture = createSharedAudioCapture();
