import admin from 'firebase-admin';
import crypto from 'node:crypto';
import {db} from '../config/firebase.js';
import {env} from '../config/env.js';
import {sendWebPushToUser} from './webPushNotifications.js';

const tokenKey = token => crypto.createHash('sha256').update(token).digest('hex');

const NO_WEB_PUSH = {sent: 0, failed: 0, skipped: 'not_requested'};

// Website Web Push is delivered by its own service (browser tokens under webPushTokens/{uid}, separate FCM request).
// It never throws, so it can run alongside the native Android delivery below without either affecting the other.
async function deliverWebPush(uid, event) {
  try {
    return await sendWebPushToUser({db, messaging: admin.messaging(), uid, event, siteUrl: env.webPushSiteUrl});
  } catch (error) {
    console.error('[WEB PUSH] Delivery failed:', error?.message || error);
    return {sent: 0, failed: 0, error: error?.message || 'Web push delivery failed'};
  }
}

// `web` (optional) is a website event from services/webPushNotifications.js. Without it, only native Android is notified.
export async function sendUserPush(uid, {title, body, type, tournamentId = '', registrationId = '', web = null}) {
  if (!uid || !admin.apps.length) return {sent: 0};
  const webDelivery = web ? deliverWebPush(uid, web) : Promise.resolve(NO_WEB_PUSH);
  try {
    const stored = await db.get(`pushTokens/${uid}`) || {};
    const tokens = Object.values(stored).map(x => typeof x === 'string' ? x : x?.token).filter(Boolean);
    let androidSent = 0, androidFailed = 0;
    // Existing native Android delivery path remains unchanged and uses pushTokens only.
    if (tokens.length) {
    const response = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: {title, body},
      data: {
        type: String(type || 'general'),
        tournamentId: String(tournamentId || ''),
        registrationId: String(registrationId || ''),
        route: tournamentId ? `/tournaments/${tournamentId}` : '/notifications'
      },
      android: {
        priority: 'high',
        notification: {
          channelId: 'champdani_updates_v4',
          icon: 'ic_stat_champdani',
          imageUrl: 'https://champdaniesport.web.app/champdani-icon-512.png',
          color: '#F4B942',
        }
      }
    });
    const updates = {};
    response.responses.forEach((result, index) => {
      if (result.success) return;
      const code = result.error?.code || '';
      if (code.includes('registration-token-not-registered') || code.includes('invalid-registration-token')) {
        updates[`pushTokens/${uid}/${tokenKey(tokens[index])}`] = null;
      }
    });
    if (Object.keys(updates).length) await db.update(updates);
    androidSent = response.successCount; androidFailed = response.failureCount;
    }

    const webResult = await webDelivery;
    return {sent: androidSent + webResult.sent, failed: androidFailed + (webResult.failed || 0), androidSent, webSent: webResult.sent, web: webResult};
  } catch (error) {
    console.error('[PUSH] Delivery failed:', error?.message || error);
    const webResult = await webDelivery;
    return {sent: webResult.sent, error: error?.message || 'Push delivery failed', web: webResult};
  }
}

export function getPushTokenKey(token) { return tokenKey(token); }
