import { type TriggerConfig, triggerOverlap } from '@social-switchboard/flow';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  type AccountRef,
  ApiError,
  api,
  type InstagramMedia,
  type InstagramSettings,
  type Trigger,
  useApi,
} from '../api';
import { Dialog, Field, FormError, Select, TextArea, Toggle } from '../ui';

/** "When someone…": the add-trigger choices, finishing the sentence. */
const WHEN: Record<TriggerConfig['type'], string> = {
  comment: 'comments a word on a post',
  keyword: 'DMs you a word',
  story_reply: 'replies to your story',
  story_mention: 'mentions you in their story',
  welcome: 'DMs you for the very first time',
  default_reply: 'sends a DM nothing else answers',
  ref: 'opens a link from your bio or a story',
};

/** Where a trigger listens, saved as its channels ("all" saves none: every platform). */
type Platform = 'instagram' | 'facebook' | 'webchat' | 'all';
const PLATFORMS: Record<Platform, string> = {
  instagram: 'Instagram',
  facebook: 'Facebook',
  webchat: 'Website chat',
  all: 'Every platform',
};
/** What can start an automation on each platform. */
const TYPES_ON: Record<Platform, TriggerConfig['type'][]> = {
  instagram: [
    'comment',
    'keyword',
    'story_reply',
    'story_mention',
    'welcome',
    'default_reply',
    'ref',
  ],
  facebook: ['comment', 'keyword', 'welcome', 'default_reply', 'ref'],
  webchat: ['keyword', 'welcome', 'default_reply'],
  all: ['keyword', 'comment', 'welcome', 'default_reply', 'ref'],
};
const channelsFor = (p: Platform) => (p === 'all' ? null : [p]);
/** The platforms a trigger of this type can listen on. */
const platformsFor = (type: TriggerConfig['type']) =>
  (Object.keys(TYPES_ON) as Platform[]).filter((p) => TYPES_ON[p].includes(type));
const platformOf = (channels: string[] | null): Platform =>
  channels?.length === 1 && channels[0] && channels[0] in PLATFORMS && channels[0] !== 'all'
    ? (channels[0] as Platform)
    : 'all';
/** An account as a trigger names it: @handle for Instagram, the Page's name for Facebook. */
const accountLabel = (a: AccountRef, both: boolean) =>
  a.channel === 'instagram'
    ? `@${a.name}${both ? ' (Instagram)' : ''}`
    : `${a.name}${both ? ' (Facebook Page)' : ''}`;
/** The accounts a trigger on this platform could listen on. */
const accountsOn = (all: AccountRef[], p: Platform) =>
  all.filter((a) => (p === 'all' ? a.channel !== 'webchat' : a.channel === p));

/** A trigger in a few plain words, for the Start step and the automations list. */
export function triggerText(c: TriggerConfig): string {
  // A long list reads as its first two and a count.
  const words = (keywords: string[], none: string) =>
    keywords.length === 0
      ? none
      : `${keywords
          .slice(0, 2)
          .map((k) => `“${k}”`)
          .join(' or ')}${keywords.length > 2 ? ` and ${keywords.length - 2} more` : ''}`;
  switch (c.type) {
    case 'keyword':
      return `DM ${words(c.keywords, 'anything')}`;
    case 'welcome':
      return 'A first DM';
    case 'default_reply':
      return 'Any other DM';
    case 'ref':
      return `Link ref=${c.ref}`;
    case 'comment':
      return `Comment ${words(c.keywords, 'anything')} on ${
        c.mediaIds.length === 1
          ? '1 post'
          : c.mediaIds.length
            ? `${c.mediaIds.length} posts`
            : 'any post'
      }`;
    case 'story_reply':
      return `Story reply ${words(c.keywords, '')}`.trim();
    case 'story_mention':
      return 'Mentioned in their story';
  }
}

const splitList = (raw: FormDataEntryValue | null, sep: RegExp) =>
  String(raw ?? '')
    .split(sep)
    .map((k) => k.trim())
    .filter(Boolean);

/** How the word may appear, in the person's words. */
const MATCH_WORDS = {
  contains: 'anywhere in it',
  exact: 'as the whole message',
  starts_with: 'at the start',
} as const;

/**
 * A trigger's words, bold in its sentence, with a change link that edits them (and where in the
 * comment or message they count) in place.
 */
function WordsEditor({
  id,
  config,
  onChange,
}: {
  id: string;
  config: Extract<TriggerConfig, { type: 'keyword' | 'comment' | 'story_reply' }>;
  onChange: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();
  const what = config.type === 'comment' ? 'comment' : config.type === 'keyword' ? 'DM' : 'reply';

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const keywords = splitList(form.get('keywords'), /,/);
    const match = form.get('match') as keyof typeof MATCH_WORDS;
    if (config.type === 'keyword' && keywords.length === 0)
      return setError('Type the word people send.');
    try {
      await api(`/triggers/${id}`, { config: { ...config, keywords, match } }, 'PATCH');
      setEditing(false);
      setError(undefined);
      onChange();
    } catch {
      setError('Couldn’t save the words.');
    }
  }

  if (editing)
    return (
      <form onSubmit={save} className="mt-1 grid gap-2 text-[14px] font-normal">
        <input
          name="keywords"
          className="input"
          aria-label="Words, separated by commas"
          defaultValue={config.keywords.join(', ')}
          placeholder={config.type === 'keyword' ? 'GUIDE' : `Empty: any ${what}`}
          // biome-ignore lint/a11y/noAutofocus: opened by the change link just pressed
          autoFocus
        />
        <label className="flex flex-wrap items-center gap-2">
          <span className="text-muted">The word counts</span>
          <select name="match" className="input w-auto py-1" defaultValue={config.match}>
            {(Object.keys(MATCH_WORDS) as (keyof typeof MATCH_WORDS)[]).map((m) => (
              <option key={m} value={m}>
                {m === 'exact' ? `as the whole ${what}` : MATCH_WORDS[m]}
              </option>
            ))}
          </select>
        </label>
        <p className="text-[13px] text-muted">
          Several words? Separate them with commas. Capitals and punctuation don’t matter.
        </p>
        <FormError message={error} />
        <div className="flex gap-2">
          <button type="submit" className="btn btn-sm btn-primary">
            Save
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setEditing(false);
              setError(undefined);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    );

  return (
    <>
      {config.keywords.length ? (
        <b>{config.keywords.map((k) => `“${k}”`).join(' or ')}</b>
      ) : (
        <b>anything</b>
      )}
      {config.keywords.length > 0 && config.match !== 'contains' && (
        <span className="font-normal text-muted">
          {' '}
          ({config.match === 'exact' ? `as the whole ${what}` : MATCH_WORDS[config.match]})
        </span>
      )}{' '}
      <button
        type="button"
        className="linkbtn text-[13px] font-normal"
        onClick={() => setEditing(true)}
      >
        change
      </button>
    </>
  );
}

/** A comment trigger's public replies, every variation shown, with a Change link to edit them. */
function RepliesRow({
  id,
  config,
  onChange,
}: {
  id: string;
  config: Extract<TriggerConfig, { type: 'comment' }>;
  onChange: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [error, setError] = useState<string>();

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const publicReplies = splitList(new FormData(e.currentTarget).get('publicReplies'), /\n/);
    if (publicReplies.length > 10) return setError('Up to 10 variations.');
    if (publicReplies.some((r) => r.length > 300))
      return setError('Each reply can be up to 300 characters.');
    try {
      await api(`/triggers/${id}`, { config: { ...config, publicReplies } }, 'PATCH');
      setEditing(false);
      setError(undefined);
      onChange();
    } catch {
      setError('Couldn’t save the replies.');
    }
  }

  if (editing)
    return (
      <form onSubmit={save} className="grid gap-2">
        <label htmlFor={`replies-${id}`} className="font-bold">
          Replies under their comment
        </label>
        <textarea
          id={`replies-${id}`}
          name="publicReplies"
          className="input"
          rows={Math.max(3, config.publicReplies.length + 1)}
          defaultValue={config.publicReplies.join('\n')}
          placeholder={'Check your DMs! 📩\nSent you a message 💌'}
          // biome-ignore lint/a11y/noAutofocus: opened by the change link just pressed
          autoFocus
        />
        <p className="text-[13px] text-muted">
          One per line. Each comment gets one of them, picked at random, so they don’t all look the
          same. Leave it empty for no reply.
        </p>
        <FormError message={error} />
        <div className="flex gap-2">
          <button type="submit" className="btn btn-sm btn-primary">
            Save
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setEditing(false);
              setError(undefined);
            }}
          >
            Cancel
          </button>
        </div>
      </form>
    );

  return (
    <p>
      {config.publicReplies.length ? (
        <>
          <span className="text-muted">
            Reply under their comment{config.publicReplies.length > 1 ? ', one of' : ''}:
          </span>{' '}
          {config.publicReplies.map((r, i) => (
            <span key={r}>
              {i > 0 && <span className="text-muted"> or </span>}“{r}”
            </span>
          ))}
        </>
      ) : (
        <span className="text-muted">No reply under their comment.</span>
      )}{' '}
      <button type="button" className="linkbtn text-[13px]" onClick={() => setEditing(true)}>
        {config.publicReplies.length ? 'change' : 'add one'}
      </button>
    </p>
  );
}

type Earlier = {
  problem?: string;
  people?: number;
  more?: number;
  answered?: number;
  tooOld?: number;
  sample?: string[];
};

/**
 * People who commented before this trigger's automation was on: found on Instagram (it allows a
 * private reply for 7 days after a comment) and sent the automation like new commenters.
 */
function EarlierComments({ triggerId }: { triggerId: string }) {
  const [found, setFound] = useState<Earlier>();
  const [state, setState] = useState<'idle' | 'looking' | 'sending' | 'sent'>('idle');
  const [sent, setSent] = useState<{ queued: number; more: number }>();
  const [error, setError] = useState<string>();
  const path = `/triggers/${triggerId}/earlier-comments`;

  async function look() {
    setState('looking');
    setError(undefined);
    try {
      setFound(await api<Earlier>(path));
    } catch {
      setError('Couldn’t look at the comments on Instagram. Try again in a minute.');
    }
    setState('idle');
  }

  async function send() {
    const n = found?.people ?? 0;
    if (!window.confirm(`Send this automation to ${n} ${n === 1 ? 'person' : 'people'} now?`))
      return;
    setState('sending');
    setError(undefined);
    try {
      setSent(await api<{ queued: number; more: number }>(path, {}));
      setState('sent');
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Couldn’t send it.');
      setState('idle');
    }
  }

  const people = found?.people ?? 0;
  return (
    <div className="grid gap-1.5 border-t-2 border-line pt-2 text-[13px]">
      {state === 'sent' && sent ? (
        <p>
          Sending to {sent.queued} {sent.queued === 1 ? 'person' : 'people'} now. They go out over
          the next few minutes, and show in the Inbox.
          {sent.more > 0 && ` ${sent.more} more are left: look again once these are done.`}
        </p>
      ) : !found ? (
        <p className="flex flex-wrap items-center gap-x-2">
          <span className="text-muted">Comments from before it was on?</span>
          <button
            type="button"
            className="linkbtn"
            disabled={state === 'looking'}
            onClick={() => void look()}
          >
            {state === 'looking' ? 'Looking…' : 'Find people who commented earlier'}
          </button>
        </p>
      ) : found.problem ? (
        <p className="text-muted">{found.problem}</p>
      ) : people === 0 ? (
        <p className="text-muted">
          No one is waiting: everyone who commented in the last 7 days has been answered.
          {found.tooOld
            ? ` ${found.tooOld} commented earlier than that, too late for Instagram.`
            : ''}
        </p>
      ) : (
        <div className="grid gap-1.5">
          <p>
            <b>
              {people}
              {found.more ? `+${found.more}` : ''} {people === 1 ? 'person' : 'people'}
            </b>{' '}
            commented before this was on and haven’t had it yet
            {found.sample?.length
              ? ` (@${found.sample.join(', @')}${people > found.sample.length ? ', …' : ''})`
              : ''}
            .
            {found.tooOld
              ? ` ${found.tooOld} more commented over 7 days ago, too late for Instagram.`
              : ''}
          </p>
          <button
            type="button"
            className="btn btn-sm w-fit"
            disabled={state === 'sending'}
            onClick={() => void send()}
          >
            {state === 'sending'
              ? 'Sending…'
              : `Send it to ${people === 1 ? 'them' : `these ${people}`}`}
          </button>
        </div>
      )}
      <FormError message={error} />
    </div>
  );
}

/** Asked of the post picker: posts or stories, what's picked now, and what to do with the choice. */
type PostRequest = {
  kind: 'posts' | 'stories';
  selected: string[];
  onDone: (ids: string[]) => void | Promise<void>;
};

/** Shown when the start step is selected: what starts this automation. */
export function TriggersEditor({
  flowId,
  triggers,
  published,
  onChange,
}: {
  flowId: string;
  triggers: Trigger[];
  published: boolean;
  onChange: () => void;
}) {
  // With more than one Instagram account, the picker shows one account's posts at a time.
  const settings = useApi<InstagramSettings>('/instagram/settings');
  const igAccounts = (settings.data?.accounts ?? [])
    .filter((a) => a.status === 'connected')
    .sort((a, b) => a.connectedAt.localeCompare(b.connectedAt));
  const [chosenAccount, setAccount] = useState<string>();
  const account = chosenAccount ?? igAccounts[0]?.igUserId;
  // Every connected account, for limiting a trigger to one of them.
  const allAccounts = useApi<{ accounts: AccountRef[] }>('/accounts').data?.accounts ?? [];
  const [formAccount, setFormAccount] = useState('');
  /**
   * "Any post" means any post of the accounts a trigger listens on, which isn't obvious with
   * more than one: "on any post of @a or @b", and the Pages' when it's on Facebook too.
   */
  const anyPostOf = (accounts: string[] | null, p: Platform) => {
    const limited = accounts?.length
      ? allAccounts.filter((a) => accounts.includes(a.id))
      : accountsOn(allAccounts, p);
    const ig = limited.filter((a) => a.channel === 'instagram');
    const pages = p !== 'instagram' && limited.some((a) => a.channel === 'facebook');
    const of = ig.length ? ` of ${ig.map((a) => `@${a.name}`).join(' or ')}` : '';
    return `on any post${of}${pages ? `${of ? ', or' : ''} of your Facebook Pages` : ''}`;
  };
  const posts = useRecentPosts('/instagram/media', true, account);
  const [platform, setPlatform] = useState<Platform>('instagram');
  const [type, setType] = useState<TriggerConfig['type']>('comment');
  // Stories are only asked for when a story trigger needs them (each look asks Instagram).
  const stories = useRecentPosts(
    '/instagram/stories',
    type === 'story_reply' || triggers.some((t) => t.config.type === 'story_reply'),
    account,
  );
  // Pictures for posts already picked, whichever account they're on.
  const pickedIds = [
    ...new Set(triggers.flatMap((t) => (t.config.type === 'comment' ? t.config.mediaIds : []))),
  ].slice(0, 30);
  const lookup = useApi<{ media: InstagramMedia[] }>(
    pickedIds.length
      ? `/instagram/media/lookup?${new URLSearchParams({ ids: pickedIds.join(',') })}`
      : null,
  );
  const knownPosts = [...(lookup.data?.media ?? []), ...posts.seen];
  // Live triggers elsewhere, to warn when one here answers the same thing.
  const all = useApi<{ triggers: Trigger[] }>('/triggers');
  const others = (all.data?.triggers ?? []).filter(
    (o) => o.flowId !== flowId && o.enabled && o.flowPublished,
  );
  const [error, setError] = useState<string>();
  const [changeError, setChangeError] = useState<string>();
  const [picked, setPicked] = useState<string[]>([]);
  const [pickedStories, setPickedStories] = useState<string[]>([]);

  function choosePlatform(p: Platform) {
    setPlatform(p);
    if (!TYPES_ON[p].includes(type)) setType(TYPES_ON[p][0] ?? 'keyword');
    if (!accountsOn(allAccounts, p).some((a) => a.id === formAccount)) setFormAccount('');
  }
  const [choosing, setChoosing] = useState<PostRequest>();
  const [adding, setAdding] = useState(false);

  /** A change to a trigger, saved at once (it doesn't wait for Publish). */
  async function change(path: string, body?: unknown) {
    setChangeError(undefined);
    try {
      await api(path, body, body === undefined ? 'DELETE' : 'PATCH');
      onChange();
    } catch {
      setChangeError('Couldn’t save that change. Check your connection and try again.');
    }
  }

  async function add(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const formEl = e.currentTarget;
    const form = new FormData(formEl);
    const match = form.get('match') as 'exact' | 'contains' | 'starts_with';
    let config: TriggerConfig;
    switch (type) {
      case 'keyword':
        config = { type, keywords: splitList(form.get('keywords'), /,/), match };
        break;
      case 'ref': {
        // A whole link pasted in: keep just its ref.
        const raw = String(form.get('ref') ?? '').trim();
        config = { type, ref: /[?&]ref=([^&#\s]+)/.exec(raw)?.[1] ?? raw };
        break;
      }
      case 'comment':
        config = {
          type,
          keywords: splitList(form.get('keywords'), /,/),
          match,
          mediaIds: picked,
          publicReplies: splitList(form.get('publicReplies'), /\n/),
          everyComment: form.get('everyComment') === 'on',
        };
        break;
      case 'story_reply':
        config = {
          type,
          keywords: splitList(form.get('keywords'), /,/),
          match,
          storyIds: pickedStories,
        };
        break;
      default:
        config = { type };
    }
    // Limited to one account, unless it watches particular posts (those say whose they are).
    const accounts =
      formAccount && !(config.type === 'comment' && config.mediaIds.length) ? [formAccount] : null;
    if (
      config.type === 'comment' &&
      platform !== 'facebook' &&
      config.mediaIds.length === 0 &&
      config.keywords.length === 0 &&
      !window.confirm(`This answers every comment ${anyPostOf(accounts, platform)}. Add it anyway?`)
    )
      return;
    setError(undefined);
    try {
      await api('/triggers', { flowId, config, channels: channelsFor(platform), accounts });
      formEl.reset();
      setPicked([]);
      setPickedStories([]);
      setAdding(false);
      onChange();
    } catch (err) {
      setError(
        err instanceof ApiError && err.code === 'invalid_input'
          ? 'Check the words and replies. A link word can use letters, numbers, _ and -.'
          : 'Couldn’t add it. Check your connection and try again.',
      );
    }
  }

  /** Its opening words: "When someone comments “ADVENT”", with the words editable in place. */
  const lead = (t: Trigger) => {
    const c = t.config;
    switch (c.type) {
      case 'comment':
        return (
          <>
            When someone comments <WordsEditor id={t.id} config={c} onChange={onChange} />
          </>
        );
      case 'keyword':
        return (
          <>
            When someone DMs <WordsEditor id={t.id} config={c} onChange={onChange} />
          </>
        );
      case 'story_reply':
        return (
          <>
            When someone replies <WordsEditor id={t.id} config={c} onChange={onChange} /> to{' '}
            {c.storyIds.length ? 'your story' : 'any of your stories'}
          </>
        );
      case 'story_mention':
        return 'When someone mentions you in their story';
      case 'welcome':
        return 'When someone DMs you for the very first time';
      case 'default_reply':
        return 'When someone sends a DM that nothing else answers';
      case 'ref':
        return 'When someone opens your link';
    }
  };
  const facebookOn = allAccounts.some((a) => a.channel === 'facebook');

  return (
    <div className="grid gap-4">
      <div className="grid gap-1">
        <h2 className="text-lg font-bold">What starts this automation</h2>
        <p className="text-[13px] text-muted">
          {published
            ? 'Changes here go live right away.'
            : 'Nothing starts it until you publish it. Try it first in Test chat.'}
        </p>
      </div>
      <FormError message={changeError} />
      {triggers.length === 0 && (
        <p className="text-[14px]">Nothing starts it yet. Add a way below.</p>
      )}
      <div className="grid gap-3">
        {triggers.map((t) => {
          const c = t.config;
          const p = platformOf(t.channels);
          const accountChoices = accountsOn(allAccounts, p);
          const postSpecific = c.type === 'comment' && c.mediaIds.length > 0;
          const showPlatform = platformsFor(c.type).length > 1 && (facebookOn || p !== 'instagram');
          const showAccount = accountChoices.length > 1 && !postSpecific;
          const pickPosts = (kind: 'posts' | 'stories', ids: string[]) =>
            setChoosing({
              kind,
              selected: ids,
              onDone: async (picked) => {
                await api(
                  `/triggers/${t.id}`,
                  {
                    config:
                      kind === 'posts' ? { ...c, mediaIds: picked } : { ...c, storyIds: picked },
                  },
                  'PATCH',
                );
                onChange();
              },
            });
          return (
            <div
              key={t.id}
              className={`grid gap-2.5 border-2 p-3 text-[14px] ${t.enabled ? 'border-line' : 'border-dashed border-line'}`}
            >
              <div className="flex items-start gap-3">
                <p className="min-w-0 flex-1 text-[15px] font-bold leading-snug">{lead(t)}</p>
                <span className="flex shrink-0 items-center gap-1.5 text-[13px]">
                  <Toggle
                    on={t.enabled}
                    label={`Turn ${t.enabled ? 'off' : 'on'}: ${triggerText(c)}`}
                    onChange={(on) => change(`/triggers/${t.id}`, { enabled: on })}
                  />
                  {t.enabled ? 'On' : 'Off'}
                </span>
              </div>

              {c.type === 'comment' && p === 'facebook' && (
                <p className="text-muted">on any post of your Facebook Pages</p>
              )}
              {c.type === 'comment' && p !== 'facebook' && (
                <div className="grid gap-2">
                  <p>
                    <span className="text-muted">
                      {c.mediaIds.length === 0
                        ? anyPostOf(t.accounts, p)
                        : c.mediaIds.length === 1
                          ? `on this ${kindWord(knownPosts.find((m) => m.id === c.mediaIds[0]))}:`
                          : `on these ${c.mediaIds.length} posts:`}
                    </span>{' '}
                    {posts.state !== 'not_connected' && (
                      <button
                        type="button"
                        className="linkbtn text-[13px]"
                        onClick={() => pickPosts('posts', c.mediaIds)}
                      >
                        {c.mediaIds.length ? 'change' : 'pick a post'}
                      </button>
                    )}
                  </p>
                  {c.mediaIds.length > 0 && (
                    <PostList ids={c.mediaIds} posts={knownPosts} loading={lookup.loading} />
                  )}
                </div>
              )}
              {c.type === 'story_reply' && c.storyIds.length > 0 && (
                <PostStrip ids={c.storyIds} posts={stories.seen} missing="Ended story" />
              )}
              {c.type === 'story_reply' && stories.state !== 'not_connected' && (
                <p>
                  <button
                    type="button"
                    className="linkbtn text-[13px]"
                    onClick={() => pickPosts('stories', c.storyIds)}
                  >
                    {c.storyIds.length ? 'change the story' : 'pick a story'}
                  </button>
                </p>
              )}
              {c.type === 'ref' && (
                <div className="grid gap-1">
                  {accountChoices
                    .filter((a) => !t.accounts?.length || t.accounts.includes(a.id))
                    .map((a) => {
                      const link =
                        a.channel === 'instagram'
                          ? `https://ig.me/m/${a.name}?ref=${c.ref}`
                          : `https://m.me/${a.id}?ref=${c.ref}`;
                      return (
                        <code key={a.id} className="break-all text-[13px]">
                          {link}
                        </code>
                      );
                    })}
                  <p className="text-[13px] text-muted">
                    Put it in your bio or a story. It opens a DM that starts this automation.
                  </p>
                </div>
              )}

              {c.type === 'comment' && (
                <p>
                  <span className="text-muted">
                    {c.everyComment
                      ? 'They get it every time they comment.'
                      : 'Each person gets it once.'}
                  </span>{' '}
                  <button
                    type="button"
                    className="linkbtn text-[13px]"
                    onClick={() =>
                      change(`/triggers/${t.id}`, {
                        config: { ...c, everyComment: !c.everyComment },
                      })
                    }
                  >
                    {c.everyComment ? 'once per person instead' : 'every comment instead'}
                  </button>
                </p>
              )}
              {c.type === 'comment' && <RepliesRow id={t.id} config={c} onChange={onChange} />}

              {(showPlatform || showAccount) && (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-muted">Listens on</span>
                  {showPlatform && (
                    <select
                      aria-label="Where it listens"
                      className="input w-auto py-1 text-[14px]"
                      value={p}
                      onChange={(e) => {
                        const next = e.target.value as Platform;
                        // An account that isn't on the new platform would never hear anything.
                        const on = accountsOn(allAccounts, next).map((a) => a.id);
                        change(`/triggers/${t.id}`, {
                          channels: channelsFor(next),
                          ...(t.accounts?.some((a) => !on.includes(a)) ? { accounts: null } : {}),
                        });
                      }}
                    >
                      {platformsFor(c.type).map((x) => (
                        <option key={x} value={x}>
                          {PLATFORMS[x]}
                        </option>
                      ))}
                    </select>
                  )}
                  {showAccount && (
                    <select
                      aria-label="Which account"
                      className="input w-auto max-w-full py-1 text-[14px]"
                      value={
                        t.accounts?.length === 1
                          ? t.accounts[0]
                          : t.accounts?.length
                            ? 'several'
                            : ''
                      }
                      onChange={(e) =>
                        change(`/triggers/${t.id}`, {
                          accounts: e.target.value ? [e.target.value] : null,
                        })
                      }
                    >
                      <option value="">every account</option>
                      {(t.accounts?.length ?? 0) > 1 && (
                        <option value="several" disabled>
                          several accounts
                        </option>
                      )}
                      {accountChoices.map((a) => (
                        <option key={a.id} value={a.id}>
                          {accountLabel(a, p === 'all')}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              )}

              {c.type === 'comment' && published && t.enabled && p !== 'facebook' && (
                <EarlierComments triggerId={t.id} />
              )}
              {t.enabled &&
                others.flatMap((o) => {
                  const what = triggerOverlap(t, o);
                  return what
                    ? [
                        <p
                          key={o.id}
                          className="border-2 border-accent bg-surface px-3 py-2 text-[13px]"
                        >
                          <Link to={`/automations/${o.flowId}`}>{o.flowName}</Link> also answers{' '}
                          {what}, and only one of them runs. Change one of them, or turn one off.
                        </p>,
                      ]
                    : [];
                })}
              <button
                type="button"
                className="linkbtn justify-self-end text-[13px] text-danger"
                onClick={() => {
                  if (
                    window.confirm(
                      published
                        ? 'Remove this way of starting it? It stops right away.'
                        : 'Remove this way of starting it?',
                    )
                  )
                    void change(`/triggers/${t.id}`);
                }}
              >
                Remove
              </button>
            </div>
          );
        })}
      </div>

      {triggers.length > 0 && !adding ? (
        <button type="button" className="btn btn-sm w-fit" onClick={() => setAdding(true)}>
          + Add another way to start it
        </button>
      ) : (
        <form onSubmit={add} className="grid gap-3 border-t-2 border-line pt-4">
          <div className="flex items-center gap-3">
            <h3 className="flex-1 font-bold">
              {triggers.length ? 'Another way to start it' : 'Add a way to start it'}
            </h3>
            {triggers.length > 0 && (
              <button
                type="button"
                className="linkbtn text-[13px]"
                onClick={() => setAdding(false)}
              >
                Cancel
              </button>
            )}
          </div>
          <Select
            label="When someone…"
            value={type}
            onChange={(e) => setType(e.target.value as TriggerConfig['type'])}
          >
            {TYPES_ON[platform].map((k) => (
              <option key={k} value={k}>
                {WHEN[k]}
              </option>
            ))}
          </Select>
          {(facebookOn || platform !== 'instagram') && (
            <Select
              label="Where"
              value={platform}
              onChange={(e) => choosePlatform(e.target.value as Platform)}
            >
              {(Object.keys(PLATFORMS) as Platform[])
                .filter((x) => TYPES_ON[x].includes(type) || x === platform)
                .map((x) => (
                  <option key={x} value={x}>
                    {PLATFORMS[x]}
                  </option>
                ))}
            </Select>
          )}
          {accountsOn(allAccounts, platform).length > 1 &&
            !(type === 'comment' && picked.length) && (
              <Select
                label="Which account"
                value={formAccount}
                onChange={(e) => setFormAccount(e.target.value)}
              >
                <option value="">Every account</option>
                {accountsOn(allAccounts, platform).map((a) => (
                  <option key={a.id} value={a.id}>
                    {accountLabel(a, platform === 'all')}
                  </option>
                ))}
              </Select>
            )}

          {type === 'comment' && platform === 'facebook' && (
            <p className="text-[13px] text-muted">On any post of your Facebook Pages.</p>
          )}
          {type === 'comment' && platform !== 'facebook' && (
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-sm font-bold">On which post</legend>
              {posts.state === 'not_connected' ? (
                <p className="text-[13px] text-muted">
                  Any post. <Link to="/channels/instagram">Connect Instagram</Link> to pick one.
                </p>
              ) : (
                <>
                  {picked.length > 0 ? (
                    <PostList ids={picked} posts={knownPosts} loading={false} />
                  ) : (
                    <p className="text-[13px] text-muted">
                      {anyPostOf(formAccount ? [formAccount] : null, platform).replace(
                        /^on a/,
                        'A',
                      )}
                      , until you pick one.
                    </p>
                  )}
                  <button
                    type="button"
                    className="btn btn-sm w-fit"
                    onClick={() =>
                      setChoosing({ kind: 'posts', selected: picked, onDone: setPicked })
                    }
                  >
                    {picked.length ? 'Change' : 'Pick the post'}
                  </button>
                </>
              )}
            </fieldset>
          )}

          {type === 'story_reply' && (
            <fieldset className="grid gap-2">
              <legend className="mb-1 text-sm font-bold">On which story</legend>
              {stories.state === 'not_connected' ? (
                <p className="text-[13px] text-muted">
                  Any story. <Link to="/channels/instagram">Connect Instagram</Link> to pick one.
                </p>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <PostStrip ids={pickedStories} posts={stories.seen} every="Any story" />
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() =>
                      setChoosing({
                        kind: 'stories',
                        selected: pickedStories,
                        onDone: setPickedStories,
                      })
                    }
                  >
                    {pickedStories.length ? 'Change' : 'Pick a story'}
                  </button>
                </div>
              )}
            </fieldset>
          )}

          {type === 'story_mention' && (
            <p className="text-[13px] text-muted">
              When someone tags you in their story, they can get a thank-you DM, with a link if you
              like.
            </p>
          )}

          {(type === 'keyword' || type === 'comment' || type === 'story_reply') && (
            <>
              <Field
                label={
                  type === 'keyword'
                    ? 'The word they DM'
                    : type === 'comment'
                      ? 'The word they comment'
                      : 'The word they reply'
                }
                name="keywords"
                required={type === 'keyword'}
                placeholder={type === 'keyword' ? 'GUIDE' : 'ADVENT'}
                hint={
                  type === 'keyword'
                    ? 'Several? Separate them with commas. Capitals don’t matter.'
                    : 'Leave it empty to answer anything. Several? Separate them with commas.'
                }
              />
              <Select
                key={type}
                label="The word counts"
                name="match"
                defaultValue={type === 'keyword' ? 'exact' : 'contains'}
              >
                <option value="contains">Anywhere in it</option>
                <option value="exact">Only as the whole message</option>
                <option value="starts_with">Only at the start</option>
              </Select>
            </>
          )}

          {type === 'comment' && (
            <>
              <TextArea
                label="Reply under their comment (optional)"
                name="publicReplies"
                rows={3}
                placeholder={'Check your DMs! 📩\nSent you a message 💌'}
                hint="One per line: each comment gets one of them at random."
              />
              <label className="flex cursor-pointer items-center gap-3">
                <input type="checkbox" name="everyComment" className="h-5 w-5" />
                <span className="grid leading-tight">
                  <span className="font-bold">Answer every comment, not once per person</span>
                  <span className="text-[13px] text-muted">
                    Leave it off so someone tagging five friends gets one DM, not five.
                  </span>
                </span>
              </label>
            </>
          )}

          {type === 'ref' && (
            <Field
              label="A word for your link"
              name="ref"
              required
              placeholder="spring-sale"
              hint={`It goes at the end of your link: ${
                platform === 'facebook'
                  ? 'm.me/yourpage?ref=spring-sale'
                  : `ig.me/m/${igAccounts[0]?.username ?? 'you'}?ref=spring-sale`
              }. Pasting a whole link works too.`}
            />
          )}
          <button type="submit" className="btn btn-primary w-fit">
            Add
          </button>
          <FormError message={error} />
        </form>
      )}

      <PostDialog
        request={choosing}
        posts={choosing?.kind === 'stories' ? stories : posts}
        accounts={igAccounts}
        account={account}
        onAccount={setAccount}
        onClose={() => setChoosing(undefined)}
      />
    </div>
  );
}

/**
 * An account's posts (or stories), newest first, a page at a time, once `wanted`. No `account`:
 * the first connected one. `seen` keeps every post loaded, from any account, for thumbnails.
 */
function useRecentPosts(
  path: '/instagram/media' | '/instagram/stories',
  wanted = true,
  account?: string,
) {
  const [items, setItems] = useState<InstagramMedia[]>([]);
  const [seen, setSeen] = useState<InstagramMedia[]>([]);
  const [after, setAfter] = useState<string>();
  const [state, setState] = useState<'loading' | 'ready' | 'not_connected' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [loadingMore, setLoadingMore] = useState(false);
  const shown = useRef(account);
  shown.current = account;

  const load = useCallback(
    async (cursor?: string) => {
      const query = new URLSearchParams();
      if (cursor) query.set('after', cursor);
      if (account) query.set('account', account);
      const qs = query.toString();
      try {
        const page = await api<{ media: InstagramMedia[]; after?: string }>(
          `${path}${qs ? `?${qs}` : ''}`,
        );
        if (shown.current !== account) return; // switched to another account meanwhile
        setItems((prev) => (cursor ? [...prev, ...page.media] : page.media));
        setSeen((prev) => [...new Map([...prev, ...page.media].map((m) => [m.id, m])).values()]);
        setAfter(page.after);
        setState('ready');
        setError(undefined);
      } catch (err) {
        if (shown.current !== account) return;
        if (err instanceof ApiError && err.status === 409) return setState('not_connected');
        setError(err instanceof Error ? err.message : String(err));
        if (!cursor) setState('error');
      }
    },
    [path, account],
  );

  useEffect(() => {
    if (!wanted) return;
    setItems([]);
    setAfter(undefined);
    setState('loading');
    void load();
  }, [load, wanted]);

  async function loadMore() {
    if (!after) return;
    setLoadingMore(true);
    await load(after);
    setLoadingMore(false);
  }

  /** A post found some other way (a pasted link), so its thumbnail shows. */
  const remember = useCallback(
    (post: InstagramMedia) => setSeen((prev) => [...prev.filter((p) => p.id !== post.id), post]),
    [],
  );

  return { items, seen, after, state, error, loadingMore, loadMore, remember };
}

type RecentPosts = ReturnType<typeof useRecentPosts>;

const postKind = (m: InstagramMedia) => (m.kind === 'carousel_album' ? 'carousel' : m.kind);
const postDate = (m: InstagramMedia) =>
  m.timestamp
    ? new Date(m.timestamp).toLocaleDateString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
      })
    : '';

/** One post, whole (never cropped), in a portrait tile like Instagram's grid. */
export function PostThumb({
  post,
  className = '',
  missing = 'Post',
}: {
  post?: InstagramMedia;
  className?: string;
  /** Shown when the post isn't among those loaded. */
  missing?: string;
}) {
  return (
    <span
      className={`flex aspect-[4/5] items-center justify-center overflow-hidden bg-surface-2 ${className}`}
      title={post?.caption || undefined}
    >
      {post?.thumbnail ? (
        <img
          src={post.thumbnail}
          alt={post.caption || `${postKind(post)} from ${postDate(post)}`}
          className="size-full object-contain"
          loading="lazy"
        />
      ) : (
        <span className="p-1 text-center text-[11px] text-muted">
          {post ? postKind(post) : missing}
        </span>
      )}
    </span>
  );
}

/** "reel" or "post", for a sentence about it. */
const kindWord = (m?: InstagramMedia) =>
  m?.kind === 'reel' || m?.kind === 'video' ? 'reel' : 'post';

/** The posts a trigger watches, each with its picture, date and the start of its caption. */
function PostList({
  ids,
  posts,
  loading,
}: {
  ids: string[];
  posts: InstagramMedia[];
  loading: boolean;
}) {
  const byId = new Map(posts.map((p) => [p.id, p]));
  return (
    <ul className="grid gap-2">
      {ids.map((id) => {
        const post = byId.get(id);
        return (
          <li key={id} className="flex items-center gap-3">
            <PostThumb
              post={post}
              missing={loading ? '…' : 'Post'}
              className="w-16 shrink-0 border-2 border-line"
            />
            <span className="grid min-w-0 gap-0.5 text-[13px] leading-snug">
              {post ? (
                <>
                  <span className="font-bold">
                    {kindWord(post) === 'reel' ? 'Reel' : 'Post'} from {postDate(post)}
                  </span>
                  {post.caption && <span className="line-clamp-2 text-muted">{post.caption}</span>}
                  {post.permalink && (
                    <a href={post.permalink} target="_blank" rel="noreferrer" className="w-fit">
                      Open on Instagram
                    </a>
                  )}
                </>
              ) : (
                <span className="text-muted">
                  {loading ? 'Loading its picture…' : 'Instagram didn’t send its picture.'}
                </span>
              )}
            </span>
          </li>
        );
      })}
    </ul>
  );
}

/** The posts (or stories) a trigger watches, as small thumbnails. */
function PostStrip({
  ids,
  posts,
  every = 'Every post',
  missing,
}: {
  ids: string[];
  posts: InstagramMedia[];
  every?: string;
  missing?: string;
}) {
  if (ids.length === 0) return <span className="text-[13px] text-muted">{every}</span>;
  const byId = new Map(posts.map((p) => [p.id, p]));
  return (
    <span className="flex flex-wrap gap-1.5">
      {ids.map((id) => (
        <PostThumb
          key={id}
          post={byId.get(id)}
          missing={missing}
          className="w-12 border-2 border-line"
        />
      ))}
    </span>
  );
}

/** Pick which posts a comment trigger watches; none picked means any post, new ones included. */
function PostDialog({
  request,
  posts,
  accounts,
  account,
  onAccount,
  onClose,
}: {
  request?: PostRequest;
  posts: RecentPosts;
  /** The connected Instagram accounts; with more than one, a switch between them. */
  accounts: InstagramSettings['accounts'];
  account?: string;
  onAccount: (igUserId: string) => void;
  onClose: () => void;
}) {
  const [selected, setSelected] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [link, setLink] = useState('');
  const [linkNote, setLinkNote] = useState<{ ok: boolean; text: string }>();
  const [finding, setFinding] = useState(false);
  const stories = request?.kind === 'stories';
  useEffect(() => {
    if (request) {
      setSelected(request.selected);
      setLink('');
      setLinkNote(undefined);
    }
  }, [request]);

  /** A pasted post or reel link: found on whichever account it's on, and picked. */
  async function findLink(e: FormEvent) {
    e.preventDefault();
    if (!link.trim()) return;
    setFinding(true);
    setLinkNote(undefined);
    try {
      const found = await api<{
        post: InstagramMedia;
        account: { igUserId: string; username: string | null };
      }>(`/instagram/media/find?${new URLSearchParams({ link: link.trim() })}`);
      posts.remember(found.post);
      setSelected((s) => (s.includes(found.post.id) ? s : [...s, found.post.id]));
      if (accounts.length > 1) onAccount(found.account.igUserId);
      setLink('');
      setLinkNote({
        ok: true,
        text: `Picked the ${postKind(found.post)} from ${postDate(found.post)} on @${found.account.username ?? found.account.igUserId}.`,
      });
    } catch (err) {
      setLinkNote({
        ok: false,
        text:
          err instanceof ApiError && err.status !== 409 && !err.code.startsWith('http_')
            ? err.code
            : 'Couldn’t find that post.',
      });
    }
    setFinding(false);
  }
  const toggle = (id: string) =>
    setSelected((s) => (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));

  async function done() {
    setSaving(true);
    try {
      await request?.onDone(selected);
      onClose();
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open={Boolean(request)}
      onClose={onClose}
      title={stories ? 'Which stories?' : 'Which posts?'}
    >
      <div className="grid gap-4">
        <p className="text-[14px] text-muted">
          {stories
            ? 'Pick the stories this trigger watches. Instagram only shows stories from the last 24 hours, and a picked story stops getting replies once it ends. Pick none to answer replies to every story, including new ones.'
            : 'Pick the posts this trigger watches. Pick none to watch every post, including new ones.'}
        </p>
        {!stories && (
          <form onSubmit={findLink} className="grid gap-1">
            <label htmlFor="post-link" className="text-[13px] font-bold">
              Have the link? Paste it here
            </label>
            <div className="flex gap-2">
              <input
                id="post-link"
                className="input min-w-0 flex-1"
                value={link}
                onChange={(e) => setLink(e.target.value)}
                placeholder="https://www.instagram.com/reel/…"
                inputMode="url"
              />
              <button type="submit" className="btn btn-sm" disabled={finding}>
                {finding ? 'Finding…' : 'Find'}
              </button>
            </div>
            {linkNote && (
              <p className={`text-[13px] ${linkNote.ok ? 'text-muted' : 'font-bold text-danger'}`}>
                {linkNote.text}
              </p>
            )}
          </form>
        )}
        {accounts.length > 1 && (
          <fieldset className="flex flex-wrap gap-2">
            <legend className="sr-only">Account</legend>
            {accounts.map((a) => (
              <button
                key={a.igUserId}
                type="button"
                aria-pressed={a.igUserId === account}
                className={`btn btn-sm ${a.igUserId === account ? 'btn-primary' : ''}`}
                onClick={() => onAccount(a.igUserId)}
              >
                @{a.username ?? a.name ?? a.igUserId}
              </button>
            ))}
          </fieldset>
        )}
        {posts.state === 'loading' && (
          <p className="text-[14px]">{stories ? 'Loading your stories…' : 'Loading your posts…'}</p>
        )}
        {posts.error && (
          <FormError message={`Couldn’t load ${stories ? 'stories' : 'posts'}: ${posts.error}`} />
        )}
        {stories && posts.state === 'ready' && posts.items.length === 0 && (
          <p className="text-[14px]">No stories in the last 24 hours.</p>
        )}
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {posts.items.map((m) => {
            const on = selected.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                aria-pressed={on}
                onClick={() => toggle(m.id)}
                className={`relative grid gap-1 border-2 p-1.5 text-left ${on ? 'border-primary bg-surface-2 shadow-hard-sm' : 'border-line hover:border-edge'}`}
              >
                <PostThumb post={m} className="w-full" />
                <span className="truncate text-[12px] text-muted">
                  {postDate(m)}
                  {m.kind === 'image' ? '' : ` · ${postKind(m)}`}
                </span>
                {on && <span className="chip chip-lime absolute top-2 right-2 px-1.5 py-0">✓</span>}
              </button>
            );
          })}
        </div>
        {posts.after && (
          <button
            type="button"
            className="btn btn-sm w-fit"
            disabled={posts.loadingMore}
            onClick={() => void posts.loadMore()}
          >
            {posts.loadingMore ? 'Loading…' : 'Show older posts'}
          </button>
        )}
      </div>
      <div className="sticky bottom-0 -mx-5 -mb-5 mt-4 flex flex-wrap items-center justify-between gap-3 border-t-2 border-edge bg-surface px-5 py-3">
        <span className="text-[14px] font-bold">
          {selected.length === 0
            ? stories
              ? 'Every story'
              : 'Every post'
            : `${selected.length} picked`}
        </span>
        <div className="flex gap-2">
          {selected.length > 0 && (
            <button type="button" className="btn btn-sm" onClick={() => setSelected([])}>
              Clear
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={saving}
            onClick={() => void done()}
          >
            Done
          </button>
        </div>
      </div>
    </Dialog>
  );
}
