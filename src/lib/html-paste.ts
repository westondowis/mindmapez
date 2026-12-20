/**
 * Detects a complete HTML document pasted into the capture box. Such text is saved as an interactive app
 * (the same html_app viewer used for uploaded .html files), not as a plain text memory.
 * Pure so it can be unit-tested.
 */

const MIN_CHARS = 40;

/**
 * True when the text is a whole HTML page: it declares a doctype or an <html> tag near the start, and it has a
 * closing </html> or a <body>. A snippet like "<b>hi</b>" is not treated as an app.
 * @param text Pasted text.
 */
export function isHtmlDocument(text: string): boolean {
  const t = text.trim();
  if (t.length < MIN_CHARS) return false;
  const head = t.slice(0, 2000);
  const declared = /<!doctype\s+html\b/i.test(head) || /<html[\s>]/i.test(head);
  const complete = /<\/html\s*>/i.test(t) || /<body[\s>]/i.test(t);
  return declared && complete;
}

/** Removes a surrounding markdown code fence (```html … ```) if the paste includes one. */
export function unwrapCodeFence(text: string): string {
  const m = text.trim().match(/^```(?:html|htm)?\s*\n([\s\S]*?)\n?```$/i);
  return m ? m[1] : text;
}
