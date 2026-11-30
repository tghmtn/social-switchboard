import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../db/client';
import { contactEvents, contactIdentities, contacts, instagramAccounts } from '../db/schema';
import { findOrCreateContact } from '../runtime/contacts';

// Brings in the people an Instagram account had in ManyChat, from a CSV of them: ig_id,
// ig_username, first_name, last_name, email, phone and subscribed_at, one row each. ManyChat and
// Switchboard know a person by the same Instagram id, so someone already here is found by it (or
// by username, where ManyChat's copy of the id lost its last digits) and only gains the name,
// email or phone they're missing.
// Anyone else is added without messages: they're in Contacts but not the inbox, and when they
// write, the conversation lands on them. ManyChat's automatic tags stay behind.
// Run with: docker compose exec -T app node dist/cli.js import-manychat <username> < people.csv

export type ManychatPerson = {
  igId?: string;
  username?: string;
  firstName?: string;
  lastName?: string;
  email?: string;
  phone?: string;
  subscribedAt?: Date;
};

/** A spreadsheet's rows by header. Quoted cells may hold commas, doubled quotes and line breaks. */
export function parseCsv(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) rows.push([...row, cell]);
  const [header = [], ...body] = rows;
  return body
    .filter((r) => r.some(Boolean))
    .map((r) => Object.fromEntries(header.map((h, i) => [h.trim(), r[i] ?? ''])));
}

/** Undoes the quote a spreadsheet-safe export puts before a cell that would read as a formula. */
const unguard = (s: string) => (/^'[=+\-@\t\r]/.test(s) ? s.slice(1) : s);
const text = (s: string | undefined) => (s && unguard(s).trim()) || undefined;

export function peopleOf(csv: string): ManychatPerson[] {
  return parseCsv(csv).map((r) => {
    const igId = text(r.ig_id);
    const at = text(r.subscribed_at);
    const subscribedAt = at ? new Date(at) : undefined;
    return {
      igId: igId && /^\d{5,30}$/.test(igId) ? igId : undefined,
      username: text(r.ig_username)?.replace(/^@/, ''),
      firstName: text(r.first_name),
      lastName: text(r.last_name),
      email: text(r.email)?.includes('@') ? text(r.email)?.toLowerCase() : undefined,
      phone: text(r.phone),
      subscribedAt:
        subscribedAt && !Number.isNaN(subscribedAt.getTime()) ? subscribedAt : undefined,
    };
  });
}

export async function importManychat(db: Db, accountId: string, people: ManychatPerson[]) {
  const [account] = await db
    .select()
    .from(instagramAccounts)
    .where(eq(instagramAccounts.id, accountId));
  if (!account) throw new Error('No such Instagram account.');
  const { workspaceId, igUserId } = account;
  const totals = { found: 0, named: 0, emails: 0, added: 0, skipped: 0 };

  for (const p of people) {
    const [byId] = p.igId
      ? await db
          .select({ contactId: contactIdentities.contactId })
          .from(contactIdentities)
          .where(
            and(
              eq(contactIdentities.workspaceId, workspaceId),
              eq(contactIdentities.channel, 'instagram'),
              eq(contactIdentities.externalId, p.igId),
            ),
          )
      : [];
    const [byName] =
      !byId && p.username
        ? await db
            .select({ contactId: contactIdentities.contactId })
            .from(contactIdentities)
            .where(
              and(
                eq(contactIdentities.workspaceId, workspaceId),
                eq(contactIdentities.channel, 'instagram'),
                eq(contactIdentities.accountRef, igUserId),
                sql`lower(${contactIdentities.username}) = lower(${p.username})`,
              ),
            )
            .limit(1)
        : [];
    const known = byId ?? byName;

    if (known) {
      totals.found++;
      // Only the name they don't have yet: what Switchboard learned itself stays.
      const named = await db
        .update(contacts)
        .set({
          firstName: sql`coalesce(${contacts.firstName}, ${p.firstName ?? null})`,
          lastName: sql`coalesce(${contacts.lastName}, ${p.lastName ?? null})`,
        })
        .where(
          and(
            eq(contacts.id, known.contactId),
            isNull(contacts.firstName),
            sql`${p.firstName ?? null}::text is not null`,
          ),
        )
        .returning({ id: contacts.id });
      if (named.length) totals.named++;
      if (p.email || p.phone) {
        const reached = await db
          .update(contacts)
          .set({
            email: sql`coalesce(${contacts.email}, ${p.email ?? null})`,
            phone: sql`coalesce(${contacts.phone}, ${p.phone ?? null})`,
          })
          .where(
            and(
              eq(contacts.id, known.contactId),
              sql`(${contacts.email} is null and ${p.email ?? null}::text is not null)
                or (${contacts.phone} is null and ${p.phone ?? null}::text is not null)`,
            ),
          )
          .returning({ id: contacts.id });
        if (reached.length) totals.emails++;
      }
      if (p.username)
        await db
          .update(contactIdentities)
          .set({ username: p.username })
          .where(
            and(
              eq(contactIdentities.contactId, known.contactId),
              eq(contactIdentities.channel, 'instagram'),
              isNull(contactIdentities.username),
            ),
          );
      continue;
    }

    // Without the exact id their messages would land on someone else, so they wait to write.
    const igId = p.igId;
    if (!igId) {
      totals.skipped++;
      continue;
    }
    await db.transaction(async (tx) => {
      const { contactId, isNew } = await findOrCreateContact(tx, workspaceId, 'instagram', igId, {
        username: p.username,
        firstName: p.firstName,
        lastName: p.lastName,
        accountRef: igUserId,
      });
      if (!isNew) return;
      totals.added++;
      if (p.email || p.phone) totals.emails++;
      // Known since they first met the account in ManyChat; nothing to answer, so closed.
      const since = p.subscribedAt ?? new Date();
      await tx
        .update(contacts)
        .set({
          createdAt: since,
          conversationStatus: 'closed',
          email: p.email ?? null,
          phone: p.phone ?? null,
        })
        .where(eq(contacts.id, contactId));
      await tx
        .update(contactEvents)
        .set({ createdAt: since, data: { channel: 'instagram', from: 'manychat' } })
        .where(
          and(eq(contactEvents.contactId, contactId), eq(contactEvents.type, 'contact_created')),
        );
    });
  }
  return totals;
}
