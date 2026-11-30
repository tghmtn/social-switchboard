import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from './app';
import { loadConfig } from './config';
import { createDb, runMigrations } from './db/client';
import * as schema from './db/schema';
import { importManychat, parseCsv, peopleOf } from './manychat/contacts';
import { defaultChannels } from './runtime/channels';
import { receive } from './runtime/runtime';

// Bringing an account's ManyChat contacts over: found by Instagram id or username, new people
// added without messages. Fake ids and names only.

describe('ManyChat contacts file', () => {
  it('reads quoted cells and undoes the spreadsheet formula guard', () => {
    const rows = parseCsv(
      'ig_id,ig_username,first_name,last_name,subscribed_at\r\n' +
        '1000000000000001,fan.one,"Ann, Jr",\'=Smith,2026-06-27T00:46:56.000Z\r\n' +
        '29563092683326105,,"Bo ""B""",,\n\n',
    );
    expect(rows).toEqual([
      {
        ig_id: '1000000000000001',
        ig_username: 'fan.one',
        first_name: 'Ann, Jr',
        last_name: "'=Smith",
        subscribed_at: '2026-06-27T00:46:56.000Z',
      },
      {
        ig_id: '29563092683326105',
        ig_username: '',
        first_name: 'Bo "B"',
        last_name: '',
        subscribed_at: '',
      },
    ]);
    const [one, two] = peopleOf(
      'ig_id,ig_username,first_name,last_name,email,subscribed_at\n' +
        "1000000000000001,@fan.one,Ann,'=Smith,Ann@Example.test,2026-06-27T00:46:56.000Z\n" +
        'not-a-number,fan.two,,,not an email,\n',
    );
    expect(one).toEqual({
      igId: '1000000000000001',
      username: 'fan.one',
      firstName: 'Ann',
      lastName: '=Smith',
      email: 'ann@example.test',
      subscribedAt: new Date('2026-06-27T00:46:56.000Z'),
    });
    expect(two).toEqual({
      igId: undefined,
      username: 'fan.two',
      firstName: undefined,
      lastName: undefined,
      subscribedAt: undefined,
    });
  });
});

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)('ManyChat contacts import', () => {
  const base = loadConfig({ NODE_ENV: 'test', PUBLIC_URL: 'https://social.example.test' });
  const config = { ...base, databaseUrl: databaseUrl ?? '' };
  const { db, pool } = createDb(config.databaseUrl);
  let app: FastifyInstance;

  beforeAll(async () => {
    await runMigrations(db, config.migrationsDir);
    app = await buildApp({ db, config }, false);
  });
  afterAll(async () => {
    await app.close();
    await pool.end();
  });

  it('fills in who is already here and adds the rest without messages', async () => {
    await db.execute(sql`truncate workspaces, users cascade`);
    const setup = await app.inject({
      method: 'POST',
      url: '/api/setup',
      remoteAddress: '10.0.9.1',
      payload: {
        firstName: 'Todd',
        email: 'owner@example.test',
        password: 'a long enough password',
        workspaceName: 'Test',
      },
    });
    expect(setup.statusCode).toBe(201);
    const [ws] = await db.select().from(schema.workspaces);
    const workspaceId = ws?.id ?? '';
    const [account] = await db
      .insert(schema.instagramAccounts)
      .values({ workspaceId, igUserId: 'ig-shop', username: 'shop', accessTokenEnc: 'x' })
      .returning();
    const dm = (externalId: string, username: string) =>
      receive(
        { db, channels: defaultChannels() },
        {
          workspaceId,
          channel: 'instagram',
          externalId,
          profile: { username },
          text: 'Hi!',
          accountRef: 'ig-shop',
        },
      );
    // Already writing in Switchboard: one ManyChat knows by the same id, one only by username.
    const { contactId: sameId } = await dm('1000000000000001', 'same.id');
    const { contactId: sameName } = await dm('2000000000000002', 'Same.Name');

    const totals = await importManychat(db, account?.id ?? '', [
      {
        igId: '1000000000000001',
        username: 'same.id',
        firstName: 'Ann',
        lastName: 'Lee',
        email: 'ann@example.test',
      },
      // ManyChat's copy of a long id can be a digit off: the username still finds them.
      { igId: '2000000000000003', username: 'same.name', firstName: 'Bo' },
      {
        igId: '3000000000000003',
        username: 'new.fan',
        firstName: 'Cy',
        phone: '+15555550123',
        subscribedAt: new Date('2026-06-27T00:46:56Z'),
      },
      { username: 'no.id', firstName: 'Di' },
    ]);
    expect(totals).toEqual({ found: 2, named: 2, emails: 2, added: 1, skipped: 1 });

    const people = await db
      .select({
        id: schema.contacts.id,
        firstName: schema.contacts.firstName,
        lastName: schema.contacts.lastName,
        email: schema.contacts.email,
        phone: schema.contacts.phone,
        status: schema.contacts.conversationStatus,
        createdAt: schema.contacts.createdAt,
        externalId: schema.contactIdentities.externalId,
      })
      .from(schema.contacts)
      .innerJoin(
        schema.contactIdentities,
        eq(schema.contactIdentities.contactId, schema.contacts.id),
      );
    const by = Object.fromEntries(people.map((p) => [p.externalId, p]));
    expect(by['1000000000000001']).toMatchObject({
      id: sameId,
      firstName: 'Ann',
      lastName: 'Lee',
      email: 'ann@example.test',
    });
    expect(by['2000000000000002']).toMatchObject({ id: sameName, firstName: 'Bo' });
    expect(by['3000000000000003']).toMatchObject({
      firstName: 'Cy',
      phone: '+15555550123',
      status: 'closed',
      createdAt: new Date('2026-06-27T00:46:56Z'),
    });
    expect(people).toHaveLength(3);

    // Names Switchboard already has stay, and running it again adds no one.
    await db
      .update(schema.contacts)
      .set({ firstName: 'Annie' })
      .where(eq(schema.contacts.id, sameId));
    const again = await importManychat(db, account?.id ?? '', [
      { igId: '1000000000000001', firstName: 'Ann' },
      { igId: '3000000000000003', firstName: 'Cy' },
    ]);
    expect(again).toEqual({ found: 2, named: 0, emails: 0, added: 0, skipped: 0 });
    const [annie] = await db
      .select({ firstName: schema.contacts.firstName })
      .from(schema.contacts)
      .where(eq(schema.contacts.id, sameId));
    expect(annie?.firstName).toBe('Annie');
  });
});
