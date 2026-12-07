import { useEffect, useState } from 'react';
import { ApiError, api } from '../api';
import { AuthCard, FormError } from '../ui';

type Asking = { app: string; redirectHost: string; user: { name: string; email: string } };

/**
 * /oauth/authorize: an AI app (Claude) asks to use Switchboard as the signed-in person. Allowing
 * sends them back to the app with a one-time code it swaps for its own sign-in.
 */
export function ConnectApp() {
  const query = window.location.search;
  const [asking, setAsking] = useState<Asking>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api<Asking>(`/oauth/authorize${query}`)
      .then(setAsking)
      .catch((err) =>
        setError(err instanceof ApiError ? err.code : 'Couldn’t reach the server. Try again.'),
      );
  }, [query]);

  async function decide(allow: boolean) {
    setBusy(true);
    setError(undefined);
    try {
      const params = Object.fromEntries(new URLSearchParams(query));
      const { redirect } = await api<{ redirect: string }>('/oauth/authorize', {
        ...params,
        allow,
      });
      window.location.assign(redirect);
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Couldn’t reach the server. Try again.');
      setBusy(false);
    }
  }

  return (
    <AuthCard
      title={asking ? `Connect ${asking.app}?` : 'Connect an app'}
      subtitle={
        asking
          ? `It will work in Switchboard as you (${asking.user.email}).`
          : 'Checking what’s asking…'
      }
    >
      <FormError message={error} />
      {asking && (
        <div className="grid gap-4">
          <ul className="grid list-disc gap-1 pl-5 text-[15px]">
            <li>Read and change your automations and their triggers, and publish them</li>
            <li>Read, edit and tag contacts</li>
            <li>Read the Inbox and send replies, notes and assignments</li>
          </ul>
          <p className="text-[14px] text-muted">
            It can’t change channels, the team or settings. You go back to {asking.redirectHost}{' '}
            next. Remove the connector there to disconnect.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => decide(true)}
              className="btn btn-primary flex-1"
            >
              {busy ? 'Connecting…' : 'Allow'}
            </button>
            <button type="button" disabled={busy} onClick={() => decide(false)} className="btn">
              Cancel
            </button>
          </div>
        </div>
      )}
    </AuthCard>
  );
}
