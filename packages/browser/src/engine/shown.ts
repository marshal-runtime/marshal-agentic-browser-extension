/**
 * What a drive was shown before the page as it is now: a fact it collected on an earlier page is borne out by that page.
 * Every address keeps its latest view, and of each view before it the part that changed since, whole, so a value that a
 * changing page (an app window, a filtered list) no longer shows is not lost.
 */
import { maskValues } from './offers.js';

interface View {
  readonly url: string;
  readonly title: string;
  readonly text: string;
  /** Another view of the same address followed: `text` is only the part of this one that changed. */
  readonly past: boolean;
}

export interface EarlierPages {
  /** The views as the decision model reads them, oldest first; '' when there are none. */
  readonly text: string;
  /** What did not fit, in words; '' when all of it did. */
  readonly dropped: string;
}

/** Characters of all the earlier views together. Short ones stay whole; long ones share what is left. */
const EARLIER_TEXT = 20_000;
/** Newest views kept: below a share of 500 characters a view says too little. */
const EARLIER_VIEWS = 40;

/** The lines of `was` between the first and the last one that differ from `now`. */
function changedPart(was: string, now: string): string {
  const before = was.split('\n');
  const after = now.split('\n');
  const shorter = Math.min(before.length, after.length);
  let start = 0;
  while (start < shorter && before[start] === after[start]) start += 1;
  let end = 0;
  while (end < shorter - start && before.at(-1 - end) === after.at(-1 - end)) end += 1;
  return before
    .slice(start, before.length - end)
    .join('\n')
    .trim();
}

export class ShownPages {
  private views: View[] = [];

  add(page: { readonly url: string; readonly title: string }, text: string): void {
    const last = this.views.find((view) => view.url === page.url && !view.past);
    if (last?.text === text) return;
    const views = this.views.flatMap((view) => {
      if (view !== last) return [view];
      const part = changedPart(view.text, text);
      const known = this.views.some(
        (other) => other.past && other.url === page.url && other.text === part,
      );
      return part && !known ? [{ ...view, text: part, past: true }] : [];
    });
    this.views = [...views, { url: page.url, title: page.title, text, past: false }];
  }

  /** Whether the page at this address showed something it no longer shows. */
  changed(url: string): boolean {
    return this.views.some((view) => view.past && view.url === url);
  }

  /**
   * Everything shown but the page as it is now, which the reader gets apart. What that page itself no longer shows is
   * there only on request: a model takes it for how things are now.
   */
  before(
    url: string,
    values: Readonly<Record<string, string>>,
    withChanged: boolean,
  ): EarlierPages {
    const all = this.views.filter(
      (view) => (view.url !== url || (withChanged && view.past)) && view.text.trim(),
    );
    const kept = all
      .slice(-EARLIER_VIEWS)
      .map((view) => ({ view, text: maskValues(view.text, values) }));
    // The shortest take what they need, the rest share what that leaves.
    const share = new Map<View, number>();
    let room = EARLIER_TEXT;
    for (const [index, { view, text }] of [...kept]
      .sort((a, b) => a.text.length - b.text.length)
      .entries()) {
      const size = Math.min(text.length, Math.floor(room / (kept.length - index)));
      share.set(view, size);
      room -= size;
    }
    const cut: string[] = [];
    const left = all.length - kept.length;
    if (left) cut.push(`the ${String(left)} oldest views`);
    const parts = kept.map(({ view, text }) => {
      const size = share.get(view) ?? 0;
      const over = text.length - size;
      if (over) cut.push(`${String(over)} characters of ${maskValues(view.url, values)}`);
      const name = maskValues(`${view.url} (${view.title || 'no title'})`, values);
      return `[${name}${view.past ? ', no longer shown there: this was replaced later' : ''}]\n${text.slice(0, size)}${over ? '\n(cut here)' : ''}`;
    });
    return { text: parts.join('\n'), dropped: cut.join(', ') };
  }
}
