import { randomBytes } from 'node:crypto';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { RouteDeps } from '../app';
import { contactIdentities, contacts, deletionRequests, workspaces } from '../db/schema';
import { metaSecrets } from '../instagram/settings';
import { parseSignedRequestAny } from '../meta';
import { DEFAULT_EVENTS, NOTICE_INFO } from '../notify';

// Public pages Meta requires before an app can go live: a privacy policy and a data-deletion
// callback (plus a status page the callback links to). Every install serves its own. Carriers
// want the same for texting: a page showing how team members sign up for text alerts.

const META_CHANNELS = ['instagram', 'messenger'];

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain page in the theme's colors. Fonts fall back to system faces; no scripts. */
function page(title: string, body: string, css = '') {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>
  :root { --bg:#F6F4FF; --surface:#FFFFFF; --ink:#17122B; --muted:#5F5878; --edge:#17122B; --link:#5B2EF0; color-scheme: light dark; }
  @media (prefers-color-scheme: dark) { :root { --bg:#121214; --surface:#1C1C20; --ink:#F4F4F2; --muted:#A6A6AF; --edge:#D9D9DE; --link:#B9A6FF; } }
  body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.55 "Red Hat Text", "Helvetica Neue", Arial, sans-serif; }
  main { max-width:720px; margin:0 auto; padding:48px 16px 64px; }
  .card { background:var(--surface); border:2px solid var(--edge); box-shadow:4px 4px 0 var(--edge); padding:24px; }
  h1 { font:800 clamp(2rem,4.4vw,3rem)/1.05 Fraunces, "Cooper Black", Georgia, serif; margin:0 0 8px; }
  h2 { font-size:18px; margin:28px 0 6px; }
  p, li { color:var(--ink); } .muted { color:var(--muted); font-size:14px; }
  a { color:var(--link); text-decoration-thickness:2px; text-underline-offset:3px; }
  code { font-size:15px; }${css}
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export const legalRoutes =
  ({ db, config }: RouteDeps): FastifyPluginAsync =>
  async (app) => {
    // Meta posts the deletion callback as a form. Parse forms here only; the rest of the API stays JSON-only.
    app.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string' },
      (_req, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(String(body))));
      },
    );

    app.get('/privacy', async (_req, reply) => {
      const [ws] = await db
        .select({ name: workspaces.name })
        .from(workspaces)
        .orderBy(asc(workspaces.createdAt))
        .limit(1);
      const who = esc(ws?.name ?? 'This service');
      const contact = config.privacyContact
        ? `email <a href="mailto:${esc(config.privacyContact)}">${esc(config.privacyContact)}</a> or message us on Instagram`
        : 'message us on Instagram';
      return reply.type('text/html; charset=utf-8').send(
        page(
          `Privacy policy · ${ws?.name ?? 'Social Switchboard'}`,
          `<div class="card">
<h1>Privacy policy</h1>
<p class="muted">${who} replies to messages and comments using Social Switchboard, open-source software it runs on its own server.</p>
<h2>What we collect</h2>
<ul>
<li>Your Instagram (or Messenger) user ID and username, so we know who we’re talking to.</li>
<li>Messages you send us and the replies we send back.</li>
<li>Anything you choose to tell us in the conversation, like your email address or what you’re interested in, plus tags and notes that describe the conversation.</li>
</ul>
<h2>How we use it</h2>
<p>To reply to you, send you what you asked for, and follow up only where you’ve agreed to it. We record when you agree to follow-ups by email or text, and when you withdraw. This software never texts the people it talks with; the only texts it sends are the team alerts below.</p>
<h2>Who sees it</h2>
<p>Only the people who run ${who}. We don’t sell your information. Meta delivers the messages between us under its own privacy policy.</p>
<h2>Text message alerts</h2>
<p>${who} can send its own team members alerts about conversations by text message. Only people with their own login get these texts, and only after they enter their own mobile number and switch texts on in Settings → Notifications (<a href="/text-alerts">see how they sign up</a>). We use that number only to send the alerts they chose.</p>
<p>No mobile information will be shared with third parties or affiliates for marketing or promotional purposes. Text messaging originator opt-in data and consent will not be shared with any third parties. Message frequency varies. Msg &amp; data rates may apply. Reply STOP to opt out or HELP for help.</p>
<h2>How long we keep it</h2>
<p>Until you ask us to delete it, or until ${who} deletes it.</p>
<h2>Deleting your data</h2>
<p>Remove this app in your Instagram or Facebook settings (Apps and websites), which sends us a deletion request automatically, or ${contact}. We delete your contact record, your messages and your conversation history.</p>
<h2>Contact</h2>
<p>To ask a question about your data, ${contact}.</p>
<p class="muted">Social Switchboard ${esc(config.version)}</p>
</div>`,
        ),
      );
    });

    app.get('/terms', async (_req, reply) => {
      const [ws] = await db
        .select({ name: workspaces.name })
        .from(workspaces)
        .orderBy(asc(workspaces.createdAt))
        .limit(1);
      const who = esc(ws?.name ?? 'This service');
      return reply.type('text/html; charset=utf-8').send(
        page(
          `Terms · ${ws?.name ?? 'Social Switchboard'}`,
          `<div class="card">
<h1>Terms of service</h1>
<p class="muted">These terms cover messaging ${who} on Instagram, Messenger or its website chat, where some replies are sent automatically, and the text message alerts ${who} sends its own team.</p>
<h2>Automated replies</h2>
<p>When you comment a keyword, reply to a story or send us a message, you may get an automatic reply. It might ask a question, share a link or resource, or pass the conversation to a person. Replies are informational, and we can’t promise they’re complete or right for your situation.</p>
<h2>What you share</h2>
<p>Anything you tell us in the conversation, like your email address, is handled as described in our <a href="/privacy">privacy policy</a>. Only share what you’re comfortable sharing.</p>
<h2>Using the service fairly</h2>
<p>Don’t use the conversation to send spam, abuse, or anything unlawful. We may stop replying to accounts that do.</p>
<h2>Links to other sites</h2>
<p>Replies may link to other websites. Those sites have their own terms and privacy policies.</p>
<h2>Text message alerts</h2>
<p>Social Switchboard team alerts: team members of ${who} who switch on text alerts get a text when a conversation needs them, such as one that needs a person or was assigned to them. Message frequency varies. Msg &amp; data rates may apply. Reply STOP to cancel at any time, START to sign up again, or HELP for help. Carriers aren’t liable for delayed or undelivered messages. See our <a href="/privacy">privacy policy</a>.</p>
<h2>Changes and contact</h2>
<p>We may update these terms; the current version is always at this address. Questions? ${config.privacyContact ? `Email <a href="mailto:${esc(config.privacyContact)}">${esc(config.privacyContact)}</a> or message` : 'Message'} us on Instagram.</p>
<p class="muted">Social Switchboard ${esc(config.version)}</p>
</div>`,
        ),
      );
    });

    // For carriers' reviewers (10DLC): the sign-up form sits behind a login, so this shows it.
    app.get('/text-alerts', async (_req, reply) => {
      const [ws] = await db
        .select({ name: workspaces.name })
        .from(workspaces)
        .orderBy(asc(workspaces.createdAt))
        .limit(1);
      const who = esc(ws?.name ?? 'This service');
      const site = esc(config.publicUrl);
      const ways = [
        ['browser', 'App'],
        ['email', 'Email'],
        ['sms', 'Text'],
      ] as const;
      // A copy of My alerts as a new teammate first sees it: Text is off for every alert.
      const rows = Object.entries(NOTICE_INFO)
        .map(([kind, info]) => {
          const on = DEFAULT_EVENTS[kind as keyof typeof DEFAULT_EVENTS];
          const toggles = ways
            .map(
              ([id, label]) =>
                `<label class="tog"><input type="checkbox"${on.includes(id) ? ' checked' : ''}> ${label}</label>`,
            )
            .join('');
          return `<li><span><b>${esc(info.label)}</b><span class="help">${esc(info.help)}</span></span><span class="togs">${toggles}</span></li>`;
        })
        .join('\n');
      return reply.type('text/html; charset=utf-8').send(
        page(
          `Text alerts · ${ws?.name ?? 'Social Switchboard'}`,
          `<div class="card">
<h1>Social Switchboard text alerts</h1>
<p class="muted">Alerts for ${who}’s own team, about conversations that need them. Only team members the owner invites can sign in, and these texts never go to customers or the public.</p>
<h2>How to sign up</h2>
<ol>
<li>Sign in at <a href="${site}">${site}</a>.</li>
<li>Open Settings → Notifications → My alerts.</li>
<li>Type your own mobile number in “Phone for texts”.</li>
<li>Switch on “Text” for the alerts you want. It’s off for every alert until you do.</li>
<li>Press Save.</li>
</ol>
<h2>What the sign-up form looks like</h2>
<div class="form" inert>
<p class="form-title">My alerts</p>
<ul class="kinds">
${rows}
</ul>
<div class="fields">
<span class="field"><span class="label">Email</span><span class="input placeholder">you@example.com</span><span class="help">Leave empty to use you@example.com.</span></span>
<span class="field"><span class="label">Phone for texts</span><span class="input placeholder">+18015551234</span><span class="help">With the country code.</span></span>
</div>
<p class="help">By saving your number with Text switched on, you agree to get Social Switchboard team alerts by text at this number. Message frequency varies. Msg &amp; data rates may apply. Reply HELP for help, STOP to opt out. <a href="/privacy">Privacy policy</a> · <a href="/terms">Terms</a></p>
<span class="save">Save</span>
</div>
<p class="muted">A copy of the form for reference. It doesn’t save anything.</p>
<h2>A sample alert</h2>
<p class="sample">Jane Doe needs a person: Do you have this in a medium?<br>${site}/inbox/0f8c2d4e-5a1b-4c3d-9e7f-6a2b8c1d3e4f</p>
<h2>Frequency and opting out</h2>
<p>You only get texts for the alerts you switched on. Message frequency varies. Msg &amp; data rates may apply. Reply STOP to opt out, START to rejoin, or HELP for help. You can also switch Text off or clear your number in My alerts.</p>
<p>Mobile numbers and opt-in data are never shared with third parties or affiliates for marketing or promotional purposes.</p>
<p>See our <a href="/privacy">privacy policy</a> and <a href="/terms">terms</a>.</p>
<p class="muted">Social Switchboard ${esc(config.version)}</p>
</div>`,
          `
  .form { border:2px solid var(--edge); padding:16px; display:grid; gap:14px; margin:8px 0; }
  .form-title { font-weight:700; margin:0; }
  .kinds { list-style:none; margin:0; padding:0; border:2px solid var(--edge); }
  .kinds li { display:flex; flex-wrap:wrap; gap:8px 12px; justify-content:space-between; align-items:center; padding:10px 12px; }
  .kinds li + li { border-top:2px solid var(--muted); }
  .help { display:block; color:var(--muted); font-size:13px; }
  .togs { display:flex; gap:6px; }
  .tog { display:flex; align-items:center; gap:4px; border:2px solid var(--muted); padding:4px 8px; font-size:13px; font-weight:700; }
  .fields { display:grid; gap:12px; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); }
  .field { display:grid; gap:6px; } .label { font-size:14px; font-weight:700; }
  .input { border:2px solid var(--edge); padding:8px 10px; background:var(--bg); }
  .placeholder { color:var(--muted); }
  .save { justify-self:start; border:2px solid var(--edge); box-shadow:3px 3px 0 var(--edge); background:var(--link); color:var(--surface); font-weight:700; padding:8px 16px; }
  .sample { border-left:4px solid var(--link); padding:8px 12px; background:var(--bg); overflow-wrap:anywhere; }`,
        ),
      );
    });

    app.get('/data-deletion', async (req, reply) => {
      const { code } = z.object({ code: z.string().max(64).optional() }).parse(req.query);
      const [row] = code
        ? await db
            .select()
            .from(deletionRequests)
            .where(eq(deletionRequests.confirmationCode, code))
        : [];
      const body = row
        ? `<h1>Data deleted</h1>
<p>Request <code>${esc(row.confirmationCode)}</code> was completed on ${row.createdAt.toISOString().slice(0, 10)}.
${row.contactsDeleted > 0 ? 'Your contact record, messages and conversation history were deleted.' : 'We held no data about you.'}</p>`
        : code
          ? `<h1>Data deletion</h1>
<p>We couldn’t find that request. Check the confirmation code, or remove this app in your Instagram or Facebook settings (Apps and websites) to request deletion.</p>`
          : `<h1>Delete your data</h1>
<p>When you message or comment to an Instagram account that uses this app, it keeps your username, the messages you exchange and anything you share in the conversation, such as an email address.</p>
<p>To have it deleted:</p>
<ul>
<li><b>On Instagram:</b> Settings and activity → Apps and websites → find this app → Remove.</li>
<li><b>On Facebook:</b> Settings and privacy → Settings → Business integrations → find this app → Remove.</li>
<li><b>Or</b> message the account and ask its owner to delete your data.</li>
</ul>
<p>When you remove the app, Meta tells us and we delete your contact record, messages and conversation history. You get a confirmation code you can check on this page.</p>`;
      return reply
        .code(row || !code ? 200 : 404)
        .type('text/html; charset=utf-8')
        .send(page('Data deletion', `<div class="card">${body}</div>`));
    });

    // Meta's settings page checks the address by opening it; show the instructions instead of a 404.
    app.get('/api/meta/data-deletion', async (_req, reply) => reply.redirect('/data-deletion'));

    /** Meta's data-deletion callback: verify the signature, erase the person, return a status link. */
    app.post('/api/meta/data-deletion', async (req, reply) => {
      const secrets = (await metaSecrets(db, config.appSecret, config.metaAppSecret)).map(
        (x) => x.secret,
      );
      if (secrets.length === 0) return reply.code(503).send({ error: 'meta_not_configured' });
      const signed = z
        .object({ signed_request: z.string().min(10).max(10_000) })
        .safeParse(req.body);
      const data = signed.success
        ? parseSignedRequestAny(signed.data.signed_request, secrets)
        : null;
      if (!data?.user_id) return reply.code(400).send({ error: 'invalid_signed_request' });
      const userId = String(data.user_id);

      const confirmationCode = randomBytes(9).toString('base64url');
      const deleted = await db.transaction(async (tx) => {
        const ids = await tx
          .select({ contactId: contactIdentities.contactId })
          .from(contactIdentities)
          .where(
            and(
              inArray(contactIdentities.channel, META_CHANNELS),
              eq(contactIdentities.externalId, userId),
            ),
          );
        const contactIds = [...new Set(ids.map((i) => i.contactId))];
        if (contactIds.length > 0)
          await tx.delete(contacts).where(inArray(contacts.id, contactIds));
        await tx.insert(deletionRequests).values({
          confirmationCode,
          channel: 'meta',
          externalId: sql`md5(${userId})`,
          contactsDeleted: contactIds.length,
        });
        return contactIds.length;
      });
      req.log.info({ deleted }, 'meta data-deletion request processed');
      return {
        url: `${config.publicUrl}/data-deletion?code=${confirmationCode}`,
        confirmation_code: confirmationCode,
      };
    });
  };
