import type { OutboundContent } from '../db/schema';

// Link buttons go through this install on the way (/l/<message>/<button>), which counts the tap
// and forwards to the real link. That's how a flow can tell whether someone tapped, e.g. to nudge
// only the people who didn't. What's stored (and shown in the Inbox) keeps the real link.

/**
 * Meta's apps open their own links natively (a profile, a chat). Through a redirect they'd open
 * as a web page instead, so these go straight there, uncounted.
 */
const NATIVE = /(^|\.)(instagram\.com|ig\.me|facebook\.com|fb\.me|m\.me|messenger\.com)$/i;

/** Whether a tap on this link can be counted on the way. */
export function trackable(url: string) {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && !NATIVE.test(u.hostname);
  } catch {
    return false;
  }
}

export const linkPath = (messageId: string, buttonId: string) =>
  `/l/${messageId}/${encodeURIComponent(buttonId)}`;

/** The message as sent: its link buttons pointing at `base` + /l/..., which counts the tap. */
export function withTrackedLinks(
  content: OutboundContent,
  messageId: string,
  base: string,
): OutboundContent {
  const buttons = content.message.buttons.map((b) =>
    b.kind === 'url' && trackable(b.url) ? { ...b, url: base + linkPath(messageId, b.id) } : b,
  );
  return { ...content, message: { ...content.message, buttons } };
}
