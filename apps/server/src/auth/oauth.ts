import { createHash, randomBytes } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import type { Db } from '../db/client';
import { oauthClients, oauthTokens } from '../db/schema';

// Sign-in for AI connectors (Claude): OAuth 2.1 with PKCE and dynamic client registration, the
// way MCP asks for it. The person allows the app on a page of ours while signed in; the app then
// holds an access token that works on /mcp only, as that person, with their permissions.

export const ACCESS_TTL_SECONDS = 60 * 60;
export const REFRESH_TTL_SECONDS = 60 * 60 * 24 * 90;
export const CODE_TTL_SECONDS = 5 * 60;
export const SCOPE = 'switchboard';

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');
const PREFIX = { access: 'ssat', code: 'ssac', refresh: 'ssrt' } as const;
const TTL = { access: ACCESS_TTL_SECONDS, code: CODE_TTL_SECONDS, refresh: REFRESH_TTL_SECONDS };

/** Redirects must be https, or plain http back to this computer (desktop apps). */
export function redirectAllowed(uri: string) {
  try {
    const url = new URL(uri);
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    return url.protocol === 'https:' || (local && url.protocol === 'http:');
  } catch {
    return false;
  }
}

export async function registerClient(db: Db, name: string, redirectUris: string[]) {
  const [client] = await db
    .insert(oauthClients)
    .values({
      clientId: `ssc_${randomBytes(16).toString('base64url')}`,
      name: name.slice(0, 120),
      redirectUris,
    })
    .returning();
  if (!client) throw new Error('client insert returned no row');
  return client;
}

export async function findClient(db: Db, clientId: string | undefined) {
  if (!clientId) return null;
  const [client] = await db.select().from(oauthClients).where(eq(oauthClients.clientId, clientId));
  return client ?? null;
}

export const clientAllowsRedirect = (
  client: { redirectUris: string[] },
  redirectUri: string | undefined,
) => Boolean(redirectUri && client.redirectUris.includes(redirectUri));

/** Stores a token (its hash only) and hands back the plain value, once. */
export async function issueToken(
  db: Db,
  data: {
    kind: keyof typeof PREFIX;
    clientId: string;
    userId: string;
    codeChallenge?: string;
    redirectUri?: string;
    resource?: string | null;
  },
) {
  const token = `${PREFIX[data.kind]}_${randomBytes(32).toString('base64url')}`;
  await db.insert(oauthTokens).values({
    ...data,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + TTL[data.kind] * 1000),
  });
  return { token, expiresIn: TTL[data.kind] };
}

/** A token of this kind that hasn't expired or been revoked. */
export async function findLiveToken(db: Db, token: string, kind: keyof typeof PREFIX) {
  if (!token) return null;
  const [row] = await db
    .select()
    .from(oauthTokens)
    .where(
      and(
        eq(oauthTokens.tokenHash, hashToken(token)),
        eq(oauthTokens.kind, kind),
        isNull(oauthTokens.revokedAt),
        gt(oauthTokens.expiresAt, new Date()),
      ),
    );
  return row ?? null;
}

/**
 * Marks a token used up (codes and refresh tokens work once). False when it already was: two
 * requests racing with the same code get one set of tokens between them.
 */
export async function useUp(db: Db, id: string) {
  const done = await db
    .update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthTokens.id, id), isNull(oauthTokens.revokedAt)))
    .returning({ id: oauthTokens.id });
  return done.length > 0;
}

/** Revokes a token by its plain value, whatever its kind (RFC 7009 says not to tell). */
export async function revokeToken(db: Db, token: string) {
  if (!token) return;
  await db
    .update(oauthTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(oauthTokens.tokenHash, hashToken(token)), isNull(oauthTokens.revokedAt)));
}

/** Remembers when an access token was last used, at most once a minute. */
export async function touch(db: Db, row: { id: string; lastUsedAt: Date | null }) {
  if (row.lastUsedAt && Date.now() - row.lastUsedAt.getTime() < 60_000) return;
  await db.update(oauthTokens).set({ lastUsedAt: new Date() }).where(eq(oauthTokens.id, row.id));
}

/** PKCE S256: base64url(sha256(verifier)) must equal the challenge sent to /authorize. */
export const pkceMatches = (verifier: string, challenge: string) =>
  createHash('sha256').update(verifier).digest('base64url') === challenge;
