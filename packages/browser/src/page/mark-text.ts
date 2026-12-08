/**
 * The one page script browser.live may run in a tab: find text, select it and mark it. The text goes in as JSON data;
 * the script itself is fixed here, so no caller (and no model) ever supplies code to the person's Chrome.
 */
export interface MarkTextResult {
  readonly found: boolean;
  readonly selected?: string;
}

export function markTextScript(text: string): string {
  return `(() => {
  const wanted = ${JSON.stringify(text)};
  const sel = window.getSelection();
  sel.removeAllRanges();
  const found = window.find(wanted, false, false, true, false, true, false);
  if (!found || sel.rangeCount === 0) return { found: false };
  const range = sel.getRangeAt(0);
  try {
    const mark = document.createElement('mark');
    mark.style.cssText = 'background:#ffe066;color:inherit;outline:2px solid #f59f00;border-radius:2px';
    range.surroundContents(mark);
    sel.removeAllRanges();
    const again = document.createRange();
    again.selectNodeContents(mark);
    sel.addRange(again);
  } catch (e) {}
  const node = sel.anchorNode && (sel.anchorNode.nodeType === 1 ? sel.anchorNode : sel.anchorNode.parentElement);
  if (node && node.scrollIntoView) node.scrollIntoView({ block: 'center' });
  return { found: true, selected: sel.toString() };
})()`;
}
