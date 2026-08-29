/**
 * Every string that reaches the DOM goes through here.
 *
 * Slot text originates from an LLM. In the current build it is interpolated
 * straight into markup, which is both an injection hole and a silent
 * composition-corrupter the moment a title contains an ampersand.
 */

const HTML_ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, ch => HTML_ENTITIES[ch] ?? ch);

/** Same set, used for values inside double-quoted attributes. */
export const escapeAttr = escapeHtml;

/** For a string embedded in generated JavaScript (GSAP innerText, selectors). */
export const escapeJs = (value: string): string =>
  JSON.stringify(value);

/** Fixed 3-decimal seconds. Keeps composed HTML byte-identical across runs. */
export const sec = (value: number): string => value.toFixed(3);

/** Fixed 2-decimal px. Same reason. */
export const px = (value: number): string => `${value.toFixed(2)}px`;
