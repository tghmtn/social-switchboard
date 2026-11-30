import type { MessagePart, OutboundButton } from '@social-switchboard/flow';
import type { InboundAttachment, InboundCard } from '../db/schema';

// What people send besides words, from a Meta messaging webhook's message.attachments. Instagram
// and Messenger share the shape: { type, payload: { url, title, ... } }, with cards (a generic
// template, as another account's automation sends them) under payload.generic.elements and
// Messenger's shared products under payload.product.elements.
// https://developers.facebook.com/docs/instagram-platform/webhooks/examples
// https://developers.facebook.com/docs/messenger-platform/reference/webhook-events/messages

export type RawAttachment = {
  type?: string;
  payload?: { url?: string; [key: string]: unknown } | null;
};

const MEDIA = ['image', 'video', 'audio', 'file'] as const;
const isMedia = (kind: string): kind is (typeof MEDIA)[number] =>
  (MEDIA as readonly string[]).includes(kind);
/** A post, reel, story or link someone shared. */
const SHARES = new Set([
  'share',
  'ig_post',
  'post',
  'ig_reel',
  'reel',
  'ig_story',
  'story',
  'fallback',
]);

const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : undefined);
/** Only web addresses: these end up as links and images in the inbox. */
const webUrl = (v: unknown) => (typeof v === 'string' && /^https?:\/\//i.test(v) ? v : undefined);
const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

function cards(payload: Record<string, unknown>): InboundCard[] {
  const of = (key: string) => (payload[key] as { elements?: unknown } | undefined)?.elements;
  return list(of('generic') ?? of('product') ?? payload.elements).map((e) => ({
    title: text(e.title),
    subtitle: text(e.subtitle),
    imageUrl: webUrl(e.image_url),
    url: webUrl((e.default_action as { url?: unknown } | undefined)?.url),
    // Link buttons (open_url, web_url) carry a url; a postback only answers that account's bot.
    buttons: list(e.buttons).flatMap((b) => {
      const url = webUrl(b.url);
      const title = text(b.title) ?? url;
      return title ? [{ title, url }] : [];
    }),
  }));
}

/** The attachments worth keeping on the stored message. A story mention is kept as its story. */
export function attachmentsOf(raw: RawAttachment[] | undefined): InboundAttachment[] {
  return (raw ?? []).flatMap((a): InboundAttachment[] => {
    const kind = a.type?.toLowerCase() || 'unknown';
    const payload = a.payload ?? {};
    const url = webUrl(payload.url);
    if (kind === 'story_mention') return [];
    if (isMedia(kind) && url) return [{ type: kind, url }];
    // Messenger's stickers are pictures too.
    if (kind === 'sticker' && url) return [{ type: 'image', url }];
    if (SHARES.has(kind)) return [{ type: 'share', kind, url, title: text(payload.title) }];
    const elements = kind === 'template' ? cards(payload) : [];
    if (elements.length) return [{ type: 'template', elements }];
    return [{ type: 'other', kind }];
  });
}

/** One line for an attachment, for the conversation list and transcripts. */
export function attachmentLine(a: InboundAttachment): string {
  switch (a.type) {
    case 'image':
      return '📷 Photo';
    case 'video':
      return '🎬 Video';
    case 'audio':
      return '🎤 Voice message';
    case 'file':
      return '📄 File';
    case 'share': {
      const what = /reel/.test(a.kind)
        ? 'a reel'
        : /story/.test(a.kind)
          ? 'a story'
          : a.kind === 'fallback'
            ? 'a link'
            : 'a post';
      return `Shared ${what}${a.title ? `: ${a.title}` : ''}`;
    }
    case 'template': {
      const first = a.elements[0];
      return first?.title ?? first?.subtitle ?? first?.buttons[0]?.title ?? '(a card)';
    }
    default:
      return '(a photo or attachment)';
  }
}

const NAMES = { video: 'Video', audio: 'Voice message', file: 'File' } as const;

/**
 * Attachments as the parts and buttons of a message we sent, for what a person sends from the
 * Instagram app (its echo): photos show as photos, other media and files as links, cards as
 * their words and buttons.
 */
export function attachmentParts(attachments: InboundAttachment[]) {
  const parts: MessagePart[] = [];
  const buttons: OutboundButton[] = [];
  for (const a of attachments) {
    if (a.type === 'image') parts.push({ type: 'image', url: a.url });
    else if (a.type === 'video' || a.type === 'audio' || a.type === 'file')
      parts.push({ type: 'file', url: a.url, name: NAMES[a.type] });
    else if (a.type === 'share')
      parts.push({ type: 'text', text: [attachmentLine(a), a.url].filter(Boolean).join('\n') });
    else if (a.type === 'template')
      for (const card of a.elements) {
        if (card.imageUrl) parts.push({ type: 'image', url: card.imageUrl });
        const words = [card.title, card.subtitle, card.url].filter(Boolean).join('\n');
        if (words) parts.push({ type: 'text', text: words });
        for (const b of card.buttons) {
          const id = `b${buttons.length + 1}`;
          buttons.push(
            b.url
              ? { id, kind: 'url', label: b.title, url: b.url }
              : { id, kind: 'flow', label: b.title },
          );
        }
      }
    else parts.push({ type: 'text', text: attachmentLine(a) });
  }
  return { parts, buttons };
}
