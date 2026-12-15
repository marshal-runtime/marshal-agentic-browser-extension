/**
 * Site scripts (Phase 4). A browser.task that ends `done` is saved as a script for its site: the goal, each step's
 * gesture and how its element was found (role, name, tag, type, link path, nearby text), the value slots it typed
 * (names only, never the text), and what the page showed after each step (its path and a few new lines, values left
 * out). Before deciding, one decision picks a saved script of the site for the goal, or none. Replay sends every step
 * through the engine's one execute() path (the same code guards as a decided step); a step must find exactly one
 * matching element and pass its check, or the task falls back to deciding from there, and the run that ends `done`
 * is saved over the script (the repair).
 */
import { createHash } from 'node:crypto';
// The host loader provides the synchronous file module only under its bare name.
import fs from 'fs';
import os from 'node:os';
import path from 'node:path';
import type { Offer, OfferKind } from './offers.js';
import { sayOffer } from './say.js';
import type { Snapshot, SnapshotElement } from '../target.js';

export const SCRIPTS_DIR = path.join(os.homedir(), '.marshal', 'browser', 'scripts');

/** Where scripts live: MARSHAL_BROWSER_SCRIPTS_DIR when set (the tests give each test its own), else SCRIPTS_DIR. */
export function defaultScriptsDir(): string {
  return process.env['MARSHAL_BROWSER_SCRIPTS_DIR'] || SCRIPTS_DIR;
}
/** Steps a script holds at most (a longer run is not saved: it is not a repeatable flow). */
const MAX_STEPS = 30;
/** New lines kept as a step's check. */
const CHECK_LINES = 3;
const CHECK_LINE_MAX = 120;
/** Scripts kept per site, newest first. */
const PER_SITE = 40;

export interface ScriptElement {
  readonly role: string;
  readonly name: string;
  readonly tag: string;
  readonly type: string;
  /** A link's path (no query): links with the same name and different targets stay apart. */
  readonly path?: string;
  /** The nearest text the page reader saw beside it: tells apart same-named elements. */
  readonly near?: string;
}

export interface ScriptStep {
  readonly kind: OfferKind;
  readonly element?: ScriptElement;
  /** type: the caller value's name (its text is never stored). */
  readonly valueName?: string;
  /** select: the option chosen. */
  readonly optionValue?: string;
  /** set: the slider value the decision chose (a number the goal named, not a caller value). */
  readonly value?: number;
  /** What the page shows after the step: its path and up to three lines that were not there before. */
  readonly expect: { readonly path: string; readonly shows: readonly string[] };
}

export interface SiteScript {
  readonly name: string;
  readonly site: string;
  /** The start address it was recorded from (origin and path, engine/scripts.ts startOf): only a task starting there picks it. */
  readonly start: string;
  readonly goal: string;
  /** The caller values the script types, by name. */
  readonly slots: readonly string[];
  readonly steps: readonly ScriptStep[];
  readonly savedAt: string;
  /** Runs it replayed to the end without a fallback. */
  readonly replays: number;
  /** When a fallback rewrote it (the repair). */
  readonly repairedAt?: string;
}

const normal = (text: string | undefined): string =>
  (text ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

function pathOf(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    return new URL(href).pathname;
  } catch {
    return undefined;
  }
}

/**
 * What a script does, step by step, in the activity wording (say.ts sayOffer) plus what the wording leaves out: the
 * value name a step types, the option it chose, the number it set. The pick reads this, not only the saved goal: a
 * replay ends done without a goal decision, so a script for "the Medium size" must not be taken for "the Large size".
 */
export function scriptSteps(script: Pick<SiteScript, 'steps'>): string {
  return script.steps
    .map((step, index) => {
      const element: SnapshotElement | undefined = step.element
        ? {
            ref: '',
            node: '',
            role: step.element.role,
            label: step.element.name,
            tag: step.element.tag,
            type: step.element.type,
            kind: 'click',
            box: [0, 0, 0, 0],
          }
        : undefined;
      const offer: Offer = {
        action: '',
        kind: step.kind,
        description: '',
        ...(element ? { element } : {}),
        ...(step.value !== undefined ? { value: step.value } : {}),
      };
      const extra = [
        step.valueName !== undefined ? `the value "${step.valueName}"` : '',
        step.optionValue !== undefined ? `option "${step.optionValue}"` : '',
        step.element?.role ? `a ${step.element.role}` : '',
      ].filter(Boolean);
      return `${String(index + 1)}. ${sayOffer(offer)}${extra.length ? ` (${extra.join(', ')})` : ''}`;
    })
    .join('\n');
}

/** A start address as scripts compare it: origin and path, no query or fragment. */
export function startOf(url: string): string | null {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

/** A step as a run recorded it: the page text before it and, once the next page is read, after it. */
export interface RecordedStep {
  step: Omit<ScriptStep, 'expect'>;
  before: string;
  after?: string;
  expect?: ScriptStep['expect'];
}

const sameStep = (a: Omit<ScriptStep, 'expect'>, b: Omit<ScriptStep, 'expect'>): boolean =>
  a.kind === b.kind &&
  a.valueName === b.valueName &&
  a.optionValue === b.optionValue &&
  a.value === b.value &&
  JSON.stringify(a.element ?? null) === JSON.stringify(b.element ?? null);

/**
 * The steps worth saving: a step after which the page text did not change and that the run then did again is left out
 * (the later one is kept). A step that changed nothing and was never repeated stays: the page may hold state the text
 * does not show.
 */
export function pruneSteps<T extends RecordedStep>(recorded: readonly T[]): T[] {
  return recorded.filter(
    (entry, index) =>
      !(
        entry.after !== undefined &&
        entry.after === entry.before &&
        recorded.slice(index + 1).some((later) => sameStep(later.step, entry.step))
      ),
  );
}

export function pagePath(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.host}${parsed.pathname}`;
  } catch {
    return url;
  }
}

export function describe(element: SnapshotElement): ScriptElement {
  const linkPath = pathOf(element.href);
  return {
    role: element.role,
    name: normal(element.label).slice(0, 120),
    tag: element.tag,
    type: element.type,
    ...(linkPath ? { path: linkPath } : {}),
    ...(element.near ? { near: normal(element.near).slice(0, 80) } : {}),
  };
}

/** Same element by what a person sees: role, name, tag, type and link path (nearby text breaks ties). */
export function sameAs(element: SnapshotElement, wanted: ScriptElement): boolean {
  return (
    element.role === wanted.role &&
    normal(element.label).slice(0, 120) === wanted.name &&
    element.tag === wanted.tag &&
    element.type === wanted.type &&
    (wanted.path === undefined || pathOf(element.href) === wanted.path)
  );
}

/** The one offer a script step names on this page, or why there is none (no match, or more than one). */
export function findStep(
  step: ScriptStep,
  offers: readonly Offer[],
): { readonly offer: Offer } | { readonly miss: string } {
  const sameKind = offers.filter(
    (offer) =>
      offer.kind === step.kind &&
      (step.valueName === undefined || offer.valueName === step.valueName) &&
      (step.optionValue === undefined || offer.optionValue === step.optionValue),
  );
  if (!step.element) {
    return sameKind.length >= 1
      ? { offer: sameKind[0] as Offer }
      : { miss: `no ${step.kind} is offered` };
  }
  const wanted = step.element;
  let found = sameKind.filter((offer) => offer.element && sameAs(offer.element, wanted));
  if (found.length > 1 && wanted.near !== undefined)
    found = found.filter((offer) => normal(offer.element?.near).slice(0, 80) === wanted.near);
  if (found.length === 0)
    return { miss: `${step.kind} ${wanted.role} "${wanted.name}" is not on the page` };
  if (found.length > 1)
    return { miss: `${String(found.length)} elements match ${wanted.role} "${wanted.name}"` };
  const offer = found[0] as Offer;
  return {
    offer:
      step.kind === 'set' && step.value !== undefined ? { ...offer, value: step.value } : offer,
  };
}

/** Lines of `after` that `before` did not have, values masked out, as a step's check. */
export function newLines(
  before: string,
  after: string,
  values: Readonly<Record<string, string>>,
): string[] {
  const seen = new Set(before.split('\n').map((line) => line.trim()));
  const secrets = Object.values(values).filter((value) => value.length >= 3);
  const out: string[] = [];
  for (const raw of after.split('\n')) {
    const line = raw.trim();
    if (!line || seen.has(line) || line.length > CHECK_LINE_MAX) continue;
    // A line that carries a caller value is never stored (the script keeps no value text).
    if (secrets.some((value) => line.includes(value))) continue;
    out.push(line);
    if (out.length >= CHECK_LINES) break;
  }
  return out;
}

/** The page passes a step's check: same path and every line the step showed last time is there. */
export function checkPasses(step: ScriptStep, page: Snapshot): boolean {
  if (pagePath(page.url) !== step.expect.path) return false;
  const lines = new Set(page.text.split('\n').map((line) => line.trim()));
  return step.expect.shows.every((line) => lines.has(line));
}

export function scriptName(goal: string): string {
  const words = normal(goal)
    .split(' ')
    .map((word) => word.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean)
    .slice(0, 6);
  const hash = createHash('sha1').update(normal(goal)).digest('hex').slice(0, 4);
  return `${words.join('-') || 'script'}-${hash}`;
}

function siteOfStart(start: string): string | null {
  try {
    return new URL(start).hostname;
  } catch {
    return null;
  }
}

/** Scripts on disk, one JSON file per site. */
export class ScriptStore {
  constructor(private readonly dir: string = defaultScriptsDir()) {}

  private file(site: string): string {
    return path.join(this.dir, `${site.replace(/[^a-z0-9.-]/gi, '_')}.json`);
  }

  forSite(site: string | null): SiteScript[] {
    if (!site) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file(site), 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as SiteScript[]) : [];
    } catch {
      return [];
    }
  }

  /** The scripts recorded from this start address (origin and path). */
  forStart(start: string): SiteScript[] {
    const site = siteOfStart(start);
    return this.forSite(site).filter((script) => script.start === start);
  }

  find(name: string): SiteScript | undefined {
    try {
      for (const file of fs.readdirSync(this.dir)) {
        if (!file.endsWith('.json')) continue;
        const parsed = JSON.parse(fs.readFileSync(path.join(this.dir, file), 'utf8')) as unknown;
        const hit = Array.isArray(parsed)
          ? (parsed as SiteScript[]).find((script) => script.name === name)
          : undefined;
        if (hit) return hit;
      }
    } catch {
      // no scripts yet
    }
    return undefined;
  }

  save(script: SiteScript): void {
    if (script.steps.length === 0 || script.steps.length > MAX_STEPS) return;
    const others = this.forSite(script.site).filter((each) => each.name !== script.name);
    fs.mkdirSync(this.dir, { recursive: true });
    const file = this.file(script.site);
    const temporary = `${file}.${String(process.pid)}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify([script, ...others].slice(0, PER_SITE), null, 2));
    fs.renameSync(temporary, file);
  }
}
