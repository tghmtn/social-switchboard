// Which of your connected accounts someone talks to, with that account's own picture (the
// channel's logo if the picture won't load). The server only names an account once there's more
// than one to tell apart.
import { ChatCircleDots, FacebookLogo, InstagramLogo } from '@phosphor-icons/react';
import { useState } from 'react';
import type { AccountRef } from '../api';
import { Icon } from './Icon';

const ICONS = { instagram: InstagramLogo, facebook: FacebookLogo, webchat: ChatCircleDots };

export function AccountChip({ account }: { account: AccountRef }) {
  const [broken, setBroken] = useState(false);
  return (
    <span className="chip label-chip gap-1 px-1.5 py-0" title={`With your account ${account.name}`}>
      {broken ? (
        <Icon icon={ICONS[account.channel as keyof typeof ICONS] ?? InstagramLogo} size={12} />
      ) : (
        <img
          src={`/api/accounts/${encodeURIComponent(account.id)}/picture`}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          className="size-3.5 shrink-0 rounded-full object-cover"
          onError={() => setBroken(true)}
        />
      )}
      {account.name}
    </span>
  );
}
