import type { Decider } from '../src/engine/decider.js';
import type { DecideAnswer, DecideMultiInput, DecideSchemaInput } from '../src/contracts.js';
import type {
  ActOutcome,
  ScreenshotOptions,
  Shot,
  Snapshot,
  SnapshotElement,
  Target,
  TargetAction,
} from '../src/target.js';

export function el(ref: string, overrides: Partial<SnapshotElement> = {}): SnapshotElement {
  return {
    ref,
    node: ref.slice(1),
    role: 'button',
    label: `Button ${ref}`,
    tag: 'button',
    type: 'submit',
    kind: 'click',
    where: 'center',
    box: [10, 10, 50, 20],
    ...overrides,
  };
}

export function page(url: string, elements: SnapshotElement[], text = 'page text'): Snapshot {
  return {
    url,
    title: 'Fixture',
    text,
    elements,
    canScrollDown: false,
    canScrollUp: false,
    viewport: { w: 1280, h: 800 },
    omitted: 0,
    // As the managed snapshot reports it; a user-backend test passes its own snapshot without it.
    formActionsKnown: true,
  };
}

/** A scripted target: each snapshot() returns the next page (the last one repeats). */
export class FakeTarget implements Target {
  readonly backend: Target['backend'] = 'managed';
  readonly description = 'fake';
  readonly actions: TargetAction[] = [];
  readonly shots: ScreenshotOptions[] = [];
  snapshots = 0;
  constructor(
    private readonly pages: Snapshot[],
    private readonly outcome: (action: TargetAction) => ActOutcome = () => ({ ok: true }),
  ) {}
  snapshot(): Promise<Snapshot> {
    const next = this.pages[Math.min(this.snapshots, this.pages.length - 1)] as Snapshot;
    this.snapshots += 1;
    return Promise.resolve(next);
  }
  act(action: TargetAction): Promise<ActOutcome> {
    this.actions.push(action);
    return Promise.resolve(this.outcome(action));
  }
  screenshot(options: ScreenshotOptions = {}): Promise<Shot> {
    this.shots.push(options);
    return Promise.resolve({
      data: 'AAAA',
      mimeType: options.format === 'jpeg' ? 'image/jpeg' : 'image/png',
    });
  }
  fullText(): Promise<string> {
    return Promise.resolve('full page text with the price 42 EUR');
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

export interface Turn {
  readonly choice: string;
  readonly confidence?: number;
  readonly goalMet?: number;
  /** Whether the page shows what came with `finish` (default: as goalMet). */
  readonly claimShown?: number;
  /** Whether the page shows what a result leaves empty (default: it does not). */
  readonly emptyShown?: number;
  /** Whether the goal asks for what the page shows at the end (default: no). */
  readonly atTheEnd?: number;
  readonly needsOwner?: number;
  readonly pageReady?: number;
  readonly probabilities?: Record<string, number>;
  /** Answer without a next_action (the service dropped the question). */
  readonly missing?: boolean;
  /**
   * The chain after next_action, each `[choice, confidence]`: the conditional question about `choice` answers the first
   * entry, the one about that entry answers the second, and so on; every other conditional question answers `look`.
   * Unset: no plan answers.
   */
  readonly plan?: readonly (readonly [string, number])[];
  readonly planNeedsOwner?: number;
  readonly doneAfter?: number;
  /** value_1, value_2, ...: `[line key or 'none', confidence]`. */
  readonly values?: readonly (readonly [string, number])[];
  /** The pick with the list reversed (the order check); unset: the same as `choice`. */
  readonly reversed?: string;
  /** same_effect, asked when `reversed` differs from `choice` (default 0.1). */
  readonly sameEffect?: number;
  /** ordered_run, when the decision asks it (default 0.02). */
  readonly orderedRun?: number;
  /** The plan chain as the reversed list answers it (like `plan`); unset: the reversed call answers no plan question. */
  readonly reversedPlan?: readonly (readonly [string, number])[];
}

/** The conditional plan answers for a chain starting after `first` (every other conditional question answers `look`). */
function chainAnswers(
  questions: DecideMultiInput['questions'],
  first: string,
  chain: readonly (readonly [string, number])[],
): Record<string, DecideAnswer> {
  const links = new Map<string, readonly [string, number]>();
  let previous = first;
  for (const link of chain) {
    if (!links.has(previous)) links.set(previous, link);
    previous = link[0];
  }
  const out: Record<string, DecideAnswer> = {};
  for (const [key, question] of Object.entries(questions)) {
    if (!key.startsWith('after_')) continue;
    const condition =
      /ends with: (.+?)(?: \(|, and it did)/.exec(question.instructions ?? '')?.[1] ?? '';
    const [choice, confidence] = links.get(condition) ?? ['look', 0.9];
    out[key] = { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } };
  }
  return out;
}

/** A scripted decide service: each judge() answers the next turn (the last one repeats) and records its input. */
const resultAnswers = (input: DecideMultiInput, turn: Turn): Record<string, DecideAnswer> =>
  Object.fromEntries(
    Object.keys(input.questions).flatMap((key) =>
      key === 'claim_shown' || key === 'at_the_end' || key.startsWith('empty_')
        ? [
            [
              key,
              {
                type: 'predicate' as const,
                probability:
                  key === 'claim_shown'
                    ? (turn.claimShown ?? turn.goalMet ?? 0.05)
                    : key === 'at_the_end'
                      ? (turn.atTheEnd ?? 0.05)
                      : (turn.emptyShown ?? 0.05),
              },
            ],
          ]
        : [],
    ),
  );

export class FakeDecider implements Decider {
  readonly judged: DecideMultiInput[] = [];
  readonly extracted: DecideSchemaInput[] = [];
  /** The order check's calls (the reversed next_action and same_effect), answered from the turn just served. */
  readonly checked: DecideMultiInput[] = [];
  /** A result held against the page after the goal question, answered from the turn just served. */
  readonly held: DecideMultiInput[] = [];
  /** Goal triage calls (only `start_page_answers`), answered by `startPage` and kept out of `judged`. */
  readonly triaged: DecideMultiInput[] = [];
  /** Set to make extract() wait until released (a slow extract beside a decision). */
  extractGate: Promise<void> | null = null;
  startPage = false;
  private index = 0;
  constructor(
    private readonly turns: Turn[],
    private readonly failWith?: Error,
    private readonly extractAnswer: unknown = { price: 42 },
  ) {}
  judge(input: DecideMultiInput): ReturnType<Decider['judge']> {
    const keys = Object.keys(input.questions);
    if (keys.length === 1 && keys[0] === 'start_page_answers') {
      this.triaged.push(input);
      return Promise.resolve({
        success: true as const,
        answers: {
          start_page_answers: { type: 'predicate', probability: this.startPage ? 0.9 : 0.1 },
        },
      });
    }
    if (
      !('goal_met' in input.questions) &&
      ('claim_shown' in input.questions || 'empty_1' in input.questions)
    ) {
      this.held.push(input);
      if (this.failWith) return Promise.reject(this.failWith);
      const served = this.turns[
        Math.max(0, Math.min(this.index - 1, this.turns.length - 1))
      ] as Turn;
      return Promise.resolve({ success: true as const, answers: resultAnswers(input, served) });
    }
    // The order check's calls: the reversed next_action (with the plan's questions) and same_effect.
    if ('next_action_reversed' in input.questions || 'same_effect' in input.questions) {
      this.checked.push(input);
      if (this.failWith) return Promise.reject(this.failWith);
      const served = this.turns[
        Math.max(0, Math.min(this.index - 1, this.turns.length - 1))
      ] as Turn;
      if ('same_effect' in input.questions)
        return Promise.resolve({
          success: true as const,
          answers: { same_effect: { type: 'predicate', probability: served.sameEffect ?? 0.1 } },
        });
      const choice = served.reversed ?? served.choice;
      const confidence = served.confidence ?? 0.9;
      return Promise.resolve({
        success: true as const,
        answers: {
          ...(served.reversedPlan
            ? chainAnswers(input.questions, choice, served.reversedPlan)
            : {}),
          next_action_reversed: {
            type: 'choice',
            choice,
            confidence,
            probabilities: { [choice]: confidence },
          },
        },
      });
    }
    this.judged.push(input);
    if (this.failWith) return Promise.reject(this.failWith);
    const turn = this.turns[Math.min(this.index, this.turns.length - 1)] as Turn;
    this.index += 1;
    const extra: Record<string, DecideAnswer> = {};
    if (turn.plan) {
      const links = new Map<string, readonly [string, number]>();
      let previous = turn.choice;
      for (const link of turn.plan) {
        if (!links.has(previous)) links.set(previous, link);
        previous = link[0];
      }
      for (const [key, question] of Object.entries(input.questions)) {
        if (!key.startsWith('after_')) continue;
        const condition =
          /ends with: (.+?)(?: \(|, and it did)/.exec(question.instructions ?? '')?.[1] ?? '';
        const [choice, confidence] = links.get(condition) ?? ['look', 0.9];
        extra[key] = {
          type: 'choice',
          choice,
          confidence,
          probabilities: { [choice]: confidence },
        };
      }
      extra['plan_needs_owner'] = { type: 'predicate', probability: turn.planNeedsOwner ?? 0.02 };
      extra['done_after'] = { type: 'predicate', probability: turn.doneAfter ?? 0.1 };
    } else if (turn.doneAfter !== undefined) {
      extra['done_after'] = { type: 'predicate', probability: turn.doneAfter };
    }
    turn.values?.forEach(([choice, confidence], index) => {
      extra[`value_${String(index + 1)}`] = {
        type: 'choice',
        choice,
        confidence,
        probabilities: { [choice]: confidence },
      };
    });
    const answers: Record<string, DecideAnswer> = {
      ...extra,
      ...(turn.missing
        ? {}
        : {
            next_action: {
              type: 'choice',
              choice: turn.choice,
              confidence: turn.confidence ?? 0.9,
              probabilities: turn.probabilities ?? { [turn.choice]: turn.confidence ?? 0.9 },
            } as DecideAnswer,
          }),
      ...('ordered_run' in input.questions
        ? {
            ordered_run: {
              type: 'predicate',
              probability: turn.orderedRun ?? 0.02,
            } as DecideAnswer,
          }
        : {}),
      goal_met: { type: 'predicate', probability: turn.goalMet ?? 0.05 },
      ...resultAnswers(input, turn),
      needs_owner: { type: 'predicate', probability: turn.needsOwner ?? 0.02 },
      page_ready: { type: 'predicate', probability: turn.pageReady ?? 0.97 },
    };
    return Promise.resolve({ success: true as const, answers, usage: { input_tokens: 100 } });
  }
  async extract(input: DecideSchemaInput): ReturnType<Decider['extract']> {
    this.extracted.push(input);
    if (this.extractGate) await this.extractGate;
    return { success: true as const, choice: this.extractAnswer };
  }
  probe(): ReturnType<Decider['probe']> {
    return Promise.resolve({ available: true, detail: 'fake' });
  }
}

export const saveShot = (_shot: Shot, label: string): Promise<string> =>
  Promise.resolve(`/tmp/fake-${label}.png`);
