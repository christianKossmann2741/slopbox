import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Headset mode: what the game server adds so a VR headset on the home network
 * can play.
 *
 * - A browser only allows VR and the microphone on a secure page, and a page
 *   served from another machine is only secure over HTTPS. So a second, HTTPS
 *   door is opened for the headset and passes everything through to the normal
 *   server, which itself stays reachable from this computer only.
 * - That door is open to the whole network, and behind it is an AI account
 *   that costs money. So anything that comes through it must first be paired
 *   with the code printed in the terminal.
 * - Speech: the headset records the player's voice and this computer turns it
 *   into text with a local Whisper model.
 */

/** Header the HTTPS door adds to what it passes through. Stripped from anything a client sends. */
export const REMOTE_HEADER = 'x-void-remote';
const COOKIE = 'void_pair';
const MAX_FAILED_CODES = 5;

function lanAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) out.push(item.address);
    }
  }
  return out;
}

function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(command, args, (err, _stdout, stderr) => (err ? reject(new Error(stderr.trim() || err.message)) : resolve()));
  });
}

/** A self-signed certificate for this computer's network addresses, made once and reused. */
async function certificate(dir: string, hosts: string[]): Promise<{ key: Buffer; cert: Buffer }> {
  const keyFile = path.join(dir, 'key.pem');
  const certFile = path.join(dir, 'cert.pem');
  const hostsFile = path.join(dir, 'hosts.json');
  const wanted = JSON.stringify([...hosts].sort());
  const current = fs.existsSync(hostsFile) ? fs.readFileSync(hostsFile, 'utf8') : '';
  if (current !== wanted || !fs.existsSync(keyFile) || !fs.existsSync(certFile)) {
    const names = ['DNS:localhost', 'IP:127.0.0.1', ...hosts.map((host) => `IP:${host}`)].join(',');
    await run('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '825',
      '-keyout', keyFile, '-out', certFile,
      '-subj', '/CN=Void game on this Mac',
      '-addext', `subjectAltName=${names}`,
    ]);
    fs.writeFileSync(hostsFile, wanted);
  }
  return { key: fs.readFileSync(keyFile), cert: fs.readFileSync(certFile) };
}

/** Who may use the game from another device: those who have entered the code shown in the terminal. */
class Pairing {
  code = '';
  private tokens: string[] = [];
  private failures = 0;

  constructor(
    private file: string,
    private announce: (code: string) => void,
  ) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(saved.tokens)) this.tokens = saved.tokens.filter((t: unknown) => typeof t === 'string').slice(-20);
    } catch {
      // Nothing paired yet.
    }
    this.newCode();
  }

  private newCode() {
    this.code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    this.failures = 0;
  }

  isPaired(req: IncomingMessage): boolean {
    const cookie = /(?:^|;\s*)void_pair=([a-f0-9]{48})/.exec(req.headers.cookie ?? '')?.[1];
    return Boolean(cookie) && this.tokens.includes(cookie as string);
  }

  /** Returns a token to keep as a cookie, or null for a wrong code. */
  pair(code: string): string | null {
    const given = Buffer.from(code.padEnd(6).slice(0, 6));
    if (!crypto.timingSafeEqual(given, Buffer.from(this.code))) {
      // A handful of guesses, then the code changes: six digits must not be searchable.
      if (++this.failures >= MAX_FAILED_CODES) {
        this.newCode();
        this.announce(this.code);
      }
      return null;
    }
    const token = crypto.randomBytes(24).toString('hex');
    this.tokens = [...this.tokens, token].slice(-20);
    fs.writeFileSync(this.file, JSON.stringify({ tokens: this.tokens }));
    // Each code pairs one device; show the one for the next.
    this.newCode();
    this.announce(this.code);
    return token;
  }
}

/** Speech to text with a local whisper.cpp server, started on first use and kept running. */
class Transcriber {
  private child: ChildProcess | null = null;
  private ready: Promise<number> | null = null;

  constructor(
    private model: string,
    private log: (text: string) => void,
  ) {}

  /** Start the model loading now, so the first sentence does not wait for it. */
  warm() {
    void this.start().catch((err) => this.log(`Speech recognition is not available: ${err.message}`));
  }

  private start(): Promise<number> {
    this.ready ??= (async () => {
      if (!fs.existsSync(this.model)) {
        throw new Error(`the Whisper model is missing (${this.model}). See "Playing in VR" in the README.`);
      }
      const port = await freePort();
      const child = spawn(
        'whisper-server',
        // Greedy decoding and no retries: these are short commands, and speed matters more than the last bit of accuracy.
        ['-m', this.model, '--host', '127.0.0.1', '--port', String(port), '-bs', '1', '-bo', '1', '-nf', '-nt'],
        { stdio: 'ignore' },
      );
      this.child = child;
      const failed = new Promise<never>((_, reject) => {
        child.once('error', (err: NodeJS.ErrnoException) =>
          reject(new Error(err.code === 'ENOENT' ? 'whisper-server is not installed (brew install whisper-cpp)' : err.message)),
        );
        child.once('exit', (code) => {
          this.child = null;
          this.ready = null;
          reject(new Error(`whisper-server stopped (exit ${code})`));
        });
      });
      failed.catch(() => {});
      const up = (async () => {
        for (let i = 0; i < 240; i++) {
          if (await fetch(`http://127.0.0.1:${port}/`).then((r) => r.ok, () => false)) return port;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        throw new Error('whisper-server did not start within a minute');
      })();
      await Promise.race([up, failed]);
      // The first transcription after loading is several times slower; spend it on silence.
      await this.infer(port, Buffer.alloc(16000 * 2), 'en').catch(() => '');
      return port;
    })();
    this.ready.catch(() => (this.ready = null));
    return this.ready;
  }

  /** `pcm` is 16 kHz mono signed 16-bit audio. Returns what was said, or '' for silence. */
  async transcribe(pcm: Buffer, language: string): Promise<string> {
    if (pcm.length < 16000 * 2 * 0.3) return '';
    const text = await this.infer(await this.start(), pcm, language);
    // Whisper describes non-speech in brackets ("[BLANK_AUDIO]", "(wind blowing)").
    return text.replace(/\[[^\]]*\]|\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
  }

  private async infer(port: number, pcm: Buffer, language: string): Promise<string> {
    const header = Buffer.alloc(44);
    header.write('RIFF', 0);
    header.writeUInt32LE(36 + pcm.length, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(1, 22);
    header.writeUInt32LE(16000, 24);
    header.writeUInt32LE(32000, 28);
    header.writeUInt16LE(2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);

    const seconds = pcm.length / 32000;
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(Buffer.concat([header, pcm]))], { type: 'audio/wav' }), 'speech.wav');
    form.set('response_format', 'json');
    form.set('temperature', '0');
    form.set('language', language);
    // Whisper always listens to a 30 second window (1500 steps). Telling it
    // how much of that is real audio is what makes short commands fast.
    // Cutting it too close costs accuracy, so never go below about ten seconds.
    form.set('audio_ctx', String(Math.min(1500, Math.max(512, Math.ceil((seconds + 3) * 50)))));
    form.set('prompt', 'The player tells an AI what to build in a 3D game world.');
    const response = await fetch(`http://127.0.0.1:${port}/inference`, { method: 'POST', body: form });
    if (!response.ok) throw new Error(`whisper-server answered ${response.status}`);
    const body = (await response.json()) as { text?: string; error?: string };
    if (body.error) throw new Error(body.error);
    return body.text ?? '';
  }

  close() {
    this.child?.kill();
    this.child = null;
    this.ready = null;
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });
}

export interface HeadsetModeOptions {
  /** Where pairing and certificate files are kept. */
  dataDir: string;
  /** Folder that holds `tools/whisper/`. */
  root: string;
  env: Record<string, string | undefined>;
  log: (text: string) => void;
}

export class HeadsetMode {
  readonly enabled: boolean;
  private pairing: Pairing | null = null;
  private transcriber: Transcriber;
  private door: https.Server | null = null;
  private dir: string;
  private doorPort: number;

  constructor(private options: HeadsetModeOptions) {
    const { env, dataDir, root } = options;
    this.enabled = env.VOID_VR === '1' || env.VOID_VR === 'true';
    this.dir = path.join(dataDir, '.void-vr');
    this.doorPort = Number(env.VOID_VR_PORT) || 5443;
    const model = env.VOID_WHISPER_MODEL || path.join(root, 'tools', 'whisper', 'ggml-large-v3-turbo-q5_0.bin');
    this.transcriber = new Transcriber(model, options.log);
  }

  /** Open the HTTPS door in front of the game server listening on `port`, and say how to connect. */
  async open(port: number) {
    if (!this.enabled) return;
    const { log } = this.options;
    fs.mkdirSync(this.dir, { recursive: true });
    const announce = (code: string) => log(`  Pairing code for the next device: ${code}`);
    this.pairing = new Pairing(path.join(this.dir, 'paired.json'), announce);
    const hosts = lanAddresses();
    const { key, cert } = await certificate(this.dir, hosts);

    const forwardHeaders = (req: IncomingMessage) => {
      const headers = { ...req.headers, [REMOTE_HEADER]: '1' };
      return headers;
    };
    const door = https.createServer({ key, cert }, (req, res) => {
      const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: req.url, headers: forwardHeaders(req) }, (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      res.on('close', () => upstream.destroy());
      req.pipe(upstream);
    });
    // The dev server's live-reload socket.
    door.on('upgrade', (req, socket, head) => {
      const upstream = net.connect(port, '127.0.0.1', () => {
        const lines = [`${req.method} ${req.url} HTTP/1.1`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
        upstream.write(lines.join('\r\n') + '\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
      });
      const drop = () => {
        upstream.destroy();
        socket.destroy();
      };
      upstream.on('error', drop);
      socket.on('error', drop);
    });
    await new Promise<void>((resolve, reject) => {
      door.once('error', reject);
      door.listen(this.doorPort, '0.0.0.0', resolve);
    });
    this.door = door;
    this.transcriber.warm();

    log('');
    log('  Headset mode is on.');
    if (hosts.length === 0) log('  No network connection found: the headset cannot reach this computer.');
    for (const host of hosts) log(`  In the headset's browser open:  https://${host}:${this.doorPort}`);
    log('  Accept the certificate warning once (Advanced, then Proceed).');
    announce(this.pairing.code);
    log(`  With a USB cable instead:  adb reverse tcp:${port} tcp:${port}  then open  http://localhost:${port}`);
    log('');
  }

  /**
   * Gate for /api. Returns true if the request was answered here (refused, or
   * it was the pairing request itself) and must go no further.
   */
  guard(req: IncomingMessage, res: ServerResponse, route: string, readJson: () => Promise<unknown>): boolean | Promise<boolean> {
    const remote = req.headers[REMOTE_HEADER] === '1';
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
      return true;
    };
    if (route === '/pair') {
      if (!remote || !this.pairing) return json(200, { paired: true });
      if (req.method !== 'POST') return json(200, { paired: this.pairing.isPaired(req) });
      const pairing = this.pairing;
      return readJson().then((body) => {
        const code = typeof (body as { code?: unknown })?.code === 'string' ? (body as { code: string }).code.trim() : '';
        const token = pairing.pair(code);
        if (!token) return json(403, { error: 'That code is not right. Check the terminal on your computer for the current one.' });
        return json(200, { paired: true }, { 'Set-Cookie': `${COOKIE}=${token}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Strict` });
      });
    }
    if (remote && !(this.pairing?.isPaired(req) ?? false)) return json(401, { error: 'This device is not paired with the game yet.', pair: true });
    return false;
  }

  transcribe(pcm: Buffer, language: string) {
    return this.transcriber.transcribe(pcm, language);
  }

  close() {
    this.door?.close();
    this.door = null;
    this.transcriber.close();
  }
}
