import admin from 'firebase-admin';
import {Router} from 'express';
import {db} from '../config/firebase.js';
import {env} from '../config/env.js';
import {requireAuth} from '../middleware/auth.js';
import {isPlausibleToken, registerWebPushToken, unregisterWebPushToken, sendWebPushToUser, testEvent} from '../services/webPushNotifications.js';

/**
 * Website (browser) Web Push endpoints. Browser tokens only: native Android tokens use /push/register and
 * pushTokens/{uid}, which are untouched and live in routes/platform.js.
 */
const r = Router();
const TEST_COOLDOWN_MS = 20 * 1000;

r.post('/push/web/register', requireAuth, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (!isPlausibleToken(token)) return res.status(400).json({message: 'Invalid website notification token.'});
    const result = await registerWebPushToken({db, uid: req.user.uid, token, userAgent: req.headers['user-agent'] || ''});
    res.json({ok: true, created: result.created});
  } catch (e) { next(e); }
});

r.post('/push/web/unregister', requireAuth, async (req, res, next) => {
  try {
    const token = String(req.body?.token || '').trim();
    if (token) await unregisterWebPushToken({db, uid: req.user.uid, token});
    res.json({ok: true});
  } catch (e) { next(e); }
});

// Lets a signed-in user verify delivery to their own browser(s). Real events use the same delivery code.
r.post('/push/web/test', requireAuth, async (req, res, next) => {
  try {
    if (!admin.apps.length) return res.status(503).json({message: 'Notifications are not configured on the server yet.'});
    const uid = req.user.uid;
    const metaPath = `webPushMeta/${uid}/lastTestAt`;
    const last = Number(await db.get(metaPath)) || 0;
    const now = Date.now();
    if (now - last < TEST_COOLDOWN_MS) return res.status(429).json({message: 'Please wait a few seconds before sending another test.', retryAfter: Math.ceil((TEST_COOLDOWN_MS - (now - last)) / 1000)});
    await db.set(metaPath, now);
    const result = await sendWebPushToUser({db, messaging: admin.messaging(), uid, event: testEvent(uid, now), siteUrl: env.webPushSiteUrl});
    if (result.skipped === 'no_tokens') return res.json({ok: false, sent: 0, message: 'This device is not registered yet. Turn notifications on first, then try again.'});
    res.json({ok: result.sent > 0, sent: result.sent, failed: result.failed, ...(result.sent ? {} : {message: 'The notification service could not deliver to your device. The saved device was refreshed or removed; reopen the site and turn notifications on again.'})});
  } catch (e) { next(e); }
});

export default r;
