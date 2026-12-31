/** Small pieces of markup that several pages use. */
export const copyIcon = '<svg viewBox="0 0 24 24" aria-hidden="true" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>';
/** Copies what is in the box it stands in. */
export const copyCodeButton = `<button class="btn small ghost" type="button" data-copy-code>${copyIcon}&nbsp;<span>Copy</span></button>`;
export const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
export const plus = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
