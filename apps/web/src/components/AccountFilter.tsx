import { useEffect, useState } from 'react';
import type { AccountRef } from '../api';
import { AccountPicture } from './AccountChip';

// Filtering by connected account: one or several at once. Each says which channel it's on, since
// an Instagram account and a Facebook Page often go by the same name.

const CHANNEL_NAMES: Record<string, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  webchat: 'Web chat',
};

/** "sondaybest.co (Instagram)". */
export const accountLabel = (a: AccountRef) =>
  `${a.name} (${CHANNEL_NAMES[a.channel] ?? a.channel})`;

/** The ids in an `account` address parameter, which holds them comma-separated. */
export const accountIds = (param: string | null) => (param ?? '').split(',').filter(Boolean);

export function AccountFilter({
  accounts,
  value,
  onChange,
  className = '',
}: {
  accounts: AccountRef[];
  /** The chosen accounts' ids; none chosen means all accounts. */
  value: string[];
  onChange: (ids: string[]) => void;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  const chosen = accounts.filter((a) => value.includes(a.id));
  const [only] = chosen;
  const summary =
    chosen.length === 0
      ? 'All accounts'
      : chosen.length === 1 && only
        ? accountLabel(only)
        : `${chosen.length} accounts`;
  const toggle = (id: string) =>
    onChange(value.includes(id) ? value.filter((x) => x !== id) : [...value, id]);

  return (
    <div className={`relative ${className}`}>
      <button
        type="button"
        className={`input flex items-center gap-2 text-left ${chosen.length ? 'font-bold' : ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`Filter by account: ${summary}`}
        onClick={() => setOpen((o) => !o)}
      >
        {only && chosen.length === 1 && <AccountPicture account={only} size={18} />}
        <span className="min-w-0 flex-1 truncate">{summary}</span>
        <span aria-hidden className="text-muted">
          ▾
        </span>
      </button>
      {open && (
        <>
          <button
            type="button"
            aria-label="Close the account list"
            className="fixed inset-0 z-10 cursor-default"
            onClick={() => setOpen(false)}
          />
          <fieldset className="absolute top-full right-0 z-20 mt-1 grid w-max min-w-full max-w-[calc(100vw-2rem)] border-2 border-edge bg-surface p-1 shadow-hard">
            <legend className="sr-only">Accounts</legend>
            <button
              type="button"
              className={`flex min-h-11 items-center gap-2.5 px-2 text-left text-[15px] hover:bg-surface-2 ${chosen.length === 0 ? 'font-bold' : ''}`}
              onClick={() => {
                onChange([]);
                setOpen(false);
              }}
            >
              <span aria-hidden className="w-4 text-center">
                {chosen.length === 0 ? '✓' : ''}
              </span>
              All accounts
            </button>
            {accounts.map((a) => (
              <label
                key={a.id}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 px-2 text-[15px] hover:bg-surface-2"
              >
                <input
                  type="checkbox"
                  className="h-4 w-4 shrink-0"
                  checked={value.includes(a.id)}
                  onChange={() => toggle(a.id)}
                />
                <AccountPicture account={a} size={22} />
                <span className="min-w-0 truncate">
                  <span className="font-bold">{a.name}</span>{' '}
                  <span className="text-muted">({CHANNEL_NAMES[a.channel] ?? a.channel})</span>
                </span>
              </label>
            ))}
          </fieldset>
        </>
      )}
    </div>
  );
}
