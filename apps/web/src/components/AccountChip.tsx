// Which of your connected accounts someone talks to, with that account's own picture (the
// channel's logo if the picture won't load). The server only names an account once there's more
// than one to tell apart.
import { ChatCircleDots, FacebookLogo, InstagramLogo } from '@phosphor-icons/react';
import { useState } from 'react';
import type { AccountRef } from '../api';
import { Icon } from './Icon';

const ICONS = { instagram: InstagramLogo, facebook: FacebookLogo, webchat: ChatCircleDots };

export function AccountChip({ account }: { account: AccountRef }) {
  return (
    <span className="chip label-chip gap-1 px-1.5 py-0" title={`With your account ${account.name}`}>
      <AccountPicture account={account} size={14} />
      {account.name}
    </span>
  );
}

/** The account's own picture, or its channel's logo if the picture won't load. */
export function AccountPicture({ account, size }: { account: AccountRef; size: number }) {
  const [broken, setBroken] = useState(false);
  return broken ? (
    <Icon
      icon={ICONS[account.channel as keyof typeof ICONS] ?? InstagramLogo}
      size={size - 2}
      className="shrink-0"
    />
  ) : (
    <img
      src={`/api/accounts/${encodeURIComponent(account.id)}/picture`}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      style={{ width: size, height: size }}
      className="shrink-0 rounded-full object-cover"
      onError={() => setBroken(true)}
    />
  );
}
