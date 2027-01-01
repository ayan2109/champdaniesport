import admin from 'firebase-admin';import {Router} from 'express';import {db} from '../config/firebase.js';import {requireAuth,optionalAuth,allow} from '../middleware/auth.js';import {storageBucket} from '../config/firebase.js';import crypto from 'node:crypto';import {env} from '../config/env.js';import {confirmRegistrationRecord} from '../services/registrationConfirmation.js';import {createTeamDirectoryHandler} from '../services/teamDirectoryExport.js';
import {sendUserPush,getPushTokenKey} from '../services/pushNotifications.js';
import {registrationConfirmedEvent,paymentRejectedEvent,teamDeletedEvent} from '../services/webPushNotifications.js';
import {generateReferralCodes,reserveDualReferralCodes,releaseReferralReservations,finalizeReferralRedemption,revokeReferralCodesForRegistration} from '../services/referrals.js';
const hasCashCollectorAccess=async(uid,role)=>{if(role==='super_admin')return true;const permission=await db.get(`cashCollectors/${uid}`);return permission?permission.active===true:role==='payment_collector';};
const requireCashCollector=async(req,res,next)=>{try{if(req.user?.role==='super_admin'&&req.adminSession!==true)return res.status(403).json({message:'A separate admin login is required.'});if(await hasCashCollectorAccess(req.user.uid,req.user.role))return next();return res.status(403).json({message:'Active cash collector access is required.'});}catch(e){next(e);}};
const r=Router(),id=()=>db.key(),now=()=>Date.now(),obj=x=>x&&typeof x==='object'?x:{};
async function readAllByKey(path,pageSize=200){
 const output={};let lastKey=null;
 while(true){
  let query=db.ref(path).orderByKey();
  query=lastKey?query.startAt(lastKey).limitToFirst(pageSize+1):query.limitToFirst(pageSize);
  const snapshot=await query.get(),page=obj(snapshot.val()),keys=Object.keys(page).sort();
  const freshKeys=lastKey&&keys[0]===lastKey?keys.slice(1):keys;
  for(const key of freshKeys)output[key]=page[key];
  if(keys.length<pageSize||freshKeys.length===0)break;
  lastKey=keys[keys.length-1];
 }
 return output;
}
const cashCodeKey=()=>{if(!env.cashCodeEncryptionKey||String(env.cashCodeEncryptionKey).length<32)throw Object.assign(new Error('CASH_CODE_ENCRYPTION_KEY must be configured with at least 32 characters.'),{status:503});return crypto.createHash('sha256').update(String(env.cashCodeEncryptionKey)).digest();};
const encryptCashCode=code=>{const iv=crypto.randomBytes(12),cipher=crypto.createCipheriv('aes-256-gcm',cashCodeKey(),iv);const encrypted=Buffer.concat([cipher.update(code,'utf8'),cipher.final()]);return {iv:iv.toString('base64'),tag:cipher.getAuthTag().toString('base64'),data:encrypted.toString('base64')};};
const decryptCashCode=box=>{if(!box?.iv||!box?.tag||!box?.data) return null;try{const decipher=crypto.createDecipheriv('aes-256-gcm',cashCodeKey(),Buffer.from(box.iv,'base64'));decipher.setAuthTag(Buffer.from(box.tag,'base64'));return Buffer.concat([decipher.update(Buffer.from(box.data,'base64')),decipher.final()]).toString('utf8');}catch{return null;}};
const cashCodeHash=code=>crypto.createHash('sha256').update(String(code)).digest('hex');
const safeCodeMatch=(code,hash)=>{const a=Buffer.from(cashCodeHash(code),'hex'),b=Buffer.from(String(hash||''),'hex');return a.length===b.length&&crypto.timingSafeEqual(a,b);};
const generateCashCode=async(exceptId)=>{const all=await db.get('cashCollections')||{};for(let i=0;i<20;i++){const code=String(crypto.randomInt(0,1000000)).padStart(6,'0'),hash=cashCodeHash(code);if(!Object.values(all).some(c=>c?.id!==exceptId&&c?.secretCodeHash===hash&&!['verified','cancelled','expired','rejected'].includes(c.status)))return {code,hash,encrypted:encryptCashCode(code)};}throw Object.assign(new Error('Unable to generate a unique verification code. Please retry.'),{status:503});};

const pointInRing=(point,ring)=>{const [x,y]=point;let inside=false;for(let i=0,j=ring.length-1;i<ring.length;j=i++){const [xi,yi]=ring[i],[xj,yj]=ring[j];const hit=((yi>y)!==(yj>y))&&(x<(xj-xi)*(y-yi)/(yj-yi+Number.EPSILON)+xi);if(hit)inside=!inside;}return inside;};
const pointInGeometry=(lng,lat,g)=>{if(!g||!g.type||!g.coordinates)return false;const polys=g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[];return polys.some(poly=>poly.length&&pointInRing([lng,lat],poly[0])&&!poly.slice(1).some(h=>pointInRing([lng,lat],h)));};
const CHAMPDANI_CASH_BOUNDARY={type:'Polygon',coordinates:[[
 [88.3327043,22.7992286],[88.3381831,22.7997392],[88.3424457,22.7985859],
 [88.3431207,22.7981921],[88.3470891,22.7970479],[88.3489394,22.7951906],
 [88.352016,22.7994228],[88.3544586,22.8061691],[88.3558026,22.8125135],
 [88.355848,22.8129512],[88.3492381,22.8139345],[88.3434635,22.8153447],
 [88.3378678,22.8166042],[88.3326866,22.7992264],[88.3327043,22.7992286]
]]};
// Normalize historical cash-location shapes so every admin/collector screen receives
// the same finite latitude/longitude fields. Never build a Maps URL from missing data.
const cashCoordinates=c=>{
 const candidates=[
  [c?.latitude,c?.longitude],[c?.lat,c?.lng],
  [c?.coords?.latitude,c?.coords?.longitude],
  [c?.location?.latitude,c?.location?.longitude],
  [c?.coordinates?.latitude,c?.coordinates?.longitude],
  [c?.coordinates?.lat,c?.coordinates?.lng]
 ];
 for(const [rawLat,rawLng] of candidates){
  if(rawLat===undefined||rawLat===null||rawLng===undefined||rawLng===null||rawLat===''||rawLng==='')continue;
  const latitude=Number(rawLat),longitude=Number(rawLng);
  if(Number.isFinite(latitude)&&Number.isFinite(longitude)&&latitude>=-90&&latitude<=90&&longitude>=-180&&longitude<=180)return {latitude,longitude};
 }
 return {latitude:null,longitude:null};
};
const normalizeBoundaryInput=input=>{
 if(!input)return null;
 if(input.type==='FeatureCollection'){
  const feature=(input.features||[]).find(f=>f?.geometry&&['Polygon','MultiPolygon'].includes(f.geometry.type));
  return feature?.geometry||null;
 }
 if(input.type==='Feature')return input.geometry||null;
 return input;
};
const validBoundary=g=>{if(!g||!['Polygon','MultiPolygon'].includes(g.type)||!Array.isArray(g.coordinates)||JSON.stringify(g).length>=1500000)return false;const rings=g.type==='Polygon'?g.coordinates:g.coordinates.flat();return rings.length>0&&rings.every(ring=>Array.isArray(ring)&&ring.length>=4&&ring.every(c=>Array.isArray(c)&&c.length>=2&&Number.isFinite(Number(c[0]))&&Number.isFinite(Number(c[1]))&&Math.abs(Number(c[0]))<=180&&Math.abs(Number(c[1]))<=90)&&ring[0][0]===ring[ring.length-1][0]&&ring[0][1]===ring[ring.length-1][1]);};
const log=async(user,action,target,details={})=>{const key=id();await db.set(`auditLogs/${key}`,{id:key,adminUid:user.uid,adminName:user.name,actorRole:user.role||'player',action,target,details,at:now()});};
const expirePending=async(entry)=>{if(!entry||entry.status==='confirmed'||entry.status==='expired'||entry.status==='cancelled'||!entry.paymentExpiresAt||entry.paymentExpiresAt>now())return false;entry.status='expired';entry.expiredAt=now();await db.set(`tournamentRegistrations/${entry.tournamentId}/${entry.id}`,entry);await db.remove(`pendingTournamentByUser/${entry.captainUid}/${entry.tournamentId}`);await db.ref(`teamMembership/${entry.captainUid}`).transaction(v=>v===`__PENDING_TOURNAMENT_${entry.teamId}__`?null:v);for(const pl of entry.players||[])await db.ref(`gameUidClaims/${pl.gameUid||pl.uid}`).transaction(v=>v?.teamId===entry.teamId?null:v);if(entry.paymentId){const p=await db.get(`payments/${entry.paymentId}`);if(p&&p.status!=='verified'){p.status='expired';await db.set(`payments/${p.id}`,p);}const c=await db.get(`cashCollections/${entry.paymentId}`);if(c&&!['verified','cancelled','expired'].includes(c.status)){c.status='expired';/* automatic cash expiry notification disabled */delete c.latitude;delete c.longitude;delete c.locationSharedAt;await db.set(`cashCollections/${c.id}`,c);}}return true;};
r.get('/home',optionalAuth,async(req,res,next)=>{try{const [p,t,teams,posts,ann,allRegs,allStats]=await Promise.all([db.get('tournaments'),db.get('publicPlayers'),db.get('teams'),db.get('posts'),db.get('announcements'),db.get('tournamentRegistrations'),db.get('playerStats')]);const profileGameUid=String(req.user?.ffUid||req.user?.gameUid||'').trim();const stats=req.user?(obj(allStats)[req.user.uid]||obj(allStats)[profileGameUid]||{}):{};const rank=req.user?Object.values(obj(allStats)).sort((a,b)=>(b.points||0)-(a.points||0)).findIndex(x=>x.uid===req.user.uid||(profileGameUid&&String(x.uid)===profileGameUid))+1:0;const ts=Object.values(obj(p)).filter(x=>!['draft','archived'].includes(x.status)).sort((a,b)=>(a.startAt||0)-(b.startAt||0)).slice(0,5).map(x=>({...x,registeredTeams:Object.values(obj(allRegs?.[x.id])).filter(v=>v.status==='confirmed').length}));res.json({profile:req.user?{...req.user,stats,rank:rank>0?rank:null}:null,tournaments:ts,players:Object.values(obj(t)).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0)).slice(0,5),teams:Object.values(obj(teams)).slice(0,4),posts:Object.values(obj(posts)).sort((a,b)=>b.createdAt-a.createdAt).slice(0,5),announcements:Object.values(obj(ann)).sort((a,b)=>b.createdAt-a.createdAt).slice(0,3)});}catch(e){next(e);}});
r.get('/players',async(req,res,next)=>{try{const data=await db.get('publicPlayers')||{};const q=String(req.query.q||'').toLowerCase();res.json(Object.values(data).filter(p=>p.status!=='suspended'&&(!q||`${p.name} ${p.ffName||''}`.toLowerCase().includes(q))).slice(0,100));}catch(e){next(e);}});
r.get('/players/:uid',async(req,res,next)=>{try{
 const uid=String(req.params.uid||'');
 const p=await db.get(`publicPlayers/${uid}`);
 if(!p||p.status==='suspended')return res.status(404).json({message:'Player not found.'});
 const [legacyStats,allStandings,allTeams,userRecord]=await Promise.all([
  db.get(`playerStats/${uid}`),db.get('scoringStandings'),db.get('teams'),db.get(`users/${uid}`)
 ]);
 const legacyGameStats=userRecord?.ffUid?await db.get(`playerStats/${String(userRecord.ffUid).trim()}`):null;

 // Profiles use Firebase Auth UIDs, while scoringStandings.players use each
 // roster member's in-game UID. Resolve every Game UID linked to this account.
 const gameUids=new Set([uid]);
 for(const candidate of [p.ffUid,userRecord?.ffUid,userRecord?.gameUid]) {
  if(candidate!==undefined&&candidate!==null&&String(candidate).trim())gameUids.add(String(candidate).trim());
 }
 for(const [teamId,team] of Object.entries(obj(allTeams))){
  const members=obj(team?.members);
  for(const [memberKey,member] of Object.entries(members)){
   if(String(member?.uid||memberKey)===uid){
    const gameUid=String(member?.gameUid||'').trim();
    if(gameUid)gameUids.add(gameUid);
   }
  }
 }

 // Match leaderboard rows by resolved Game UID, not only Firebase Auth UID.
 // A player may have participated through more than one registered team.
 const seasonRows=[];
 for(const standing of Object.values(obj(allStandings))){
  const rows=Array.isArray(standing?.players)?standing.players:[];
  const matched=rows.filter(row=>gameUids.has(String(row?.uid||'')));
  if(matched.length)seasonRows.push(...matched);
 }
 let stats;
 if(seasonRows.length){
  stats=seasonRows.reduce((total,row)=>({
   matches:total.matches+Math.max(0,Number(row.matches)||0),
   wins:total.wins+Math.max(0,Number(row.booyahParticipation??row.wins)||0),
   kills:total.kills+Math.max(0,Number(row.totalKills??row.kills)||0)
  }),{matches:0,wins:0,kills:0});
 }else{
  const legacy=obj((legacyStats && (legacyStats.matches||legacyStats.wins||legacyStats.kills||legacyStats.points))?legacyStats:legacyGameStats);
  stats={
   matches:Math.max(0,Number(legacy.matches)||0),
   wins:Math.max(0,Number(legacy.wins)||0),
   kills:Math.max(0,Number(legacy.kills??legacy.totalKills)||0)
  };
 }
 res.json({profile:p,stats});
 }catch(e){next(e);}});

r.get('/players/:uid/history',requireAuth,async(req,res,next)=>{try{
 const uid=String(req.params.uid||'');
 if(uid!==req.user.uid&&req.user.role!=='super_admin')return res.status(403).json({message:'You can only view your own player history.'});
 const [profile,registrationsRaw,matchesRaw,tournamentsRaw]=await Promise.all([
  db.get(`users/${uid}`),db.get('tournamentRegistrations'),db.get('scoringMatches'),db.get('tournaments')
 ]);
 const gameUid=String(profile?.ffUid||'').trim();
 if(!gameUid)return res.json({gameUid:'',registrations:[],matches:[],previousTeams:[]});
 const registrations=[],matches=[],teamSet=new Map();
 for(const [tournamentId,group] of Object.entries(obj(registrationsRaw))){
  for(const [registrationId,reg] of Object.entries(obj(group))){
   const player=(Array.isArray(reg?.players)?reg.players:Object.values(obj(reg?.players))).find(p=>String(p?.gameUid||p?.uid||'').trim()===gameUid);
   if(!player)continue;
   const item={registrationId,tournamentId,tournamentTitle:String(obj(tournamentsRaw)[tournamentId]?.title||''),teamId:String(reg.teamId||reg.id||''),teamName:String(reg.teamName||''),status:String(reg.status||''),role:String(player.role||''),registeredAt:Number(reg.createdAt||0)};
   registrations.push(item);
   if(item.teamId)teamSet.set(item.teamId,{teamId:item.teamId,teamName:item.teamName,tournamentId});
  }
 }
 for(const [matchId,match] of Object.entries(obj(matchesRaw))){
  if(String(match?.status||'').toLowerCase()!=='published')continue;
  for(const result of Array.isArray(match.results)?match.results:[]){
   const player=(Array.isArray(result.players)?result.players:[]).find(p=>String(p?.uid||p?.gameUid||'').trim()===gameUid);
   if(!player)continue;
   matches.push({matchId,tournamentId:String(match.tournamentId||''),matchNumber:match.matchNumber||null,teamId:String(result.teamId||''),teamName:String(result.teamName||''),placement:Number(result.placement||0),kills:Math.max(0,Number(player.kills)||0),stage:String(match.stage||''),playedAt:Number(match.createdAt||match.updatedAt||0)});
   if(result.teamId)teamSet.set(String(result.teamId),{teamId:String(result.teamId),teamName:String(result.teamName||''),tournamentId:String(match.tournamentId||'')});
  }
 }
 res.json({gameUid,registrations:registrations.sort((a,b)=>b.registeredAt-a.registeredAt),matches:matches.sort((a,b)=>b.playedAt-a.playedAt),previousTeams:[...teamSet.values()]});
 }catch(e){next(e);}});
r.get('/teams',async(req,res,next)=>{try{res.json(Object.values(await db.get('teams')||{}).filter(t=>t.status==='active'));}catch(e){next(e);}});
r.post('/teams',requireAuth,async(req,res,next)=>{let locked=false;try{const name=String(req.body.name||'').trim();if(name.length<3||name.length>32)return res.status(400).json({message:'Team name must be 3–32 characters.'});const claim=await db.ref(`teamMembership/${req.user.uid}`).transaction(v=>v||'__CREATING_TEAM__');if(!claim.committed||claim.snapshot.val()!=='__CREATING_TEAM__')return res.status(409).json({message:'You are already in a team.'});locked=true;const teamId=id(),team={id:teamId,name,description:String(req.body.description||'').slice(0,300),logoURL:String(req.body.logoURL||''),leaderUid:req.user.uid,leaderName:req.user.name,members:{[req.user.uid]:{uid:req.user.uid,name:req.user.name,role:'leader',joinedAt:now()}},memberCount:1,maxMembers:5,status:'active',createdAt:now()};await db.set(`teams/${teamId}`,team);await db.set(`teamMembership/${req.user.uid}`,teamId);res.status(201).json(team);}catch(e){if(locked)await db.remove(`teamMembership/${req.user.uid}`).catch(()=>{});next(e);}});
r.post('/teams/:id/invite',requireAuth,async(req,res,next)=>{try{const team=await db.get(`teams/${req.params.id}`);if(!team||team.leaderUid!==req.user.uid)return res.status(403).json({message:'Only the team leader can invite players.'});if(team.status!=='active'||team.memberCount>=(team.maxMembers||5))return res.status(409).json({message:'Team is full or unavailable.'});const target=String(req.body.uid||'');const targetProfile=target?await db.get(`publicPlayers/${target}`):null;if(!target||target===req.user.uid||!targetProfile||targetProfile.status==='suspended'||await db.get(`teamMembership/${target}`))return res.status(400).json({message:'Player cannot be invited.'});const pending=Object.values(await db.get('teamInvites')||{}).some(x=>x.teamId===team.id&&x.toUid===target&&x.status==='pending');if(pending)return res.status(409).json({message:'An invitation is already pending.'});const inviteId=id();await db.set(`teamInvites/${inviteId}`,{id:inviteId,teamId:team.id,teamName:team.name,fromUid:req.user.uid,fromName:req.user.name,toUid:target,status:'pending',createdAt:now()});/* automatic invite notifications disabled */res.json({ok:true});}catch(e){next(e);}});
r.post('/invites/:id/respond',requireAuth,async(req,res,next)=>{try{const inv=await db.get(`teamInvites/${req.params.id}`);if(!inv||inv.toUid!==req.user.uid||inv.status!=='pending')return res.status(404).json({message:'Invitation not found.'});if(req.body.accept){const lock=await db.ref(`teamMembership/${req.user.uid}`).transaction(v=>v||`__JOINING__${inv.teamId}`);if(!lock.committed||lock.snapshot.val()!==`__JOINING__${inv.teamId}`)return res.status(409).json({message:'You are already in a team.'});let full=false,missing=false;const tx=await db.ref(`teams/${inv.teamId}`).transaction(team=>{if(!team||team.status!=='active'){missing=true;return;}if(team.memberCount>=(team.maxMembers||5)){full=true;return;}team.members=team.members||{};team.members[req.user.uid]={uid:req.user.uid,name:req.user.name,role:'member',joinedAt:now()};team.memberCount=(team.memberCount||0)+1;return team;});if(!tx.committed){await db.remove(`teamMembership/${req.user.uid}`);return res.status(409).json({message:missing?'Team is unavailable.':full?'Team is full.':'Could not join this team.'});}await db.set(`teamMembership/${req.user.uid}`,inv.teamId);}inv.status=req.body.accept?'accepted':'rejected';inv.respondedAt=now();await db.set(`teamInvites/${inv.id}`,inv);await db.remove(`notifications/${req.user.uid}/${inv.id}`);res.json({ok:true});}catch(e){next(e);}});
r.get('/tournaments',async(req,res,next)=>{try{const [all,regs,publicRegs]=await Promise.all([db.get('tournaments'),db.get('tournamentRegistrations'),db.get('publicRegistrations')]);const data=Object.values(all||{}).filter(t=>!['draft','archived'].includes(t.status)).sort((a,b)=>(a.startAt||0)-(b.startAt||0)).map(t=>({...t,registeredTeams:Object.values(regs?.[t.id]||{}).filter(x=>x.status==='confirmed').length+Object.values(publicRegs||{}).filter(x=>x.tournamentId===t.id&&x.status==='submitted').length}));res.json(data);}catch(e){next(e);}});
r.get('/tournaments/:id',async(req,res,next)=>{try{const t=await db.get(`tournaments/${req.params.id}`);if(!t||['draft','archived'].includes(t.status))return res.status(404).json({message:'Tournament not found.'});const [regs,publicRegs]=await Promise.all([db.get(`tournamentRegistrations/${t.id}`),db.get('publicRegistrations')]);const confirmed=Object.values(regs||{}).filter(x=>x.status==='confirmed');const submitted=Object.values(publicRegs||{}).filter(x=>x.tournamentId===t.id&&x.status==='submitted');const rows=[...confirmed,...submitted];res.json({...t,registeredTeams:rows.length,registrations:rows.map(x=>({teamId:x.teamId||x.id,teamName:x.teamName,status:x.status,players:(x.players||[]).map(p=>({name:p.name||p.ign,uid:p.uid,role:p.role}))}))});}catch(e){next(e);}});
r.post('/public/registrations',async(req,res,next)=>{
 let registrationId='',requestPath='',publicReferralReservation=[];
 try{
  const requestId=String(req.body?.requestId||'').trim();
  if(!/^[A-Za-z0-9_-]{12,100}$/.test(requestId))return res.status(400).json({message:'Invalid registration request. Refresh the page and try again.'});
  requestPath=`publicRegistrationRequests/${requestId}`;
  const previousId=await db.get(requestPath);
  if(previousId){const previous=await db.get(`publicRegistrations/${previousId}`);if(previous)return res.status(200).json({ok:true,registrationId:previous.id,tournamentId:previous.tournamentId,duplicate:true});}
  const teamName=String(req.body?.teamName||'').trim();
  if(teamName.length<3||teamName.length>32)return res.status(400).json({message:'Team name must be 3–32 characters.'});
  const incoming=Array.isArray(req.body?.players)?req.body.players:[];
  if(incoming.length!==4)return res.status(400).json({message:'Exactly four players are required.'});
  const players=[],seen=new Set();
  for(let i=0;i<incoming.length;i++){
   const name=String(incoming[i]?.ign||incoming[i]?.name||'').trim();
   const uid=String(incoming[i]?.uid||'').trim();
   if(name.length<2||name.length>40)return res.status(400).json({message:`Enter a valid IGN for Player ${i+1}.`});
   if(!/^\d{6,14}$/.test(uid))return res.status(400).json({message:`Player ${i+1} UID must contain 6–14 digits.`});
   if(seen.has(uid))return res.status(400).json({message:`Duplicate UID found: ${uid}`});
   seen.add(uid);players.push({name,ign:name,uid,gameUid:uid,role:i===0?'leader':'member'});
  }
  const referralEnabled=req.body?.referralEnabled===true;
  const referralCodes=referralEnabled?(Array.isArray(req.body?.referralCodes)?req.body.referralCodes.map(code=>String(code||'').trim()):[]):[];
  if(referralEnabled&&(referralCodes.length!==2||referralCodes.some(code=>!code||code.length>60)))return res.status(400).json({message:'Enter both valid referral codes (maximum 60 characters each).'});
  if(!referralEnabled&&Array.isArray(req.body?.referralCodes)&&req.body.referralCodes.some(code=>String(code||'').trim()))return res.status(400).json({message:'Switch on the referral option before submitting referral codes.'});
  const allTournaments=await db.get('tournaments')||{};
  const tournament=Object.values(allTournaments).filter(t=>t?.status==='registration_open'&&(!Number(t.registrationDeadline)||Number(t.registrationDeadline)>now())).sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0))[0];
  if(!tournament)return res.status(409).json({message:'Team registration is currently unavailable. Please contact CHAMPDANI eSPORTS.'});
  const [existingRegs,existingPublicRegs]=await Promise.all([db.get(`tournamentRegistrations/${tournament.id}`),db.get('publicRegistrations')]);
  const registeredCount=Object.values(existingRegs||{}).filter(item=>item?.status==='confirmed').length+Object.values(existingPublicRegs||{}).filter(item=>item?.tournamentId===tournament.id&&item?.status==='submitted').length;
  if(Number(tournament.maxTeams)>0&&registeredCount>=Number(tournament.maxTeams))return res.status(409).json({message:'This tournament has reached its team registration limit.'});
  if(referralEnabled){
   const normalized=referralCodes.map(code=>code.trim().toUpperCase());
   if(new Set(normalized).size!==2)return res.status(400).json({message:'Please enter two different referral codes.'});
   const records=await Promise.all(normalized.map(code=>db.get(`publicFormReferralCodes/${code}`)));
   if(records.some(record=>!record))return res.status(400).json({message:'Invalid referral code. Please check the code and try again.'});
   if(records.some(record=>record.status!=='available'))return res.status(409).json({message:'This referral code has already been used or expired.'});
   if(records[0].ownerRegistrationId===records[1].ownerRegistrationId)return res.status(400).json({message:'Please enter referral codes from two different teams.'});
   if(records.some(record=>String(record.ownerTeamName||'').trim().toUpperCase()===teamName.toUpperCase()))return res.status(400).json({message:'You cannot use your own referral code.'});
   for(const code of normalized){const tx=await db.ref(`publicFormReferralCodes/${code}`).transaction(current=>current?.status==='available'?{...current,status:'reserved',reservationId:requestId,reservedAt:now()}:current);if(!tx.committed||tx.snapshot.val()?.reservationId!==requestId){for(const reserved of publicReferralReservation)await db.ref(`publicFormReferralCodes/${reserved}`).transaction(current=>current?.reservationId===requestId?{...current,status:'available',reservationId:null,reservedAt:null}:current);return res.status(409).json({message:'This referral code has already been used or expired.'});}publicReferralReservation.push(code);}
  }
  registrationId=id();
  const requestLock=await db.ref(requestPath).transaction(value=>value||registrationId);
  if(!requestLock.committed||requestLock.snapshot.val()!==registrationId){
   const existing=await db.get(`publicRegistrations/${requestLock.snapshot.val()}`);
   if(existing)return res.status(200).json({ok:true,registrationId:existing.id,tournamentId:existing.tournamentId,duplicate:true});
   return res.status(409).json({message:'This registration request is already being processed. Please retry shortly.'});
  }
  const createdAt=now();
  const registration={id:registrationId,tournamentId:tournament.id,tournamentTitle:tournament.title||'',teamName,players,captainName:players[0].name,referralEnabled,referralCodes:referralEnabled?referralCodes.map(x=>x.trim().toUpperCase()):[],referralStatus:referralEnabled?'used':'not_provided',referralOwners:[],status:'submitted',paymentStatus:'not_required',registrationMode:'public_form',createdAt,updatedAt:createdAt};
  if(referralEnabled){const owners=await Promise.all(publicReferralReservation.map(code=>db.get(`publicFormReferralCodes/${code}`)));registration.referralOwners=owners.map(record=>({code:record.code,ownerRegistrationId:record.ownerRegistrationId,ownerTeamName:record.ownerTeamName}));}
  await db.set(`publicRegistrations/${registrationId}`,registration);
  for(const code of publicReferralReservation)await db.ref(`publicFormReferralCodes/${code}`).transaction(current=>current?.status==='reserved'&&current.reservationId===requestId?{...current,status:'used',usedByRegistrationId:registrationId,usedByTeamName:teamName,usedAt:now(),reservationId:null}:current);
  res.status(201).json({ok:true,registrationId,tournamentId:tournament.id});
 }catch(error){
  for(const code of publicReferralReservation)await db.ref(`publicFormReferralCodes/${code}`).transaction(current=>current?.status==='reserved'&&current.reservationId===String(req.body?.requestId||'').trim()?{...current,status:'available',reservationId:null,reservedAt:null}:current).catch(()=>{});
  if(registrationId&&requestPath)await db.ref(requestPath).transaction(value=>value===registrationId?null:value).catch(()=>{});
  next(error);
 }
});
r.get('/admin/public-registrations',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const rows=Object.values(await db.get('publicRegistrations')||{}).sort((a,b)=>Number(b.createdAt||0)-Number(a.createdAt||0));res.json(rows);}catch(error){next(error);}});
r.post('/admin/public-registrations/:id/referral-code',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const reg=await db.get(`publicRegistrations/${req.params.id}`);if(!reg)return res.status(404).json({message:'Public registration not found.'});if(reg.assignedReferralCode){const existing=await db.get(`publicFormReferralCodes/${reg.assignedReferralCode}`);if(existing)return res.json({ok:true,code:reg.assignedReferralCode,existing:true});}let code='',created=false;for(let i=0;i<20&&!created;i++){code=`${String(reg.teamName||'TEAM').replace(/[^a-z0-9]/gi,'').slice(0,5).toUpperCase()||'TEAM'}${crypto.randomBytes(4).toString('hex').toUpperCase()}`;const tx=await db.ref(`publicFormReferralCodes/${code}`).transaction(v=>v||{code,ownerRegistrationId:reg.id,ownerTeamName:reg.teamName,status:'available',createdAt:now(),assignedBy:req.user.uid});created=tx.committed&&tx.snapshot.val()?.ownerRegistrationId===reg.id;}if(!created)return res.status(503).json({message:'Could not generate a unique referral code. Please retry.'});reg.assignedReferralCode=code;reg.assignedReferralStatus='assigned';reg.updatedAt=now();await db.set(`publicRegistrations/${reg.id}`,reg);await db.set(`auditLogs/${id()}`,{adminUid:req.user.uid,adminName:req.user.name,action:'public.referral.assigned',target:reg.id,details:{code,teamName:reg.teamName},at:now()});res.status(201).json({ok:true,code});}catch(e){next(e);}});
r.delete('/admin/public-registrations/:id',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const reg=await db.get(`publicRegistrations/${req.params.id}`);if(!reg)return res.status(404).json({message:'Public registration not found.'});const code=reg.assignedReferralCode;if(code){const record=await db.get(`publicFormReferralCodes/${code}`);if(record?.status==='available')await db.remove(`publicFormReferralCodes/${code}`);else if(record?.status==='used'){record.ownerRegistrationDeleted=true;await db.set(`publicFormReferralCodes/${code}`,record);}}await db.remove(`publicRegistrations/${reg.id}`);const requests=await db.get('publicRegistrationRequests')||{};for(const [key,value] of Object.entries(requests))if(value===reg.id)await db.remove(`publicRegistrationRequests/${key}`);await db.set(`auditLogs/${id()}`,{adminUid:req.user.uid,adminName:req.user.name,action:'public.registration.deleted',target:reg.id,details:{teamName:reg.teamName},at:now()});res.json({ok:true});}catch(e){next(e);}});
r.post('/tournaments/:id/register',requireAuth,async(req,res,next)=>{const claimed=[];let userLock=false,captainLocked=false,registrationCommitted=false,pendingTeamId='',pendingPaymentId='',referralReservation=null;try{
 const t=await db.get(`tournaments/${req.params.id}`);if(!t)return res.status(404).json({message:'Tournament not found.'});
 if(t.status!=='registration_open'||(Number(t.registrationDeadline)>0&&Number(t.registrationDeadline)<=now())||(Number(t.startAt)>0&&Number(t.startAt)<=now()))return res.status(400).json({message:'Registration is not open.'});
 const referralEnabled=req.body.referralEnabled===true;const method=referralEnabled?'referral':String(req.body.paymentMethod||'');if(!referralEnabled&&!['online','cash'].includes(method))return res.status(400).json({message:'Choose a valid payment method.'});
 const paymentSettings=await db.get('paymentSettings')||{};if(method==='cash'){if(paymentSettings.cashCollectionEnabled!==true||!paymentSettings.serviceArea?.expandedBoundary)return res.status(400).json({message:'Cash collection is not configured yet. Please choose online payment or contact the organizers.'});}
 let existingTeamId=await db.get(`teamMembership/${req.user.uid}`);if(typeof existingTeamId==='string'&&existingTeamId.startsWith('__PENDING_TOURNAMENT_')){const oldId=existingTeamId.slice('__PENDING_TOURNAMENT_'.length,-2),oldReg=await db.get(`tournamentRegistrations/${t.id}/${oldId}`);if(oldReg)await expirePending(oldReg);existingTeamId=await db.get(`teamMembership/${req.user.uid}`);}if(existingTeamId)return res.status(409).json({message:'You already belong to a Team HQ squad. Leave that team before creating a tournament squad.'});
 const teamName=String(req.body.teamName||'').trim();if(teamName.length<3||teamName.length>32)return res.status(400).json({message:'Team name must be 3–32 characters.'});
 const players=Array.isArray(req.body.players)?req.body.players:[],required=Math.max(1,Number(t.requiredPlayers)||({Solo:1,Duo:2,Squad:4}[t.mode]||4)),maxSubs=Math.max(0,Number(t.maxSubstitutes)||0);
 if(players.length<required||players.length>required+maxSubs)return res.status(400).json({message:`Enter ${required} required players${maxSubs?` and up to ${maxSubs} substitutes`:''}.`});
 const cleaned=[],seen=new Set();for(let i=0;i<players.length;i++){const name=String(players[i]?.name||'').trim(),gameUid=String(players[i]?.gameUid||players[i]?.uid||'').trim();if(name.length<2||name.length>40)return res.status(400).json({message:`Enter a valid name for player ${i+1}.`});if(!/^\d{6,14}$/.test(gameUid))return res.status(400).json({message:`Player ${i+1} Free Fire UID must contain 6–14 digits.`});if(seen.has(gameUid))return res.status(400).json({message:`Duplicate player UID: ${gameUid}`});seen.add(gameUid);cleaned.push({name,uid:gameUid,gameUid,role:i===0?'leader':(i<required?'member':'substitute')});}
 const teamId=id(),created=now(),paymentId=referralEnabled?null:id(),expiresAt=created+(method==='cash'?24*60*60*1000:Math.min(1440,Math.max(5,Number(paymentSettings.onlineExpiryMinutes)||30))*60*1000);pendingTeamId=teamId;pendingPaymentId=paymentId;
 const lockPath=`pendingTournamentByUser/${req.user.uid}/${t.id}`,existingPending=await db.get(lockPath);if(existingPending){const old=await db.get(`tournamentRegistrations/${t.id}/${existingPending}`);if(old&&old.paymentExpiresAt<=now()&&old.status!=='confirmed'){await db.set(`tournamentRegistrations/${t.id}/${existingPending}/status`,'expired');await db.remove(`payments/${old.paymentId}`);for(const pl of old.players||[])await db.ref(`gameUidClaims/${pl.gameUid||pl.uid}`).transaction(v=>v?.teamId===existingPending?null:v);await db.remove(lockPath);}}
 const userLockTx=await db.ref(lockPath).transaction(v=>v||teamId);if(!userLockTx.committed||userLockTx.snapshot.val()!==teamId)return res.status(409).json({message:'You already have a pending or confirmed registration for this tournament.'});userLock=true;
 // Check confirmed tournament registrations first and report the existing team name.
 const [allTournamentRegs, allTeams] = await Promise.all([db.get('tournamentRegistrations'), db.get('teams')]);
 const registeredUidOwners = new Map();
 for (const [tournamentKey, group] of Object.entries(allTournamentRegs)) {
  for (const entry of Object.values(group || {})) {
   if (!entry || entry.status !== 'confirmed') continue;
   for (const player of entry.players || []) {
    const uid = String(player?.gameUid || player?.uid || '').trim();
    if (uid && !registeredUidOwners.has(uid)) registeredUidOwners.set(uid, { teamName: entry.teamName || 'Unknown team' });
   }
  }
 }
 // Also include active Team HQ records, so existing squad members cannot be entered under a second team.
 for (const team of Object.values(allTeams || {})) {
  if (!team || team.status !== 'active') continue;
  for (const member of Object.values(team.members || {})) {
   const uid = String(member?.gameUid || member?.uid || '').trim();
   if (uid && !registeredUidOwners.has(uid)) registeredUidOwners.set(uid, { teamName: team.name || 'Unknown team' });
  }
 }
 for (const pl of cleaned) {
  const registeredOwner = registeredUidOwners.get(pl.gameUid);
  if (registeredOwner) {
   throw Object.assign(new Error(`Free Fire UID ${pl.gameUid} is already registered in team "${registeredOwner.teamName}". This player is already part of another registered team.`), { status: 409 });
  }
  const claim = await db.ref(`gameUidClaims/${pl.gameUid}`).transaction(v => (v && (!v.expiresAt || v.expiresAt > now())) ? v : { teamId, createdAt: created, pending: true, expiresAt });
  if (!claim.committed || claim.snapshot.val()?.teamId !== teamId) {
   const ownerId = claim.snapshot.val()?.teamId;
   let ownerName = '';
   if (ownerId) {
    const ownerTeam = await db.get(`teams/${ownerId}`);
    ownerName = ownerTeam?.name || '';
    if (!ownerName) {
     for (const group of Object.values(allTournamentRegs)) {
      const ownerReg = Object.values(group || {}).find(entry => entry?.teamId === ownerId || entry?.id === ownerId);
      if (ownerReg?.teamName) { ownerName = ownerReg.teamName; break; }
     }
    }
   }
   throw Object.assign(new Error(`Free Fire UID ${pl.gameUid} is already in use${ownerName ? ` by team "${ownerName}"` : ' by another active or pending team'}. Please use a different player UID.`), { status: 409 });
  }
  claimed.push(pl.gameUid);
 }
 const captainLock=await db.ref(`teamMembership/${req.user.uid}`).transaction(v=>v||`__PENDING_TOURNAMENT_${teamId}__`);if(!captainLock.committed||captainLock.snapshot.val()!==`__PENDING_TOURNAMENT_${teamId}__`)throw Object.assign(new Error('You already belong to a Team HQ squad.'),{status:409});captainLocked=true;
 if(referralEnabled){referralReservation=await reserveDualReferralCodes({db,codes:req.body.referralCodes,tournamentId:t.id,uid:req.user.uid,registrationId:teamId});}
 const entry={id:teamId,tournamentId:t.id,teamId,teamName,captainUid:req.user.uid,captainName:cleaned[0].name,players:cleaned,status:referralEnabled?'confirmed':'pending_payment',paymentMethod:referralEnabled?'referral':method,paymentId,createdAt:created,...(referralEnabled?{confirmedAt:created,paymentStatus:'waived',referralDiscount:{applied:true,codeIds:referralReservation.records.map(x=>x.id),referrerUids:referralReservation.records.map(x=>x.ownerUid),originalServiceCharge:Number(t.entryFee||0),discountAmount:Number(t.entryFee||0),finalServiceCharge:0,tournamentId:t.id,redeemedAt:created}}:{paymentExpiresAt:expiresAt})};
 const regTx=await db.ref(`tournamentRegistrations/${t.id}`).transaction(current=>{current=current||{};if(current[teamId])return;const active=Object.values(current).filter(x=>x.status==='confirmed').length;if(active>=Number(t.maxTeams||999))return;current[teamId]=entry;return current;});
 if(!regTx.committed)throw Object.assign(new Error('All tournament slots are full or this registration already exists.'),{status:409});registrationCommitted=true;
 if(referralEnabled){
  const members={};cleaned.forEach((pl,i)=>{const key=i===0?req.user.uid:`ff_${pl.gameUid}`;members[key]={uid:key,gameUid:pl.gameUid,name:pl.name,role:pl.role,joinedAt:created};});
  const team={id:teamId,name:teamName,description:`Registered for ${t.title}`,leaderUid:req.user.uid,leaderName:cleaned[0].name,members,memberCount:cleaned.length,maxMembers:cleaned.length,status:'active',createdAt:created,source:'tournament-registration',tournamentId:t.id};
  await db.update({[`teams/${teamId}`]:team,[`teamMembership/${req.user.uid}`]:teamId,[`tournamentTeamByUser/${req.user.uid}/${t.id}`]:teamId,[`pendingTournamentByUser/${req.user.uid}/${t.id}`]:null,[`tournaments/${t.id}/registeredTeams`]:Object.values(regTx.snapshot.val()||{}).filter(x=>x?.status==='confirmed').length});
  for(const pl of cleaned)await db.set(`gameUidClaims/${pl.gameUid}`,{teamId,createdAt:created,pending:false});
  await finalizeReferralRedemption({db,reserved:referralReservation.reserved,reservationId:referralReservation.reservationId,registrationId:teamId,uid:req.user.uid});
  await log(req.user,'tournament.registration.referral-waived',teamId,{tournamentId:t.id,amount:Number(t.entryFee||0),referrerUids:referralReservation.records.map(x=>x.ownerUid)});
  referralReservation=null;
  // A confirmed dual-referral registration also earns one code for its captain.
  // The profile endpoint retries generation if this immediate attempt encounters a transient DB error.
  try {
   await generateReferralCodes({db,registration:entry,payment:{status:'waived'}});
  } catch (referralError) {
   console.error('[Referral] Deferred code generation after referral-waived registration:',referralError);
  }
  res.status(201).json({ok:true,referralWaived:true,registration:entry,payment:null,message:'Congratulations! Your ₹200 Form Charge is completely FREE through Dual Referral Rewards.'});
 }else{
  const payment={id:paymentId,registrationId:teamId,tournamentId:t.id,teamId,userUid:req.user.uid,userName:req.user.name,method,amount:Number(t.entryFee||0),currency:'INR',status:method==='online'?'awaiting_screenshot':'cash_collection_requested',createdAt:created,expiresAt};
  const updates={[`payments/${paymentId}`]:payment,[`pendingTournamentByUser/${req.user.uid}/${t.id}`]:teamId};
  if(method==='cash')updates[`cashCollections/${paymentId}`]={id:paymentId,paymentId,registrationId:teamId,tournamentId:t.id,userUid:req.user.uid,status:'cash_collection_requested',amount:payment.amount,createdAt:created,deadlineAt:created+24*60*60*1000};
  await db.update(updates);await log(req.user,'tournament.registration.pending',teamId,{tournamentId:t.id,paymentMethod:method,amount:payment.amount});
  res.status(201).json({ok:true,registration:entry,payment,qrCodeUrl:(await db.get('paymentSettings/qrCodeUrl'))||'',upiInstructions:(await db.get('paymentSettings/upiInstructions'))||'Pay the exact entry fee using the QR code.'});
 }
 }catch(e){if(referralReservation)await releaseReferralReservations({db,reserved:referralReservation.reserved,reservationId:referralReservation.reservationId}).catch(()=>{});if(registrationCommitted){await db.remove(`tournamentRegistrations/${req.params.id}/${pendingTeamId}`).catch(()=>{});await db.remove(`teams/${pendingTeamId}`).catch(()=>{});await db.remove(`referralRedemptions/${pendingTeamId}`).catch(()=>{});if(await db.get(`teamMembership/${req.user.uid}`)===pendingTeamId)await db.remove(`teamMembership/${req.user.uid}`).catch(()=>{});await db.remove(`tournamentTeamByUser/${req.user.uid}/${req.params.id}`).catch(()=>{});if(pendingPaymentId)await db.remove(`payments/${pendingPaymentId}`).catch(()=>{});if(pendingPaymentId)await db.remove(`cashCollections/${pendingPaymentId}`).catch(()=>{});}if(userLock)await db.remove(`pendingTournamentByUser/${req.user.uid}/${req.params.id}`).catch(()=>{});if(captainLocked)await db.ref(`teamMembership/${req.user.uid}`).transaction(v=>v===`__PENDING_TOURNAMENT_${pendingTeamId}__`?null:v).catch(()=>{});for(const uid of claimed)await db.ref(`gameUidClaims/${uid}`).transaction(v=>v?.teamId===pendingTeamId?null:v).catch(()=>{});next(e);}});

r.patch('/tournaments/:id/registrations/:registrationId/roster',requireAuth,async(req,res,next)=>{const acquired=[];try{
 const tournamentId=String(req.params.id),registrationId=String(req.params.registrationId),path=`tournamentRegistrations/${tournamentId}/${registrationId}`;
 const reg=await db.get(path);if(!reg||reg.captainUid!==req.user.uid)return res.status(404).json({message:'Your tournament registration was not found.'});
 if(reg.status!=='confirmed')return res.status(409).json({message:'Team members can be edited after registration is confirmed.'});
 const tournament=await db.get(`tournaments/${tournamentId}`);if(!tournament)return res.status(404).json({message:'Tournament not found.'});
 const teamName=String(req.body.teamName||reg.teamName||'').trim();if(teamName.length<3||teamName.length>32)return res.status(400).json({message:'Team name must be 3–32 characters.'});
 const players=Array.isArray(req.body.players)?req.body.players:[],required=Math.max(1,Number(tournament.requiredPlayers)||({Solo:1,Duo:2,Squad:4}[tournament.mode]||4)),maxSubs=Math.max(0,Number(tournament.maxSubstitutes)||0);
 if(players.length<required||players.length>required+maxSubs)return res.status(400).json({message:`Enter ${required} required players${maxSubs?` and up to ${maxSubs} substitutes`:''}.`});
 const cleaned=[],seen=new Set();for(let i=0;i<players.length;i++){const name=String(players[i]?.name||'').trim(),gameUid=String(players[i]?.gameUid||players[i]?.uid||'').trim();if(name.length<2||name.length>40)return res.status(400).json({message:`Enter a valid name for player ${i+1}.`});if(!/^\d{6,14}$/.test(gameUid))return res.status(400).json({message:`Player ${i+1} Free Fire UID must contain 6–14 digits.`});if(seen.has(gameUid))return res.status(400).json({message:`Duplicate Free Fire UID ${gameUid} in this squad.`});seen.add(gameUid);cleaned.push({name,uid:gameUid,gameUid,role:i===0?'leader':i<required?'member':'substitute'});}
 const [allRegs,allTeams]=await Promise.all([db.get('tournamentRegistrations'),db.get('teams')]);
 const owners=new Map();
 for(const [tid,group] of Object.entries(allRegs||{}))for(const [rid,entry] of Object.entries(group||{})){if(tid===tournamentId&&rid===registrationId)continue;if(entry?.status!=='confirmed')continue;for(const player of entry.players||[]){const uid=String(player?.gameUid||player?.uid||'').trim();if(uid)owners.set(uid,entry.teamName||'another registered team');}}
 for(const team of Object.values(allTeams||{})){if(!team||team.id===reg.teamId||team.status!=='active')continue;for(const member of Object.values(team.members||{})){const uid=String(member?.gameUid||member?.uid||'').trim();if(uid&&!uid.startsWith('ff_'))owners.set(uid,team.name||'another active team');}}
 for(const player of cleaned){const owner=owners.get(player.gameUid);if(owner)throw Object.assign(new Error(`Free Fire UID ${player.gameUid} is already registered in team "${owner}". This player cannot be added to your team.`),{status:409});}
 for(const player of cleaned){const uid=player.gameUid;const tx=await db.ref(`gameUidClaims/${uid}`).transaction(v=>(v&&v.teamId!==reg.teamId&&(!v.expiresAt||v.expiresAt>now()))?v:{teamId:reg.teamId,createdAt:now(),pending:false});if(!tx.committed||tx.snapshot.val()?.teamId!==reg.teamId)throw Object.assign(new Error(`Free Fire UID ${uid} is already claimed by another team. Please use a different UID.`),{status:409});acquired.push(uid);}
 const oldUids=(reg.players||[]).map(p=>String(p.gameUid||p.uid||'')).filter(Boolean);
 reg.teamName=teamName;reg.players=cleaned;reg.updatedAt=now();reg.rosterUpdatedAt=now();reg.rosterVersion=(Number(reg.rosterVersion)||1)+1;
 const team=await db.get(`teams/${reg.teamId}`);if(team){const members={};cleaned.forEach((pl,i)=>{const key=i===0?reg.captainUid:`ff_${pl.gameUid}`;members[key]={uid:key,gameUid:pl.gameUid,name:pl.name,role:pl.role,joinedAt:now()};});team.name=teamName;team.leaderName=cleaned[0].name;team.members=members;team.memberCount=cleaned.length;team.maxMembers=cleaned.length;team.updatedAt=now();}
 const updates={[path]:reg};if(team)updates[`teams/${reg.teamId}`]=team;await db.update(updates);
 for(const uid of oldUids)if(!seen.has(uid))await db.ref(`gameUidClaims/${uid}`).transaction(v=>v?.teamId===reg.teamId?null:v);
 await log(req.user,'tournament.roster.update',registrationId,{tournamentId,teamId:reg.teamId,playerCount:cleaned.length,rosterVersion:reg.rosterVersion});
 res.json({ok:true,registration:reg,team:team||null});
 }catch(e){next(e);}});
r.patch('/tournaments/:id/registrations/:registrationId/payment-method',requireAuth,async(req,res,next)=>{try{
 const method=String(req.body.paymentMethod||'');
 if(!['online','cash'].includes(method))return res.status(400).json({message:'Choose a valid payment method.'});
 const regPath=`tournamentRegistrations/${req.params.id}/${req.params.registrationId}`;
 const reg=await db.get(regPath);
 if(!reg||reg.captainUid!==req.user.uid)return res.status(404).json({message:'Pending registration not found.'});
 if(reg.status==='confirmed')return res.status(409).json({message:'Confirmed registrations cannot change payment method.'});
 const payment=await db.get(`payments/${reg.paymentId}`);
 if(!payment||!['awaiting_screenshot','cash_collection_requested'].includes(payment.status))return res.status(409).json({message:'Payment method can no longer be changed.'});
 const cash=await db.get(`cashCollections/${reg.paymentId}`);
 if(cash?.locationShared||cash?.status==='cash_received_pending_admin_approval')return res.status(409).json({message:'A shared cash collection request cannot be switched. Cancel it first.'});
 const settings=await db.get('paymentSettings')||{};
 if(method==='cash'&&(settings.cashCollectionEnabled!==true||!settings.serviceArea?.expandedBoundary))return res.status(400).json({message:'Cash collection is not available.'});
 if(method==='online'&&cash)await db.remove(`cashCollections/${reg.paymentId}`);
 const expiresAt=now()+(method==='cash'?24*60*60*1000:Math.min(1440,Math.max(5,Number(settings.onlineExpiryMinutes)||30))*60*1000);
 reg.paymentMethod=method;reg.paymentExpiresAt=expiresAt;payment.method=method;payment.status=method==='online'?'awaiting_screenshot':'cash_collection_requested';payment.expiresAt=expiresAt;
 await db.update({[regPath]:reg,[`payments/${reg.paymentId}`]:payment,...(method==='cash'?{[`cashCollections/${reg.paymentId}`]:{id:reg.paymentId,paymentId:reg.paymentId,registrationId:reg.id,tournamentId:req.params.id,userUid:req.user.uid,status:'cash_collection_requested',amount:payment.amount,createdAt:now(),deadlineAt:now()+24*60*60*1000}}:{})});
 await log(req.user,'tournament.payment_method.change',reg.id,{method});
 res.json({ok:true,registration:reg,payment});
 }catch(e){next(e);}});
r.get('/my/referral-codes',requireAuth,async(req,res,next)=>{try{const registrations=await db.get('tournamentRegistrations')||{};for(const [tournamentId,group] of Object.entries(registrations)){for(const registration of Object.values(group||{})){if(registration?.captainUid!==req.user.uid||registration.status!=='confirmed')continue;const payment=registration.paymentId?await db.get(`payments/${registration.paymentId}`):null;await generateReferralCodes({db,registration:{...registration,tournamentId:registration.tournamentId||tournamentId},payment});}}const all=await db.get('referralCodes')||{};res.json(Object.values(all).filter(x=>x.ownerUid===req.user.uid&&!['superseded','revoked'].includes(x.status)).sort((a,b)=>a.createdAt-b.createdAt).map(({codeHash,...x})=>x));}catch(e){next(e);}});
r.get('/my/tournament-registrations',requireAuth,async(req,res,next)=>{try{const all=await db.get('tournamentRegistrations')||{};const rows=[];for(const group of Object.values(all))for(const entry of Object.values(group||{}))if(entry.captainUid===req.user.uid){await expirePending(entry);rows.push(entry);}res.json(rows.sort((a,b)=>b.createdAt-a.createdAt));}catch(e){next(e);}});
r.get('/leaderboard',async(req,res,next)=>{try{const data=Object.values(await db.get('playerStats')||{}).sort((a,b)=>(b.points||0)-(a.points||0));res.json(data.map((x,i)=>({...x,rank:i+1})));}catch(e){next(e);}});
r.get('/leaderboard/teams',async(req,res,next)=>{try{const data=Object.values(await db.get('teamStats')||{}).sort((a,b)=>(b.points||0)-(a.points||0));res.json(data.map((x,i)=>({...x,rank:i+1})));}catch(e){next(e);}});
r.get('/feed',async(req,res,next)=>{try{const data=Object.values(await db.get('posts')||{}).sort((a,b)=>b.createdAt-a.createdAt).slice(0,50);res.json(data);}catch(e){next(e);}});
r.post('/feed',requireAuth,async(req,res,next)=>{try{const body=String(req.body.body||'').trim();if(!body||body.length>1000)return res.status(400).json({message:'Post must be 1–1000 characters.'});const post={id:id(),uid:req.user.uid,name:req.user.name,photoURL:req.user.photoURL||null,body,likes:0,createdAt:now()};await db.set(`posts/${post.id}`,post);res.status(201).json(post);}catch(e){next(e);}});
r.post('/feed/:id/like',requireAuth,async(req,res,next)=>{try{const post=await db.get(`posts/${req.params.id}`);if(!post)return res.status(404).json({message:'Post not found.'});let liked=false;await db.ref(`postLikes/${post.id}/${req.user.uid}`).transaction(v=>{liked=!v;return v?null:true;});await db.ref(`posts/${post.id}/likes`).transaction(n=>Math.max(0,(n||0)+(liked?1:-1)));res.json({liked});}catch(e){next(e);}});
r.get('/announcements',async(req,res,next)=>{try{const data=Object.values(await db.get('announcements')||{}).sort((a,b)=>b.createdAt-a.createdAt).slice(0,100);res.json(data);}catch(e){next(e);}});
r.get('/notifications',requireAuth,async(req,res,next)=>{try{res.json(Object.values(await db.get(`notifications/${req.user.uid}`)||{}).sort((a,b)=>b.createdAt-a.createdAt));}catch(e){next(e);}});
r.delete('/notifications/:id',requireAuth,async(req,res,next)=>{try{const notificationId=String(req.params.id||'');if(!notificationId||notificationId.includes('/')||notificationId.includes('.'))return res.status(400).json({message:'Invalid notification ID.'});const path=`notifications/${req.user.uid}/${notificationId}`,item=await db.get(path);if(!item)return res.status(404).json({message:'Notification not found.'});await db.remove(path);res.json({ok:true,deletedId:notificationId});}catch(e){next(e);}});
r.delete('/notifications',requireAuth,async(req,res,next)=>{try{await db.remove(`notifications/${req.user.uid}`);res.json({ok:true});}catch(e){next(e);}});
r.post('/push/register',requireAuth,async(req,res,next)=>{try{const token=String(req.body.token||'').trim();if(token.length<40||token.length>4096)return res.status(400).json({message:'Invalid push notification token.'});await db.set(`pushTokens/${req.user.uid}/${getPushTokenKey(token)}`,{token,platform:'android',updatedAt:now()});res.json({ok:true});}catch(e){next(e);}});
r.post('/push/unregister',requireAuth,async(req,res,next)=>{try{const token=String(req.body.token||'').trim();if(!token)return res.json({ok:true});await db.remove(`pushTokens/${req.user.uid}/${getPushTokenKey(token)}`);res.json({ok:true});}catch(e){next(e);}});

r.patch('/notifications/:id/read',requireAuth,async(req,res,next)=>{try{const path=`notifications/${req.user.uid}/${req.params.id}`,item=await db.get(path);if(!item)return res.status(404).json({message:'Notification not found.'});await db.update({[`${path}/read`]:true,[`${path}/readAt`]:now()});res.json({ok:true});}catch(e){next(e);}});
r.post('/notifications/read-all',requireAuth,async(req,res,next)=>{try{const all=await db.get(`notifications/${req.user.uid}`)||{},updates={};for(const [key,n] of Object.entries(all))if(!n.read){updates[`notifications/${req.user.uid}/${key}/read`]=true;updates[`notifications/${req.user.uid}/${key}/readAt`]=now();}if(Object.keys(updates).length)await db.update(updates);res.json({ok:true});}catch(e){next(e);}});
r.get('/admin/overview',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const paths=['users','teams','tournaments','tournamentRegistrations','publicRegistrations'];const values=await Promise.all(paths.map(p=>db.get(p)));res.json({players:Object.values(values[0]||{}).filter(x=>x.role==='player').length,teams:Object.keys(values[1]||{}).length,tournaments:Object.keys(values[2]||{}).length,registrations:Object.values(values[3]||{}).reduce((n,x)=>n+Object.keys(x||{}).length,0)+Object.keys(values[4]||{}).length});}catch(e){next(e);}});
r.get('/admin/players',requireAuth,allow('super_admin'),async(req,res,next)=>{try{res.json(Object.values(await db.get('users')||{}).map(({mobile,...p})=>p));}catch(e){next(e);}});
r.patch('/admin/players/:uid/status',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const status=req.body.status;if(!['active','suspended'].includes(status))return res.status(400).json({message:'Invalid status.'});const p=await db.get(`users/${req.params.uid}`);if(!p||p.role==='super_admin')return res.status(404).json({message:'Player not found.'});await db.set(`users/${p.uid}/status`,status);await db.set(`publicPlayers/${p.uid}/status`,status);await log(req.user,`player.${status}`,p.uid);res.json({ok:true});}catch(e){next(e);}});
r.post('/admin/tournaments',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const title=String(req.body.title||'').trim();
 if(title.length<3||title.length>80)return res.status(400).json({message:'Tournament title must be 3–80 characters.'});
 const entryFee=Number(req.body.entryFee??0),prizePool=Number(req.body.prizePool??0),maxTeams=Math.floor(Number(req.body.maxTeams??12)),minTeams=Math.floor(Number(req.body.minTeams??1));
 if(!Number.isFinite(entryFee)||entryFee<0||!Number.isFinite(prizePool)||prizePool<0||!Number.isInteger(maxTeams)||maxTeams<1||maxTeams>1000||!Number.isInteger(minTeams)||minTeams<1||minTeams>maxTeams)return res.status(400).json({message:'Check entry fee, prize pool and team capacity.'});
 const registrationDeadline=Number(req.body.registrationDeadline||0),startAt=Number(req.body.startAt||0);
 if(!Number.isFinite(registrationDeadline)||!Number.isFinite(startAt))return res.status(400).json({message:'Invalid tournament date.'});
 if(registrationDeadline>0&&startAt>0&&registrationDeadline>startAt)return res.status(400).json({message:'Registration deadline must be before tournament start.'});
 const mode=String(req.body.mode||'Squad');const modeDefaults={Solo:1,Duo:2,Squad:4};const requiredPlayers=Math.max(1,Math.min(10,Math.floor(Number(req.body.requiredPlayers)||modeDefaults[mode]||4)));const maxSubstitutes=Math.max(0,Math.min(5,Math.floor(Number(req.body.maxSubstitutes)||0)));const t={id:id(),title,game:String(req.body.game||'Free Fire'),mode,format:String(req.body.format||'Battle Royale'),description:String(req.body.description||'').slice(0,3000),rules:String(req.body.rules||'').slice(0,5000),entryFee,prizePool,minTeams,maxTeams,requiredPlayers,maxSubstitutes,registrationDeadline,startAt,status:'registration_open',registeredTeams:0,createdAt:now(),createdBy:req.user.uid};
 await db.set(`tournaments/${t.id}`,t);await log(req.user,'tournament.create',t.id,{status:t.status,maxTeams:t.maxTeams});res.status(201).json(t);
 }catch(e){next(e);}});
r.patch('/admin/tournaments/:id',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const t=await db.get(`tournaments/${req.params.id}`);if(!t)return res.status(404).json({message:'Tournament not found.'});const allowed=['title','description','rules','entryFee','prizePool','maxTeams','minTeams','registrationDeadline','startAt','bannerURL','mode','format','requiredPlayers','maxSubstitutes','status'];for(const k of allowed)if(req.body[k]!==undefined)t[k]=req.body[k];t.updatedAt=now();await db.set(`tournaments/${t.id}`,t);await log(req.user,'tournament.update',t.id);res.json(t);}catch(e){next(e);}});
r.post('/admin/announcements',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const a={id:id(),title:String(req.body.title||'').slice(0,100),body:String(req.body.body||'').slice(0,1000),createdAt:now(),createdBy:req.user.uid};if(!a.title||!a.body)return res.status(400).json({message:'Title and message required.'});await db.set(`announcements/${a.id}`,a);await log(req.user,'announcement.create',a.id);res.status(201).json(a);}catch(e){next(e);}});
r.post('/admin/push-broadcast',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const title=String(req.body.title||'').trim(),body=String(req.body.body||'').trim();
 if(title.length<2||title.length>100||body.length<2||body.length>1000)return res.status(400).json({message:'Title must be 2–100 characters and message 2–1000 characters.'});
 const [users,tokenGroups]=await Promise.all([db.get('users'),db.get('pushTokens')]);
 const recipients=Object.entries(obj(users)).filter(([,u])=>u?.status==='active');
 if(!recipients.length)return res.status(409).json({message:'There are no active user accounts to notify.'});
 const stamp=now(),campaignId=id();
 const campaign={id:campaignId,title,body,createdAt:stamp,createdBy:req.user.uid,createdByName:req.user.name||'Super Admin',targetUsers:recipients.length,status:'sending'};
 // 1) In-app inbox write (always attempted first, independent of FCM).
 let inAppWritten=0;
 for(let i=0;i<recipients.length;i+=400){const chunk=recipients.slice(i,i+400),updates={};for(const [uid] of chunk){const nid=id();updates[`notifications/${uid}/${nid}`]={id:nid,type:'admin-broadcast',title,message:body,createdAt:stamp,read:false,broadcastId:campaignId};}await db.update(updates);inAppWritten+=chunk.length;}
 // 2) Collect de-duplicated FCM tokens of active users.
 const tokenEntries=[],seenTokens=new Set();
 for(const [uid] of recipients){for(const [key,record] of Object.entries(obj(tokenGroups?.[uid]))){const token=typeof record==='string'?record:record?.token;if(token&&!seenTokens.has(token)){seenTokens.add(token);tokenEntries.push({uid,key,token});}}}
 let sent=0,failed=0,invalid=0,pushError='';
 const messagingReady=admin.apps.length>0;
 if(tokenEntries.length&&!messagingReady){failed=tokenEntries.length;pushError='Firebase Admin is not configured on the server; push notifications were not sent.';}
 else for(let i=0;i<tokenEntries.length;i+=500){
  const batch=tokenEntries.slice(i,i+500);
  try{const result=await admin.messaging().sendEachForMulticast({tokens:batch.map(x=>x.token),notification:{title,body},data:{type:'admin-broadcast',broadcastId:campaignId,route:'/notifications'},android:{priority:'high',notification:{channelId:'champdani_updates_v4',icon:'ic_stat_champdani',imageUrl:'https://champdaniesport.web.app/champdani-icon-512.png',color:'#F4B942'}}});
   sent+=result.successCount;failed+=result.failureCount;
   const cleanup={};result.responses.forEach((item,index)=>{if(item.success)return;const code=item.error?.code||'';if(code.includes('registration-token-not-registered')||code.includes('invalid-registration-token')||code.includes('invalid-argument')){cleanup[`pushTokens/${batch[index].uid}/${batch[index].key}`]=null;invalid++;}});
   if(Object.keys(cleanup).length){try{await db.update(cleanup);}catch(cleanupError){console.error('[PUSH BROADCAST] Token cleanup failed:',cleanupError?.message||cleanupError);}}
  }catch(error){failed+=batch.length;pushError=error?.message||'Push delivery batch failed.';console.error('[PUSH BROADCAST] Batch failed:',pushError);}
 }
 // Honest status: never report "completed" if any device send failed.
 const deliveryStatus=!tokenEntries.length?'in_app_only':failed===0?'completed':sent===0?'push_failed':'partial';
 campaign.pushTokens=tokenEntries.length;campaign.sent=sent;campaign.failed=failed;campaign.invalidTokensRemoved=invalid;campaign.inAppWritten=inAppWritten;campaign.status=deliveryStatus;if(pushError)campaign.pushError=pushError.slice(0,300);
 await db.set(`pushBroadcasts/${campaignId}`,campaign);
 await db.set(`announcements/${campaignId}`,{id:campaignId,title,body,createdAt:stamp,createdBy:req.user.uid});
 await log(req.user,'push.broadcast',campaignId,{targetUsers:recipients.length,pushTokens:tokenEntries.length,sent,failed,invalidTokensRemoved:invalid,status:deliveryStatus});
 res.status(201).json({ok:true,campaignId,status:deliveryStatus,targetUsers:recipients.length,inAppWritten,pushTokens:tokenEntries.length,sent,failed,invalidTokensRemoved:invalid,...(pushError?{pushError}:{})});
 }catch(e){next(e);}});
r.get('/admin/referrals',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const [codes,regs,payments,tours,users]=await Promise.all([db.get('referralCodes'),db.get('tournamentRegistrations'),db.get('payments'),db.get('tournaments'),db.get('users')]);const rows=Object.values(codes||{}).map(({codeHash,...c})=>({...c,ownerName:users?.[c.ownerUid]?.name||c.ownerUid,redeemedByName:users?.[c.redeemedByUid]?.name||'',tournamentTitle:tours?.[c.tournamentId]?.title||'',ownerPaymentStatus:regs?.[c.tournamentId]?.[c.registrationId]?.paymentStatus||payments?.[regs?.[c.tournamentId]?.[c.registrationId]?.paymentId]?.status||'unknown'}));const activeRows=rows.filter(x=>x.status!=='superseded');const redemptions=Object.values(regs||{}).flatMap(group=>Object.values(group||{})).filter(x=>x.referralDiscount?.applied);res.json({codes:rows,stats:{generated:activeRows.length,redeemed:activeRows.filter(x=>x.status==='used').length,available:activeRows.filter(x=>x.status==='available').length,discountedRegistrations:redemptions.length,totalWaived:redemptions.reduce((n,x)=>n+Number(x.referralDiscount?.discountAmount||0),0)}});}catch(e){next(e);}});
r.get('/admin/audit-logs',requireAuth,allow('super_admin'),async(req,res,next)=>{try{res.json(Object.values(await db.get('auditLogs')||{}).sort((a,b)=>b.at-a.at).slice(0,200));}catch(e){next(e);}});

// Player team workspace
r.get('/my/team',requireAuth,async(req,res,next)=>{try{const teamId=await db.get(`teamMembership/${req.user.uid}`);if(!teamId)return res.json({team:null});if(String(teamId).startsWith('__PENDING_TOURNAMENT_'))return res.json({team:null,pendingRegistration:true});const team=await db.get(`teams/${teamId}`);if(!team||team.status!=='active'){const current=await db.get(`teamMembership/${req.user.uid}`);if(current===teamId)await db.remove(`teamMembership/${req.user.uid}`);const tournamentId=team?.tournamentId;if(tournamentId){const mapped=await db.get(`tournamentTeamByUser/${req.user.uid}/${tournamentId}`);if(mapped===teamId)await db.remove(`tournamentTeamByUser/${req.user.uid}/${tournamentId}`);}return res.json({team:null});}res.json({team});}catch(e){next(e);}});
r.get('/my/invites',requireAuth,async(req,res,next)=>{try{const all=Object.values(await db.get('teamInvites')||{});res.json(all.filter(x=>x.toUid===req.user.uid&&x.status==='pending').sort((a,b)=>b.createdAt-a.createdAt));}catch(e){next(e);}});
r.post('/teams/leave',requireAuth,async(req,res,next)=>{try{const teamId=await db.get(`teamMembership/${req.user.uid}`);if(!teamId)return res.status(404).json({message:'You are not in a team.'});if(String(teamId).startsWith('__PENDING_TOURNAMENT_'))return res.status(409).json({message:'You have a pending tournament payment. Cancel the cash request or contact support before leaving.'});const path=`teams/${teamId}`;const existingTeam=await db.get(path);let blocked=false;const tx=await db.ref(path).transaction(team=>{if(!team)return team;if(team.leaderUid===req.user.uid&&team.memberCount>1){blocked=true;return;}if(team.members)delete team.members[req.user.uid];team.memberCount=Math.max(0,(team.memberCount||1)-1);if(team.memberCount===0)team.status='disbanded';return team;});if(blocked)return res.status(409).json({message:'The captain cannot leave while other members remain. Transfer leadership or remove the roster first.'});if(!tx.committed)return res.status(409).json({message:'Team membership changed. Refresh and try again.'});await db.remove(`teamMembership/${req.user.uid}`);if(existingTeam?.source==='tournament-registration'){for(const m of Object.values(existingTeam.members||{})){if(m.gameUid)await db.ref(`gameUidClaims/${m.gameUid}`).transaction(v=>v?.teamId===teamId?null:v);}}res.json({ok:true});}catch(e){next(e);}});
r.get('/matches',async(req,res,next)=>{try{const all=Object.values(await db.get('matches')||{}).filter(m=>m.status!=='draft').sort((a,b)=>(a.scheduledAt||0)-(b.scheduledAt||0));res.json(all.map(({roomPassword,roomId,...m})=>m));}catch(e){next(e);}});
r.get('/my/matches',requireAuth,async(req,res,next)=>{try{const teamId=await db.get(`teamMembership/${req.user.uid}`),regs=await db.get('tournamentRegistrations')||{},allowed=new Set();for(const group of Object.values(regs))if(teamId&&group?.[teamId]?.status==='confirmed')allowed.add(group[teamId].tournamentId);const all=Object.values(await db.get('matches')||{}).filter(m=>allowed.has(m.tournamentId)&&m.status!=='draft');res.json(all.map(m=>({...m,roomVisible:!!(m.roomReleaseAt&&Date.now()>=m.roomReleaseAt),roomPassword:m.roomReleaseAt&&Date.now()>=m.roomReleaseAt?m.roomPassword:undefined,roomId:m.roomReleaseAt&&Date.now()>=m.roomReleaseAt?m.roomId:undefined})));}catch(e){next(e);}});
r.post('/admin/tournaments/:id/matches',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const t=await db.get(`tournaments/${req.params.id}`);if(!t)return res.status(404).json({message:'Tournament not found.'});const title=String(req.body.title||'').trim();if(title.length<3)return res.status(400).json({message:'Match title is required.'});const m={id:id(),tournamentId:t.id,tournamentTitle:t.title,title,map:String(req.body.map||''),mode:String(req.body.mode||t.mode||'Squad'),scheduledAt:Number(req.body.scheduledAt||0),roomId:String(req.body.roomId||''),roomPassword:String(req.body.roomPassword||''),roomReleaseAt:Number(req.body.roomReleaseAt||0),status:'scheduled',createdAt:now(),createdBy:req.user.uid};await db.set(`matches/${m.id}`,m);await log(req.user,'match.create',m.id,{tournamentId:t.id});res.status(201).json({...m,roomPassword:undefined});}catch(e){next(e);}});
r.patch('/admin/matches/:id',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const m=await db.get(`matches/${req.params.id}`);if(!m)return res.status(404).json({message:'Match not found.'});for(const k of ['title','map','mode','scheduledAt','roomId','roomPassword','roomReleaseAt','status'])if(req.body[k]!==undefined)m[k]=['scheduledAt','roomReleaseAt'].includes(k)?Number(req.body[k]):String(req.body[k]);if(!['draft','scheduled','live','completed','cancelled'].includes(m.status))return res.status(400).json({message:'Invalid match status.'});m.updatedAt=now();await db.set(`matches/${m.id}`,m);await log(req.user,'match.update',m.id,{status:m.status});res.json({...m,roomPassword:undefined});}catch(e){next(e);}});
r.post('/admin/matches/:id/result',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const m=await db.get(`matches/${req.params.id}`);if(!m)return res.status(404).json({message:'Match not found.'});if(m.resultPublished)return res.status(409).json({message:'This result has already been published.'});const results=Array.isArray(req.body.results)?req.body.results:[];if(!results.length||results.length>100)return res.status(400).json({message:'Provide at least one team result.'});const regs=await db.get(`tournamentRegistrations/${m.tournamentId}`)||{};const clean=[];const seenTeams=new Set(),seenPlaces=new Set();for(const x of results){const reg=regs[x.teamId];if(!reg||reg.status!=='confirmed')return res.status(400).json({message:'Every result must reference a confirmed tournament team.'});const kills=Math.max(0,Math.floor(Number(x.kills)||0)),placement=Math.max(1,Math.floor(Number(x.placement)||99));if(seenTeams.has(x.teamId)||seenPlaces.has(placement))return res.status(400).json({message:'Each team and placement must be unique.'});seenTeams.add(x.teamId);seenPlaces.add(placement);clean.push({teamId:x.teamId,teamName:reg.teamName,kills,placement,points:kills+Math.max(0,11-placement)*2});}
 clean.sort((a,b)=>b.points-a.points);const updates={};for(let i=0;i<clean.length;i++){const x=clean[i],team=await db.get(`teams/${x.teamId}`);if(!team)continue;const members=Object.keys(team.members||{});for(const uid of members){const old=await db.get(`playerStats/${uid}`)||{uid,name:team.members[uid]?.name||'Player',matches:0,wins:0,points:0};old.matches=(old.matches||0)+1;old.wins=(old.wins||0)+(x.placement===1?1:0);old.points=(old.points||0)+x.points;old.winRate=Math.round(old.wins/old.matches*100);updates[`playerStats/${uid}`]=old;}const ts=await db.get(`teamStats/${x.teamId}`)||{teamId:x.teamId,name:team.name,matches:0,wins:0,points:0};ts.matches=(ts.matches||0)+1;ts.wins=(ts.wins||0)+(x.placement===1?1:0);ts.points=(ts.points||0)+x.points;ts.winRate=Math.round(ts.wins/ts.matches*100);updates[`teamStats/${x.teamId}`]=ts;}
 m.results=clean;m.status='completed';m.resultPublished=true;m.winnerName=clean[0]?.teamName||'';m.publishedAt=now();m.publishedBy=req.user.uid;updates[`matches/${m.id}`]=m;await db.update(updates);await log(req.user,'match.result.publish',m.id,{teams:clean.length,winner:m.winnerName});res.json({ok:true,match:{...m,roomPassword:undefined}});}catch(e){next(e);}});
r.get('/admin/tournaments/:id/registrations',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const tournament=await db.get(`tournaments/${req.params.id}`);
 if(!tournament)return res.status(404).json({message:'Tournament not found.'});
 const registrations=await db.get(`tournamentRegistrations/${tournament.id}`)||{};
 const rows=await Promise.all(Object.values(registrations).map(async entry=>{
  const team=await db.get(`teams/${entry.teamId}`)||{};
  const leader=entry.leaderUid?await db.get(`publicPlayers/${entry.leaderUid}`):null;
  return {...entry,leaderName:leader?.name||team.leaderName||''};
 }));
 res.json(rows);
 }catch(e){next(e);}});
r.patch('/admin/tournaments/:id/status',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const t=await db.get(`tournaments/${req.params.id}`);if(!t)return res.status(404).json({message:'Tournament not found.'});
 const status=String(req.body.status||'');
 if(!['draft','upcoming','registration_open','registration_closed','full','live','completed','cancelled','archived'].includes(status))return res.status(400).json({message:'Invalid tournament status.'});
 if(status==='registration_open'){
  if(Number(t.registrationDeadline)>0&&Number(t.registrationDeadline)<=Date.now())return res.status(400).json({message:'Registration deadline has already passed. Update the deadline first.'});
  if(Number(t.startAt)>0&&Number(t.startAt)<=Date.now())return res.status(400).json({message:'Tournament start time has already passed.'});
  const regs=await db.get(`tournamentRegistrations/${t.id}`)||{};
  const count=Object.values(regs).filter(x=>x.status==='confirmed').length;
  if(count>=Number(t.maxTeams||0))return res.status(400).json({message:'All team slots are already filled.'});
 }
 t.status=status;t.updatedAt=now();await db.set(`tournaments/${t.id}`,t);await log(req.user,'tournament.status',t.id,{status});res.json(t);
 }catch(e){next(e);}});
r.delete('/admin/tournaments/:id',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const t=await db.get(`tournaments/${req.params.id}`);if(!t)return res.status(404).json({message:'Tournament not found.'});t.status='archived';t.archivedAt=now();await db.set(`tournaments/${t.id}`,t);await log(req.user,'tournament.archive',t.id);res.json({ok:true});}catch(e){next(e);}});
r.get('/admin/matches',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const all=Object.values(await db.get('matches')||{}).sort((a,b)=>(a.scheduledAt||0)-(b.scheduledAt||0));res.json(all.map(({roomPassword,roomId,...m})=>m));}catch(e){next(e);}});
r.get('/admin/tournaments',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const [all,regs,publicRegs]=await Promise.all([db.get('tournaments'),db.get('tournamentRegistrations'),db.get('publicRegistrations')]);res.json(Object.values(all||{}).sort((a,b)=>b.createdAt-a.createdAt).map(t=>({...t,registeredTeams:Object.values(regs?.[t.id]||{}).filter(x=>x.status==='confirmed').length+Object.values(publicRegs||{}).filter(x=>x.tournamentId===t.id&&x.status==='submitted').length})));}catch(e){next(e);}});
r.get('/admin/teams',requireAuth,allow('super_admin'),async(req,res,next)=>{try{res.json(Object.values(await db.get('teams')||{}));}catch(e){next(e);}});
r.get('/admin/team-directory/pdf',requireAuth,allow('super_admin'),createTeamDirectoryHandler({db,audit:log}));

r.get('/admin/teams/:id/details',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const teamId=String(req.params.id||'');
 const team=await db.get(`teams/${teamId}`);
 if(!team)return res.status(404).json({message:'Team not found.'});
 const [allRegs,stats,invites]=await Promise.all([db.get('tournamentRegistrations'),db.get(`teamStats/${teamId}`),db.get('teamInvites')]);
 const registrations=[];
 for(const [tournamentId,group] of Object.entries(allRegs||{}))for(const [registrationId,entry] of Object.entries(group||{}))if(entry?.teamId===teamId||entry?.id===teamId)registrations.push({...entry,id:entry.id||registrationId,tournamentId:entry.tournamentId||tournamentId});
 registrations.sort((a,b)=>(Number(b.createdAt)||0)-(Number(a.createdAt)||0));
 const rosterByUid=new Map();
 for(const [memberKey,memberValue] of Object.entries(team.members||{})){
  const member=memberValue||{},rawUid=String(member.uid||memberKey),accountUid=rawUid.startsWith('ff_')?'':rawUid;
  const gameUid=String(member.gameUid||(rawUid.startsWith('ff_')?rawUid.slice(3):''));
  const key=gameUid?`game:${gameUid}`:accountUid?`account:${accountUid}`:`member:${memberKey}`;
  rosterByUid.set(key,{name:member.name||'Player',accountUid,gameUid,role:member.role|| (rawUid===team.leaderUid?'leader':'member'),joinedAt:member.joinedAt||team.createdAt||null,source:'team roster'});
 }
 for(const reg of registrations)for(const player of reg.players||[]){
  const gameUid=String(player.gameUid||player.uid||'').trim(),key=gameUid?`game:${gameUid}`:`name:${String(player.name||'').toLowerCase()}`;
  const existing=rosterByUid.get(key)||{};
  rosterByUid.set(key,{...existing,name:player.name||existing.name||'Player',accountUid:existing.accountUid||(reg.captainUid&&((player.role==='leader'||player===reg.players?.[0])||player.uid===reg.captainUid)?reg.captainUid:''),gameUid:gameUid||existing.gameUid||'',role:player.role||existing.role||(player===reg.players?.[0]?'leader':'member'),joinedAt:existing.joinedAt||reg.createdAt||null,source:'tournament registration'});
 }
 const memberUids=[...new Set([team.leaderUid,...Object.values(team.members||{}).map(m=>m?.uid)].filter(uid=>uid&&!String(uid).startsWith('ff_')))];
 const profiles={};
 await Promise.all(memberUids.map(async uid=>{profiles[uid]=await db.get(`publicPlayers/${uid}`)||null;}));
 const roster=[...rosterByUid.values()].map(player=>{const profile=player.accountUid?profiles[player.accountUid]||null:null;return {...player,gameUid:player.gameUid||profile?.ffUid||'',profile};}).sort((a,b)=>(a.role==='leader'?-1:0)-(b.role==='leader'?-1:0)||a.name.localeCompare(b.name));
 const teamInvites=Object.values(invites||{}).filter(x=>x?.teamId===teamId).map(({id,fromUid,fromName,toUid,status,createdAt,respondedAt})=>({id,fromUid,fromName,toUid,status,createdAt,respondedAt}));
 res.json({team,roster,registrations,stats:stats||null,invites:teamInvites,memberCount:roster.length});
 }catch(e){next(e);}});
r.patch('/admin/teams/:id/status',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const t=await db.get(`teams/${req.params.id}`);if(!t)return res.status(404).json({message:'Team not found.'});if(!['active','suspended'].includes(req.body.status))return res.status(400).json({message:'Invalid status.'});t.status=req.body.status;await db.set(`teams/${t.id}`,t);await log(req.user,`team.${t.status}`,t.id);res.json({ok:true});}catch(e){next(e);}});
r.delete('/admin/teams/:id',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const teamId=String(req.params.id||'');
 const team=await db.get(`teams/${teamId}`);
 if(!team)return res.status(404).json({message:'Team not found.'});
 const memberUids=new Set(Object.entries(team.members||{}).flatMap(([key,member])=>[key,member?.uid]).filter(Boolean));
 if(team.leaderUid)memberUids.add(team.leaderUid);
 const updates={
  [`teams/${teamId}`]:null,
  [`teamStats/${teamId}`]:null
 };
 // Remove membership pointers and tournament-team mappings belonging to this team.
 for(const uid of memberUids){
  const membership=await db.get(`teamMembership/${uid}`);
  if(membership===teamId||membership===`__PENDING_TOURNAMENT_${teamId}__`)updates[`teamMembership/${uid}`]=null;
  const mappings=await db.get(`tournamentTeamByUser/${uid}`)||{};
  for(const [tournamentId,mappedTeamId] of Object.entries(mappings))if(mappedTeamId===teamId)updates[`tournamentTeamByUser/${uid}/${tournamentId}`]=null;
 }
 // Remove every tournament registration and its payment/cash request tied to this team.
 const allRegs=await db.get('tournamentRegistrations')||{};
 const removedPaymentIds=new Set();
 for(const [tournamentId,group] of Object.entries(allRegs)){
  for(const [registrationId,entry] of Object.entries(group||{})){
   if(entry?.teamId!==teamId&&entry?.id!==teamId)continue;
   // Retire active codes atomically; used codes and redemption history remain for audit.
   await revokeReferralCodesForRegistration({db,tournamentId,registrationId,reason:'Associated team deleted by Super Admin'});
   updates[`tournamentRegistrations/${tournamentId}/${registrationId}`]=null;
   if(entry.captainUid)updates[`pendingTournamentByUser/${entry.captainUid}/${tournamentId}`]=null;
   if(entry.paymentId){
    removedPaymentIds.add(entry.paymentId);
    updates[`payments/${entry.paymentId}`]=null;
    updates[`cashCollections/${entry.paymentId}`]=null;
    if(entry.captainUid)updates[`notifications/${entry.captainUid}/${entry.paymentId}`]=null;
   }
   for(const player of entry.players||[]){
    const uid=String(player?.gameUid||player?.uid||'').trim();
    if(uid)updates[`gameUidClaims/${uid}`]=null;
   }
   for(const uid of memberUids){
    const mapped=await db.get(`tournamentTeamByUser/${uid}/${tournamentId}`);
    if(mapped===teamId)updates[`tournamentTeamByUser/${uid}/${tournamentId}`]=null;
   }
  }
 }
 // Best-effort deletion of uploaded receipt assets from Cloudinary, when their public IDs are recorded.
 for(const paymentId of removedPaymentIds){
  const payment=await db.get(`payments/${paymentId}`);
  if(payment?.receiptPublicId&&env.cloudinaryCloudName&&env.cloudinaryApiKey&&env.cloudinaryApiSecret){
   try{
    const timestamp=Math.floor(Date.now()/1000);
    const signature=crypto.createHash('sha1').update(`public_id=${payment.receiptPublicId}&timestamp=${timestamp}${env.cloudinaryApiSecret}`).digest('hex');
    const form=new URLSearchParams({public_id:payment.receiptPublicId,timestamp:String(timestamp),api_key:env.cloudinaryApiKey,signature});
    const resourceType=payment.resourceType==='raw'?'raw':'image';
    await fetch(`https://api.cloudinary.com/v1_1/${env.cloudinaryCloudName}/${resourceType}/destroy`,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},body:form});
   }catch(assetError){console.error('[TEAM DELETE] Could not delete Cloudinary receipt asset:',assetError?.message||assetError);}
  }
 }
 // Remove outstanding and historical invitations associated with the team.
 const invites=await db.get('teamInvites')||{};
 for(const invite of Object.values(invites)){
  if(invite?.teamId!==teamId)continue;
  updates[`teamInvites/${invite.id}`]=null;
  if(invite.toUid)updates[`notifications/${invite.toUid}/${invite.id}`]=null;
 }
 // Release any remaining UID claims that point to this team.
 const claims=await db.get('gameUidClaims')||{};
 for(const [uid,claim] of Object.entries(claims))if(claim?.teamId===teamId)updates[`gameUidClaims/${uid}`]=null;
 const stamp=now();
 const realMemberUids=[...memberUids].filter(uid=>uid&&!String(uid).startsWith('ff_'));
 for(const uid of realMemberUids){
  // Automatic team-deletion notifications disabled.
 }
 await db.update(updates);
 // Automatic push notifications disabled.
 await log(req.user,'team.deleted',teamId,{teamName:team.name||'',memberCount:realMemberUids.length,deletedPayments:removedPaymentIds.size});
 res.json({ok:true,deletedTeamId:teamId,deletedPayments:removedPaymentIds.size});
}catch(e){next(e);}});



// Cloudinary signed upload parameters are generated server-side; API secret never reaches the browser.
r.post('/payments/online/upload-signature',requireAuth,async(req,res)=>{
 if(!env.cloudinaryCloudName||!env.cloudinaryApiKey||!env.cloudinaryApiSecret)return res.status(503).json({message:'Cloudinary is not configured on the server.'});
 const paymentId=String(req.body.paymentId||'');const payment=await db.get(`payments/${paymentId}`);
 if(!payment||payment.userUid!==req.user.uid||payment.method!=='online'||!['awaiting_screenshot','rejected'].includes(payment.status))return res.status(404).json({message:'Payment request is not available for receipt upload.'});
 if(payment.expiresAt&&payment.expiresAt<now())return res.status(410).json({message:'Payment request expired.'});
 const timestamp=Math.floor(Date.now()/1000),folder=env.cloudinaryFolder;
 const params={folder,overwrite:'false',timestamp,unique_filename:'true',use_filename:'false',context:`paymentId=${paymentId}|userUid=${req.user.uid}`};
 const toSign=Object.keys(params).sort().map(k=>`${k}=${params[k]}`).join('&')+env.cloudinaryApiSecret;
 const signature=crypto.createHash('sha1').update(toSign).digest('hex');
 res.json({cloudName:env.cloudinaryCloudName,apiKey:env.cloudinaryApiKey,signature,timestamp,folder,params});
});
// Payment proof is stored in a private Cloud Storage object; only authorized admin APIs issue short-lived signed URLs.
r.post('/payments/online/submit',requireAuth,async(req,res,next)=>{try{
 const paymentId=String(req.body.paymentId||''),receiptUrl=String(req.body.receiptUrl||''),publicId=String(req.body.receiptPublicId||''),resourceType=String(req.body.resourceType||''),format=String(req.body.format||'').toLowerCase();
 const payment=await db.get(`payments/${paymentId}`);
 if(!payment||payment.userUid!==req.user.uid||payment.method!=='online')return res.status(404).json({message:'Payment request not found.'});
 if(payment.status==='pending_review'&&payment.registrationStatus==='confirmed')return res.json({ok:true,status:'pending_review',registrationStatus:'confirmed',message:'Registration is already confirmed.'});
 if(!['awaiting_screenshot','rejected'].includes(payment.status))return res.status(409).json({message:'This payment cannot accept a receipt in its current state.'});
 if(payment.expiresAt&&payment.expiresAt<now())return res.status(410).json({message:'Payment request expired. Please contact support.'});
 let parsed;try{parsed=new URL(receiptUrl);}catch{return res.status(400).json({message:'A valid Cloudinary receipt URL is required.'});}
 if(parsed.hostname!=='res.cloudinary.com'||!parsed.pathname.includes(`/${env.cloudinaryCloudName}/`)||!parsed.pathname.includes(`/${env.cloudinaryFolder.split('/')[0]}/`))return res.status(400).json({message:'Receipt must be uploaded to the configured Cloudinary account and folder.'});
 if(!publicId||publicId.length>500||!['image','raw'].includes(resourceType)||!['png','jpg','jpeg','pdf'].includes(format))return res.status(400).json({message:'Only PNG, JPG, JPEG and PDF receipts are accepted.'});
 const regPath=`tournamentRegistrations/${payment.tournamentId}/${payment.registrationId}`,reg=await db.get(regPath),t=await db.get(`tournaments/${payment.tournamentId}`);
 if(!reg||!t)return res.status(404).json({message:'Linked tournament registration could not be found.'});
 if(reg.captainUid!==req.user.uid)return res.status(403).json({message:'You cannot submit proof for this registration.'});
 if(reg.status==='confirmed'&&payment.status==='pending_review')return res.json({ok:true,status:'pending_review',registrationStatus:'confirmed'});
 // Reserve the slot atomically at proof submission, not at initial form creation.
 const tx=await db.ref(`tournamentRegistrations/${payment.tournamentId}`).transaction(current=>{current=current||{};const live=current[reg.id];if(!live||live.captainUid!==req.user.uid)return current;if(live.status==='confirmed')return current;const count=Object.values(current).filter(x=>x?.status==='confirmed').length;if(count>=Number(t.maxTeams||999))return current;live.status='confirmed';live.paymentStatus='pending_review';live.confirmedAt=now();live.updatedAt=now();current[reg.id]=live;return current;},undefined,false);
 const committedReg=tx.snapshot?.val()?.[reg.id];if(!committedReg||committedReg.status!=='confirmed')return res.status(409).json({message:'Tournament is full or this registration is no longer available.'});
 payment.receiptHistory=Array.isArray(payment.receiptHistory)?payment.receiptHistory:[];
 if(payment.receiptUrl)payment.receiptHistory.push({receiptUrl:payment.receiptUrl,publicId:payment.receiptPublicId||'',resourceType:payment.receiptResourceType||'image',format:payment.receiptFormat||'',submittedAt:payment.submittedAt||0,status:payment.status,rejectionReason:payment.rejectionReason||''});
 const stamp=now();payment.receiptUrl=receiptUrl;payment.receiptPublicId=publicId;payment.receiptResourceType=resourceType;payment.receiptFormat=format;payment.status='pending_review';payment.registrationStatus='confirmed';payment.submittedAt=stamp;payment.reviewStatus='pending';delete payment.rejectionReason;
 const members={};(reg.players||[]).forEach((pl,i)=>{const key=i===0?reg.captainUid:`ff_${pl.gameUid||pl.uid}`;members[key]={uid:key,gameUid:pl.gameUid||pl.uid,name:pl.name,role:pl.role,joinedAt:reg.createdAt};});
 const team={id:reg.teamId,name:reg.teamName,description:`Registered for ${t.title}`,leaderUid:reg.captainUid,leaderName:reg.captainName,members,memberCount:(reg.players||[]).length,maxMembers:(reg.players||[]).length,status:'active',createdAt:reg.createdAt,source:'tournament-registration',tournamentId:t.id};
 const count=Object.values(tx.snapshot.val()||{}).filter(x=>x?.status==='confirmed').length;const updates={[`payments/${paymentId}`]:payment,[`tournamentRegistrations/${t.id}/${reg.id}`]:{...committedReg,status:'confirmed',paymentStatus:'pending_review',confirmedAt:committedReg.confirmedAt||stamp},[`teams/${reg.teamId}`]:team,[`teamMembership/${reg.captainUid}`]:reg.teamId,[`tournamentTeamByUser/${reg.captainUid}/${t.id}`]:reg.teamId,[`pendingTournamentByUser/${reg.captainUid}/${t.id}`]:null,[`tournaments/${t.id}/registeredTeams`]:count};
 for(const pl of reg.players||[])updates[`gameUidClaims/${pl.gameUid||pl.uid}`]={teamId:reg.teamId,createdAt:reg.createdAt,pending:false};
 // Automatic registration notifications disabled.
 if(count>=Number(t.maxTeams||999))updates[`tournaments/${t.id}/status`]='full';try{await db.update(updates);}catch(writeError){await db.ref(`tournamentRegistrations/${t.id}`).transaction(current=>{if(!current)return current;const live=current[reg.id];if(live?.paymentId===paymentId&&live.status==='confirmed'){live.status='pending_payment';delete live.paymentStatus;delete live.confirmedAt;live.updatedAt=now();current[reg.id]=live;}return current;},undefined,false).catch(()=>{});const latest=await db.get(`tournamentRegistrations/${t.id}`)||{};const safeCount=Object.values(latest).filter(x=>x?.status==='confirmed').length;await db.update({[`tournaments/${t.id}/registeredTeams`]:safeCount,...(t.status==='full'&&safeCount<Number(t.maxTeams||999)?{[`tournaments/${t.id}/status`]:'registration_open'}:{})}).catch(()=>{});throw writeError;}
 await log(req.user,'tournament.registration.confirmed' ,reg.id,{tournamentId:t.id,paymentId,amount:payment.amount}).catch(()=>{});
 let referralCodesIssued = false;
 try {
   const submittedRegistration = await db.get(regPath);
   const submittedPayment = await db.get(`payments/${paymentId}`);
   await generateReferralCodes({db,registration:submittedRegistration,payment:submittedPayment});
   referralCodesIssued = true;
 } catch (referralError) {
   // Receipt submission must remain successful even if referral generation needs retry.
   console.error('[Referral] Could not issue pending code after receipt submission:', referralError);
 }
 // Automatic registration push disabled.
 res.json({ok:true,status:'pending_review',registrationStatus:'confirmed',referralCodePending:referralCodesIssued,registration:{...committedReg,status:'confirmed',paymentStatus:'pending_review'},message:'Registration successful. Your referral code is now available in your profile and will activate after payment approval.'});
 }catch(e){next(e);}});
r.get('/payment-settings/public',async(req,res,next)=>{try{const s=await db.get('paymentSettings')||{};res.json({qrCodeUrl:s.qrCodeUrl||'',upiInstructions:s.upiInstructions||'Pay the exact entry fee and upload screenshot.',cashCollectionEnabled:s.cashCollectionEnabled===true,serviceAreaConfigured:Boolean(s.serviceArea?.expandedBoundary),serviceArea:s.serviceArea?{originalBoundary:s.serviceArea.originalBoundary||null,expandedBoundary:s.serviceArea.expandedBoundary||null,bufferMeters:s.serviceArea.bufferMeters||750}:null});}catch(e){next(e);}});
r.get('/my/payments',requireAuth,async(req,res,next)=>{try{const all=await db.get('payments')||{};res.json(Object.values(all).filter(x=>x.userUid===req.user.uid).sort((a,b)=>b.createdAt-a.createdAt).map(({screenshotPath,...x})=>x));}catch(e){next(e);}});
r.post('/cash-collections/:id/location',requireAuth,async(req,res,next)=>{try{
 const contactPhone=String(req.body.contactPhone||'').trim();
 if(!/^[6-9]\d{9}$/.test(contactPhone))return res.status(400).json({message:'Enter a valid 10-digit Indian contact mobile number.'});
 const c=await db.get(`cashCollections/${req.params.id}`);
 if(!c||c.userUid!==req.user.uid)return res.status(404).json({message:'Cash collection request not found.'});
 if(c.deadlineAt&&c.deadlineAt<=now())return res.status(410).json({message:'The 24-hour cash collection window has expired. Please register again.'});
 if(c.locationSharedAt&&c.secretCodeEncrypted){const code=decryptCashCode(c.secretCodeEncrypted);return res.json({ok:true,status:c.status,locationShared:true,secretCode:code,message:'Location already shared. Your existing secret code is shown below.'});}
 const {latitude:lat,longitude:lng}=cashCoordinates(req.body);
 if(lat===null||lng===null)return res.status(400).json({message:'Valid latitude and longitude are required. Please enable location and retry.'});
 const accuracy=Number(req.body.accuracy);
 if(!Number.isFinite(accuracy)||accuracy<=0||accuracy>100)return res.status(400).json({message:'Your GPS location is not accurate enough (maximum 100 m uncertainty). Move outdoors and retry.'});
 if(!pointInGeometry(lng,lat,CHAMPDANI_CASH_BOUNDARY))return res.status(403).json({message:'You are outside the Champdani boundary. Please choose Online Payment or submit your cash payment request from inside Champdani.'});
 if(c.status!=='cash_collection_requested')return res.status(409).json({message:'This collection request cannot accept a location update.'});
 const {code,hash,encrypted}=await generateCashCode(c.id),stamp=now();
 c.contactPhone=contactPhone;delete c.availableFrom;delete c.availableUntil;c.latitude=lat;c.longitude=lng;c.locationAccuracy=accuracy;c.locationVerifiedAt=stamp;c.locationSharedAt=stamp;c.queueCreatedAt=Number(c.queueCreatedAt||stamp);c.deadlineAt=c.createdAt+24*60*60*1000;c.locationConsentAt=stamp;c.secretCodeHash=hash;c.secretCodeEncrypted=encrypted;c.secretCodeCreatedAt=stamp;c.secretCodeExpiresAt=c.deadlineAt;c.failedAttempts=0;c.verificationLockedUntil=0;
 await db.set(`cashCollections/${c.id}`,c);
 const pay=await db.get(`payments/${c.paymentId}`);if(pay){pay.status='cash_collection_requested';await db.set(`payments/${pay.id}`,pay);}
 await log(req.user,'cash.location.shared',c.id,{tournamentId:c.tournamentId});
 res.json({ok:true,status:c.status,locationShared:true,latitude:lat,longitude:lng,accuracy,secretCode:code,message:'Location Shared Successfully'});
 }catch(e){next(e);}});
r.post('/cash-collections/:id/cancel',requireAuth,async(req,res,next)=>{try{const c=await db.get(`cashCollections/${req.params.id}`);if(!c||c.userUid!==req.user.uid)return res.status(404).json({message:'Cash collection request not found.'});if(c.status!=='cash_collection_requested')return res.status(409).json({message:'This collection can no longer be cancelled. Contact the organizer.'});c.status='cancelled';c.cancelledAt=now();delete c.secretCodeHash;delete c.secretCodeEncrypted;c.secretCodeInvalidatedAt=now();delete c.latitude;delete c.longitude;delete c.locationSharedAt;await db.set(`cashCollections/${c.id}`,c);const pay=await db.get(`payments/${c.paymentId}`);if(pay){pay.status='cancelled';await db.set(`payments/${pay.id}`,pay);}const reg=await db.get(`tournamentRegistrations/${c.tournamentId}/${c.registrationId}`);if(reg){reg.status='cancelled';await db.set(`tournamentRegistrations/${c.tournamentId}/${c.registrationId}`,reg);await db.remove(`pendingTournamentByUser/${c.userUid}/${c.tournamentId}`);await db.ref(`teamMembership/${c.userUid}`).transaction(v=>v===`__PENDING_TOURNAMENT_${reg.teamId}__`?null:v);for(const pl of reg.players||[])await db.ref(`gameUidClaims/${pl.gameUid||pl.uid}`).transaction(v=>v?.teamId===reg.teamId?null:v);}await log(req.user,'cash.collection.cancelled',c.id);res.json({ok:true});}catch(e){next(e);}});
r.get('/my/cash-collections',requireAuth,async(req,res,next)=>{try{const all=await db.get('cashCollections')||{};res.json(Object.values(all).filter(x=>x.userUid===req.user.uid).map(({latitude,longitude,secretCodeHash,secretCodeEncrypted,...x})=>({...x,locationShared:Boolean(x.locationSharedAt),secretCode:decryptCashCode(secretCodeEncrypted)})));}catch(e){next(e);}});
r.post('/admin/payments/:id/approve',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const payment=await db.get(`payments/${req.params.id}`);if(!payment||payment.method!=='online'||!['pending_review','pending_verification'].includes(payment.status))return res.status(409).json({message:'Only online receipts awaiting review can be approved.'});const reg=await db.get(`tournamentRegistrations/${payment.tournamentId}/${payment.registrationId}`);if(!reg||reg.captainUid!==payment.userUid)return res.status(404).json({message:'Linked registration not found.'});await confirmRegistration(reg,payment,req.user);await log(req.user,'payment.receipt.approved',payment.id,{tournamentId:payment.tournamentId,registrationId:payment.registrationId,amount:payment.amount});res.json({ok:true,status:'verified',message:'Payment approved. Registration is confirmed and referral codes have been issued.'});}catch(e){next(e);}});
r.post('/admin/cash-collections/:id/verify-and-approve',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const path=`cashCollections/${req.params.id}`,code=String(req.body.secretCode||'').trim();
 if(!/^\d{6}$/.test(code))return res.status(400).json({message:'Enter the six-digit cash verification code shared by the player.'});
 const c=await db.get(path);
 if(!c)return res.status(404).json({message:'Cash collection request not found.'});
 if(!c.locationSharedAt)return res.status(409).json({message:'Player location has not been shared for this cash request.'});
 if(['verified','cancelled','expired','rejected'].includes(c.status)||c.secretCodeUsedAt||c.verificationClaimId)return res.status(409).json({message:'This cash request has already been processed or is no longer active.'});
 if(Number(c.deadlineAt||c.secretCodeExpiresAt||0)<=now())return res.status(410).json({message:'The 24-hour cash collection deadline has expired.'});
 if(Number(c.verificationLockedUntil||0)>now())return res.status(429).json({message:'Too many incorrect attempts. Try again after the temporary verification lock.'});
 if(!safeCodeMatch(code,c.secretCodeHash)){
  const attempts=Number(c.failedAttempts||0)+1,locked=attempts>=5?now()+15*60*1000:0;
  await db.update({[`${path}/failedAttempts`]:attempts,[`${path}/lastFailedAttemptAt`]:now(),[`${path}/verificationLockedUntil`]:locked});
  await log(req.user,'cash.admin_code.failed',c.id,{attempts,locked:Boolean(locked)});
  return res.status(400).json({message:locked?'Incorrect code. Verification is locked for 15 minutes.':'Incorrect code. Check the six-digit code with the player and try again.'});
 }
 const payment=await db.get(`payments/${c.paymentId}`),reg=await db.get(`tournamentRegistrations/${c.tournamentId}/${c.registrationId}`);
 if(!payment||!reg||payment.method!=='cash'||reg.captainUid!==c.userUid)return res.status(404).json({message:'Linked cash payment or tournament registration was not found.'});
 if(payment.status==='verified'||reg.status==='confirmed')return res.status(409).json({message:'Payment or registration is already confirmed.'});
 const claimId=crypto.randomUUID();
 const claim=await db.ref(path).transaction(current=>{
  if(!current||current.secretCodeUsedAt||current.verificationClaimId||['verified','cancelled','expired','rejected'].includes(current.status)||Number(current.deadlineAt||current.secretCodeExpiresAt||0)<=now()||!safeCodeMatch(code,current.secretCodeHash))return;
  current.verificationClaimId=claimId;current.verificationClaimedAt=now();return current;
 });
 if(!claim.committed)return res.status(409).json({message:'This cash request changed while being approved. Refresh the queue and try again.'});
 try{
  await confirmRegistration(reg,payment,req.user);
  const stamp=now();
  await db.update({[`${path}/status`]:'verified',[`${path}/secretCodeUsedAt`]:stamp,[`${path}/secretCodeInvalidatedAt`]:stamp,[`${path}/verifiedAt`]:stamp,[`${path}/verifiedBy`]:req.user.uid,[`${path}/adminApprovedAt`]:stamp,[`${path}/adminApprovedBy`]:req.user.uid,[`${path}/verificationClaimId`]:null,[`payments/${payment.id}/cashReceivedAt`]:stamp});
  await log(req.user,'cash.admin_code.approved',c.id,{paymentId:payment.id,tournamentId:c.tournamentId,registrationId:reg.id,amount:payment.amount});
  return res.json({ok:true,status:'verified',message:'Cash code verified. Payment approved and tournament registration confirmed.'});
 }catch(error){await db.update({[`${path}/verificationClaimId`]:null,[`${path}/verificationClaimedAt`]:null,[`${path}/confirmationErrorAt`]:now()}).catch(()=>{});throw error;}
 }catch(e){next(e);}});
r.get('/admin/payments',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const [payments,regs,tours]=await Promise.all([db.get('payments'),db.get('tournamentRegistrations'),db.get('tournaments')]);for(const group of Object.values(regs||{}))for(const entry of Object.values(group||{}))await expirePending(entry);const freshPayments=await db.get('payments')||payments;const rows=await Promise.all(Object.values(freshPayments||{}).map(async p=>{const reg=regs?.[p.tournamentId]?.[p.registrationId]||{};let screenshotUrl=p.receiptUrl||null;if(!screenshotUrl&&p.screenshotPath&&storageBucket){[screenshotUrl]=await storageBucket.file(p.screenshotPath).getSignedUrl({action:'read',expires:Date.now()+5*60*1000});}return {...p,screenshotUrl,teamName:reg.teamName||'',captainName:reg.captainName||'',players:reg.players||[],tournamentTitle:tours?.[p.tournamentId]?.title||''};}));res.json(rows.sort((a,b)=>b.createdAt-a.createdAt));}catch(e){next(e);}});
r.get('/admin/payment-revenue',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const all=await db.get('payments')||{};const received=Object.values(all).filter(p=>['online','cash'].includes(p.method)&&['pending_review','verified','cash_received_pending_admin_approval'].includes(p.status));res.json({total:received.reduce((sum,p)=>sum+Math.max(0,Number(p.amount)||0),0),count:received.filter(p=>p.status==='verified').length});}catch(e){next(e);}});
r.post('/admin/payments/:id/dismiss',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const path=`payments/${req.params.id}`;const payment=await db.get(path);if(!payment)return res.status(404).json({message:'Payment not found.'});if(!['pending_review','pending_verification'].includes(payment.status))return res.status(409).json({message:'Only submitted receipts awaiting review can be removed from this list.'});if(payment.reviewDismissed)return res.json({ok:true,dismissed:true});const stamp=now();payment.reviewDismissed=true;payment.reviewDismissedAt=stamp;payment.reviewDismissedBy=req.user.uid;await db.set(path,payment);await log(req.user,'payment.receipt.dismissed',payment.id,{tournamentId:payment.tournamentId,registrationId:payment.registrationId,amount:payment.amount});res.json({ok:true,dismissed:true});}catch(e){next(e);}});
async function confirmRegistration(reg,payment,actor){
  const t=await db.get(`tournaments/${reg.tournamentId}`);
  if(!t)throw Object.assign(new Error('Tournament not found.'),{status:404});
  const registrationPath=`tournamentRegistrations/${reg.tournamentId}/${reg.id}`;
  const paymentPath=`payments/${payment.id}`;
  const liveReg=await db.get(registrationPath);
  const livePayment=await db.get(paymentPath);
  if(!liveReg||!livePayment)throw Object.assign(new Error('Payment or registration record was not found.'),{status:404});


  const lock=await db.ref(`teamMembership/${reg.captainUid}`).transaction(v=>
    v===`__PENDING_TOURNAMENT_${reg.teamId}__`?`__PAYMENT_${reg.teamId}__`:
    v===reg.teamId?`__PAYMENT_${reg.teamId}__`:
    v||`__PAYMENT_${reg.teamId}__`
  );
  if(!lock.committed||lock.snapshot.val()!==`__PAYMENT_${reg.teamId}__`)
    throw Object.assign(new Error('Captain has joined another team. Resolve Team HQ membership before confirming.'),{status:409});

  let registrationCommitted=false;
  try{
    const confirmation=await confirmRegistrationRecord({
      db,
      tournamentId:reg.tournamentId,
      registrationId:reg.id,
      paymentId:payment.id,
      maxTeams:t.maxTeams,
      confirmedAt:now()
    });
    const regTx=confirmation.transaction;
    registrationCommitted=true;

    const members={};
    (reg.players||[]).forEach((pl,i)=>{
      const key=i===0?reg.captainUid:`ff_${pl.gameUid||pl.uid}`;
      members[key]={uid:key,gameUid:pl.gameUid||pl.uid,name:pl.name,role:pl.role,joinedAt:reg.createdAt};
    });
    const team={
      id:reg.teamId,name:reg.teamName,
      description:`Registered for ${t.title}`,
      leaderUid:reg.captainUid,leaderName:reg.captainName,
      members,memberCount:(reg.players||[]).length,
      maxMembers:(reg.players||[]).length,status:'active',
      createdAt:reg.createdAt,source:'tournament-registration',tournamentId:t.id
    };
    const count=Object.values(regTx.snapshot.val()||{}).filter(x=>x?.status==='confirmed').length;
    const stamp=now();
    const updates={
      [`teams/${reg.teamId}`]:team,
      [`teamMembership/${reg.captainUid}`]:reg.teamId,
      [`tournamentTeamByUser/${reg.captainUid}/${t.id}`]:reg.teamId,
      [`payments/${payment.id}/status`]:'verified',
      [`payments/${payment.id}/paymentStatus`]:'verified',
      [`payments/${payment.id}/verifiedAt`]:stamp,
      [`payments/${payment.id}/verifiedBy`]:actor.uid,
      [`tournamentRegistrations/${reg.tournamentId}/${reg.id}/status`]:'confirmed',
      [`tournamentRegistrations/${reg.tournamentId}/${reg.id}/paymentStatus`]:'verified',
      [`tournamentRegistrations/${reg.tournamentId}/${reg.id}/confirmedAt`]:stamp,
      [`tournaments/${t.id}/registeredTeams`]:count,
      [`pendingTournamentByUser/${reg.captainUid}/${t.id}`]:null
    };
    for(const pl of reg.players||[])
      updates[`gameUidClaims/${pl.gameUid||pl.uid}`]={teamId:reg.teamId,createdAt:reg.createdAt,pending:false};
    const cash=await db.get(`cashCollections/${payment.id}`);
    if(cash){
      updates[`cashCollections/${payment.id}/status`]='verified';
      updates[`cashCollections/${payment.id}/verifiedAt`]=stamp;
      updates[`cashCollections/${payment.id}/verifiedBy`]=actor.uid;
    }
    if(count>=Number(t.maxTeams||999))updates[`tournaments/${t.id}/status`]='full';
    // Automatic payment approval notifications disabled.
    await db.update(updates);
    const confirmedRecord=await db.get(`tournamentRegistrations/${reg.tournamentId}/${reg.id}`);
    await generateReferralCodes({db,registration:confirmedRecord,payment:{...payment,status:'verified'}});
    // Automatic payment approval push disabled.
    return team;
  }catch(e){
    if(!registrationCommitted)
      await db.ref(`teamMembership/${reg.captainUid}`).transaction(v=>v===`__PAYMENT_${reg.teamId}__`?null:v).catch(()=>{});
    throw e;
  }
}
r.post('/admin/payments/:id/reject',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const payment=await db.get(`payments/${req.params.id}`);if(!payment||!['pending_review','pending_verification','awaiting_screenshot'].includes(payment.status))return res.status(409).json({message:'Payment cannot be rejected in its current state.'});
 const reason=String(req.body.reason||'').trim().slice(0,300);if(reason.length<3)return res.status(400).json({message:'Provide a rejection reason.'});
 const regPath=`tournamentRegistrations/${payment.tournamentId}/${payment.registrationId}`;let reg=await db.get(regPath);if(!reg)return res.status(404).json({message:'Linked registration not found.'});
 if(payment.status==='rejected'||reg.status==='payment_rejected')return res.json({ok:true,status:'rejected'});
 const stamp=now();payment.status='rejected';payment.rejectionReason=reason;payment.rejectedAt=stamp;payment.rejectedBy=req.user.uid;payment.reviewStatus='rejected';
 const regTx=await db.ref(`tournamentRegistrations/${payment.tournamentId}`).transaction(current=>{current=current||{};const live=current[reg.id];if(!live)return current;if(live.status!=='payment_rejected'){live.status='payment_rejected';live.paymentStatus='rejected';live.rejectionReason=reason;live.rejectedAt=stamp;live.rejectedBy=req.user.uid;current[reg.id]=live;}return current;},undefined,false);const allRegs=regTx.snapshot?.val()||{};reg=allRegs[reg.id]||reg;const count=Object.values(allRegs).filter(x=>x?.status==='confirmed').length;
 const teamId=reg.teamId||reg.id;
 const team=await db.get(`teams/${teamId}`);
 // Rejection removes the disposable tournament Team HQ squad and its active links.
 // Keep payment + registration records as the rejection/audit history.
 const memberUids=new Set([reg.captainUid,...Object.entries(team?.members||{}).flatMap(([key,member])=>[key,member?.uid]).filter(uid=>uid&&!String(uid).startsWith('ff_'))].filter(Boolean));
 const updates={[`payments/${payment.id}`]:payment,[regPath]:reg,[`tournaments/${payment.tournamentId}/registeredTeams`]:count,[`pendingTournamentByUser/${reg.captainUid}/${payment.tournamentId}`]:null,[`teams/${teamId}`]:null,[`teamStats/${teamId}`]:null};
 for(const uid of memberUids){
  const membership=await db.get(`teamMembership/${uid}`);
  if(membership===teamId||membership===`__PENDING_TOURNAMENT_${teamId}__`)updates[`teamMembership/${uid}`]=null;
  const mapped=await db.get(`tournamentTeamByUser/${uid}/${payment.tournamentId}`);
  if(mapped===teamId)updates[`tournamentTeamByUser/${uid}/${payment.tournamentId}`]=null;
 }
 for(const pl of reg.players||[])updates[`gameUidClaims/${pl.gameUid||pl.uid}`]=null;
 const invites=await db.get('teamInvites')||{};
 for(const invite of Object.values(invites).filter(x=>x?.teamId===teamId)){updates[`teamInvites/${invite.id}`]=null;if(invite.toUid)updates[`notifications/${invite.toUid}/${invite.id}`]=null;}
 const tournament=await db.get(`tournaments/${payment.tournamentId}`);
 // Automatic payment rejection notifications disabled.
 if(tournament?.status==='full'&&count<Number(tournament.maxTeams||999))updates[`tournaments/${payment.tournamentId}/status`]='registration_open';
 await db.update(updates);
 await revokeReferralCodesForRegistration({db,tournamentId:payment.tournamentId,registrationId:reg.id,reason:'Payment receipt rejected'}).catch(error=>console.error('[Referral] Could not revoke pending code after payment rejection:',error));
 // Automatic payment rejection push disabled.
 await log(req.user,'payment.rejected',payment.id,{reason,registrationId:reg.id,tournamentId:payment.tournamentId,previousRegistrationStatus:'confirmed',newRegistrationStatus:'payment_rejected'});res.json({ok:true,status:'rejected',registeredTeams:count});
 }catch(e){next(e);}});
r.get('/admin/cash-collections',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const [all,users,regs,tours]=await Promise.all([db.get('cashCollections'),db.get('users'),db.get('tournamentRegistrations'),db.get('tournaments')]);res.json(Object.values(all||{}).map(({secretCodeHash,secretCodeEncrypted,...c})=>({...c,...cashCoordinates(c),locationAvailable:cashCoordinates(c).latitude!==null&&Boolean(c.locationSharedAt),userName:users?.[c.userUid]?.name||'',collectorName:users?.[c.collectorUid]?.name||'',mobile:users?.[c.userUid]?.mobile||'',teamName:regs?.[c.tournamentId]?.[c.registrationId]?.teamName||'',tournamentTitle:tours?.[c.tournamentId]?.title||''})).sort((a,b)=>(Number(a.queueCreatedAt||a.createdAt)||0)-(Number(b.queueCreatedAt||b.createdAt)||0)||String(a.id).localeCompare(String(b.id))));}catch(e){next(e);}});
r.post('/admin/cash-collections/:id/assign-self',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const c=await db.get(`cashCollections/${req.params.id}`);if(!c||!c.locationSharedAt||cashCoordinates(c).latitude===null||cashCoordinates(c).longitude===null||!['cash_collection_requested'].includes(c.status)||c.collectorUid)return res.status(409).json({message:'This cash request is no longer available for direct admin collection. Refresh the queue.'});const all=Object.values(await db.get('cashCollections')||{}).filter(x=>x?.locationSharedAt&&x.status==='cash_collection_requested'&&!x.collectorUid);const currentTime=Number(c.queueCreatedAt||c.createdAt)||0;const earlier=all.some(x=>x.id!==c.id&&(Number(x.queueCreatedAt||x.createdAt)||0)<currentTime);if(earlier)return res.status(409).json({message:'FIFO rule: collect the oldest waiting cash request first.'});c.collectorUid=req.user.uid;c.status='collector_assigned';c.assignedAt=now();c.assignedBy=req.user.uid;c.collectorMode='admin_self_collection';await db.set(`cashCollections/${c.id}`,c);const payment=await db.get(`payments/${c.paymentId}`);if(payment){payment.status='collector_assigned';await db.set(`payments/${payment.id}`,payment);}await log(req.user,'cash.admin.self_assigned',c.id,{collectorUid:req.user.uid,amount:c.amount});res.json({ok:true,message:'Cash request assigned to you. Open Collection Desk to record the cash collection.'});}catch(e){next(e);}});
r.post('/admin/cash-collections/:id/assign',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const c=await db.get(`cashCollections/${req.params.id}`);if(!c||!c.locationSharedAt||!['cash_collection_requested','collector_assigned','collector_on_the_way'].includes(c.status))return res.status(404).json({message:'An active cash request with a shared location is required before assignment.'});const wasAssigned=Boolean(c.collectorUid),uid=String(req.body.collectorUid||'');
 if(!wasAssigned){const all=Object.values(await db.get('cashCollections')||{}).filter(x=>x?.locationSharedAt&&x.status==='cash_collection_requested');const currentTime=Number(c.queueCreatedAt||c.createdAt)||0;const earlier=all.some(x=>x.id!==c.id&&(Number(x.queueCreatedAt||x.createdAt)||0)<currentTime);if(earlier)return res.status(409).json({message:'FIFO rule: assign the oldest waiting cash collection request first.'});}const user=await db.get(`users/${uid}`);if(!user||user.status!=='active'||!(await hasCashCollectorAccess(uid,user.role)))return res.status(400).json({message:'Select an active cash collector.'});c.collectorUid=uid;c.status='collector_assigned';c.assignedAt=now();c.assignedBy=req.user.uid;await db.set(`cashCollections/${c.id}`,c);const payment=await db.get(`payments/${c.paymentId}`);if(payment){payment.status='collector_assigned';await db.set(`payments/${payment.id}`,payment);}await log(req.user,wasAssigned?'cash.collector.reassigned':'cash.collector.assigned',c.id,{collectorUid:uid});res.json({ok:true});}catch(e){next(e);}});
r.post('/admin/cash-collections/:id/unassign',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const path=`cashCollections/${req.params.id}`,c=await db.get(path);if(!c||!c.collectorUid)return res.status(404).json({message:'Assigned cash request not found.'});if(!['collector_assigned','collector_on_the_way'].includes(c.status))return res.status(409).json({message:'Only requests not yet collected can be unassigned.'});const previousCollectorUid=c.collectorUid;c.collectorUid=null;c.status='cash_collection_requested';c.unassignedAt=now();c.unassignedBy=req.user.uid;await db.set(path,c);const payment=await db.get(`payments/${c.paymentId}`);if(payment&&['collector_assigned','collector_on_the_way'].includes(payment.status)){payment.status='cash_collection_requested';await db.set(`payments/${payment.id}`,payment);}await log(req.user,'cash.collector.unassigned',c.id,{previousCollectorUid});res.json({ok:true});}catch(e){next(e);}});r.get('/admin/payment-collectors',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const [users,permissions]=await Promise.all([db.get('users'),db.get('cashCollectors')]);res.json(Object.values(users||{}).filter(u=>u&&u.role!=='super_admin').map(u=>({uid:u.uid,name:u.name||'',mobile:u.mobile||'',gameName:u.gameName||u.ign||'',gameUid:u.gameUid||'',role:u.role||'player',status:u.status||'active',active:permissions?.[u.uid]?permissions[u.uid].active===true:u.role==='payment_collector',assignedAt:permissions?.[u.uid]?.assignedAt||null})));}catch(e){next(e);}});
r.post('/admin/payment-collectors/:uid/role',requireAuth,allow('super_admin'),async(req,res,next)=>{try{const uid=String(req.params.uid),u=await db.get(`users/${uid}`);if(!u||u.role==='super_admin')return res.status(404).json({message:'Player not found.'});if(req.body.active&&u.status!=='active')return res.status(409).json({message:'Only active player accounts can become cash collectors.'});const path=`cashCollectors/${uid}`,current=await db.get(path);if(req.body.active){await db.set(path,{uid,name:u.name||'',active:true,assignedBy:req.user.uid,assignedAt:current?.assignedAt||now(),updatedAt:now()});}else{await db.set(path,{...(current||{}),uid,name:u.name||'',active:false,assignedBy:current?.assignedBy||req.user.uid,assignedAt:current?.assignedAt||now(),revokedBy:req.user.uid,revokedAt:now(),updatedAt:now()});const all=await db.get('cashCollections')||{};for(const c of Object.values(all)){if(c?.collectorUid===uid&&!['verified','cancelled','expired','rejected','cash_received_pending_admin_approval'].includes(c.status)){c.collectorUid=null;c.status='cash_collection_requested';c.unassignedAt=now();c.unassignedReason='collector_access_revoked';await db.set(`cashCollections/${c.id}`,c);const payment=await db.get(`payments/${c.paymentId}`);if(payment&&['collector_assigned','collector_on_the_way'].includes(payment.status)){payment.status='cash_collection_requested';await db.set(`payments/${payment.id}`,payment);}}}}await log(req.user,req.body.active?'cash.collector.assigned':'cash.collector.revoked',uid,{permission:'cash_collector'});res.json({ok:true,active:Boolean(req.body.active),permission:'cash_collector',role:u.role||'player'});}catch(e){next(e);}});
r.get('/collector/access',requireAuth,async(req,res,next)=>{try{res.json({active:await hasCashCollectorAccess(req.user.uid,req.user.role),permission:'cash_collector'});}catch(e){next(e);}});r.get('/collector/assignments',requireAuth,requireCashCollector,async(req,res,next)=>{try{const all=await db.get('cashCollections')||{},users=await db.get('users')||{},tours=await db.get('tournaments')||{};const rows=Object.values(all).filter(c=>c.collectorUid===req.user.uid).map(({secretCodeHash,secretCodeEncrypted,...c})=>({...c,...cashCoordinates(c),locationAvailable:cashCoordinates(c).latitude!==null&&Boolean(c.locationSharedAt),userName:users[c.userUid]?.name||'',mobile:c.contactPhone||users[c.userUid]?.mobile||'',contactPhone:c.contactPhone||'',availableFrom:c.availableFrom||'',availableUntil:c.availableUntil||'',tournamentTitle:tours[c.tournamentId]?.title||''})).sort((a,b)=>(Number(a.queueCreatedAt||a.createdAt)||0)-(Number(b.queueCreatedAt||b.createdAt)||0)||String(a.id).localeCompare(String(b.id)));res.json(rows);}catch(e){next(e);}});
r.get('/collector/collections/:id/location',requireAuth,requireCashCollector,async(req,res,next)=>{try{const c=await db.get(`cashCollections/${req.params.id}`);if(!c||c.collectorUid!==req.user.uid)return res.status(404).json({message:'Assigned collection not found.'});const coords=cashCoordinates(c);if(coords.latitude===null||coords.longitude===null)return res.status(404).json({message:'Location coordinates are missing for this request. Ask the player to share their location again.'});res.json({...coords,accuracy:c.locationAccuracy??null});}catch(e){next(e);}});
r.post('/collector/collections/:id/status',requireAuth,requireCashCollector,async(req,res,next)=>{try{const c=await db.get(`cashCollections/${req.params.id}`);if(!c||c.collectorUid!==req.user.uid)return res.status(404).json({message:'Assigned collection not found.'});if(!['collector_on_the_way'].includes(req.body.status))return res.status(400).json({message:'Invalid collection status.'});c.status=req.body.status;c.updatedAt=now();await db.set(`cashCollections/${c.id}`,c);const payment=await db.get(`payments/${c.paymentId}`);if(payment){payment.status=c.status;await db.set(`payments/${payment.id}`,payment);}await log(req.user,'cash.collection.status',c.id,{status:c.status});res.json({ok:true});}catch(e){next(e);}});
const confirmCashCollection=async(req,res,next)=>{try{
 // Assigned payment collectors and Super Admin self-collection are allowed.
 // The request must still be assigned to the authenticated account.
 if(!(await hasCashCollectorAccess(req.user.uid,req.user.role)))return res.status(403).json({message:'Only an active assigned cash collector or Super Admin can verify cash.'});
 const path=`cashCollections/${req.params.id}`,code=String(req.body.secretCode||'').trim();
 if(!/^\d{6}$/.test(code))return res.status(400).json({message:'Enter the six-digit secret code provided by the user.'});
 const c=await db.get(path);if(!c||c.collectorUid!==req.user.uid)return res.status(404).json({message:'Assigned collection not found.'});
 if(!c.locationSharedAt||!['collector_assigned','collector_on_the_way'].includes(c.status))return res.status(409).json({message:'Collection is not ready for confirmation.'});
 if(c.secretCodeUsedAt||c.verificationClaimId||c.status==='verified')return res.status(409).json({message:'This secret code has already been used.'});
 if(Number(c.secretCodeExpiresAt||c.deadlineAt||0)<=now())return res.status(410).json({message:'Secret code expired. Ask the user to contact the organizer.'});
 if(Number(c.verificationLockedUntil||0)>now())return res.status(429).json({message:'Too many incorrect attempts. Verification is temporarily locked.'});
 if(!safeCodeMatch(code,c.secretCodeHash)){
  const attempts=Number(c.failedAttempts||0)+1,locked=attempts>=5?now()+15*60*1000:0;
  await db.update({[`${path}/failedAttempts`]:attempts,[`${path}/lastFailedAttemptAt`]:now(),[`${path}/verificationLockedUntil`]:locked});
  await log(req.user,'cash.secret_code.failed',c.id,{attempts,locked:Boolean(locked)});
  return res.status(400).json({message:locked?'Incorrect secret code. Verification is locked for 15 minutes.':'Incorrect secret code. Please verify the code with the user.'});
 }
 const payment=await db.get(`payments/${c.paymentId}`),reg=await db.get(`tournamentRegistrations/${c.tournamentId}/${c.registrationId}`);
 if(!payment||!reg)return res.status(404).json({message:'Payment or registration not found.'});
 if(payment.status==='verified'||reg.status==='confirmed')return res.status(409).json({message:'Payment is already confirmed.'});
 if(payment.expiresAt&&payment.expiresAt<now())return res.status(410).json({message:'Cash collection request expired.'});
 const amount=Number(payment.amount);if(!Number.isFinite(amount)||amount<=0)return res.status(409).json({message:'Payment amount is invalid. Contact the Super Admin.'});
 const claimId=crypto.randomUUID();
 const consumed=await db.ref(path).transaction(current=>{
  if(!current)return current;
  const eligible=current.collectorUid===req.user.uid&&['collector_assigned','collector_on_the_way'].includes(current.status);
  if(current.secretCodeUsedAt||current.verificationClaimId||!current.locationSharedAt||!eligible||!safeCodeMatch(code,current.secretCodeHash)||Number(current.secretCodeExpiresAt||current.deadlineAt||0)<=now()||Number(current.verificationLockedUntil||0)>now())return current;
  current.verificationClaimId=claimId;current.secretCodeUsedAt=now();current.status='cash_received_pending_admin_approval';current.collectedAt=now();current.collectedBy=req.user.uid;current.amountReceived=amount;current.collectorConfirmed=true;return current;
 });
 const claimed=consumed.snapshot?.val?.();
 if(!consumed.committed||claimed?.verificationClaimId!==claimId){
  const latest=await db.get(path);let message='This request is no longer eligible for verification. Refresh the Collection Desk.';
  if(!latest)message='Cash collection request was not found.';else if(latest.collectorUid!==req.user.uid)message='This collection is assigned to another collector.';else if(latest.secretCodeUsedAt||latest.verificationClaimId||latest.status==='verified')message='This secret code has already been used.';else if(!safeCodeMatch(code,latest.secretCodeHash))message='Secret code changed. Ask the user to share the current code.';else if(Number(latest.secretCodeExpiresAt||latest.deadlineAt||0)<=now())message='Secret code expired. Ask the user to contact the organizer.';else if(Number(latest.verificationLockedUntil||0)>now())message='Too many incorrect attempts. Verification is temporarily locked.';
  return res.status(409).json({message});
 }
 const stamp=now();
 try{
  await confirmRegistration(reg,payment,req.user);
  await db.update({[`${path}/status`]:'verified',[`${path}/verifiedAt`]:stamp,[`${path}/verifiedBy`]:req.user.uid,[`${path}/registrationConfirmedAt`]:stamp,[`payments/${payment.id}/cashReceivedAt`]:stamp});
 }catch(err){
  await db.update({[`${path}/status`]:'collector_assigned',[`${path}/secretCodeUsedAt`]:null,[`${path}/verificationClaimId`]:null,[`${path}/confirmationErrorAt`]:stamp,[`${path}/confirmationError`]:String(err.message||'Confirmation failed').slice(0,200)});throw err;
 }
 await log(req.user,'cash.secret_code.verified',c.id,{paymentId:payment.id,amount,registrationId:reg.id});
 res.json({ok:true,status:'verified',message:'Cash payment verified. Registration successfully confirmed.'});
 }catch(e){next(e);}};
r.post('/collector/collections/:id/confirm-cash',requireAuth,requireCashCollector,confirmCashCollection);
r.get('/admin/payment-settings',requireAuth,allow('super_admin'),async(req,res,next)=>{try{res.json(await db.get('paymentSettings')||{});}catch(e){next(e);}});
r.put('/admin/payment-settings',requireAuth,allow('super_admin'),async(req,res,next)=>{try{
 const qrCodeUrl=String(req.body.qrCodeUrl||'').trim();if(qrCodeUrl&&!/^https:\/\//i.test(qrCodeUrl))return res.status(400).json({message:'QR code must use an HTTPS image URL.'});
 const incoming=req.body.serviceArea||{},old=await db.get('paymentSettings')||{},previous=old.serviceArea||{};
 const originalBoundary=normalizeBoundaryInput(incoming.originalBoundary??previous.originalBoundary??null),expandedBoundary=normalizeBoundaryInput(incoming.expandedBoundary??previous.expandedBoundary??null);
 if(originalBoundary&&!validBoundary(originalBoundary))return res.status(400).json({message:'Original boundary must be a valid GeoJSON Polygon or MultiPolygon.'});
 if(expandedBoundary&&!validBoundary(expandedBoundary))return res.status(400).json({message:'Expanded boundary must be a valid GeoJSON Polygon or MultiPolygon.'});
 const bufferMeters=Math.min(1000,Math.max(500,Number(incoming.bufferMeters)||750));
 if(req.body.cashCollectionEnabled===true&&!expandedBoundary)return res.status(400).json({message:'Import or draw the expanded Champdani service boundary before enabling cash collection.'});
 const serviceArea={originalBoundary,expandedBoundary,bufferMeters,source:String(incoming.source||previous.source||'admin-import'),updatedAt:now()};
 const onlineExpiryMinutes=Math.min(1440,Math.max(5,Number(req.body.onlineExpiryMinutes)||30));
 const settings={...old,qrCodeUrl,upiInstructions:String(req.body.upiInstructions||'').slice(0,500),supportContact:String(req.body.supportContact||'').slice(0,80),cashCollectionEnabled:req.body.cashCollectionEnabled===true,onlineExpiryMinutes,cashExpiryHours:24,serviceArea,updatedAt:now(),updatedBy:req.user.uid};
 await db.set('paymentSettings',settings);await log(req.user,'payment.settings.update','paymentSettings',{bufferMeters,cashCollectionEnabled:settings.cashCollectionEnabled});res.json(settings);
 }catch(e){next(e);}});

export default r;
