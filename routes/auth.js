import {Router} from 'express';
import {authAdmin as realAuthAdmin, db as realDb} from '../config/firebase.js';
import * as realOtp from '../services/otp.js';
import {requireAuth,allow} from '../middleware/auth.js';
import {createPhoneAuthUser,ensurePhoneAuthNumber,rollbackPhoneAuthUser} from '../services/phoneAuth.js';

export const normalizeMobile = v => {
  const s = String(v || '').replace(/[\s()-]/g, '');
  if (/^[6-9]\d{9}$/.test(s)) return `+91${s}`;               // 9163517216
  const m = s.match(/^\+?91([6-9]\d{9})$/);                     // 919163517216 / +919163517216
  if (m) return `+91${m[1]}`;
  return /^\+[1-9]\d{9,14}$/.test(s) ? s : null;               // other E.164 numbers
};


const asObject = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {};
const rows = value => Array.isArray(value) ? value : Object.values(asObject(value));
const cleanGameUid = value => String(value || '').trim().replace(/[^\d]/g, '').slice(0, 30);

/**
 * Search all existing player identity sources without modifying historical records.
 * A game UID found in history is linked automatically during OTP registration.
 * Super Admin can later revoke a suspicious link without deleting shared tournament records.
 */
export async function findHistoricalPlayerIdentity(db, gameUid) {
  const uid = cleanGameUid(gameUid);
  if (!uid) return { found: false, linked: false, sources: [] };
  const [identity, usersRaw, publicRaw, teamsRaw, registrationsRaw, standingsRaw, matchesRaw, statsRaw] = await Promise.all([
    db.get(`playerIdentity/${uid}`), db.get('users'), db.get('publicPlayers'),
    db.get('teams'), db.get('tournamentRegistrations'), db.get('scoringStandings'),
    db.get('scoringMatches'), db.get('playerStats')
  ]);
  const users = asObject(usersRaw), publicPlayers = asObject(publicRaw);
  const linkedProfile = Object.entries(users).find(([, p]) => cleanGameUid(p?.ffUid || p?.gameUid) === uid);
  const linkedPublic = Object.entries(publicPlayers).find(([, p]) => cleanGameUid(p?.ffUid || p?.gameUid) === uid);
  const linkedAccountUid = String(identity?.accountUid || linkedProfile?.[0] || linkedPublic?.[0] || '');
  const sources = [];
  for (const [teamId, team] of Object.entries(asObject(teamsRaw))) {
    for (const [memberKey, member] of Object.entries(asObject(team?.members))) {
      const game = cleanGameUid(member?.gameUid || (String(memberKey).startsWith('ff_') ? String(memberKey).slice(3) : ''));
      if (game === uid) sources.push({ type: 'team', id: teamId, name: String(team?.name || ''), memberName: String(member?.name || '') });
    }
  }
  for (const [tournamentId, group] of Object.entries(asObject(registrationsRaw))) {
    for (const [registrationId, registration] of Object.entries(asObject(group))) {
      for (const player of rows(registration?.players)) {
        if (cleanGameUid(player?.gameUid || player?.uid) === uid) {
          sources.push({ type: 'registration', id: `${tournamentId}/${registrationId}`, name: String(registration?.teamName || ''), memberName: String(player?.name || '') });
        }
      }
    }
  }
  for (const [tournamentId, standing] of Object.entries(asObject(standingsRaw))) {
    for (const player of rows(standing?.players)) {
      if (cleanGameUid(player?.uid || player?.gameUid) === uid) {
        sources.push({ type: 'leaderboard', id: tournamentId, name: String(player?.teamName || ''), memberName: String(player?.name || '') });
      }
    }
  }
  for (const [matchId, match] of Object.entries(asObject(matchesRaw))) {
    for (const result of rows(match?.results)) {
      for (const player of rows(result?.players)) {
        if (cleanGameUid(player?.uid || player?.gameUid) === uid) {
          sources.push({ type: 'match', id: matchId, name: String(result?.teamName || ''), memberName: String(player?.ffName || player?.name || '') });
        }
      }
    }
  }
  const stats = asObject(statsRaw);
  if (Object.prototype.hasOwnProperty.call(stats, uid)) sources.push({ type: 'playerStats', id: uid, name: '', memberName: '' });
  const uniqueSources = [...new Map(sources.map(x => [`${x.type}:${x.id}`, x])).values()];
  return {
    found: uniqueSources.length > 0 || Boolean(identity),
    linked: Boolean(linkedAccountUid),
    linkedAccountUid: linkedAccountUid || null,
    sources: uniqueSources
  };
}

export function createAuthRouter({authAdmin = realAuthAdmin, db = realDb, otp = realOtp} = {}) {
  const r = Router();
  const fail = (res, msg, status = 400) => res.status(status).json({message: msg});
  const safeName = s => String(s || '').trim().slice(0, 80);
  const PURPOSES = ['player-register', 'player-login', 'admin-login'];
  const CLAIM = '__CLAIMED__';

  r.post('/otp/send', async (req, res, next) => { try {
    const mobile = normalizeMobile(req.body.mobile), purpose = req.body.purpose;
    if (!mobile) return fail(res, 'Enter a valid mobile number.');
    if (!PURPOSES.includes(purpose)) return fail(res, 'Invalid verification purpose.');
    const uid = await db.get(`mobileLookups/${mobile}`);
    if (purpose === 'player-register' && uid) return fail(res, 'This number is already registered. Please log in.', 409);
    if (purpose !== 'player-register' && !uid) return fail(res, 'No account found for this number.', 404);
    res.json({ok: true, ...await otp.sendOtp(mobile, purpose)});
  } catch (e) { next(e); } });

  r.post('/otp/verify', async (req, res, next) => { try {
    const mobile = normalizeMobile(req.body.mobile);
    if (!mobile) return fail(res, 'Invalid mobile number.');
    res.json({ticket: await otp.verifyOtp(mobile, req.body.purpose, req.body.otp)});
  } catch (e) { next(e); } });

  r.post('/register', async (req, res, next) => {
    let ticket = req.body.ticket, mobile = null, claimed = false, authHandle = null, createdUid = null, reservedGameUid = null;
    try {
      const name = safeName(req.body.name);
      if (name.length < 2) return fail(res, 'Full name must contain at least 2 characters.');
      if (!authAdmin) return fail(res, 'Authentication service is not configured.', 503);
      mobile = await otp.consumeTicket(ticket, 'player-register');
      try {
        // Atomically reserve the mobile before provisioning a Firebase identity.
        const claim = await db.transaction(`mobileLookups/${mobile}`, current => current || CLAIM);
        if (!claim.committed || claim.snapshot.val() !== CLAIM) {
          ticket = null;
          return fail(res, 'This mobile number is already registered. Please log in.', 409);
        }
        claimed = true;
        authHandle = await createPhoneAuthUser(mobile, name, {authAdmin, db});
        const uid = authHandle.uid;
        if (authHandle.created) createdUid = uid;
        const now = Date.now();
        const photoURL = String(req.body.photoURL || '').startsWith('https://') ? req.body.photoURL : null;
        const ffName = String(req.body.ffName || '').trim().slice(0, 40);
        const requestedGameUid = cleanGameUid(req.body.ffUid);
        let verifiedGameUid = requestedGameUid;
        let historicalIdentityMatched = false;
        if (requestedGameUid) {
          const [recognition, blockedLink] = await Promise.all([findHistoricalPlayerIdentity(db, requestedGameUid), db.get(`playerIdentityBlocks/${requestedGameUid}`)]);
          if (blockedLink) { const error = new Error('This Free Fire UID link was disabled by Super Admin. Please contact support.'); error.status = 403; throw error; }
          historicalIdentityMatched = recognition.found;
          if (recognition.linked && recognition.linkedAccountUid !== uid) {
            const error = new Error('This Free Fire UID is already linked to another account. Please contact Super Admin for account recovery.');
            error.status = 409;
            throw error;
          }
          // Link historical identity immediately after OTP verification. UID-only
          // ownership is not cryptographic proof; the Super Admin can revoke a
          // suspicious association from the Identity Links control room.
          const reservation = await db.transaction(`playerIdentity/${requestedGameUid}`, current =>
            !current || current.accountUid === uid
              ? { accountUid: uid, gameName: ffName, verificationStatus: 'auto_linked', linkedAt: now, source: recognition.found ? 'historical_auto_link' : 'new_registration', historicalSources: recognition.sources.slice(0, 100) }
              : current
          );
          const value = reservation.snapshot?.val();
          if (!reservation.committed || value?.accountUid !== uid) {
            const error = new Error('This Free Fire UID is already linked to another account. Please contact Super Admin for account recovery.');
            error.status = 409;
            throw error;
          }
          reservedGameUid = requestedGameUid;
        }
        const profile = {
          uid, name, mobile, role: 'player', status: 'active', photoURL,
          ffName, ffUid: verifiedGameUid,
          ...(historicalIdentityMatched ? { identityLinkStatus: 'auto_linked', identityLinkedAt: now } : {}),
          createdAt: now, updatedAt: now
        };
        await db.update({
          [`users/${uid}`]: profile,
          [`publicPlayers/${uid}`]: { uid, name, photoURL, ffName, ffUid: verifiedGameUid, createdAt: now },
          [`mobileLookups/${mobile}`]: uid
        });
        const customToken = await authAdmin.createCustomToken(uid);
        res.status(201).json({ success: true, customToken, user: { uid, phoneNumber: mobile }, profile: { ...profile, mobile: undefined }, identityLinked: historicalIdentityMatched });
      } catch (error) {
        if (claimed) await db.remove(`mobileLookups/${mobile}`).catch(() => {});
        if (reservedGameUid) {
          await db.transaction(`playerIdentity/${reservedGameUid}`, current => current?.accountUid === createdUid ? null : current).catch(() => {});
        }
        if (createdUid) {
          await db.remove(`users/${createdUid}`).catch(() => {});
          await db.remove(`publicPlayers/${createdUid}`).catch(() => {});
        }
        await rollbackPhoneAuthUser(authHandle, {authAdmin});
        if (ticket) await otp.restoreTicket?.(ticket, 'player-register');
        throw error;
      }
    } catch (error) { next(error); }
  });

  const loginHandler = (purpose, adminOnly) => async (req, res, next) => {
    const ticket = req.body.ticket; let consumed = false;
    try {
      if (!authAdmin) return fail(res, 'Authentication service is not configured.', 503);
      const mobile = await otp.consumeTicket(ticket, purpose); consumed = true;
      try {
        const uid = await db.get(`mobileLookups/${mobile}`);
        if (!uid || uid === CLAIM) return fail(res, adminOnly ? 'Super Admin access denied.' : 'Account not found.', adminOnly ? 403 : 404);
        let profile = await db.get(`users/${uid}`);
        if (!profile || profile.status !== 'active') return fail(res, adminOnly ? 'Super Admin access denied.' : 'Account is suspended or unavailable.', 403);
        if (adminOnly && profile.role !== 'super_admin') return fail(res, 'Super Admin access denied.', 403);
        // Seamlessly finish older pending claims on the next successful OTP login.
        if (!adminOnly && profile.pendingFfUid) {
          const gameUid = cleanGameUid(profile.pendingFfUid);
          const blocked = await db.get(`playerIdentityBlocks/${gameUid}`);
          if (blocked) return fail(res, 'This Free Fire UID link was disabled by Super Admin. Please contact support.', 403);
          const recognition = await findHistoricalPlayerIdentity(db, gameUid);
          if (recognition.linked && recognition.linkedAccountUid !== uid) return fail(res, 'This Free Fire UID is already linked to another account. Please contact Super Admin.', 409);
          const linkedAt = Date.now();
          const reservation = await db.transaction(`playerIdentity/${gameUid}`, current => !current || current.accountUid === uid ? { accountUid: uid, gameName: profile.ffName || '', verificationStatus: 'auto_linked', linkedAt, source: 'legacy_pending_auto_link', historicalSources: recognition.sources.slice(0,100) } : current);
          if (!reservation.committed || reservation.snapshot?.val()?.accountUid !== uid) return fail(res, 'This Free Fire UID is already linked to another account. Please contact Super Admin.', 409);
          const claimId = profile.identityClaimId;
          const updates = {
            [`users/${uid}/ffUid`]: gameUid, [`users/${uid}/pendingFfUid`]: null,
            [`users/${uid}/identityClaimId`]: null, [`users/${uid}/identityClaimStatus`]: 'auto_linked',
            [`users/${uid}/identityLinkStatus`]: 'auto_linked', [`users/${uid}/identityLinkedAt`]: linkedAt,
            [`publicPlayers/${uid}/ffUid`]: gameUid, [`publicPlayers/${uid}/ffName`]: profile.ffName || ''
          };
          if (claimId) updates[`playerIdentityClaims/${claimId}/status`] = 'auto_linked';
          await db.update(updates);
          profile = { ...profile, ffUid: gameUid, pendingFfUid: null, identityClaimId: null, identityClaimStatus: 'auto_linked', identityLinkStatus: 'auto_linked', identityLinkedAt: linkedAt };
        }
        await ensurePhoneAuthNumber(uid, mobile, {authAdmin});
        const customToken = await authAdmin.createCustomToken(uid);     // existing UID only - never createUser on login
        res.json({success: true, customToken, user: {uid, phoneNumber: mobile}});
      } catch (e) { if (consumed) await otp.restoreTicket(ticket, purpose); throw e; }
    } catch (e) { next(e); }
  };
  r.post('/login', loginHandler('player-login', false));
  r.post('/admin/login', loginHandler('admin-login', true));


  // Super Admin can review automatically linked historical identities and revoke suspicious links.
  r.get('/identity-links', requireAuth, allow('super_admin'), async (req, res, next) => {
    try {
      const [identityRaw, usersRaw] = await Promise.all([db.get('playerIdentity'), db.get('users')]);
      const users = asObject(usersRaw), links = asObject(identityRaw);
      res.json(Object.entries(links).map(([gameUid, link]) => ({
        gameUid, accountUid: link?.accountUid || '', gameName: link?.gameName || '',
        source: link?.source || '', linkedAt: link?.linkedAt || 0,
        verificationStatus: link?.verificationStatus || '',
        playerName: users[link?.accountUid]?.name || '',
        mobile: users[link?.accountUid]?.mobile || ''
      })).filter(x => x.accountUid).sort((a,b) => Number(b.linkedAt)-Number(a.linkedAt)));
    } catch (e) { next(e); }
  });
  r.delete('/identity-links/:gameUid', requireAuth, allow('super_admin'), async (req, res, next) => {
    try {
      const gameUid = cleanGameUid(req.params.gameUid);
      if (!gameUid) return fail(res, 'Invalid Free Fire UID.');
      const link = await db.get(`playerIdentity/${gameUid}`);
      if (!link?.accountUid) return fail(res, 'This identity link no longer exists.', 404);
      const accountUid = String(link.accountUid);
      const now = Date.now();
      const [user, pub] = await Promise.all([db.get(`users/${accountUid}`), db.get(`publicPlayers/${accountUid}`)]);
      const updates = {
        [`playerIdentity/${gameUid}`]: null,
        [`playerIdentityBlocks/${gameUid}`]: { gameUid, accountUid, blockedAt: now, blockedBy: req.user.uid, reason: 'super_admin_revoked' },
        [`users/${accountUid}/ffUid`]: user?.ffUid === gameUid ? '' : (user?.ffUid || ''),
        [`users/${accountUid}/identityLinkStatus`]: 'revoked',
        [`users/${accountUid}/identityLinkRevokedAt`]: now,
        [`publicPlayers/${accountUid}/ffUid`]: pub?.ffUid === gameUid ? '' : (pub?.ffUid || '')
      };
      await db.update(updates);
      const auditId = db.key?.() || `${gameUid}_identity_revoked_${now}`;
      await db.set(`auditLogs/${auditId}`, { id:auditId, adminUid:req.user.uid, adminName:req.user.name, actorRole:'super_admin', action:'player_identity_link_revoked', target:gameUid, details:{accountUid, previousSource:link.source || null}, at:now });
      res.json({ok:true, gameUid, accountUid, historicalRecordsPreserved:true});
    } catch (e) { next(e); }
  });

r.get('/me',requireAuth,async(req,res)=>res.json({profile:{...req.user,mobile:undefined}}));
r.patch('/profile',requireAuth,async(req,res,next)=>{try{
 const name=req.body.name===undefined?req.user.name:safeName(req.body.name);
 const ffName=req.body.ffName===undefined?req.user.ffName:String(req.body.ffName).trim().slice(0,40);
 const requestedUid=req.body.ffUid===undefined?req.user.ffUid:cleanGameUid(req.body.ffUid);
 const photoURL=req.body.photoURL===undefined?req.user.photoURL:String(req.body.photoURL||'');
 if(name.length<2||photoURL&&!/^https:\/\//i.test(photoURL))return fail(res,'Please provide valid profile details.');
 const updates={};
 if(requestedUid!==String(req.user.ffUid||'')){
   if(requestedUid){
     const [recognition, blockedLink]=await Promise.all([findHistoricalPlayerIdentity(db,requestedUid),db.get(`playerIdentityBlocks/${requestedUid}`)]);
     if(blockedLink)return fail(res,'This Free Fire UID link was disabled by Super Admin. Please contact support.',403);
     if(recognition.linked&&recognition.linkedAccountUid!==req.user.uid)return fail(res,'This Free Fire UID is already linked to another account.',409);
     const linkedAt=Date.now();
     const reservation=await db.transaction(`playerIdentity/${requestedUid}`,current=>!current||current.accountUid===req.user.uid?{accountUid:req.user.uid,gameName:ffName,verificationStatus:'auto_linked',linkedAt,source:recognition.found?'historical_auto_link':'profile_update',historicalSources:recognition.sources.slice(0,100)}:current);
     if(!reservation.committed||reservation.snapshot?.val()?.accountUid!==req.user.uid)return fail(res,'This Free Fire UID is already linked to another account.',409);
     updates[`users/${req.user.uid}/ffUid`]=requestedUid;
     updates[`publicPlayers/${req.user.uid}/ffUid`]=requestedUid;
     updates[`users/${req.user.uid}/identityLinkStatus`]=recognition.found?'auto_linked':'linked';
   }else{
     updates[`users/${req.user.uid}/ffUid`]='';
     updates[`publicPlayers/${req.user.uid}/ffUid`]='';
   }
 }
 for(const [k,v] of Object.entries({name,ffName,photoURL:photoURL||null,updatedAt:Date.now()})){
   updates[`users/${req.user.uid}/${k}`]=v;updates[`publicPlayers/${req.user.uid}/${k}`]=v;
 }
 await db.update(updates);
 await authAdmin.updateUser(req.user.uid,{displayName:name,...(photoURL?{photoURL}:{})});
 res.json({ok:true,identityClaimStatus:updates[`users/${req.user.uid}/identityClaimStatus`]||req.user.identityClaimStatus||null});
 }catch(e){next(e);}});
  return r;
}

export default createAuthRouter();
