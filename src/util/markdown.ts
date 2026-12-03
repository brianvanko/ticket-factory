import { redactEmails } from './pii.js';

/** A zero-width space. It breaks an autolink or a mention and is invisible when the text is read. */
const ZWSP = '​';

/**
 * Ticket and requirement text is written by other people and by agents, and it is printed into a pull request. This makes it
 * harmless there without changing how it reads: no email address, no @mention that notifies someone, no bare link that becomes
 * clickable, and no markdown link. Use it on text that comes from outside, never on markup the factory writes itself.
 */
export function safeInline(text: string): string {
  return redactEmails(text)
    .replace(/(^|[^\w`])@(?=[A-Za-z0-9])/g, `$1@${ZWSP}`)
    .replace(/\b(https?|ftp):\/\//gi, `$1:${ZWSP}//`)
    .replace(/\bwww\./gi, `www${ZWSP}.`)
    .replace(/\]\(/g, '\\]\\(');
}
