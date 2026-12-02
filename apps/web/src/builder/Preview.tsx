import type { FlowNode } from '@social-switchboard/flow';

type MessageData = Extract<FlowNode, { type: 'message' }>['data'];

/**
 * {{first_name | there}} as someone would read it: the fallback ("there"), or the field's name in
 * brackets when there's none.
 */
export const readable = (text: string) =>
  text.replace(
    /\{\{\s*([\w.]+)\s*(?:\|\s*([^}]*?))?\s*\}\}/g,
    (_, key: string, fallback?: string) => fallback || `[${key.replaceAll('_', ' ')}]`,
  );

/** A message the way it shows in their DMs: the words, pictures, files and buttons. */
export function MessagePreview({ data }: { data: MessageData }) {
  return (
    <div className="grid max-w-[300px] gap-1.5">
      {data.parts.map((p, i) =>
        p.type === 'text' ? (
          <p
            // biome-ignore lint/suspicious/noArrayIndexKey: parts have no ids and keep their order
            key={i}
            className="whitespace-pre-wrap rounded-2xl bg-surface-2 px-3 py-2 text-[14px] leading-snug"
          >
            {readable(p.text)}
          </p>
        ) : p.type === 'image' ? (
          <img
            // biome-ignore lint/suspicious/noArrayIndexKey: parts have no ids and keep their order
            key={i}
            src={p.url}
            alt={p.alt ?? ''}
            className="max-h-48 rounded-2xl border-2 border-line object-cover"
          />
        ) : (
          <p
            // biome-ignore lint/suspicious/noArrayIndexKey: parts have no ids and keep their order
            key={i}
            className="rounded-2xl bg-surface-2 px-3 py-2 text-[14px]"
          >
            📄 {p.name}
          </p>
        ),
      )}
      {data.buttons.map((b) => (
        <span
          key={b.id}
          className="block rounded-xl border-2 border-line px-3 py-1.5 text-center text-[14px] font-bold"
        >
          {b.label}
        </span>
      ))}
      {data.quickReplies.length > 0 && (
        <span className="flex flex-wrap gap-1.5">
          {data.quickReplies.map((q) => (
            <span
              key={q.id}
              className="rounded-full border-2 border-line px-2.5 py-0.5 text-[13px]"
            >
              {q.label}
            </span>
          ))}
        </span>
      )}
    </div>
  );
}
