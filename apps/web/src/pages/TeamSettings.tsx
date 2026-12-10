import { type FormEvent, useState } from 'react';
import { Link } from 'react-router';
import { type AccountRef, ApiError, api, type Me, useApi } from '../api';
import { AccountPicture } from '../components/AccountChip';
import { accountLabel } from '../components/AccountFilter';
import { Field, FormError, Select } from '../ui';
import { CopyText } from './Channels';

// Settings for owners and admins: who's on the team (members, roles, which channels each one
// sees, invite links).

type Team = {
  members: {
    userId: string;
    firstName: string;
    lastName: string;
    email: string;
    role: 'owner' | 'admin' | 'agent';
    /** The channels' ids they see; null is every one (owners always). */
    accounts: string[] | null;
  }[];
  invites: { id: string; email: string; role: string; expiresAt: string }[];
  /** Email is set up, so invites can be sent instead of copied. */
  canEmail: boolean;
  /** Every channel: connected accounts, and the web chat when it's on. */
  channels: AccountRef[];
};
type Invited = { to: string; link: string; sent: boolean; sendError?: string };

const ROLE_HELP: Record<string, string> = {
  owner: 'Everything, including roles.',
  admin: 'Everything except roles: channels, notifications, invites.',
  agent: 'The inbox, contacts and automations. No channel or team settings.',
};

const errorText = (err: unknown, fallback: string) =>
  err instanceof ApiError
    ? (Object.values(err.fieldErrors())[0] ?? (err.code.includes(' ') ? err.code : fallback))
    : fallback;

export function TeamSection({ me }: { me: Me }) {
  const team = useApi<Team>('/team');
  const role = me.workspaces[0]?.role;
  const canInvite = role === 'owner' || role === 'admin';
  const canEmail = Boolean(team.data?.canEmail);
  const [invited, setInvited] = useState<Invited>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();

  async function invite(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = e.currentTarget;
    // "Send invite" emails it; "Just make a link" (or no email set up) hands back the link.
    const send = (e.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'send';
    const data = new FormData(form);
    const to = String(data.get('email') ?? '').trim();
    setError(undefined);
    setInvited(undefined);
    setBusy(true);
    try {
      const r = await api<Team & Omit<Invited, 'to'>>('/team/invites', {
        email: to,
        role: data.get('role'),
        send,
      });
      setInvited({ to, link: r.link, sent: r.sent, sendError: r.sendError });
      team.setData(r);
      form.reset();
    } catch (err) {
      setError(errorText(err, 'Couldn’t make the invite.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="team-h" className="grid gap-4">
      <div>
        <h2 id="team-h" className="font-display text-display-sm font-bold">
          Team
        </h2>
        <p className="mt-1 text-[15px] text-muted">
          Everyone shares the inbox, on the channels they’re given. Free for any number of people.
        </p>
      </div>
      <ul className="card divide-y-2 divide-line p-0">
        {team.data?.members.map((m) => {
          const name = [m.firstName, m.lastName].filter(Boolean).join(' ') || m.email;
          const you = m.userId === me.user.id;
          return (
            <li key={m.userId} className="flex flex-wrap items-center gap-3 px-5 py-3">
              <div className="min-w-0 flex-1">
                <p className="font-bold">
                  {name}
                  {you && <span className="text-muted"> (you)</span>}
                </p>
                <p className="text-[13px] text-muted">{m.email}</p>
              </div>
              {role === 'owner' ? (
                <select
                  className="input w-auto py-1 text-[13px]"
                  aria-label={`Role for ${name}`}
                  value={m.role}
                  onChange={async (e) => {
                    try {
                      team.setData(
                        await api<Team>(
                          `/team/members/${m.userId}`,
                          { role: e.target.value },
                          'PATCH',
                        ),
                      );
                    } catch (err) {
                      setError(errorText(err, 'Couldn’t change the role.'));
                    }
                  }}
                >
                  <option value="owner">Owner</option>
                  <option value="admin">Admin</option>
                  <option value="agent">Agent</option>
                </select>
              ) : (
                <span className="chip capitalize">{m.role}</span>
              )}
              {(canInvite || you) && (
                <button
                  type="button"
                  className="linkbtn text-[13px] text-danger"
                  onClick={async () => {
                    if (!confirm(you ? 'Leave this workspace?' : `Remove ${name} from the team?`))
                      return;
                    try {
                      team.setData(
                        await api<Team>(`/team/members/${m.userId}`, undefined, 'DELETE'),
                      );
                    } catch (err) {
                      setError(errorText(err, 'Couldn’t remove them.'));
                    }
                  }}
                >
                  {you ? 'Leave' : 'Remove'}
                </button>
              )}
              {(team.data?.channels.length ?? 0) > 1 && (
                <ChannelAccess
                  name={name}
                  member={m}
                  channels={team.data?.channels ?? []}
                  canChange={role === 'owner'}
                  onChange={async (accounts) => {
                    try {
                      team.setData(
                        await api<Team>(`/team/members/${m.userId}`, { accounts }, 'PATCH'),
                      );
                    } catch (err) {
                      setError(errorText(err, 'Couldn’t change their channels.'));
                    }
                  }}
                />
              )}
            </li>
          );
        })}
        {team.data?.invites.map((i) => (
          <li key={i.id} className="flex flex-wrap items-center gap-3 px-5 py-3">
            <div className="min-w-0 flex-1">
              <p className="font-bold">{i.email}</p>
              <p className="text-[13px] text-muted">
                Invited as {i.role} · link works until {new Date(i.expiresAt).toLocaleDateString()}
              </p>
            </div>
            <span className="chip chip-orange">Invited</span>
            {canInvite && (
              <button
                type="button"
                className="linkbtn text-[13px] text-danger"
                onClick={async () =>
                  team.setData(await api<Team>(`/team/invites/${i.id}`, undefined, 'DELETE'))
                }
              >
                Cancel
              </button>
            )}
          </li>
        ))}
      </ul>

      {canInvite && (
        <form
          onSubmit={invite}
          className="card card-flat grid items-end gap-3 sm:grid-cols-[1fr_200px]"
          autoComplete="off"
        >
          <Field
            label="Invite by email"
            name="email"
            type="email"
            required
            placeholder="name@example.com"
          />
          <Select label="Role" name="role" defaultValue="agent">
            <option value="agent">Agent</option>
            <option value="admin">Admin</option>
          </Select>
          <div className="grid gap-2 sm:col-span-2 sm:flex">
            {canEmail ? (
              <>
                <button type="submit" value="send" className="btn btn-primary" disabled={busy}>
                  Send invite
                </button>
                <button type="submit" value="link" className="btn" disabled={busy}>
                  Just make a link
                </button>
              </>
            ) : (
              <button type="submit" value="link" className="btn btn-primary" disabled={busy}>
                Make invite link
              </button>
            )}
          </div>
          <p className="text-[13px] text-muted sm:col-span-2">
            <b>Agent:</b> {ROLE_HELP.agent} <b>Admin:</b> {ROLE_HELP.admin}
            {!canEmail && (
              <>
                {' '}
                <Link to="/settings/notifications">Set up email</Link> and Switchboard can send
                invites for you.
              </>
            )}
          </p>
          {invited && (
            <div className="grid gap-1.5 border-l-4 border-primary bg-surface-2 px-3 py-2.5 text-[14px] sm:col-span-2">
              {invited.sent ? (
                <p>
                  <b>Invite sent to {invited.to}.</b> The link in it works once, for a week. If it
                  doesn’t arrive, share this one yourself:
                </p>
              ) : invited.sendError ? (
                <p>
                  <b>The email didn’t go</b> ({invited.sendError}), but the invite is ready. Send{' '}
                  {invited.to} this link yourself (it works once, for a week):
                </p>
              ) : (
                <p>
                  <b>Send {invited.to} this link.</b> It works once, for a week.
                </p>
              )}
              <CopyText text={invited.link} />
            </div>
          )}
        </form>
      )}
      <FormError message={error} />
    </section>
  );
}

/**
 * Which channels a teammate sees: everything about the others (conversations, contacts,
 * automations, alerts) stays out of their Switchboard. Every box checked is every channel, ones
 * connected later too.
 */
function ChannelAccess({
  name,
  member,
  channels,
  canChange,
  onChange,
}: {
  name: string;
  member: Team['members'][number];
  channels: AccountRef[];
  canChange: boolean;
  onChange: (accounts: string[] | null) => void;
}) {
  const sees = (id: string) => member.accounts === null || member.accounts.includes(id);
  if (member.role === 'owner')
    return <p className="basis-full text-[13px] text-muted">Sees every channel, as owners do.</p>;
  if (!canChange)
    return (
      <p className="basis-full text-[13px] text-muted">
        Sees{' '}
        {member.accounts === null
          ? 'every channel'
          : member.accounts.length === 0
            ? 'no channels'
            : channels
                .filter((c) => sees(c.id))
                .map(accountLabel)
                .join(', ')}
      </p>
    );
  const toggle = (id: string) => {
    const now = channels.map((c) => c.id).filter(sees);
    const next = now.includes(id) ? now.filter((x) => x !== id) : [...now, id];
    onChange(next.length === channels.length ? null : next);
  };
  return (
    <fieldset className="grid basis-full gap-1.5">
      <legend className="mb-1 text-[13px] font-bold">Channels {name} sees</legend>
      <div className="flex flex-wrap gap-x-5 gap-y-1.5">
        {channels.map((c) => (
          <label key={c.id} className="flex cursor-pointer items-center gap-2 text-[14px]">
            <input
              type="checkbox"
              className="h-4 w-4"
              checked={sees(c.id)}
              onChange={() => toggle(c.id)}
            />
            <AccountPicture account={c} size={18} />
            {accountLabel(c)}
          </label>
        ))}
      </div>
      {member.accounts !== null && (
        <p className="text-[13px] text-muted">
          {member.accounts.length === 0
            ? 'Nothing checked: their Inbox and Contacts are empty.'
            : 'Channels connected later stay hidden from them until checked here.'}
        </p>
      )}
    </fieldset>
  );
}
