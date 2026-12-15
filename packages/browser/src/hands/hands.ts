/**
 * Dexter-1 as the browser's mouse "hands" (SteelmanLabs/Dexter-1-0.8B, a vision-language-action model): it takes one
 * short instruction ("Drag the card \"Candle\" to the \"Done\" column") and plays mouse gestures the ref actions cannot do
 * (drag, hover, right-click, double-click, a canvas, a control with no ref). Measured in R1 (~/.marshal/dexter-eval):
 * 10-12 of 12 such tasks at 1-3 s each, where the ref engine had none.
 *
 * The model runs in a Dexter server (DEXTER_URL / configuration dexterUrl; default a local MLX server started on demand
 * from dexterHome and stopped after ten idle minutes). Dexter's own client runs as a sidecar (src/hands/sidecar.py, in the
 * server's venv) that reads frames from this process and writes mouse events back; the events go into the tab as CDP
 * Input events, so the real cursor never moves.
 */
import { spawn, type ChildProcess } from 'node:child_process';
// The extension host provides these modules under their bare names only (not node:fs / node:net).
import fs from 'fs';
import http from 'http';
import os from 'node:os';
import path from 'node:path';
import type { ActOutcome, PointerEvent, Target } from '../target.js';

export interface HandsConfiguration {
  /** ws URL of a Dexter server (a GPU server, for example). Default: a local MLX server this extension starts. */
  readonly dexterUrl?: string;
  /** The Dexter repository with its server venv (default ~/.marshal/dexter/dexter). */
  readonly dexterHome?: string;
}

export interface HandsRun {
  readonly instruction: string;
  /** release: the gesture ends at the first button release; status: it runs until the model says complete. */
  readonly end?: 'release' | 'status';
  readonly timeoutMs?: number;
}

export interface HandsResult extends ActOutcome {
  readonly how?: string;
  readonly seconds?: number;
}

const LOCAL_HOST = '127.0.0.1';
const LOCAL_PORT = 8765;
const IDLE_MS = 10 * 60_000;
/** The first start downloads the weights (4.4 GB) into the Hugging Face cache. */
const SERVER_START_MS = 15 * 60_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const FRAME_QUALITY = 70;

type PointerTarget = Target & Required<Pick<Target, 'pointerInput' | 'screencast' | 'viewport'>>;

/** Whether this target can take Dexter's mouse input (the managed Chrome can; the person's Chrome and apps cannot yet). */
export function pointerCapable(target: Target): target is PointerTarget {
  return (
    typeof target.pointerInput === 'function' &&
    typeof target.screencast === 'function' &&
    typeof target.viewport === 'function'
  );
}

export class DexterHands {
  private server: ChildProcess | null = null;
  private sidecar: ChildProcess | null = null;
  private sidecarReady: Promise<void> | null = null;
  private pending = new Map<number, (result: Record<string, unknown>) => void>();
  private onMouse: ((event: PointerEvent) => void) | null = null;
  private nextId = 1;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(private readonly configuration: HandsConfiguration = {}) {}

  private get home(): string {
    return this.configuration.dexterHome || path.join(os.homedir(), '.marshal', 'dexter', 'dexter');
  }

  private get url(): string {
    return (
      this.configuration.dexterUrl ||
      process.env['DEXTER_URL'] ||
      'ws://' + LOCAL_HOST + ':' + String(LOCAL_PORT) + '/ws'
    );
  }

  private get python(): string {
    return path.join(this.home, 'server', '.venv', 'bin', 'python');
  }

  /** What browser.status shows. */
  status(): { available: boolean; detail: string } {
    if (!fs.existsSync(this.python))
      return {
        available: false,
        detail:
          'Dexter is not installed at ' +
          this.home +
          ' (clone github.com/Steelman-Labs/dexter there and run uv sync in server/)',
      };
    return {
      available: true,
      detail: 'Dexter-1 hands via ' + this.url + (this.server ? ' (local server running)' : ''),
    };
  }

  /** One gesture on the target; runs one at a time. */
  run(target: Target, request: HandsRun): Promise<HandsResult> {
    const result = this.busy.then(() => this.runOne(target, request));
    this.busy = result.catch(() => undefined);
    return result;
  }

  private async runOne(target: Target, request: HandsRun): Promise<HandsResult> {
    if (!pointerCapable(target))
      return {
        ok: false,
        needsRealInput: true,
        error:
          'pointer_unsupported: the mouse model works in the managed Chrome only on this backend',
      };
    if (!request.instruction.trim()) return { ok: false, error: 'pointer: no instruction' };
    this.touch();
    try {
      await this.ensureServer();
      await this.ensureSidecar();
    } catch (error) {
      return {
        ok: false,
        error: 'dexter_unavailable: ' + (error instanceof Error ? error.message : String(error)),
      };
    }
    const view = target.viewport();
    const size = { w: Math.round(view.width), h: Math.round(view.height) };
    let chain: Promise<unknown> = Promise.resolve();
    let inputError: string | null = null;
    this.onMouse = (event) => {
      chain = chain.then(() =>
        target.pointerInput(event).catch((error: unknown) => {
          inputError = error instanceof Error ? error.message : String(error);
        }),
      );
    };
    const pushFrame = (jpeg: string): void => {
      this.send({ op: 'frame', jpeg, w: size.w, h: size.h });
    };
    const first = await target.screenshot({ format: 'jpeg', quality: FRAME_QUALITY });
    pushFrame(first.data);
    const cast = await target.screencast(
      { maxWidth: size.w, maxHeight: size.h, quality: FRAME_QUALITY },
      (jpeg) => {
        pushFrame(jpeg);
      },
    );
    const id = this.nextId++;
    const started = Date.now();
    try {
      const answer = await new Promise<Record<string, unknown>>((resolve) => {
        const timer = setTimeout(
          () => {
            this.pending.delete(id);
            resolve({ ok: false, error: 'pointer: no answer from the mouse model' });
          },
          (request.timeoutMs ?? DEFAULT_TIMEOUT_MS) + 20_000,
        );
        this.pending.set(id, (value) => {
          clearTimeout(timer);
          resolve(value);
        });
        this.send({
          op: 'act',
          id,
          instruction: request.instruction,
          // Default status: a double-click or a drag goes past its first button release (R1: release cut every double-click).
          end: request.end ?? 'status',
          timeout_s: (request.timeoutMs ?? DEFAULT_TIMEOUT_MS) / 1000,
          w: size.w,
          h: size.h,
        });
      });
      await chain;
      // Let the page settle after the last event (a menu opening, a drop handler).
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (answer['ok'] !== true)
        return { ok: false, error: 'pointer: ' + textOf(answer['error'], 'failed') };
      const failedInput = inputError as string | null;
      if (failedInput !== null) return { ok: false, error: 'pointer: ' + failedInput };
      const how = textOf(answer['how'], '');
      return {
        ok: how !== 'impossible',
        how,
        seconds: Number(answer['seconds'] ?? (Date.now() - started) / 1000),
        ...(how === 'impossible'
          ? { error: 'pointer: the mouse model says this is impossible on the page' }
          : {}),
      };
    } finally {
      this.onMouse = null;
      await cast.stop().catch(() => undefined);
      this.touch();
    }
  }

  private send(message: Record<string, unknown>): void {
    this.sidecar?.stdin?.write(JSON.stringify(message) + '\n');
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => void this.stop(), IDLE_MS);
    this.idleTimer.unref();
  }

  private isLocal(): boolean {
    try {
      const parsed = new URL(this.url);
      return (
        (parsed.hostname === LOCAL_HOST || parsed.hostname === 'localhost') &&
        Number(parsed.port) === LOCAL_PORT
      );
    } catch {
      return false;
    }
  }

  /** Read through a method: the exit handler clears it while ensureServer() waits. */
  private serverRunning(): boolean {
    return this.server !== null;
  }

  private async ensureServer(): Promise<void> {
    if (!this.isLocal() || (await listening(LOCAL_HOST, LOCAL_PORT))) return;
    if (!this.server) {
      const binary = path.join(this.home, 'server', '.venv', 'bin', 'dexter-server');
      if (!fs.existsSync(binary)) throw new Error(this.status().detail);
      const child = spawn(
        binary,
        ['serve', '--host', LOCAL_HOST, '--port', String(LOCAL_PORT), '--device', 'mlx'],
        {
          cwd: path.join(this.home, 'server'),
          stdio: 'ignore',
          detached: false,
        },
      );
      child.on('exit', () => {
        if (this.server === child) this.server = null;
      });
      this.server = child;
    }
    const deadline = Date.now() + SERVER_START_MS;
    while (Date.now() < deadline) {
      if (!this.serverRunning()) throw new Error('the local Dexter server exited while starting');
      if (await listening(LOCAL_HOST, LOCAL_PORT)) return;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new Error('the local Dexter server did not start in time');
  }

  private ensureSidecar(): Promise<void> {
    if (this.sidecar && this.sidecarReady) return this.sidecarReady;
    const script = sidecarScript();
    if (!fs.existsSync(this.python)) return Promise.reject(new Error(this.status().detail));
    const child = spawn(this.python, ['-I', script, this.url], {
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    this.sidecar = child;
    this.sidecarReady = new Promise<void>((resolve, reject) => {
      let buffer = '';
      const timer = setTimeout(() => {
        reject(new Error('the Dexter client did not start'));
      }, 30_000);
      child.stdout.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let at: number;
        while ((at = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          if (message['op'] === 'ready') {
            clearTimeout(timer);
            resolve();
          } else if (message['op'] === 'mouse') this.onMouse?.(message as unknown as PointerEvent);
          else if (message['op'] === 'result') {
            const done = this.pending.get(Number(message['id']));
            this.pending.delete(Number(message['id']));
            done?.(message);
          }
        }
      });
      child.on('exit', () => {
        clearTimeout(timer);
        if (this.sidecar === child) {
          this.sidecar = null;
          this.sidecarReady = null;
        }
        for (const done of this.pending.values())
          done({ ok: false, error: 'the Dexter client exited' });
        this.pending.clear();
        reject(new Error('the Dexter client exited'));
      });
    });
    this.sidecarReady.catch(() => undefined);
    return this.sidecarReady;
  }

  /** Stops the sidecar and the local server this extension started (never a server someone else runs). */
  stop(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const sidecar = this.sidecar;
    this.sidecar = null;
    this.sidecarReady = null;
    if (sidecar) {
      sidecar.stdin?.end(JSON.stringify({ op: 'quit' }) + '\n');
      setTimeout(() => {
        sidecar.kill('SIGKILL');
      }, 3000).unref();
    }
    const server = this.server;
    this.server = null;
    if (server) {
      server.kill('SIGTERM');
      setTimeout(() => {
        server.kill('SIGKILL');
      }, 5000).unref();
    }
    return Promise.resolve();
  }
}

function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : fallback;
}

function sidecarScript(): string {
  const candidates = [
    path.join(__dirname, 'hands', 'sidecar.py'),
    path.join(__dirname, '..', 'src', 'hands', 'sidecar.py'),
    path.join(__dirname, 'sidecar.py'),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? (candidates[0] as string);
}

/** Something answers HTTP on the port (a Dexter server answers a plain GET with an error status, which counts). */
function listening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const request = http.get({ host, port, path: '/', timeout: 1000 }, (response) => {
      response.resume();
      resolve(true);
    });
    request.on('timeout', () => {
      request.destroy();
      resolve(false);
    });
    request.on('error', () => {
      resolve(false);
    });
  });
}
