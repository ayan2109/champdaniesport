/**
 * Website (browser) Web Push delivery for CHAMPDANI eSPORTS.
 *
 * Completely separate from the native Android push path:
 *   - browser tokens live ONLY under  webPushTokens/{uid}/{tokenHash}
 *   - native Android tokens live under pushTokens/{uid} and are never read or written here
 *
 * Everything here receives its dependencies (db, messaging) as arguments so it can be unit-tested without Firebase.
 */
import crypto from 'node:crypto';

export const WEB_PUSH_TITLE = 'CHAMPDANI eSPORTS';
export const DEFAULT_SITE_URL = 'https://champdaniesport.web.app';
export const MAX_TOKENS_PER_USER = 10;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const REGISTRATION_CONFIRMED_BODY = 'Your tournament registration has been confirmed! Your team is ready to compete.';
const PAYMENT_REJECTED_BODY = 'Your payment has been rejected. Please open your account to check the rejection reason.';

const sha256 = value => crypto.createHash('sha256').update(String(value)).digest('hex');
// Same derivation the existing token routes use, so previously stored tokens stay addressable.
export const tokenKey = token => sha256(token);

/* ------------------------------ events ------------------------------ */

function cleanReason(reason, max = 140) {
  const text = String(reason || '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Admin confirmed a tournament registration. */
export function registrationConfirmedEvent({registrationId, paymentId, tournamentId}) {
  return {
    title: WEB_PUSH_TITLE,
    body: REGISTRATION_CONFIRMED_BODY,
    type: 'registration-confirmed',
    route: tournamentId ? `/tournaments/${tournamentId}` : '/notifications',
    // One notification per registration+payment, however many times the approval code runs.
    eventKey: `registration-confirmed:${registrationId}:${paymentId}`,
    tournamentId: String(tournamentId || ''),
    registrationId: String(registrationId || '')
  };
}

/** Admin rejected a payment. The real reason is appended when one was provided. */
export function paymentRejectedEvent({paymentId, registrationId, tournamentId, reason, submittedAt}) {
  const clean = cleanReason(reason);
  return {
    title: WEB_PUSH_TITLE,
    body: clean ? `${PAYMENT_REJECTED_BODY} Reason: ${clean}` : PAYMENT_REJECTED_BODY,
    type: 'payment-rejected',
    route: '/notifications',
    // Keyed on the submission, so a double-click / retry of the same rejection never notifies twice.
    eventKey: `payment-rejected:${paymentId}:${Number(submittedAt) || 0}`,
    tournamentId: String(tournamentId || ''),
    registrationId: String(registrationId || '')
  };
}

/** An administrator deleted a team. The event is unique to this deletion operation. */
export function teamDeletedEvent({teamId, teamName, deletedAt}) {
  const name = cleanReason(teamName, 70) || 'Your team';
  return {
    title: WEB_PUSH_TITLE,
    body: `${name} has been deleted by the tournament administrator. Its team membership and linked registration have been removed.`,
    type: 'team-deleted',
    route: '/notifications',
    eventKey: `team-deleted:${teamId}:${Number(deletedAt) || 0}`,
    tournamentId: '',
    registrationId: ''
  };
}

/* ------------------------------ message ------------------------------ */

/** Only same-site absolute paths are allowed as click targets. */
export function normalizeRoute(route) {
  const value = typeof route === 'string' ? route.trim() : '';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\') || /[\u0000-\u001f]/.test(value)) return '/notifications';
  return value.slice(0, 300);
}

export function buildWebPushMessage({tokens, event, siteUrl = DEFAULT_SITE_URL, now = Date.now()}) {
  const base = String(siteUrl || DEFAULT_SITE_URL).replace(/\/+$/, '');
  const route = normalizeRoute(event.route);
  const eventId = `${String(event.type || 'general').replace(/[^a-z0-9-]/gi, '')}-${sha256(event.eventKey).slice(0, 24)}`;
  const title = String(event.title || WEB_PUSH_TITLE);
  const body = String(event.body || '');
  return {
    tokens,
    // Data values must all be strings. The CHAMPDANI service worker builds the visible notification from `data`.
    data: {
      title,
      body,
      type: String(event.type || 'general'),
      route,
      eventId,
      tournamentId: String(event.tournamentId || ''),
      registrationId: String(event.registrationId || ''),
      sentAt: String(now)
    },
    // Fallback for any older cached worker that renders FCM `notification` payloads itself.
    notification: {title, body},
    webpush: {
      headers: {Urgency: 'high', TTL: '86400'},
      notification: {
        title,
        body,
        icon: `${base}/push/champdani-push-icon-192.png`,
        badge: `${base}/push/champdani-push-badge-96.png`,
        image: `${base}/push/champdani-push-image.jpg`,
        tag: eventId
      },
      fcmOptions: {link: `${base}${route}`}
    }
  };
}

/* ------------------------------ error classes ------------------------------ */

/** The token is permanently unusable: safe to delete. Deliberately NOT every `invalid-argument` (that can be a bad payload). */
export function isDeadTokenError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (/registration-token-not-registered|invalid-registration-token/.test(code)) return true;
  return /invalid-argument/.test(code) && /registration token/i.test(message);
}

export function isTransientError(error) {
  return /internal-error|server-unavailable|unavailable|unknown-error|network-error|timeout/.test(String(error?.code || ''));
}

/* ------------------------------ token storage ------------------------------ */

export function isPlausibleToken(token) {
  return typeof token === 'string' && token.length >= 40 && token.length <= 4096 && /^\S+$/.test(token);
}

/** Save a browser token for `uid`. A token can belong to only one user at a time (shared devices). */
export async function registerWebPushToken({db, uid, token, userAgent = '', now = Date.now()}) {
  const key = tokenKey(token);
  const [owner, existing, all] = await Promise.all([
    db.get(`webPushTokenOwners/${key}`),
    db.get(`webPushTokens/${uid}/${key}`),
    db.get(`webPushTokens/${uid}`)
  ]);
  const updates = {};
  let reassignedFrom = null;
  if (owner && owner !== uid) {
    updates[`webPushTokens/${owner}/${key}`] = null;
    reassignedFrom = owner;
  }
  updates[`webPushTokens/${uid}/${key}`] = {
    token,
    platform: 'web',
    userAgent: String(userAgent || '').slice(0, 300),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  };
  updates[`webPushTokenOwners/${key}`] = uid;

  // Keep the newest MAX_TOKENS_PER_USER devices/browsers; drop the oldest.
  const others = Object.entries(all || {}).filter(([k]) => k !== key).map(([k, v]) => ({k, updatedAt: Number(v?.updatedAt) || 0}));
  const overflow = others.length + 1 - MAX_TOKENS_PER_USER;
  if (overflow > 0) {
    others.sort((a, b) => a.updatedAt - b.updatedAt).slice(0, overflow).forEach(({k}) => {
      updates[`webPushTokens/${uid}/${k}`] = null;
      updates[`webPushTokenOwners/${k}`] = null;
    });
  }
  await db.update(updates);

  // Opportunistic housekeeping for this user's old de-duplication records.
  const events = await db.get(`webPushEvents/${uid}`);
  if (events && typeof events === 'object') {
    const stale = {};
    for (const [k, v] of Object.entries(events)) if ((Number(v?.claimedAt) || 0) < now - EVENT_RETENTION_MS) stale[`webPushEvents/${uid}/${k}`] = null;
    if (Object.keys(stale).length) await db.update(stale);
  }
  return {key, created: !existing, reassignedFrom};
}

/** Remove a token, but only from the signed-in user's own branch. */
export async function unregisterWebPushToken({db, uid, token}) {
  const key = tokenKey(token);
  const owner = await db.get(`webPushTokenOwners/${key}`);
  const updates = {[`webPushTokens/${uid}/${key}`]: null};
  if (!owner || owner === uid) updates[`webPushTokenOwners/${key}`] = null;
  await db.update(updates);
  return {key};
}

/* ------------------------------ delivery ------------------------------ */

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Send one event to every browser token of one user.
 * - de-duplicated per (user, event) with a database transaction claim
 * - separate FCM request from any native Android delivery
 * - dead tokens are removed; transient failures are retried once
 */
export async function sendWebPushToUser({db, messaging, uid, event, siteUrl = DEFAULT_SITE_URL, now = Date.now, sleep = defaultSleep, logger = console}) {
  if (!uid || !event?.eventKey || !messaging) return {sent: 0, failed: 0, skipped: 'invalid_request'};

  const stored = (await db.get(`webPushTokens/${uid}`)) || {};
  const entries = Object.entries(stored)
    .map(([key, value]) => ({key, token: typeof value === 'string' ? value : value?.token}))
    .filter(entry => entry.token);
  if (!entries.length) return {sent: 0, failed: 0, skipped: 'no_tokens'};

  const claimPath = `webPushEvents/${uid}/${sha256(event.eventKey).slice(0, 40)}`;
  const claimedAt = now();
  const claim = await db.transaction(claimPath, current => (current ? undefined : {eventKey: event.eventKey, type: event.type || 'general', claimedAt, status: 'sending'}));
  if (!claim?.committed) return {sent: 0, failed: 0, skipped: 'duplicate'};

  let pending = entries;
  let sent = 0;
  let otherFailures = 0;
  const dead = [];
  for (let attempt = 0; attempt < 2 && pending.length; attempt++) {
    if (attempt) await sleep(1500);
    let response;
    try {
      response = await messaging.sendEachForMulticast(buildWebPushMessage({tokens: pending.map(entry => entry.token), event, siteUrl, now: claimedAt}));
    } catch (error) {
      logger.error('[WEB PUSH] FCM request failed:', error?.code || '', error?.message || error);
      continue; // whole request failed: try once more with the same tokens
    }
    const retry = [];
    response.responses.forEach((result, index) => {
      if (result.success) { sent += 1; return; }
      const error = result.error;
      if (isDeadTokenError(error)) dead.push(pending[index]);
      else if (isTransientError(error)) retry.push(pending[index]);
      else { otherFailures += 1; logger.warn('[WEB PUSH] Delivery failed:', error?.code || '', error?.message || ''); }
    });
    pending = retry;
  }
  const failed = otherFailures + pending.length + dead.length;

  if (dead.length) {
    const updates = {};
    for (const entry of dead) {
      updates[`webPushTokens/${uid}/${entry.key}`] = null;
      const owner = await db.get(`webPushTokenOwners/${entry.key}`);
      if (!owner || owner === uid) updates[`webPushTokenOwners/${entry.key}`] = null;
    }
    await db.update(updates).catch(error => logger.error('[WEB PUSH] Token cleanup failed:', error?.message || error));
  }

  if (!sent && (otherFailures || pending.length)) {
    // Nothing reached the user and it was not just stale tokens: free the claim so a later retry can send it.
    await db.remove(claimPath).catch(() => {});
  } else {
    await db.update({[`${claimPath}/status`]: sent ? 'sent' : 'failed', [`${claimPath}/sent`]: sent, [`${claimPath}/failed`]: failed}).catch(() => {});
  }
  return {sent, failed, tokens: entries.length, removed: dead.length};
}

/** "Send test notification" from Profile: same code path as real events, to the caller's own devices only. */
export function testEvent(uid, now = Date.now()) {
  return {
    title: WEB_PUSH_TITLE,
    body: 'Test notification: website notifications are working on this device.',
    type: 'test',
    route: '/profile',
    eventKey: `test:${uid}:${now}`,
    tournamentId: '',
    registrationId: ''
  };
}
