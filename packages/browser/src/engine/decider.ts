/**
 * The extension's only way to a model: the host's `marshal.models.decide` capability (marshal-sdk model services).
 * Which provider and model answer is the host's configuration, never this code (Omer's rule of 2026-11-22: every model
 * through marshal-sdk, no provider code inside an extension).
 */
import {
  DECIDE_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  type DecideFailure,
  type DecideMultiInput,
  type DecideMultiOutput,
  type DecideSchemaInput,
  type DecideSchemaOutput,
  type InvocationContext,
  type RuntimeExecuteFn,
} from '../contracts.js';
import { asAsked, strictSchema } from './schema.js';

/**
 * A failed decide call. `unavailable` codes stop a task with `decisions_unavailable`. So does any failure of the host
 * to run the capability at all (`hostFailure`: a non-success runtime status or a rejected call), whatever its code:
 * those say nothing about the page, so they must not read as the page being `blocked`.
 */
export class DecideError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hostFailure = false,
  ) {
    super(`${code}: ${message}`);
    this.name = 'DecideError';
  }

  get unavailable(): boolean {
    return this.hostFailure || UNAVAILABLE.has(this.code);
  }
}

const UNAVAILABLE = new Set([
  'NOT_FOUND',
  'DENIED',
  'JEV_NOT_CONNECTED',
  'JEV_INVALID_KEY',
  'JEV_RATE_LIMITED',
  'JEV_UNAVAILABLE',
  'JEV_ABORTED',
]);

export interface Decider {
  judge(input: DecideMultiInput): Promise<DecideMultiOutput>;
  extract(input: DecideSchemaInput): Promise<DecideSchemaOutput>;
  /** Whether the host offers the capability at all (it makes no model call). */
  probe(): Promise<{ readonly available: boolean; readonly detail: string }>;
}

/**
 * Hedged decisions (Phase 5). A decision slower than the measured spread of recent ones is asked a second time; the
 * first answer wins and the late one is dropped (the host offers no cancel). The delay is the upper fence of recent
 * latencies, Q3 + 1.5 x IQR over the last HEDGE_WINDOW answers, clamped to [HEDGE_MIN_MS, HEDGE_MAX_MS]; with fewer
 * than HEDGE_MIN_SAMPLES it is HEDGE_DEFAULT_MS. Only judge() is hedged: extract() answers are long and rarely retried.
 */
const HEDGE_WINDOW = 30;
const HEDGE_MIN_SAMPLES = 5;
const HEDGE_DEFAULT_MS = 2500;
const HEDGE_MIN_MS = 700;
const HEDGE_MAX_MS = 6000;
const latencies: number[] = [];
const hedgeCounters = { decisions: 0, hedged: 0, hedgeWon: 0 };

/** How many decisions were hedged and how often the second request answered first (browser.status decide.hedge). */
export function hedgeStats(): Readonly<typeof hedgeCounters> & { readonly delayMs: number } {
  return { ...hedgeCounters, delayMs: hedgeDelay() };
}

export function hedgeDelay(samples: readonly number[] = latencies): number {
  if (samples.length < HEDGE_MIN_SAMPLES) return HEDGE_DEFAULT_MS;
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number): number => {
    const index = (sorted.length - 1) * q;
    const low = Math.floor(index);
    const high = Math.ceil(index);
    return (sorted[low] ?? 0) + ((sorted[high] ?? 0) - (sorted[low] ?? 0)) * (index - low);
  };
  const q1 = at(0.25);
  const q3 = at(0.75);
  return Math.round(Math.min(HEDGE_MAX_MS, Math.max(HEDGE_MIN_MS, q3 + 1.5 * (q3 - q1))));
}

function noteLatency(ms: number): void {
  latencies.push(ms);
  if (latencies.length > HEDGE_WINDOW) latencies.shift();
}

/** Runs ask() and, when it has not answered after the hedge delay, once more; the first success wins. */
export function hedged<T>(ask: () => Promise<T>, delayMs: number = hedgeDelay()): Promise<T> {
  hedgeCounters.decisions += 1;
  const began = Date.now();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let failures = 0;
    let launched = 1;
    let firstError: Error | undefined;
    const attempt = (second: boolean): void => {
      ask().then(
        (value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (second) hedgeCounters.hedgeWon += 1;
          noteLatency(Date.now() - began);
          resolve(value);
        },
        (error: unknown) => {
          failures += 1;
          firstError ??=
            error instanceof Error ? error : new DecideError('HOST_ERROR', 'decide failed', true);
          // An error before the hedge fired is the answer (no retry of a refusal); after it, the other request may win.
          if (settled) return;
          if (failures >= launched && (launched === 2 || !second)) {
            settled = true;
            clearTimeout(timer);
            reject(firstError);
          }
        },
      );
    };
    const timer = setTimeout(() => {
      if (settled) return;
      launched = 2;
      hedgeCounters.hedged += 1;
      attempt(true);
    }, delayMs);
    attempt(false);
  });
}

/** A decider bound to the invocation that asks, so the host applies that caller's policy to the model call. */
export function createHostDecider(execute: RuntimeExecuteFn, context?: InvocationContext): Decider {
  const call = async (input: unknown): Promise<Record<string, unknown>> => {
    const response = await execute(
      {
        protocolVersion: RUNTIME_PROTOCOL_VERSION,
        targetType: 'operation',
        target: DECIDE_CAPABILITY,
        input,
      },
      context,
    ).catch((error: unknown) => {
      throw new DecideError(
        'HOST_ERROR',
        error instanceof Error ? error.message : String(error),
        true,
      );
    });
    if (response.status === 'not_found') {
      throw new DecideError('NOT_FOUND', `${DECIDE_CAPABILITY} is not offered by this host`);
    }
    if (response.status === 'denied' || response.status === 'approval_required') {
      throw new DecideError(
        'DENIED',
        response.error?.message ?? `${DECIDE_CAPABILITY} was not allowed`,
      );
    }
    if (response.status !== 'success') {
      throw new DecideError(
        response.error?.code ?? 'JEV_UNAVAILABLE',
        response.error?.message ?? 'decide failed',
        true,
      );
    }
    const output = response.result?.output as Record<string, unknown> | undefined;
    if (!output || typeof output !== 'object')
      throw new DecideError('JEV_INVALID_RESPONSE', 'decide returned no output');
    if (output['success'] === false) {
      const failure = output as unknown as DecideFailure;
      throw new DecideError(failure.code || 'JEV_UNAVAILABLE', failure.error || 'decide failed');
    }
    return output;
  };
  return {
    async judge(input) {
      const output = await hedged(() => call(input));
      if (typeof output['answers'] !== 'object' || output['answers'] === null) {
        throw new DecideError('JEV_INVALID_RESPONSE', 'decide answered without answers');
      }
      return output as unknown as DecideMultiOutput;
    },
    async extract(input) {
      const schema = strictSchema(input.schema);
      const output = (await call({ ...input, schema })) as unknown as DecideSchemaOutput;
      return { ...output, choice: asAsked(input.schema, output.choice) };
    },
    async probe() {
      const response = await execute(
        // Deliberately empty: the service refuses it before any model request.
        {
          protocolVersion: RUNTIME_PROTOCOL_VERSION,
          targetType: 'operation',
          target: DECIDE_CAPABILITY,
          input: {},
        },
        context,
      ).catch((error: unknown) => ({
        status: 'failed' as const,
        error: { code: 'ERROR', message: String(error) },
      }));
      if (response.status === 'not_found')
        return { available: false, detail: `${DECIDE_CAPABILITY} is not offered by this host` };
      if (response.status === 'denied')
        return { available: false, detail: `${DECIDE_CAPABILITY} is denied by policy` };
      return {
        available: true,
        detail: `${DECIDE_CAPABILITY} is offered; its key is checked on the first real call`,
      };
    },
  };
}
