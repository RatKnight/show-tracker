// Show Tracker server: serves the web app, stores the list, checks schedules
// around the clock and sends alerts. No dependencies beyond Node itself.
import { createServer } from 'node:http';
import { randomBytes, randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALERT_MODES, SERVICES, animeSeason } from './app/js/core.js';
import { openStore, makeUser } from './server/store.js';
import { createPusher, cleanSubscription } from './server/push.js';
import { languageOf, say } from './server/i18n.js';
import { createTracker, SHELF_FRESH } from './server/tracker.js';
import {
  hashPassword,
  checkPassword,
  cleanUsername,
  newToken,
  tokenHash,
  sessionCookie,
  endSession,
  clearCookie,
  sessionUser,
  safeEqual,
  pendingCookie,
  clearPendingCookie,
  pendingUser,
  newRecoveryCodes,
  recoveryHash,
  adminCookie,
  clearAdminCookie,
  adminUnlocked,
} from './server/auth.js';
import { newChallenge, creationOptions, requestOptions, verifyRegistration, verifyAssertion } from './server/webauthn.js';
import { sendAlerts, sendDiscordFile, validateChannels } from './server/notify.js';
import { buildBackup, readBackup } from './server/backup.js';
import { buildIcs } from './server/ics.js';
import { validTimeZone } from './server/timing.js';
import { createMailer, cleanEmail } from './server/mail.js';
import * as liveSources from './server/sources.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), 'app');
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

const securityHeaders = (req) => ({
  ...SECURITY_HEADERS,
  ...(req.viaHttps ? { 'Strict-Transport-Security': 'max-age=31536000' } : {}),
});

/** What this copy of the app is made of. The dates are written while the image is built (see Dockerfile). */
function buildInfo() {
  const read = (file) => {
    try {
      return readFileSync(file, 'utf8').trim().slice(0, 40) || null;
    } catch {
      return null; // not running from the image
    }
  };
  const commit = /^[0-9a-f]{7,40}$/.exec(process.env.SOURCE_COMMIT || '');
  return { node: process.version, openssl: process.versions.openssl, alpine: read('/etc/alpine-release'), builtAt: read('/etc/show-tracker-built'), patchedAt: read('/etc/show-tracker-patched'), commit: commit ? commit[0].slice(0, 7) : null };
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req, limit = 64 * 1024) {
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected JSON.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object') return body;
  } catch {
    /* fall through */
  }
  throw new HttpError(400, 'Invalid JSON.');
}

export function createApp({ dataDir, dataKey = '', sources = liveSources, send = sendAlerts, pushPost, pause = (ms) => new Promise((r) => setTimeout(r, ms)), sendFile = sendDiscordFile, mailer = createMailer(), publicUrl = '', trustProxy = false, now = Date.now } = {}) {
  const store = openStore(dataDir, { dataKey });
  const startedAt = now();
  const build = buildInfo();
  const { data } = store;
  // Push services want a contact for whoever sends: the site's own address.
  const pusher = createPusher({ store, subject: /^https:\/\//.test(publicUrl) ? publicUrl : 'mailto:admin@show-tracker.invalid', post: pushPost, now });
  const tracker = createTracker({ store, sources, send, push: pusher.send, sendFile, mailer, now });

  // Until the first account exists, creating it needs this code from the server
  // log, so a stranger who finds the site first cannot claim it.
  const setupCode = Object.keys(data.users).length ? null : String(randomInt(0, 1_000_000)).padStart(6, '0');

  // Failed password / code / link attempts, per client address and overall.
  const failures = new Map();
  const WINDOW = 15 * 60 * 1000;
  const recent = (key) => {
    const list = (failures.get(key) || []).filter((t) => t > now() - WINDOW);
    if (list.length) failures.set(key, list);
    else failures.delete(key);
    return list;
  };
  /**
   * What the reverse proxy says about a request: the visitor's address, the
   * public host name and whether it arrived over HTTPS. These headers can be
   * forged by anyone who reaches the app directly, so they are only believed
   * when the operator has said a proxy is in front (TRUST_PROXY=1).
   */
  function describe(req) {
    const h = req.headers;
    // The last X-Forwarded-For entry is the one the proxy itself added.
    const forwardedFor = trustProxy ? String(h['x-forwarded-for'] || '').split(',').pop().trim() : '';
    req.clientIp = forwardedFor || req.socket.remoteAddress || 'unknown';
    req.publicHost = String((trustProxy && h['x-forwarded-host']) || h.host || 'localhost');
    req.viaHttps = trustProxy && h['x-forwarded-proto'] === 'https';
  }
  const clientOf = (req) => req.clientIp;

  /**
   * Throws when this client has guessed too often. `also` names further
   * counters to respect, such as the account a password is being tried on.
   * There is deliberately no site-wide counter: it would let anyone lock
   * everybody out by failing on purpose.
   */
  const LIMITS = { ip: 8, account: 30, setup: 100 };
  const guardAttempts = (req, also = []) => {
    const over = [`ip:${clientOf(req)}`, ...also].some((key) => recent(key).length >= LIMITS[key.split(':')[0]]);
    if (over) throw new HttpError(429, 'Too many failed attempts. Try again in 15 minutes.');
  };
  const noteFailure = (req, also = []) => {
    for (const key of [`ip:${clientOf(req)}`, ...also]) {
      const list = [...recent(key), now()];
      failures.delete(key); // re-inserted below, so the map stays ordered by last failure
      failures.set(key, list);
    }
    // Bounded memory: forget the entries that have been quiet longest, never everything at once.
    while (failures.size > 5000) failures.delete(failures.keys().next().value);
  };
  const accountKey = (name) => [`account:${String(name ?? '').trim().toLowerCase().slice(0, 40)}`];

  // Mail sent per target (address or account), so nobody's inbox can be flooded.
  const mailLog = new Map();
  const mayMail = (key, max = 3) => {
    const list = (mailLog.get(key) || []).filter((t) => t > now() - 60 * 60 * 1000);
    if (list.length >= max) return false;
    mailLog.set(key, [...list, now()]);
    if (mailLog.size > 5000) mailLog.clear();
    return true;
  };
  const sendMail = (message) => mailer.send(message).catch((e) => console.error('Mail failed:', e.message));

  // Passkeys are bound to the site's address. Use the configured one when there
  // is one; otherwise (local use) fall back to the address of the request.
  let fixedSite = null;
  try {
    const parsed = new URL(publicUrl);
    fixedSite = { origin: parsed.origin, rpId: parsed.hostname };
  } catch {
    /* not configured */
  }
  const siteOf = (req) => {
    if (fixedSite) return fixedSite;
    const host = req.publicHost;
    const proto = req.viaHttps ? 'https' : 'http';
    return { origin: `${proto}://${host}`, rpId: host.replace(/:\d+$/, '') };
  };
  // Passkey challenges awaiting an answer: key -> { challenge, expiresAt }.
  const challenges = new Map();
  const setChallenge = (key) => {
    const challenge = newChallenge();
    challenges.set(key, { challenge, expiresAt: now() + 5 * 60 * 1000 });
    if (challenges.size > 2000) for (const [k, v] of challenges) if (v.expiresAt < now()) challenges.delete(k);
    return challenge;
  };
  /** A challenge can be answered once. */
  const takeChallenge = (key) => {
    const entry = challenges.get(key);
    challenges.delete(key);
    return entry && entry.expiresAt > now() ? entry.challenge : null;
  };
  const hasMfa = (user) => user.passkeys.length > 0;
  const clearMfa = (user) => {
    user.passkeys = [];
    user.recoveryCodes = [];
    user.sessionKey = randomBytes(16).toString('hex');
  };
  const passkeyPrompt = (req, user) => requestOptions({ rpId: siteOf(req).rpId, challenge: setChallenge(`login:${user.id}`), allow: user.passkeys });

  /**
   * An admin can reset or unlock anyone's account, so the account's owner is
   * told whenever that happens (when they have a confirmed address).
   */
  const tellOwner = (target, admin, what) => {
    if (!mailer.enabled || !target?.email || target.id === admin.id) return;
    sendMail({
      to: target.email,
      subject: say(languageOf(target), 'A change was made to your Show Tracker account'),
      text: [say(languageOf(target), 'Hi {name},', { name: target.username }), say(languageOf(target), what, { admin: admin.username }), say(languageOf(target), 'If you asked for this, there is nothing to do. If you did not, get in touch with them.')].join('\n\n'),
    });
  };

  const DAY_MS = 24 * 60 * 60 * 1000;
  const users = () => Object.values(data.users);
  const findUser = (name) => users().find((u) => u.username.toLowerCase() === String(name).toLowerCase()) || null;
  const liveEntry = (bag, token) => {
    const entry = typeof token === 'string' && token ? bag[tokenHash(token)] : null;
    return entry && entry.expiresAt > now() ? entry : null;
  };
  const requirePassword = (password) => {
    if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'Use a password of at least 8 characters.');
  };
  const requireUsername = (name, except) => {
    const clean = cleanUsername(name);
    if (!clean) throw new HttpError(400, 'Usernames are 3–24 letters, digits, “_” or “-”.');
    const taken = findUser(clean);
    if (taken && taken !== except) throw new HttpError(409, 'That username is taken.');
    return clean;
  };

  /** Everything the signed-in user's own browser may see. Never another user's data. */
  const publicState = (u) => ({
    me: {
      id: u.id,
      username: u.username,
      admin: u.admin,
      canInvite: u.admin || u.canInvite,
      email: u.email,
      pendingEmail: u.pendingEmail?.expiresAt > now() ? u.pendingEmail.address : null,
      passkeys: u.passkeys.map((k) => ({ id: k.id, name: k.name, createdAt: k.createdAt })),
      apiTokens: u.apiTokens.map((t) => ({ id: t.id, name: t.name, createdAt: t.createdAt, lastUsedAt: t.lastUsedAt || null })),
      recoveryCodesLeft: u.recoveryCodes.length,
      pushDevices: u.pushSubs.map((s) => ({ id: s.id, name: s.name, createdAt: s.createdAt })),
    },
    // What a browser needs to subscribe this device to notifications.
    pushKey: pusher.publicKey(),
    mail: mailer.enabled,
    movies: movies(),
    dubs: Boolean(sources.hasDubs?.()),
    shows: Object.fromEntries(tracker.showsOf(u).map((s) => [s.key, s])),
    alerts: u.alerts,
    settings: u.settings,
    lastRefresh: data.lastRefresh,
    lastError: u.lastError || data.lastError,
    feedToken: u.feedToken,
    shareToken: u.shareToken,
    watched: u.watched,
    progress: u.progress,
    muted: u.muted,
    alertModes: Object.fromEntries(Object.entries(u.alertModes).map(([key, { mode }]) => [key, mode])),
    // Which tracked shows are seasons of the same series: show key -> { id, title }.
    series: tracker.seriesOf(u),
  });

  /** Suggestions, minus anything now tracked or waved away. */
  const publicDiscover = (u) => {
    const hidden = new Set([...Object.keys(u.shows), ...u.dismissed]);
    const d = u.discover || { sequels: [], recs: [], updatedAt: 0 };
    return {
      sequels: d.sequels.filter((s) => !hidden.has(s.key)),
      recs: d.recs.filter((s) => !hidden.has(s.key)),
      // Shows the browser extension saw on a streaming site that are not tracked.
      seen: tracker.seenSuggestions(u),
      seenPending: tracker.seenPending(u),
      updatedAt: d.updatedAt,
    };
  };
  /** What an admin may know about the accounts: names and dates, never lists. */
  const inviteView = (hash, i) => ({ id: hash.slice(0, 16), note: i.note || '', createdAt: i.createdAt || null, expiresAt: i.expiresAt, uses: i.uses || 1, used: i.used || 0 });
  /** Make an invite link for `by`, good for `uses` accounts. Returns the link's token (kept only as a hash). */
  function createInvite(by, note, uses) {
    const token = newToken();
    data.invites[tokenHash(token)] = { note: typeof note === 'string' ? note.trim().slice(0, 60) : '', createdAt: now(), expiresAt: now() + 7 * DAY_MS, uses, used: 0, by: by.id };
    store.save();
    return token;
  }
  /** The unused invites one person made (what someone with invite permission sees: their own, nobody else's). */
  const invitesOf = (who) =>
    Object.entries(data.invites)
      .filter(([, i]) => i.by === who.id && i.expiresAt > now())
      .map(([hash, i]) => inviteView(hash, i))
      .sort((a, b) => a.expiresAt - b.expiresAt);
  /** Links handed out by someone who may no longer invite stop working. */
  const dropInvitesBy = (id) => {
    for (const [hash, i] of Object.entries(data.invites)) if (i.by === id) delete data.invites[hash];
  };
  const adminView = () => ({
    encrypted: store.encrypted,
    mail: mailer.enabled,
    movies: movies(),
    site: data.site,
    lastBackupEmail: data.lastBackupEmail || null,
    // What is running and when things last worked. Days and channels only, nothing about anyone's list.
    status: {
      ...build,
      startedAt,
      lastRefresh: data.lastRefresh || null,
      refreshError: data.lastError || null,
      snapshotDay: data.lastSnapshotDay || null,
      dubsAt: data.dubsAt || null,
      ...data.status,
    },
    users: users()
      .map((x) => ({ id: x.id, username: x.username, admin: x.admin, canInvite: x.canInvite, createdAt: x.createdAt, mfa: hasMfa(x) }))
      .sort((a, b) => a.createdAt - b.createdAt),
    // Unused invites. Only a hash of each link is kept, so the link itself cannot
    // be shown again; the id is a short prefix of that hash, enough to revoke it.
    invites: Object.entries(data.invites)
      .filter(([, i]) => i.expiresAt > now())
      .map(([hash, i]) => ({ ...inviteView(hash, i), by: data.users[i.by]?.username || null }))
      .sort((a, b) => a.expiresAt - b.expiresAt),
  });
  /**
   * A list from a source (a season's line-up, a country's premieres), stored in
   * the data file so a restart does not fetch it again. Fetched anew once it is
   * older than `maxAge`; if that fails, the stored copy is served instead.
   */
  async function storedList(name, maxAge, fetchIt) {
    const hit = data.lists[name];
    if (hit && now() - hit.at <= maxAge) return hit.value;
    try {
      data.lists[name] = { at: now(), value: await fetchIt() };
      // Lists nobody has asked for in a week (last season, a country no longer used) are dropped.
      for (const key of Object.keys(data.lists)) if (now() - data.lists[key].at > 7 * 24 * 60 * 60 * 1000) delete data.lists[key];
      store.save();
    } catch (e) {
      if (!hit) throw e;
    }
    return data.lists[name].value;
  }
  // ---- lists the Discover pages are built from, each with how long an answer is good for
  const HOUR = 60 * 60 * 1000;
  const seasonList = (offset, maxAge = 6 * HOUR) => {
    const { season, year } = animeSeason(new Date(now()), offset);
    return storedList(`season:${season}-${year}`, maxAge, () => sources.fetchSeason(season, year, now())).then((list) => ({ season, year, list }));
  };
  const premiereList = (region, maxAge = 12 * HOUR) => storedList(`premieres:${region}`, maxAge, () => sources.fetchPremieres(region, now()));
  const trendingList = (maxAge = 12 * HOUR) => storedList('trending', maxAge, () => sources.fetchTrending());
  const similarList = (m, maxAge = 6 * 24 * HOUR) => storedList(`similar:${m.kind}:${m.tmdbId}`, maxAge, () => sources.fetchSimilar(m.kind, m.tmdbId));
  /** The series and films someone tracks, as TMDB knows them. */
  const tmdbTitles = (u) =>
    tracker
      .showsOf(u)
      .map((s) => (s.source === 'tmdb' ? { kind: 'movie', tmdbId: s.id, title: s.title } : s.source === 'tvmaze' && data.availability[s.key]?.tmdbId ? { kind: 'tv', tmdbId: data.availability[s.key].tmdbId, title: s.title } : null))
      .filter(Boolean);

  /**
   * Background work, every few minutes: fetch ahead of time what the Discover
   * pages will ask for, so nobody waits on an outside source and a show can be
   * tracked without a request. The limits here are the sources' (how often they
   * may be asked), which is why everything is paced and done a slice at a time.
   */
  let warming = false;
  async function warm() {
    if (warming) return;
    warming = true;
    const failed = [];
    const stage = async (name, work) => {
      try {
        await work();
      } catch (e) {
        failed.push(name);
        console.error(`Fetching ahead (${name}) failed:`, e.message);
      }
    };
    try {
      const people = Object.values(data.users);
      if (!people.length) return;
      const ahead = new Map(); // show key -> { source, id } worth having ready

      // Lists are refreshed a while before they would go stale, so a visit never triggers the fetch.
      await stage('seasons', async () => {
        for (const offset of [0, 1]) for (const s of (await seasonList(offset, 4 * HOUR)).list) ahead.set(s.key, s);
      });
      await stage('premieres', async () => {
        for (const region of new Set(people.map((u) => u.settings.region || 'US'))) for (const s of await premiereList(region, 9 * HOUR)) ahead.set(s.key, s);
      });
      for (const u of people) for (const s of [...(u.discover?.sequels || []), ...(u.discover?.recs || [])]) ahead.set(s.key, s);

      if (movies()) {
        const series = new Map();
        await stage('popular', async () => {
          const trending = await trendingList(9 * HOUR);
          for (const s of trending.movies) ahead.set(s.key, s);
          for (const s of trending.tv) series.set(s.id, s);
        });
        await stage('suggestions', async () => {
          const titles = new Map(people.flatMap(tmdbTitles).map((m) => [`${m.kind}:${m.tmdbId}`, m]));
          for (const m of titles.values()) {
            const had = data.lists[`similar:${m.kind}:${m.tmdbId}`]?.at;
            const list = await similarList(m, 5 * 24 * HOUR);
            if (data.lists[`similar:${m.kind}:${m.tmdbId}`]?.at !== had) await pause(250);
            for (const s of list) s.source === 'tmdb' ? ahead.set(s.key, s) : series.set(s.id, s);
          }
        });
        // Find each listed series on TVmaze now, so Track is instant and ones without a schedule are not offered.
        await stage('series lookup', async () => {
          let done = 0;
          for (const id of series.keys()) {
            if (id in data.tvIds) continue;
            if (++done > 40) break;
            data.tvIds[id] = await sources.resolveTv(id);
            await pause(600);
          }
          if (done) store.save();
          for (const id of series.keys()) if (data.tvIds[id]) ahead.set(`tvmaze:${data.tvIds[id]}`, { source: 'tvmaze', id: data.tvIds[id] });
        });
      }

      // Schedules for those shows, a slice per run; refreshed before they are too old to use as they are.
      const due = [...ahead.entries()].filter(([key]) => !data.catalog[key] && !(now() - (data.shelf[key]?.at || 0) < SHELF_FRESH * 0.75)).map(([, s]) => s);
      const shelve = (show) => show && (data.shelf[show.key] = { show, at: now() });
      await stage('anime schedules', async () => {
        const ids = due.filter((s) => s.source === 'anilist').map((s) => s.id).slice(0, 200);
        if (ids.length) (await sources.fetchAnime(ids, now())).forEach(shelve);
      });
      await stage('series schedules', async () => {
        for (const s of due.filter((x) => x.source === 'tvmaze').slice(0, 30)) {
          shelve(await sources.fetchTv(s.id, now()));
          await pause(600);
        }
      });
      if (movies()) {
        await stage('film details', async () => {
          for (const s of due.filter((x) => x.source === 'tmdb').slice(0, 40)) {
            shelve(await sources.fetchMovie(s.id, now()));
            await pause(150);
          }
        });
      }
      // What is no longer on any page, or has since been tracked, is let go after three days.
      for (const key of Object.keys(data.shelf)) if (data.catalog[key] || now() - data.shelf[key].at > 72 * HOUR) delete data.shelf[key];
      data.status.fetchAhead = { at: now(), failed };
      store.save();
    } finally {
      warming = false;
    }
  }

  // Search answers are kept for an hour, in memory only: what people look for is not written down.
  const searches = new Map();
  async function search(kind, q) {
    if (kind === 'all') {
      // Every category at once, best matches of each taking turns. One source being down does not sink the rest.
      const kinds = ['anime', 'tv', ...(movies() ? ['movie'] : [])];
      const got = await Promise.allSettled(kinds.map((k) => search(k, q)));
      const lists = got.filter((g) => g.status === 'fulfilled').map((g) => g.value.slice(0, 8));
      if (!lists.length) throw got[0].reason;
      const out = [];
      for (let i = 0; i < 8; i++) for (const list of lists) if (list[i]) out.push(list[i]);
      return out;
    }
    const key = `${kind}:${q.toLowerCase()}`;
    const hit = searches.get(key);
    if (hit && now() - hit.at < 60 * 60 * 1000) return hit.found;
    const found = await (kind === 'movie' ? sources.searchMovies(q) : kind === 'tv' ? sources.searchTv(q) : sources.searchAnime(q));
    searches.delete(key);
    searches.set(key, { at: now(), found });
    if (searches.size > 300) searches.delete(searches.keys().next().value);
    return found;
  }
  /** Movie features need a TMDB key on the server. */
  const movies = () => Boolean(sources.hasMovies?.());

  async function api(req, res, url) {
    const reply = (status, body, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...securityHeaders(req), ...headers });
      res.end(JSON.stringify(body));
    };
    const route = `${req.method} ${url.pathname}`;
    const secure = req.viaHttps;
    const u = sessionUser(req.headers.cookie, data, now(), secure);
    const signIn = (user) => ({ 'Set-Cookie': sessionCookie(data.secret, user, secure, now()) });

    // ---------------------------------------------------------- browser extension
    // Signed in with a personal access token instead of the session cookie, so the
    // cross-site check below (which protects cookies) does not apply. A token can
    // only do what these routes offer: report watched episodes.
    if (url.pathname.startsWith('/api/ext/')) {
      guardAttempts(req);
      const bearer = /^Bearer (st_[\w-]{20,})$/.exec(req.headers.authorization || '')?.[1];
      const hash = bearer ? tokenHash(bearer) : '';
      const owner = bearer ? users().find((x) => x.apiTokens.some((t) => safeEqual(t.hash, hash))) : null;
      if (!owner) {
        noteFailure(req);
        throw new HttpError(401, 'That access token is not valid. Create a new one in your Show Tracker profile.');
      }
      const used = owner.apiTokens.find((t) => safeEqual(t.hash, hash));
      // Saved at most hourly: this is only for the "last used" hint in the profile.
      if (now() - (used.lastUsedAt || 0) > 60 * 60 * 1000) {
        used.lastUsedAt = now();
        store.save();
      }
      if (route === 'GET /api/ext/ping') return reply(200, { ok: true, username: owner.username });
      if (route === 'POST /api/ext/watched') {
        const { items, provider } = await readJson(req, 512 * 1024);
        const ok = (i) =>
          i && typeof i.series === 'string' && i.series.length <= 200 && Number.isInteger(i.episode) && i.episode >= 1 && i.episode <= 5000 && (i.season == null || (Number.isInteger(i.season) && i.season >= 1 && i.season <= 50));
        if (!Array.isArray(items) || items.length > 2000 || !items.every(ok)) throw new HttpError(400, 'Bad watch list.');
        const result = tracker.reportWatched(owner, items.map((i) => ({ series: i.series, season: i.season ?? null, episode: i.episode })), provider === 'hidive' ? 'hidive' : 'crunchyroll');
        // Some shows still need their seasons looked up: start now instead of at the next minute.
        if (result.pending) tracker.fillFranchises(6).catch((e) => console.error('Franchise lookup failed:', e.message));
        if (result.suggested) tracker.resolveSeen(owner, 4).catch((e) => console.error('Lookup failed:', e.message));
        return reply(200, result);
      }
      // Shows on a streaming site's watchlist: offered in Discover, never added silently.
      if (route === 'POST /api/ext/seen') {
        const { provider, series } = await readJson(req, 256 * 1024);
        if (!['crunchyroll', 'hidive'].includes(provider) || !Array.isArray(series) || series.length > 1000 || !series.every((t) => typeof t === 'string' && t.length <= 200)) throw new HttpError(400, 'Bad show list.');
        const suggested = tracker.noteSeen(owner, series, provider, 'watchlist');
        if (suggested) tracker.resolveSeen(owner, 4).catch((e) => console.error('Lookup failed:', e.message));
        return reply(200, { received: series.length, suggested, alreadyTracked: series.length - suggested });
      }
      throw new HttpError(404, 'Not found.');
    }

    // Writes must come from this site's own pages. Browsers state where a request
    // came from in Origin or Sec-Fetch-Site; one that states neither is refused
    // too, rather than given the benefit of the doubt.
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const { origin } = req.headers;
      const fetchSite = req.headers['sec-fetch-site'];
      const sameSite = origin ? new URL(origin).host === req.publicHost : fetchSite === 'same-origin' || fetchSite === 'none';
      if (!sameSite) throw new HttpError(403, 'Cross-site request refused.');
    }

    // ---------------------------------------------------------- signed out

    if (route === 'GET /api/session') {
      return reply(200, { setup: users().length > 0, authed: Boolean(u), mail: mailer.enabled, me: u ? { id: u.id, username: u.username, admin: u.admin } : null });
    }

    if (route === 'POST /api/setup') {
      if (users().length) throw new HttpError(409, 'This site has already been set up.');
      // The setup code is only six digits, so guesses are also capped across all addresses.
      guardAttempts(req, ['setup:code']);
      const { username, password, code } = await readJson(req);
      if (!safeEqual(String(code ?? '').trim(), setupCode)) {
        noteFailure(req, ['setup:code']);
        throw new HttpError(403, 'Wrong setup code. It is printed in the server log.');
      }
      requirePassword(password);
      const user = makeUser({ username: requireUsername(username), admin: true, auth: hashPassword(password), createdAt: now() });
      data.users[user.id] = user;
      store.save();
      return reply(200, { ok: true }, signIn(user));
    }

    if (route === 'POST /api/login') {
      guardAttempts(req);
      const { username, password } = await readJson(req);
      // Guesses on one account are capped whatever address they come from. The cap
      // applies to names that do not exist as well, so it reveals nothing.
      guardAttempts(req, accountKey(username));
      const user = findUser(username ?? '');
      if (!checkPassword(password, user?.auth)) {
        noteFailure(req, accountKey(username));
        throw new HttpError(401, 'Wrong username or password.');
      }
      if (!hasMfa(user)) return reply(200, { ok: true }, signIn(user));
      // Password accepted, but this account also needs its passkey (or a recovery code).
      return reply(200, { mfa: true, options: passkeyPrompt(req, user) }, { 'Set-Cookie': pendingCookie(data.secret, user, secure, now()) });
    }

    if (route === 'POST /api/login/passkey' || route === 'POST /api/login/recovery') {
      guardAttempts(req);
      const user = pendingUser(req.headers.cookie, data, now(), secure);
      if (!user) throw new HttpError(401, 'Sign in with your password first.');
      const body = await readJson(req);
      const done = () => {
        store.save();
        res.setHeader('Set-Cookie', [sessionCookie(data.secret, user, secure, now()), ...clearPendingCookie(secure)]);
        return reply(200, { ok: true, recoveryCodesLeft: user.recoveryCodes.length });
      };
      if (route.endsWith('/recovery')) {
        const hash = recoveryHash(body.code);
        const at = user.recoveryCodes.findIndex((h) => safeEqual(h, hash));
        if (at < 0) {
          noteFailure(req);
          throw new HttpError(401, 'That recovery code is not valid.');
        }
        user.recoveryCodes.splice(at, 1); // each code works once
        return done();
      }
      const credential = user.passkeys.find((k) => k.id === body.response?.id);
      try {
        if (!credential) throw new Error('That passkey is not registered for this account.');
        const { origin, rpId } = siteOf(req);
        credential.signCount = verifyAssertion({ response: body.response, challenge: takeChallenge(`login:${user.id}`), origin, rpId, credential }).signCount;
      } catch (e) {
        noteFailure(req);
        // A fresh challenge lets the browser try again without re-entering the password.
        res.writeHead(401, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...securityHeaders(req) });
        return res.end(JSON.stringify({ error: e.message, options: passkeyPrompt(req, user) }));
      }
      return done();
    }

    if (route === 'POST /api/logout') {
      // Not just forgotten by this browser: the session itself stops working.
      if (u) {
        endSession(u, req.headers.cookie, secure, now());
        store.save();
      }
      res.setHeader('Set-Cookie', [...clearCookie(secure), ...clearPendingCookie(secure), ...clearAdminCookie(secure)]);
      return reply(200, { ok: true });
    }

    // Invite and reset links: looking one up or using one counts against the
    // guess limit when it is wrong.
    if (route === 'GET /api/link') {
      guardAttempts(req);
      const token = url.searchParams.get('token');
      const kind = url.searchParams.get('kind');
      const entry = kind === 'invite' ? liveEntry(data.invites, token) : kind === 'reset' ? liveEntry(data.resets, token) : null;
      if (!entry) {
        noteFailure(req);
        throw new HttpError(404, 'This link is not valid any more. Ask for a new one.');
      }
      return reply(200, { kind, username: kind === 'reset' ? data.users[entry.userId]?.username : null });
    }

    if (route === 'POST /api/signup') {
      guardAttempts(req);
      const { token, username, password } = await readJson(req);
      if (!liveEntry(data.invites, token)) {
        noteFailure(req);
        throw new HttpError(404, 'This invite is not valid any more. Ask for a new one.');
      }
      requirePassword(password);
      const user = makeUser({ username: requireUsername(username), auth: hashPassword(password), createdAt: now() });
      data.users[user.id] = user;
      // An ordinary invite is spent by one account; a group invite counts down.
      const invite = data.invites[tokenHash(token)];
      invite.used = (invite.used || 0) + 1;
      if (invite.used >= (invite.uses || 1)) delete data.invites[tokenHash(token)];
      store.save();
      return reply(200, { ok: true }, signIn(user));
    }

    if (route === 'POST /api/reset') {
      guardAttempts(req);
      const { token, password } = await readJson(req);
      const entry = liveEntry(data.resets, token);
      const user = entry && data.users[entry.userId];
      if (!user) {
        noteFailure(req);
        throw new HttpError(404, 'This link is not valid any more. Ask for a new one.');
      }
      requirePassword(password);
      user.auth = hashPassword(password);
      user.sessionKey = randomBytes(16).toString('hex'); // signs every device out
      delete data.resets[tokenHash(token)];
      store.save();
      // A reset link proves control of the mailbox (or the admin's say-so), not of
      // the passkey: protected accounts still go through the second step.
      if (hasMfa(user)) return reply(200, { ok: true, mfa: true, options: passkeyPrompt(req, user) }, { 'Set-Cookie': pendingCookie(data.secret, user, secure, now()) });
      return reply(200, { ok: true }, signIn(user));
    }

    // "Forgot password": always the same answer, whether or not the account
    // exists or has an address on file. The mail goes out in the background so
    // the response time gives nothing away either.
    if (route === 'POST /api/forgot') {
      if (!mailer.enabled) throw new HttpError(404, 'Not found.');
      guardAttempts(req);
      noteFailure(req); // every request counts against this client's limit
      const { identifier } = await readJson(req);
      const wanted = String(identifier ?? '').trim().toLowerCase();
      const matches = wanted ? users().filter((x) => x.email && (x.username.toLowerCase() === wanted || x.email.toLowerCase() === wanted)) : [];
      for (const user of matches) {
        if (!mayMail(`reset:${user.id}`)) continue;
        const token = newToken();
        data.resets[tokenHash(token)] = { userId: user.id, expiresAt: now() + 30 * 60 * 1000 };
        sendMail({
          to: user.email,
          subject: say(languageOf(user), 'Reset your Show Tracker password'),
          text: [say(languageOf(user), 'Hi {name},', { name: user.username }), say(languageOf(user), 'Someone asked to reset the password for your Show Tracker account. To choose a new one, open this link within 30 minutes:'), mailer.link('reset', token), say(languageOf(user), 'If that was not you, ignore this message; your password stays as it is.')].join('\n\n'),
        });
      }
      if (matches.length) store.save();
      return reply(200, { ok: true });
    }

    // Confirming an e-mail address from the link that was sent to it.
    if (route === 'POST /api/email/confirm') {
      guardAttempts(req);
      const { token } = await readJson(req);
      const hash = tokenHash(token ?? '');
      const owner = users().find((x) => x.pendingEmail && x.pendingEmail.expiresAt > now() && safeEqual(x.pendingEmail.hash, hash));
      if (!owner) {
        noteFailure(req);
        throw new HttpError(404, 'This confirmation link is not valid any more. Request a new one in Settings.');
      }
      owner.email = owner.pendingEmail.address;
      owner.pendingEmail = null;
      store.save();
      return reply(200, { ok: true, email: owner.email });
    }

    // A list its owner chose to share: titles and schedule only.
    if (route === 'GET /api/shared') {
      guardAttempts(req);
      const token = url.searchParams.get('token') || '';
      const owner = users().find((x) => x.shareToken && safeEqual(x.shareToken, token));
      if (!owner) {
        noteFailure(req);
        throw new HttpError(404, 'This shared list is not available.');
      }
      return reply(200, { username: owner.username, list: tracker.showsOf(owner).map(({ addedAt, ...show }) => show) });
    }

    if (!u) throw new HttpError(401, 'Not signed in.');

    // ---------------------------------------------------------- admin only

    if (url.pathname.startsWith('/api/admin/')) {
      if (!u.admin) throw new HttpError(403, 'Only an admin can do that.');

      // The admin pages open only after the admin has confirmed it is them, once
      // per browser session: with a passkey (or a recovery code) when they have
      // one, otherwise with their password.
      if (route === 'GET /api/admin/unlock') {
        if (adminUnlocked(req.headers.cookie, data.secret, u, now(), secure)) return reply(200, { unlocked: true });
        return reply(200, hasMfa(u) ? { unlocked: false, method: 'passkey', options: requestOptions({ rpId: siteOf(req).rpId, challenge: setChallenge(`admin:${u.id}`), allow: u.passkeys }) } : { unlocked: false, method: 'password' });
      }
      if (route === 'POST /api/admin/unlock') {
        guardAttempts(req);
        const body = await readJson(req);
        const refuse = (message) => {
          noteFailure(req);
          throw new HttpError(403, message);
        };
        if (!hasMfa(u)) {
          if (!checkPassword(body.password, u.auth)) refuse('That password is not right.');
        } else if (typeof body.code === 'string') {
          const hash = recoveryHash(body.code);
          const at = u.recoveryCodes.findIndex((h) => safeEqual(h, hash));
          if (at < 0) refuse('That recovery code is not valid.');
          u.recoveryCodes.splice(at, 1); // each code works once
          store.save();
        } else {
          const credential = u.passkeys.find((k) => k.id === body.response?.id);
          try {
            if (!credential) throw new Error('That passkey is not registered for this account.');
            const { origin, rpId } = siteOf(req);
            credential.signCount = verifyAssertion({ response: body.response, challenge: takeChallenge(`admin:${u.id}`), origin, rpId, credential }).signCount;
            store.save();
          } catch (e) {
            refuse(e.message);
          }
        }
        return reply(200, { unlocked: true }, { 'Set-Cookie': adminCookie(data.secret, u, req.headers.cookie, secure, now()) });
      }
      if (!adminUnlocked(req.headers.cookie, data.secret, u, now(), secure)) {
        res.writeHead(403, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...securityHeaders(req) });
        return res.end(JSON.stringify({ error: 'Confirm it is you to open the admin pages.', locked: true }));
      }

      switch (route) {
        case 'GET /api/admin/users':
          return reply(200, adminView());

        case 'PUT /api/admin/site': {
          const body = await readJson(req);
          for (const key of ['backupEmail', 'healthAlerts']) if (typeof body[key] === 'boolean') data.site[key] = body[key];
          store.save();
          return reply(200, adminView());
        }

        case 'POST /api/admin/invites': {
          const body = req.headers['content-type'] ? await readJson(req) : {};
          if (Object.keys(data.invites).length >= 100) throw new HttpError(400, 'Too many unused invites. Remove some first.');
          // How many accounts the link may create: one unless a group invite is asked for.
          const uses = Number.isInteger(body.uses) ? Math.min(50, Math.max(1, body.uses)) : 1;
          return reply(200, { token: createInvite(u, body.note, uses), ...adminView() });
        }

        case 'DELETE /api/admin/invites': {
          const id = url.searchParams.get('id') || '';
          const hash = /^[0-9a-f]{16}$/.test(id) ? Object.keys(data.invites).find((h) => h.startsWith(id)) : null;
          if (!hash) throw new HttpError(400, 'Unknown invite.');
          delete data.invites[hash];
          store.save();
          return reply(200, adminView());
        }

        // What an account may do: be an admin, or just hand out invites.
        case 'POST /api/admin/role': {
          const body = await readJson(req);
          // Checked again now that the request has been read: two admins removing each other
          // at the same moment must not leave the site without one.
          if (!u.admin || data.users[u.id] !== u) throw new HttpError(403, 'Only an admin can do that.');
          const target = typeof body.id === 'string' && Object.hasOwn(data.users, body.id) ? data.users[body.id] : null;
          if (!target) throw new HttpError(400, 'Unknown user.');
          if (typeof body.admin === 'boolean' && body.admin !== target.admin) {
            // Nobody takes their own admin rights away: that way the site always keeps at least one admin.
            if (target.id === u.id) throw new HttpError(400, 'You cannot remove your own admin rights. Another admin can.');
            target.admin = body.admin;
            tellOwner(target, u, body.admin ? 'The site admin ({admin}) made you an admin of the site.' : 'The site admin ({admin}) removed your admin rights.');
          }
          if (typeof body.canInvite === 'boolean') target.canInvite = body.canInvite;
          if (!target.admin && !target.canInvite) dropInvitesBy(target.id);
          store.save();
          return reply(200, adminView());
        }

        case 'POST /api/admin/reset': {
          const { id } = await readJson(req);
          if (typeof id !== 'string' || !Object.hasOwn(data.users, id)) throw new HttpError(400, 'Unknown user.');
          const token = newToken();
          data.resets[tokenHash(token)] = { userId: id, expiresAt: now() + DAY_MS };
          store.save();
          tellOwner(data.users[id], u, 'The site admin ({admin}) created a password reset link for your account.');
          return reply(200, { token });
        }

        case 'POST /api/admin/mfa/clear': {
          const { id } = await readJson(req);
          if (typeof id !== 'string' || !Object.hasOwn(data.users, id)) throw new HttpError(400, 'Unknown user.');
          if (id === u.id) throw new HttpError(400, 'Remove your own passkeys under Security instead.');
          clearMfa(data.users[id]);
          store.save();
          tellOwner(data.users[id], u, 'The site admin ({admin}) removed the passkeys and recovery codes from your account.');
          return reply(200, adminView());
        }

        case 'DELETE /api/admin/users': {
          const id = url.searchParams.get('id') || '';
          if (!Object.hasOwn(data.users, id)) throw new HttpError(400, 'Unknown user.');
          if (id === u.id) throw new HttpError(400, 'You cannot delete your own account here.');
          tellOwner(data.users[id], u, 'The site admin ({admin}) deleted your account.');
          dropInvitesBy(id);
          tracker.removeUser(id);
          return reply(200, adminView());
        }
      }
      throw new HttpError(404, 'Not found.');
    }

    // ---------------------------------------------------------- signed in

    /** For changes that weaken an account: the current password, again. */
    const confirmPassword = (password) => {
      guardAttempts(req);
      if (!checkPassword(password, u.auth)) {
        noteFailure(req);
        throw new HttpError(403, 'That password is not right.');
      }
    };

    switch (route) {
      case 'GET /api/state':
        return reply(200, publicState(u));

      case 'GET /api/search': {
        const q = (url.searchParams.get('q') || '').trim().slice(0, 100);
        if (q.length < 2) return reply(200, []);
        const kind = url.searchParams.get('source');
        if (kind === 'movie' && !movies()) throw new HttpError(400, 'Movies are not set up on this site.');
        return reply(200, await search(['movie', 'tv', 'anime'].includes(kind) ? kind : 'all', q));
      }

      case 'POST /api/shows': {
        let { source, id } = await readJson(req);
        if (!['anilist', 'tvmaze', 'tmdb', 'tmdbtv'].includes(source) || !Number.isInteger(id) || id <= 0) throw new HttpError(400, 'Unknown show.');
        if (source.startsWith('tmdb') && !movies()) throw new HttpError(400, 'Movies are not set up on this site.');
        if (source === 'tmdbtv') {
          // A series from the "TV & films" lists: schedules come from TVmaze, so find it there first.
          if (!(id in data.tvIds)) {
            data.tvIds[id] = await sources.resolveTv(id);
            store.save();
          }
          if (!data.tvIds[id]) throw new HttpError(404, 'No episode schedule is available for this series yet.');
          [source, id] = ['tvmaze', data.tvIds[id]];
        }
        await tracker.addShow(u, source, id);
        return reply(200, publicState(u));
      }

      case 'DELETE /api/shows':
        tracker.removeShow(u, url.searchParams.get('key') || '');
        return reply(200, publicState(u));

      case 'PUT /api/settings': {
        const body = await readJson(req);
        const cur = u.settings;
        const hour = (v, fallback) => (v === null ? null : Number.isInteger(v) && v >= 0 && v <= 23 ? v : fallback);
        const next = {
          services: Array.isArray(body.services) ? body.services.filter((s) => Object.hasOwn(SERVICES, s)) : cur.services,
          region: typeof body.region === 'string' && /^[A-Z]{2}$/.test(body.region) ? body.region : cur.region,
          audio: ['sub', 'dub', 'both'].includes(body.audio) ? body.audio : cur.audio,
          ntfyUrl: typeof body.ntfyUrl === 'string' ? body.ntfyUrl.trim() : cur.ntfyUrl,
          discordWebhook: typeof body.discordWebhook === 'string' ? body.discordWebhook.trim() : cur.discordWebhook,
          alertMode: ['instant', 'digest'].includes(body.alertMode) ? body.alertMode : cur.alertMode,
          digestHour: hour(body.digestHour, cur.digestHour) ?? cur.digestHour,
          quietStart: 'quietStart' in body ? hour(body.quietStart, cur.quietStart) : cur.quietStart,
          quietEnd: 'quietEnd' in body ? hour(body.quietEnd, cur.quietEnd) : cur.quietEnd,
          remindMinutes: [0, 10, 30, 60].includes(body.remindMinutes) ? body.remindMinutes : cur.remindMinutes,
          timeZone: validTimeZone(body.timeZone) ? body.timeZone : cur.timeZone,
          backupToDiscord: typeof body.backupToDiscord === 'boolean' ? body.backupToDiscord : cur.backupToDiscord,
          autoTrackSeasons: typeof body.autoTrackSeasons === 'boolean' ? body.autoTrackSeasons : cur.autoTrackSeasons,
          cinemaAlerts: typeof body.cinemaAlerts === 'boolean' ? body.cinemaAlerts : cur.cinemaAlerts,
          tourDone: typeof body.tourDone === 'boolean' ? body.tourDone : Boolean(cur.tourDone),
          // What the browser is actually showing, reported by the app: the language to write to someone who left the choice to it.
          uiLanguage: typeof body.uiLanguage === 'string' && /^[a-z]{2}$/.test(body.uiLanguage) ? body.uiLanguage : cur.uiLanguage || '',
          language: typeof body.language === 'string' && /^([a-z]{2})?$/.test(body.language) ? body.language : cur.language || '',
          seenChanges: typeof body.seenChanges === 'string' && /^[\w.-]{1,20}$/.test(body.seenChanges) ? body.seenChanges : cur.seenChanges || '',
        };
        const problem = validateChannels(next);
        if (problem) throw new HttpError(400, problem);
        const moved = next.region !== cur.region;
        u.settings = next;
        u.lastError = null;
        store.save();
        // A new country needs its own availability lookups: start now rather than at the next minute.
        if (moved) tracker.fillAvailability(6).catch((e) => console.error('Availability lookup failed:', e.message));
        return reply(200, publicState(u));
      }

      case 'POST /api/watched': {
        const { ids, watched } = await readJson(req);
        if (!Array.isArray(ids) || ids.length > 500 || !ids.every((i) => typeof i === 'string' && i.length <= 80)) throw new HttpError(400, 'Bad episode list.');
        const set = new Set(u.watched);
        for (const id of ids) watched === false ? set.delete(id) : set.add(id);
        u.watched = [...set].slice(-5000);
        store.save();
        return reply(200, publicState(u));
      }

      // "Caught up": everything up to an episode number counts as watched.
      case 'POST /api/progress': {
        const { key, through } = await readJson(req);
        if (typeof key !== 'string' || !Object.hasOwn(u.shows, key) || !key.startsWith('anilist:')) throw new HttpError(400, 'Unknown show.');
        if (!Number.isInteger(through) || through < 0 || through > 10000) throw new HttpError(400, 'Bad episode number.');
        if (through) u.progress[key] = through;
        else delete u.progress[key];
        // Individual marks at or below that number are now redundant.
        u.watched = u.watched.filter((id) => !(id.startsWith(`${key}:`) && Number(id.slice(key.length + 1)) <= through));
        store.save();
        return reply(200, publicState(u));
      }

      case 'POST /api/shows/mute': {
        const { key, muted } = await readJson(req);
        if (typeof key !== 'string' || !Object.hasOwn(u.shows, key)) throw new HttpError(400, 'Unknown show.');
        u.muted = muted === false ? u.muted.filter((k) => k !== key) : [...new Set([...u.muted, key])];
        store.save();
        return reply(200, publicState(u));
      }

      // What to be notified about for one show: 'all', 'premiere', 'complete' or 'none'.
      case 'POST /api/shows/alerts': {
        const { key, mode } = await readJson(req);
        if (typeof key !== 'string' || !Object.hasOwn(u.shows, key)) throw new HttpError(400, 'Unknown show.');
        if (!ALERT_MODES.includes(mode)) throw new HttpError(400, 'Unknown choice.');
        u.muted = u.muted.filter((k) => k !== key);
        if (mode === 'none') u.muted.push(key);
        if (mode === 'all' || mode === 'none') delete u.alertModes[key];
        else if (u.alertModes[key]?.mode !== mode) u.alertModes[key] = { mode, since: now() };
        store.save();
        return reply(200, publicState(u));
      }

      case 'GET /api/export': {
        const day = new Date(now()).toISOString().slice(0, 10);
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Content-Disposition': `attachment; filename="show-tracker-backup-${day}.json"`,
          'Cache-Control': 'no-store',
          ...securityHeaders(req),
        });
        return res.end(JSON.stringify(buildBackup(u, data.catalog, now()), null, 1));
      }

      case 'POST /api/import': {
        let backup;
        try {
          backup = readBackup(await readJson(req, 1024 * 1024));
        } catch (e) {
          throw e instanceof HttpError ? e : new HttpError(400, e.message);
        }
        const added = await tracker.addMany(u, backup.shows);
        u.watched = [...new Set([...u.watched, ...backup.watched])].slice(-5000);
        for (const [k, n] of Object.entries(backup.progress)) if (Object.hasOwn(u.shows, k)) u.progress[k] = Math.max(u.progress[k] || 0, n);
        u.muted = [...new Set([...u.muted, ...backup.muted])].filter((k) => Object.hasOwn(u.shows, k));
        for (const [k, mode] of Object.entries(backup.alertModes)) if (Object.hasOwn(u.shows, k) && !u.alertModes[k]) u.alertModes[k] = { mode, since: now() };
        u.dismissed = [...new Set([...u.dismissed, ...backup.dismissed])].slice(-2000);
        if (Array.isArray(backup.settings.services)) u.settings.services = backup.settings.services.filter((x) => Object.hasOwn(SERVICES, x));
        store.save();
        return reply(200, { ...publicState(u), added, skipped: backup.shows.length - added });
      }

      case 'POST /api/import/anilist': {
        const { username } = await readJson(req);
        if (typeof username !== 'string' || !/^[\w-]{2,30}$/.test(username.trim())) throw new HttpError(400, 'Enter an AniList username.');
        const ids = (await sources.fetchUserList(username.trim())).slice(0, 300);
        const added = await tracker.addMany(u, ids.map((id) => ({ source: 'anilist', id })));
        return reply(200, { ...publicState(u), added, skipped: ids.length - added });
      }

      case 'POST /api/refresh':
        await tracker.refresh();
        return reply(200, publicState(u));

      case 'POST /api/alerts/read':
        for (const a of u.alerts) a.read = true;
        store.save();
        return reply(200, publicState(u));

      case 'DELETE /api/alerts':
        u.alerts = [];
        store.save();
        return reply(200, publicState(u));

      case 'GET /api/discover':
        if (!u.discover) await tracker.refreshDiscover(u, { silent: true });
        return reply(200, publicDiscover(u));

      case 'POST /api/discover/dismiss': {
        const { key } = await readJson(req);
        if (typeof key !== 'string' || !/^(anilist|tmdb|tmdbtv):\d+$/.test(key)) throw new HttpError(400, 'Unknown show.');
        if (!u.dismissed.includes(key)) u.dismissed = [...u.dismissed, key].slice(-2000);
        store.save();
        return reply(200, publicDiscover(u));
      }

      case 'GET /api/popular': {
        if (!movies()) throw new HttpError(400, 'Movies are not set up on this site.');
        const trending = await trendingList();
        const mine = tmdbTitles(u);
        const trackedTv = new Set(mine.filter((m) => m.kind === 'tv').map((m) => m.tmdbId));
        // (A series already looked up and found to have no episode schedule is not offered.)
        const hidden = (x) => u.dismissed.includes(x.key) || (x.source === 'tmdb' ? Boolean(u.shows[x.key]) : trackedTv.has(x.id) || data.tvIds[x.id] === null || Boolean(u.shows[`tvmaze:${data.tvIds[x.id]}`]));
        // "People who watched X also liked": each tracked title votes, as for anime. A few
        // new lookups per visit; the answers are stored for a week.
        const votes = new Map();
        let lookups = 0;
        for (const m of mine) {
          // Normally fetched ahead in the background; a title tracked moments ago is looked up here.
          if (!data.lists[`similar:${m.kind}:${m.tmdbId}`] && ++lookups > 6) continue;
          const list = await similarList(m).catch(() => []);
          list.forEach((x, i) => {
            const v = votes.get(x.key) || { show: x, score: 0, because: [] };
            v.score += Math.max(1, 10 - i);
            v.because.push(m.title);
            votes.set(x.key, v);
          });
        }
        const recs = [...votes.values()]
          .filter((v) => !hidden(v.show))
          .sort((a, b) => b.score - a.score || (b.show.score || 0) - (a.show.score || 0))
          .slice(0, 30)
          .map((v) => ({ ...v.show, because: v.because.slice(0, 3) }));
        return reply(200, { recs, tv: trending.tv.filter((x) => !hidden(x)), movies: trending.movies.filter((x) => !hidden(x)) });
      }

      case 'GET /api/premieres': {
        const region = u.settings.region || 'US';
        return reply(200, { region, list: await premiereList(region) });
      }

      case 'GET /api/cinema': {
        if (!movies()) throw new HttpError(400, 'Movies are not set up on this site.');
        if (!tracker.cinema().updatedAt) await tracker.refreshCinema();
        return reply(200, { list: tracker.cinema().list, updatedAt: tracker.cinema().updatedAt });
      }

      case 'GET /api/season': {
        return reply(200, await seasonList(url.searchParams.get('which') === 'next' ? 1 : 0));
      }

      case 'PUT /api/account': {
        const { username } = await readJson(req);
        u.username = requireUsername(username, u);
        store.save();
        return reply(200, publicState(u));
      }

      case 'POST /api/tokens': {
        const { name } = await readJson(req);
        if (u.apiTokens.length >= 10) throw new HttpError(400, 'Remove an access token before adding another (10 at most).');
        const token = `st_${newToken()}`;
        u.apiTokens.push({ id: randomBytes(6).toString('hex'), name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : 'Browser extension', hash: tokenHash(token), createdAt: now(), lastUsedAt: null });
        store.save();
        return reply(200, { ...publicState(u), token });
      }

      case 'DELETE /api/tokens': {
        const id = url.searchParams.get('id') || '';
        if (!u.apiTokens.some((t) => t.id === id)) throw new HttpError(400, 'Unknown access token.');
        u.apiTokens = u.apiTokens.filter((t) => t.id !== id);
        store.save();
        return reply(200, publicState(u));
      }

      case 'POST /api/passkeys/options': {
        const { rpId } = siteOf(req);
        return reply(200, creationOptions({ rpId, rpName: 'Show Tracker', user: u, challenge: setChallenge(`register:${u.id}`), exclude: u.passkeys.map((k) => k.id) }));
      }

      case 'POST /api/passkeys': {
        const { name, response } = await readJson(req);
        if (u.passkeys.length >= 10) throw new HttpError(400, 'Remove a passkey before adding another (10 at most).');
        let credential;
        try {
          const { origin, rpId } = siteOf(req);
          credential = verifyRegistration({ response, challenge: takeChallenge(`register:${u.id}`), origin, rpId });
        } catch (e) {
          throw new HttpError(400, e.message);
        }
        if (users().some((x) => x.passkeys.some((k) => k.id === credential.id))) throw new HttpError(409, 'That passkey is already registered.');
        const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 40) : 'Passkey';
        const first = !hasMfa(u);
        u.passkeys.push({ ...credential, name: label, createdAt: now() });
        // The first passkey switches protection on; recovery codes come with it.
        let recoveryCodes = null;
        if (first) {
          recoveryCodes = newRecoveryCodes();
          u.recoveryCodes = recoveryCodes.map(recoveryHash);
        }
        store.save();
        return reply(200, { ...publicState(u), recoveryCodes });
      }

      // Removing a passkey weakens the account, so a signed-in browser alone is not
      // enough: the password is asked for again.
      case 'POST /api/passkeys/remove': {
        const { id, password } = await readJson(req);
        confirmPassword(password);
        if (!u.passkeys.some((k) => k.id === id)) throw new HttpError(400, 'Unknown passkey.');
        u.passkeys = u.passkeys.filter((k) => k.id !== id);
        if (!hasMfa(u)) u.recoveryCodes = []; // protection is off again
        store.save();
        return reply(200, publicState(u));
      }

      case 'POST /api/recovery-codes': {
        if (!hasMfa(u)) throw new HttpError(400, 'Add a passkey first.');
        const recoveryCodes = newRecoveryCodes();
        u.recoveryCodes = recoveryCodes.map(recoveryHash);
        store.save();
        return reply(200, { ...publicState(u), recoveryCodes });
      }

      // The recovery address can reset the password, so changing it needs the password too.
      case 'PUT /api/account/email': {
        const { email, password } = await readJson(req);
        confirmPassword(password);
        if (email === '' || email === null) {
          u.email = '';
          u.pendingEmail = null;
          store.save();
          return reply(200, publicState(u));
        }
        if (!mailer.enabled) throw new HttpError(400, 'E-mail is not set up on this site.');
        const address = cleanEmail(email);
        if (!address) throw new HttpError(400, 'That does not look like an e-mail address.');
        if (!mayMail(`confirm:${u.id}`, 5) || !mayMail(`to:${address.toLowerCase()}`)) throw new HttpError(429, 'Too many confirmation e-mails. Try again in an hour.');
        const token = newToken();
        u.pendingEmail = { address, hash: tokenHash(token), expiresAt: now() + DAY_MS };
        store.save();
        await mailer.send({
          to: address,
          subject: say(languageOf(u), 'Confirm your e-mail for Show Tracker'),
          text: [say(languageOf(u), 'Hi {name},', { name: u.username }), say(languageOf(u), 'To use this address for password recovery on Show Tracker, open this link within 24 hours:'), mailer.link('confirm', token), say(languageOf(u), 'If you did not ask for this, ignore this message.')].join('\n\n'),
        }).catch((e) => {
          throw new HttpError(502, `Could not send the confirmation e-mail: ${e.message}`);
        });
        return reply(200, publicState(u));
      }

      case 'POST /api/password': {
        guardAttempts(req);
        const { current, next } = await readJson(req);
        if (!checkPassword(current, u.auth)) {
          noteFailure(req);
          throw new HttpError(403, 'The current password is wrong.');
        }
        requirePassword(next);
        u.auth = hashPassword(next);
        u.sessionKey = randomBytes(16).toString('hex'); // signs every other device out
        store.save();
        return reply(200, { ok: true }, signIn(u));
      }

      case 'POST /api/sessions/revoke':
        u.sessionKey = randomBytes(16).toString('hex');
        store.save();
        return reply(200, { ok: true }, signIn(u));

      case 'POST /api/feed/rotate':
        u.feedToken = randomBytes(18).toString('hex');
        store.save();
        return reply(200, publicState(u));

      case 'POST /api/share': {
        const { enabled } = await readJson(req);
        u.shareToken = enabled ? newToken() : null;
        store.save();
        return reply(200, publicState(u));
      }

      case 'POST /api/push': {
        const body = await readJson(req);
        const sub = cleanSubscription(body.subscription);
        if (!sub) throw new HttpError(400, 'This browser’s notification service is not supported.');
        // A device belongs to whoever switched it on last: one browser never gets two people's alerts.
        for (const other of Object.values(data.users)) other.pushSubs = other.pushSubs.filter((s) => s.id !== sub.id);
        if (u.pushSubs.length >= 10) throw new HttpError(400, 'Ten devices is the limit. Remove one first.');
        const name = typeof body.name === 'string' && body.name.trim() ? body.name.trim().slice(0, 40) : 'This device';
        u.pushSubs.push({ ...sub, name, createdAt: now() });
        store.save();
        return reply(200, publicState(u));
      }
      case 'DELETE /api/push': {
        const id = url.searchParams.get('id') || '';
        u.pushSubs = u.pushSubs.filter((s) => s.id !== id);
        store.save();
        return reply(200, publicState(u));
      }

      // Invite links made by someone who was given that permission (admins use the Admin tab).
      case 'GET /api/invites':
        if (!u.admin && !u.canInvite) throw new HttpError(403, 'You do not have permission to invite people.');
        return reply(200, { invites: invitesOf(u) });
      case 'POST /api/invites': {
        if (!u.admin && !u.canInvite) throw new HttpError(403, 'You do not have permission to invite people.');
        const body = await readJson(req);
        if (invitesOf(u).length >= 10 || Object.keys(data.invites).length >= 100) throw new HttpError(400, 'Too many unused invites. Remove some first.');
        // Small groups only: larger ones are for an admin to decide.
        const uses = Number.isInteger(body.uses) ? Math.min(5, Math.max(1, body.uses)) : 1;
        return reply(200, { token: createInvite(u, body.note, uses), invites: invitesOf(u) });
      }
      case 'DELETE /api/invites': {
        const id = url.searchParams.get('id') || '';
        const hash = /^[0-9a-f]{16}$/.test(id) ? Object.keys(data.invites).find((h) => h.startsWith(id) && data.invites[h].by === u.id) : null;
        if (!hash) throw new HttpError(400, 'Unknown invite.');
        delete data.invites[hash];
        store.save();
        return reply(200, { invites: invitesOf(u) });
      }

      case 'POST /api/test-alert': {
        if (!u.settings.ntfyUrl && !u.settings.discordWebhook && !u.pushSubs.length) throw new HttpError(400, 'Turn on notifications on a device, or add an ntfy topic or Discord webhook first.');
        const test = [{ title: 'Show Tracker', body: say(languageOf(u), 'Test alert — delivery is working.'), at: now() }];
        const errors = await tracker.deliver(u, test);
        if (errors.length) throw new HttpError(502, errors.join('; '));
        return reply(200, { ok: true });
      }
    }
    throw new HttpError(404, 'Not found.');
  }

  async function handleRequest(req, res) {
    let url;
    try {
      describe(req);
      // Parsed inside the try: a malformed request target must not take the server down.
      url = new URL(req.url, 'http://x');
      if (url.pathname === '/healthz') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('ok');
      }
      if (url.pathname === '/calendar.ics') {
        const token = url.searchParams.get('token') || '';
        const owner = Object.values(data.users).find((x) => safeEqual(x.feedToken, token));
        if (!owner) throw new HttpError(404, 'Not found.');
        res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(buildIcs(tracker.showsOf(owner), now()));
      }
      if (url.pathname.startsWith('/api/')) return await api(req, res, url);

      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
      let path = decodeURIComponent(url.pathname);
      if (path.endsWith('/')) path += 'index.html';
      const file = normalize(join(ROOT, path));
      if (!file.startsWith(ROOT + sep)) throw new HttpError(404, 'Not found.');
      const body = await readFile(file).catch(() => {
        throw new HttpError(404, 'Not found.');
      });
      res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...securityHeaders(req) });
      res.end(req.method === 'HEAD' ? undefined : body);
    } catch (e) {
      const known = e instanceof HttpError;
      const status = known ? e.status : e instanceof URIError || e instanceof TypeError ? 400 : 502;
      if (!known) console.error(`${req.method} ${url?.pathname ?? '(unparseable)'}:`, e.message);
      // Upstream failures (502) carry a message worth showing; anything else unexpected stays generic.
      const message = known || status === 502 ? e.message : 'Bad request.';
      if (!res.headersSent) res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
      res.end(JSON.stringify({ error: message || 'Something went wrong.' }));
    }
  }

  // Last line of defence: whatever goes wrong in a request, the process stays up.
  const handle = (req, res) =>
    handleRequest(req, res).catch((e) => {
      console.error('Unhandled request error:', e.message);
      res.destroy();
    });

  return { server: createServer(handle), tracker, store, setupCode, warm };
}

// Run directly: `node server.js`
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const dataKey = process.env.DATA_KEY || '';
  const mailer = createMailer({ apiKey: process.env.RESEND_API_KEY, from: process.env.MAIL_FROM, publicUrl: process.env.PUBLIC_URL });
  const { server, tracker, store, setupCode, warm } = createApp({ dataDir: process.env.DATA_DIR || join(process.cwd(), 'data'), dataKey, mailer, publicUrl: process.env.PUBLIC_URL, trustProxy: process.env.TRUST_PROXY === '1' });
  console.log(process.env.TRUST_PROXY === '1' ? 'Trusting the reverse proxy for visitor addresses and HTTPS.' : 'WARNING: TRUST_PROXY is not set. Behind a reverse proxy, set TRUST_PROXY=1 or sign-in cookies will not be marked Secure and attempt limits will not tell visitors apart.');
  console.log(process.env.TMDB_API_KEY ? 'Movies are on.' : 'Movies are off (needs TMDB_API_KEY).');
  console.log(process.env.ANIMESCHEDULE_TOKEN ? 'Dub dates are on.' : 'Dub dates are off (needs ANIMESCHEDULE_TOKEN).');
  console.log(mailer.enabled ? 'E-mail recovery is on.' : 'E-mail recovery is off (needs RESEND_API_KEY, MAIL_FROM and PUBLIC_URL).');
  console.log(store.encrypted ? 'Data is encrypted at rest.' : 'WARNING: DATA_KEY is not set, so data is stored unencrypted.');
  if (setupCode) console.log(`No account exists yet. Setup code for the first visit: ${setupCode}`);
  // Locked out as admin? Start once with RECOVER_ADMIN=yes to get a reset link.
  if (process.env.RECOVER_ADMIN === 'yes') {
    const admin = Object.values(store.data.users).find((u) => u.admin);
    if (admin) {
      const token = newToken();
      store.data.resets[tokenHash(token)] = { userId: admin.id, expiresAt: Date.now() + 60 * 60 * 1000 };
      // Recovery mode also removes the admin's passkeys, in case those are what was lost.
      admin.passkeys = [];
      admin.recoveryCodes = [];
      store.save();
      console.log(`Admin recovery — passkeys removed, password reset link valid 1 hour: open the site and add  /#reset=${token}  to its address. Then remove RECOVER_ADMIN.`);
    }
  }
  process.on('unhandledRejection', (e) => console.error('Unhandled rejection:', e));
  const tick = () => tracker.tick().catch((e) => console.error('Background check failed:', e.message));
  tick();
  setInterval(tick, 60 * 1000);
  // Fetch ahead for the Discover pages: shortly after start, then every ten minutes.
  const ahead = () => warm().catch((e) => console.error('Fetching ahead failed:', e.message));
  setTimeout(ahead, 45 * 1000);
  setInterval(ahead, 10 * 60 * 1000);
  // No host given: Node listens on IPv6 and IPv4 where IPv6 exists and on IPv4
  // alone otherwise, so health checks against `localhost` work either way.
  server.listen(port, () => console.log(`Show Tracker listening on port ${port}`));
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, () => {
      server.close(() => process.exit(0));
      server.closeAllConnections();
    });
  }
}
