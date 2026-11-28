/**
 * Push-to-talk: records the player's voice while a button is held and has the
 * game server turn it into text.
 *
 * The audio is taken as raw samples straight from the microphone rather than
 * through a media recorder, so there is no audio format for the headset's
 * browser and the server to disagree about.
 */

const TARGET_RATE = 16000;
const MAX_SECONDS = 45;
const MIN_SECONDS = 0.35;

const RECORDER = `
class VoidRecorder extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel) this.port.postMessage(channel.slice(0));
    return true;
  }
}
registerProcessor('void-recorder', VoidRecorder);
`;

export class Voice {
  /** Why the microphone cannot be used, or '' when it can. */
  problem = 'The microphone did not answer. Allow it for this page, then leave and enter VR again.';

  private context: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private chunks: Float32Array[] = [];
  private samples = 0;
  private recording = false;

  get ready() {
    return this.problem === '';
  }

  /** Ask for the microphone. Call from a click, before entering VR, where the permission prompt can be answered. */
  async prepare(): Promise<void> {
    if (this.ready) return;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This browser offers no microphone here (the page must be secure).');
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const context = new AudioContext();
      this.context = context;
      const source = context.createMediaStreamSource(this.stream);
      const keep = (chunk: Float32Array) => {
        if (!this.recording || this.samples > MAX_SECONDS * context.sampleRate) return;
        this.chunks.push(chunk);
        this.samples += chunk.length;
      };
      // Nothing is heard from this graph; the silent path to the output only keeps it running.
      const silent = context.createGain();
      silent.gain.value = 0;
      silent.connect(context.destination);
      if (context.audioWorklet) {
        const url = URL.createObjectURL(new Blob([RECORDER], { type: 'application/javascript' }));
        await context.audioWorklet.addModule(url);
        URL.revokeObjectURL(url);
        const node = new AudioWorkletNode(context, 'void-recorder');
        node.port.onmessage = (event) => keep(event.data as Float32Array);
        source.connect(node).connect(silent);
      } else {
        const node = context.createScriptProcessor(4096, 1, 1);
        node.onaudioprocess = (event) => keep(event.inputBuffer.getChannelData(0).slice(0));
        source.connect(node).connect(silent);
      }
      this.problem = '';
    } catch (err) {
      this.problem =
        err instanceof DOMException && err.name === 'NotAllowedError'
          ? 'The microphone was not allowed. Allow it for this page and enter VR again.'
          : `No microphone: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /** Start listening. */
  start() {
    if (!this.ready || this.recording) return;
    void this.context?.resume();
    this.chunks = [];
    this.samples = 0;
    this.recording = true;
    this.beep(660, 880);
  }

  /**
   * Stop listening and return what was said. Resolves to '' when nothing was
   * (a tap, or silence), and rejects if the server could not transcribe.
   */
  async stop(): Promise<string> {
    if (!this.recording || !this.context) return '';
    this.recording = false;
    this.beep(880, 660);
    const rate = this.context.sampleRate;
    if (this.samples < MIN_SECONDS * rate) return '';

    // Down to the 16 kHz the speech model works at, averaging each stretch of
    // input that falls into one output sample.
    const input = new Float32Array(this.samples);
    let offset = 0;
    for (const chunk of this.chunks) {
      input.set(chunk, offset);
      offset += chunk.length;
    }
    this.chunks = [];
    const ratio = rate / TARGET_RATE;
    const pcm = new Int16Array(Math.floor(input.length / ratio));
    for (let i = 0; i < pcm.length; i++) {
      const from = Math.floor(i * ratio);
      const to = Math.min(input.length, Math.max(from + 1, Math.floor((i + 1) * ratio)));
      let sum = 0;
      for (let j = from; j < to; j++) sum += input[j];
      pcm[i] = Math.max(-1, Math.min(1, sum / (to - from))) * 32767;
    }

    const response = await fetch('/api/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: pcm.buffer,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) throw new Error(body?.error ?? `The game server answered ${response.status}`);
    return typeof body?.text === 'string' ? body.text : '';
  }

  /** A short rising or falling tone, so the player hears that listening began or ended. */
  private beep(from: number, to: number) {
    const context = this.context;
    if (!context) return;
    const now = context.currentTime;
    const tone = context.createOscillator();
    const gain = context.createGain();
    tone.frequency.setValueAtTime(from, now);
    tone.frequency.exponentialRampToValueAtTime(to, now + 0.09);
    gain.gain.setValueAtTime(0.05, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.12);
    tone.connect(gain).connect(context.destination);
    tone.start(now);
    tone.stop(now + 0.13);
  }

  dispose() {
    this.recording = false;
    for (const track of this.stream?.getTracks() ?? []) track.stop();
    void this.context?.close();
    this.stream = null;
    this.context = null;
    this.problem = 'The microphone did not answer. Allow it for this page, then leave and enter VR again.';
  }
}
