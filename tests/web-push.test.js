import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
import {createFakeDb} from './helpers/fakeDb.js';
import {
  WEB_PUSH_TITLE, MAX_TOKENS_PER_USER, tokenKey, registrationConfirmedEvent, paymentRejectedEvent, buildWebPushMessage,
  normalizeRoute, isDeadTokenError, registerWebPushToken, unregisterWebPushToken, sendWebPushToUser, isPlausibleToken, testEvent
} from '../services/webPushNotifications.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
// Code only: guards below must not trip on explanatory comments.
const code = file => read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const T = n => `web-token-${String(n).padStart(3, '0')}-${'x'.repeat(60)}`; // plausible >=40 char token
const quiet = {error() {}, warn() {}, info() {}};
const noSleep = async () => {};

// Records every FCM request. `plan(token, attempt)` returns null for success or an error object.
function fakeMessaging(plan = () => null) {
  const calls = [];
  const attempts = new Map();
  return {
    calls,
    async sendEachForMulticast(message) {
      calls.push(message);
      return {
        responses: message.tokens.map(token => {
          const attempt = (attempts.get(token) || 0) + 1; attempts.set(token, attempt);
          const error = plan(token, attempt);
          return error ? {success: false, error} : {success: true};
        })
      };
    }
  };
}
const notRegistered = {code: 'messaging/registration-token-not-registered', message: 'Requested entity was not found.'};

async function seedTokens(db, uid, tokens) {
  for (const token of tokens) await registerWebPushToken({db, uid, token, now: 1000});
}

/* ---------------------------------------------------------------- copy ---------------------------------------------------------------- */

test('registration confirmed: exact title/body, tournament route, one key per registration+payment', () => {
  const e = registrationConfirmedEvent({registrationId: 'reg1', paymentId: 'pay1', tournamentId: 'tour1'});
  assert.equal(e.title, 'CHAMPDANI eSPORTS');
  assert.equal(e.title, WEB_PUSH_TITLE);
  assert.equal(e.body, 'Your tournament registration has been confirmed! Your team is ready to compete.');
  assert.equal(e.route, '/tournaments/tour1');
  assert.equal(e.eventKey, 'registration-confirmed:reg1:pay1');
});

test('payment rejected: exact base text, real reason appended, sanitised and truncated', () => {
  const base = 'Your payment has been rejected. Please open your account to check the rejection reason.';
  const none = paymentRejectedEvent({paymentId: 'p', registrationId: 'r', tournamentId: 't', reason: '', submittedAt: 5});
  assert.equal(none.title, 'CHAMPDANI eSPORTS');
  assert.equal(none.body, base);
  assert.equal(none.route, '/notifications');
  const withReason = paymentRejectedEvent({paymentId: 'p', registrationId: 'r', tournamentId: 't', reason: 'Screenshot\n is   blurry', submittedAt: 5});
  assert.equal(withReason.body, `${base} Reason: Screenshot is blurry`);
  const long = paymentRejectedEvent({paymentId: 'p', registrationId: 'r', tournamentId: 't', reason: 'a'.repeat(400), submittedAt: 5});
  assert.ok(long.body.length < base.length + 160);
  assert.ok(long.body.endsWith('…'));
  // Same submission => same key (so a retry cannot notify twice). A re-submitted receipt gets a new key.
  assert.equal(none.eventKey, paymentRejectedEvent({paymentId: 'p', registrationId: 'r', reason: 'x', submittedAt: 5}).eventKey);
  assert.notEqual(none.eventKey, paymentRejectedEvent({paymentId: 'p', registrationId: 'r', reason: 'x', submittedAt: 6}).eventKey);
});

/* ---------------------------------------------------------------- message ---------------------------------------------------------------- */

test('FCM web message: string-only data, absolute public branded URLs, high urgency, safe click route', () => {
  const msg = buildWebPushMessage({tokens: ['a'], event: registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'}), siteUrl: 'https://champdaniesport.web.app/'});
  for (const [k, v] of Object.entries(msg.data)) assert.equal(typeof v, 'string', `data.${k} must be a string`);
  assert.equal(msg.data.route, '/tournaments/t');
  const n = msg.webpush.notification;
  assert.equal(n.icon, 'https://champdaniesport.web.app/push/champdani-push-icon-192.png');
  assert.equal(n.badge, 'https://champdaniesport.web.app/push/champdani-push-badge-96.png');
  assert.equal(n.image, 'https://champdaniesport.web.app/push/champdani-push-image.jpg');
  assert.equal(msg.webpush.headers.Urgency, 'high');
  assert.equal(msg.webpush.fcmOptions.link, 'https://champdaniesport.web.app/tournaments/t');
  assert.equal(msg.data.eventId, n.tag);
  assert.ok(!('android' in msg) && !('apns' in msg), 'web message must carry no native Android options');
});

test('click routes must be same-site absolute paths', () => {
  assert.equal(normalizeRoute('/tournaments/abc'), '/tournaments/abc');
  for (const bad of ['//evil.com', 'https://evil.com', 'javascript:alert(1)', '/\\evil', '', null, undefined, 42]) assert.equal(normalizeRoute(bad), '/notifications');
});

test('branding files referenced by the payload exist in /public and are the right shape', () => {
  for (const file of ['champdani-push-icon-192.png', 'champdani-push-badge-96.png', 'champdani-push-image.jpg']) {
    assert.ok(fs.existsSync(path.join(root, 'public/push', file)), `${file} missing`);
  }
  const png = fs.readFileSync(path.join(root, 'public/push/champdani-push-badge-96.png'));
  assert.equal(png.readUInt32BE(16), 96); assert.equal(png.readUInt32BE(20), 96);
  assert.equal(png[25], 6, 'badge must be RGBA (colour type 6) so Android can use its alpha channel as a monochrome mask');
});

/* ---------------------------------------------------------------- tokens ---------------------------------------------------------------- */

test('register saves under webPushTokens/{uid} only, with owner index, and never touches native pushTokens', async () => {
  const db = createFakeDb();
  await db.set('pushTokens/u1/nativehash', {token: 'native-android-token', platform: 'android'});
  const r = await registerWebPushToken({db, uid: 'u1', token: T(1), userAgent: 'UA', now: 5000});
  const key = tokenKey(T(1));
  assert.equal(r.created, true);
  assert.deepEqual(await db.get(`webPushTokens/u1/${key}`), {token: T(1), platform: 'web', userAgent: 'UA', createdAt: 5000, updatedAt: 5000});
  assert.equal(await db.get(`webPushTokenOwners/${key}`), 'u1');
  assert.deepEqual(await db.get('pushTokens/u1/nativehash'), {token: 'native-android-token', platform: 'android'});
  // Re-registering refreshes updatedAt but keeps createdAt.
  await registerWebPushToken({db, uid: 'u1', token: T(1), now: 9000});
  const again = await db.get(`webPushTokens/u1/${key}`);
  assert.equal(again.createdAt, 5000); assert.equal(again.updatedAt, 9000);
});

test('a token moves to the newest user (shared device) and is removed from the previous one', async () => {
  const db = createFakeDb();
  await registerWebPushToken({db, uid: 'alice', token: T(1)});
  const r = await registerWebPushToken({db, uid: 'bob', token: T(1)});
  assert.equal(r.reassignedFrom, 'alice');
  assert.equal(await db.get(`webPushTokens/alice/${tokenKey(T(1))}`), null);
  assert.equal(await db.get(`webPushTokenOwners/${tokenKey(T(1))}`), 'bob');
  const fcm = fakeMessaging();
  const event = registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'});
  assert.equal((await sendWebPushToUser({db, messaging: fcm, uid: 'alice', event, logger: quiet})).skipped, 'no_tokens');
  assert.equal((await sendWebPushToUser({db, messaging: fcm, uid: 'bob', event, logger: quiet})).sent, 1);
});

test('each user keeps at most MAX_TOKENS_PER_USER tokens (oldest dropped)', async () => {
  const db = createFakeDb();
  for (let i = 1; i <= MAX_TOKENS_PER_USER + 2; i++) await registerWebPushToken({db, uid: 'u', token: T(i), now: i * 1000});
  const stored = await db.get('webPushTokens/u');
  assert.equal(Object.keys(stored).length, MAX_TOKENS_PER_USER);
  assert.ok(!stored[tokenKey(T(1))] && !stored[tokenKey(T(2))], 'two oldest removed');
  assert.ok(stored[tokenKey(T(MAX_TOKENS_PER_USER + 2))], 'newest kept');
  assert.equal(await db.get(`webPushTokenOwners/${tokenKey(T(1))}`), null);
});

test('unregister only touches the caller’s own branch', async () => {
  const db = createFakeDb();
  await registerWebPushToken({db, uid: 'alice', token: T(1)});
  await unregisterWebPushToken({db, uid: 'mallory', token: T(1)});
  assert.ok(await db.get(`webPushTokens/alice/${tokenKey(T(1))}`), 'alice keeps her token');
  assert.equal(await db.get(`webPushTokenOwners/${tokenKey(T(1))}`), 'alice');
  await unregisterWebPushToken({db, uid: 'alice', token: T(1)});
  assert.equal(await db.get(`webPushTokens/alice/${tokenKey(T(1))}`), null);
  assert.equal(await db.get(`webPushTokenOwners/${tokenKey(T(1))}`), null);
});

test('token validation', () => {
  assert.equal(isPlausibleToken(T(1)), true);
  for (const bad of ['', 'short', 'has space ' + 'x'.repeat(60), 'x'.repeat(5000), null, {}, 123]) assert.equal(isPlausibleToken(bad), false);
});

/* ---------------------------------------------------------------- delivery ---------------------------------------------------------------- */

test('sends only to the target user’s browser tokens and never reads native pushTokens', async () => {
  const db = createFakeDb();
  const readPaths = [];
  const spyDb = {...db, async get(p) { readPaths.push(p); return db.get(p); }};
  await seedTokens(db, 'target', [T(1), T(2)]);
  await seedTokens(db, 'other', [T(3)]);
  await db.set('pushTokens/target/nat', {token: 'native-token-should-never-be-used-by-web'});
  const fcm = fakeMessaging();
  const event = registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'});
  const result = await sendWebPushToUser({db: spyDb, messaging: fcm, uid: 'target', event, logger: quiet});
  assert.equal(result.sent, 2);
  assert.equal(fcm.calls.length, 1);
  assert.deepEqual([...fcm.calls[0].tokens].sort(), [T(1), T(2)].sort());
  assert.ok(!readPaths.some(p => p.startsWith('pushTokens')), 'native token path must not be read');
});

test('duplicate event is delivered once per user; a different user still gets it', async () => {
  const db = createFakeDb();
  await seedTokens(db, 'u1', [T(1)]); await seedTokens(db, 'u2', [T(2)]);
  const fcm = fakeMessaging();
  const event = paymentRejectedEvent({paymentId: 'p', registrationId: 'r', tournamentId: 't', reason: 'Blurry', submittedAt: 7});
  const [a, b] = await Promise.all([ // concurrent double-click
    sendWebPushToUser({db, messaging: fcm, uid: 'u1', event, logger: quiet}),
    sendWebPushToUser({db, messaging: fcm, uid: 'u1', event, logger: quiet})
  ]);
  assert.equal([a, b].filter(x => x.skipped === 'duplicate').length, 1);
  assert.equal((await sendWebPushToUser({db, messaging: fcm, uid: 'u1', event, logger: quiet})).skipped, 'duplicate');
  assert.equal((await sendWebPushToUser({db, messaging: fcm, uid: 'u2', event, logger: quiet})).sent, 1);
  assert.equal(fcm.calls.length, 2);
});

test('no tokens => no FCM call and no dedupe record is written', async () => {
  const db = createFakeDb(); const fcm = fakeMessaging();
  const r = await sendWebPushToUser({db, messaging: fcm, uid: 'nobody', event: registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'}), logger: quiet});
  assert.equal(r.skipped, 'no_tokens'); assert.equal(fcm.calls.length, 0);
  assert.equal(await db.get('webPushEvents/nobody'), null);
});

test('invalid/expired tokens are removed; good tokens keep working', async () => {
  const db = createFakeDb();
  await seedTokens(db, 'u', [T(1), T(2), T(3)]);
  const fcm = fakeMessaging(token => token === T(2) ? notRegistered : token === T(3) ? {code: 'messaging/invalid-argument', message: 'The registration token is not a valid FCM registration token'} : null);
  const r = await sendWebPushToUser({db, messaging: fcm, uid: 'u', event: registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'}), logger: quiet});
  assert.equal(r.sent, 1); assert.equal(r.removed, 2);
  const left = await db.get('webPushTokens/u');
  assert.deepEqual(Object.keys(left), [tokenKey(T(1))]);
  assert.equal(await db.get(`webPushTokenOwners/${tokenKey(T(2))}`), null);
});

test('a malformed-payload error (invalid-argument without "registration token") never wipes tokens', async () => {
  assert.equal(isDeadTokenError({code: 'messaging/invalid-argument', message: 'Invalid JSON payload received.'}), false);
  assert.equal(isDeadTokenError({code: 'messaging/invalid-argument', message: 'The registration token is not a valid FCM registration token'}), true);
  assert.equal(isDeadTokenError({code: 'messaging/internal-error'}), false);
  const db = createFakeDb(); await seedTokens(db, 'u', [T(1), T(2)]);
  const fcm = fakeMessaging(() => ({code: 'messaging/invalid-argument', message: 'Invalid JSON payload received.'}));
  const r = await sendWebPushToUser({db, messaging: fcm, uid: 'u', event: registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'}), logger: quiet, sleep: noSleep});
  assert.equal(r.sent, 0); assert.equal(r.removed, 0);
  assert.equal(Object.keys(await db.get('webPushTokens/u')).length, 2, 'tokens preserved');
});

test('transient FCM errors are retried once and then succeed', async () => {
  const db = createFakeDb(); await seedTokens(db, 'u', [T(1)]);
  const fcm = fakeMessaging((token, attempt) => attempt === 1 ? {code: 'messaging/server-unavailable', message: 'busy'} : null);
  const r = await sendWebPushToUser({db, messaging: fcm, uid: 'u', event: registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'}), logger: quiet, sleep: noSleep});
  assert.equal(r.sent, 1); assert.equal(fcm.calls.length, 2);
});

test('if delivery fails entirely (not stale tokens), the claim is released so it can be re-sent', async () => {
  const db = createFakeDb(); await seedTokens(db, 'u', [T(1)]);
  const event = registrationConfirmedEvent({registrationId: 'r', paymentId: 'p', tournamentId: 't'});
  const down = fakeMessaging(() => ({code: 'messaging/server-unavailable', message: 'down'}));
  const first = await sendWebPushToUser({db, messaging: down, uid: 'u', event, logger: quiet, sleep: noSleep});
  assert.equal(first.sent, 0);
  const second = await sendWebPushToUser({db, messaging: fakeMessaging(), uid: 'u', event, logger: quiet, sleep: noSleep});
  assert.equal(second.sent, 1, 'a later retry must not be blocked by the failed attempt');
});

test('test notification event uses the same payload builder and is per-call unique', () => {
  const a = testEvent('u', 1), b = testEvent('u', 2);
  assert.equal(a.title, 'CHAMPDANI eSPORTS'); assert.notEqual(a.eventKey, b.eventKey);
});

/* ---------------------------------------------------------------- isolation guards (static) ---------------------------------------------------------------- */

test('native Android delivery code in sendUserPush is intact and independent of website push', () => {
  const src = read('server/services/pushNotifications.js');
  for (const needle of ["db.get(`pushTokens/${uid}`)", "channelId: 'champdani_updates_v3'", "icon: 'ic_stat_champdani'", "sound: 'champdani_chime'", "priority: 'high'", 'sendEachForMulticast({\n      tokens,', "updates[`pushTokens/${uid}/${tokenKey(tokens[index])}`] = null"]) {
    assert.ok(src.includes(needle), `native Android code changed: ${needle}`);
  }
  assert.ok(!code('server/services/pushNotifications.js').includes('webPushTokens'), 'website tokens are handled only in services/webPushNotifications.js');
  const web = read('server/services/webPushNotifications.js');
  assert.ok(!/pushTokens\/\$\{/.test(web.replace(/webPushTokens/g, '')), 'web service must never reference the native pushTokens path');
});

test('native Android client files and routes are untouched in behaviour', () => {
  const nativeClient = read('src/services/pushNotifications.js');
  for (const needle of ['PushNotifications.requestPermissions()', "id: 'champdani_updates_v3'", "post('/push/register'", 'PushNotifications.register()']) assert.ok(nativeClient.includes(needle), needle);
  assert.ok(!/webPush|firebase\/messaging/.test(nativeClient), 'native client must not reference website push');
  const platform = read('server/routes/platform.js');
  assert.ok(platform.includes("r.post('/push/register',requireAuth") && platform.includes("`pushTokens/${req.user.uid}/${getPushTokenKey(token)}`") && platform.includes("r.post('/push/unregister',requireAuth"));
  assert.ok(read('src/context/AuthContext.jsx').includes('enableAndroidPush(profile.uid)'));
});

test('web push is wired only to the admin confirm and admin reject events', () => {
  const platform = read('server/routes/platform.js');
  assert.equal((platform.match(/web:registrationConfirmedEvent\(/g) || []).length, 1);
  assert.equal((platform.match(/web:paymentRejectedEvent\(/g) || []).length, 1);
  // The player's own proof-submission push (Registration Successful!) is not an admin confirmation: no website push.
  const proofLine = platform.split('\n').find(l => l.includes("title:'Registration Successful!'") && l.includes('sendUserPush'));
  assert.ok(proofLine && !proofLine.includes('web:'));
  assert.ok(!platform.includes("'/push/web/register'"), 'website token routes live in routes/webPush.js');
  assert.ok(read('server/routes/webPush.js').includes("'/push/web/register'"));
  assert.ok(read('server/index.js').includes("app.use('/api', webPushRoutes)"));
});

test('service worker: standards-based push + click handling, no CDN SDK, no navigate() on uncontrolled clients', () => {
  const sw = code('public/firebase-messaging-sw.js');
  assert.ok(sw.includes("addEventListener('push'") && sw.includes("addEventListener('notificationclick'") && sw.includes("addEventListener('pushsubscriptionchange'"));
  assert.ok(!/importScripts\(/.test(sw), 'no CDN dependency inside the worker');
  assert.ok(!/\.navigate\(/.test(sw), 'WindowClient.navigate() rejects for uncontrolled clients');
  assert.ok(sw.includes('openWindow') && sw.includes('CHAMPDANI_NAVIGATE'));
  assert.ok(sw.includes('/push/champdani-push-badge-96.png') && sw.includes('/push/champdani-push-icon-192.png'));
});

test('frontend: prompt lives in the Shell (survives the login redirect) and is not on the Auth page', () => {
  assert.ok(read('src/components/AppShell.jsx').includes('<WebPushPrompt/>'));
  const auth = read('src/pages/AuthPage.jsx');
  assert.ok(!auth.includes('pushPrompt') && !auth.includes('enableWebPush'));
  const prompt = read('src/components/WebPushPrompt.jsx');
  for (const s of ['Enable Notifications', 'Not Now', 'Stay updated about tournament registration, payment status, and important announcements.']) assert.ok(prompt.includes(s), s);
  assert.ok(read('src/pages/ProfilePage.jsx').includes('<WebPushSettings/>'));
  assert.ok(read('src/context/AuthContext.jsx').includes('unregisterWebPushForLogout'));
});
