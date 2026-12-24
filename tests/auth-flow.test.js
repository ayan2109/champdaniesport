import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {createAuthRouter,normalizeMobile} from '../routes/auth.js';
import {createOtpService,RESEND_COOLDOWN_MS} from '../services/otpCore.js';
import {createFakeDb} from './helpers/fakeDb.js';

function fakeAuthAdmin(){
  const users=new Map(); let n=0; const a={users,failTokenOnce:false,createCalls:0,
    async createUser({phoneNumber,displayName}){a.createCalls++;if([...users.values()].some(u=>u.phoneNumber===phoneNumber))throw Object.assign(new Error('exists'),{code:'auth/phone-number-already-exists'});const uid=`uid${++n}`;const u={uid,phoneNumber,displayName};users.set(uid,u);return u;},
    async getUserByPhoneNumber(p){const u=[...users.values()].find(x=>x.phoneNumber===p);if(!u)throw Object.assign(new Error('nf'),{code:'auth/user-not-found'});return u;},
    async updateUser(uid,p){Object.assign(users.get(uid),p);},
    async deleteUser(uid){users.delete(uid);},
    async createCustomToken(uid){if(a.failTokenOnce){a.failTokenOnce=false;throw new Error('token service down');}return`custom-token-for-${uid}`;}};
  return a;
}
async function harness(){
  const db=createFakeDb(),authAdmin=fakeAuthAdmin(),clock={t:5_000_000},sent=[];
  const otp=createOtpService({db,secret:()=>'s'.repeat(40),now:()=>clock.t,deliver:async d=>{sent.push(d.otp);return{channel:'test'};}});
  const app=express();app.use(express.json());app.use('/api/auth',createAuthRouter({authAdmin,db,otp}));
  app.use((e,req,res,next)=>res.status(e.status||500).json({message:e.message}));
  const server=await new Promise(r=>{const s=app.listen(0,()=>r(s));});
  const base=`http://127.0.0.1:${server.address().port}/api/auth`;
  const post=async(p,b)=>{const r=await fetch(base+p,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)});return{status:r.status,body:await r.json()};};
  return{db,authAdmin,clock,sent,post,close:()=>server.close()};
}
const MOBILE='9163517216',E164='+919163517216';
async function verified(h,purpose,mobile=MOBILE){const s=await h.post('/otp/send',{mobile,purpose});assert.equal(s.status,200);assert.ok(!JSON.stringify(s.body).includes(h.sent.at(-1)),'OTP must never be in the response');const v=await h.post('/otp/verify',{mobile,purpose,otp:h.sent.at(-1)});assert.equal(v.status,200);return v.body.ticket;}

test('normalizeMobile handles +91 / spaces / bare numbers',()=>{
  for(const v of['9163517216','+91 91635 17216','919163517216','+919163517216','(91635)-17216'])assert.equal(normalizeMobile(v),E164);
  assert.equal(normalizeMobile('12345'),null);
});

test('5/6/7/8. register: OTP -> ticket -> Firebase user + custom token + profile in RTDB',async()=>{
  const h=await harness();try{
    const ticket=await verified(h,'player-register');
    const r=await h.post('/register',{ticket,name:'Test Player',ffName:'TP',ffUid:'123'});
    assert.equal(r.status,201);assert.equal(r.body.success,true);
    assert.match(r.body.customToken,/^custom-token-for-/);
    assert.deepEqual(r.body.user,{uid:r.body.user.uid,phoneNumber:E164});
    const uid=r.body.user.uid;
    assert.equal(h.authAdmin.users.get(uid).phoneNumber,E164);
    assert.equal((await h.db.get(`users/${uid}`)).role,'player');
    assert.equal((await h.db.get(`publicPlayers/${uid}`)).name,'Test Player');
    assert.equal(await h.db.get(`mobileLookups/${E164}`),uid);
    assert.equal(r.body.profile.mobile,undefined);
  }finally{h.close();}
});
test('12. replayed ticket / duplicate register requests create exactly one user',async()=>{
  const h=await harness();try{
    const ticket=await verified(h,'player-register');
    const rs=await Promise.all([1,2,3].map(()=>h.post('/register',{ticket,name:'Dup Player'})));
    assert.equal(rs.filter(x=>x.status===201).length,1);assert.equal(h.authAdmin.users.size,1);
    const again=await h.post('/register',{ticket,name:'Dup Player'});assert.equal(again.status,400);
    const resend=await h.post('/otp/send',{mobile:MOBILE,purpose:'player-register'});assert.equal(resend.status,409);
  }finally{h.close();}
});
test('register with a forged/unknown ticket or client-supplied phone is rejected',async()=>{
  const h=await harness();try{
    assert.equal((await h.post('/register',{ticket:'abc.def',name:'X Y',mobile:E164})).status,400);
    assert.equal((await h.post('/register',{name:'X Y',mobile:E164,verified:true})).status,400);
    assert.equal(h.authAdmin.users.size,0);
  }finally{h.close();}
});
test('wrong purpose ticket cannot register',async()=>{
  const h=await harness();try{
    h.db.set(`mobileLookups/${E164}`,'u0');await h.db.set('users/u0',{uid:'u0',status:'active',role:'player'});
    const loginTicket=await verified(h,'player-login');
    assert.equal((await h.post('/register',{ticket:loginTicket,name:'X Y'})).status,400);
  }finally{h.close();}
});
test('9. login existing user -> custom token for SAME uid, no new Firebase user',async()=>{
  const h=await harness();try{
    const reg=await h.post('/register',{ticket:await verified(h,'player-register'),name:'Login Person'});
    h.clock.t+=RESEND_COOLDOWN_MS+1;
    const before=h.authAdmin.createCalls;
    const ticket=await verified(h,'player-login');
    const l=await h.post('/login',{ticket});
    assert.equal(l.status,200);assert.equal(l.body.customToken,`custom-token-for-${reg.body.user.uid}`);
    assert.equal(h.authAdmin.createCalls,before);assert.equal(h.authAdmin.users.size,1);
    assert.equal((await h.post('/login',{ticket})).status,400); // replay
  }finally{h.close();}
});
test('10. login for an unregistered number: no OTP, no account created',async()=>{
  const h=await harness();try{
    assert.equal((await h.post('/otp/send',{mobile:'9000000000',purpose:'player-login'})).status,404);
    assert.equal(h.sent.length,0);assert.equal(h.authAdmin.users.size,0);
  }finally{h.close();}
});
test('suspended account cannot log in; admin login requires super_admin',async()=>{
  const h=await harness();try{
    const reg=await h.post('/register',{ticket:await verified(h,'player-register'),name:'Sus Pended'});
    const u=await h.db.get(`users/${reg.body.user.uid}`);await h.db.set(`users/${reg.body.user.uid}`,{...u,status:'suspended'});h.clock.t+=RESEND_COOLDOWN_MS+1;
    assert.equal((await h.post('/login',{ticket:await verified(h,'player-login')})).status,403);
    await h.db.set(`users/${reg.body.user.uid}`,{...u,status:'active'});h.clock.t+=RESEND_COOLDOWN_MS+1;
    assert.equal((await h.post('/admin/login',{ticket:await verified(h,'admin-login')})).status,403);
  }finally{h.close();}
});
test('server-side failure after consuming ticket: nothing left behind and ticket can be retried',async()=>{
  const h=await harness();try{
    const ticket=await verified(h,'player-register');h.authAdmin.failTokenOnce=true;
    const bad=await h.post('/register',{ticket,name:'Retry Me'});assert.equal(bad.status,500);
    assert.equal(h.authAdmin.users.size,0);assert.equal(await h.db.get(`mobileLookups/${E164}`),null);
    const ok=await h.post('/register',{ticket,name:'Retry Me'});assert.equal(ok.status,201);assert.equal(h.authAdmin.users.size,1);
  }finally{h.close();}
});
test('orphaned Firebase Auth user (from an earlier failed attempt) is adopted, not duplicated',async()=>{
  const h=await harness();try{
    await h.authAdmin.createUser({phoneNumber:E164});
    const r=await h.post('/register',{ticket:await verified(h,'player-register'),name:'Orphan Adopt'});
    assert.equal(r.status,201);assert.equal(h.authAdmin.users.size,1);assert.equal(r.body.user.uid,'uid1');
  }finally{h.close();}
});
test('invalid OTP / expired OTP through the API',async()=>{
  const h=await harness();try{
    await h.post('/otp/send',{mobile:MOBILE,purpose:'player-register'});
    const wrong=h.sent.at(-1)==='000000'?'111111':'000000';
    assert.equal((await h.post('/otp/verify',{mobile:MOBILE,purpose:'player-register',otp:wrong})).status,400);
    h.clock.t+=5*60*1000+1;
    const e=await h.post('/otp/verify',{mobile:MOBILE,purpose:'player-register',otp:h.sent.at(-1)});
    assert.equal(e.status,400);assert.match(e.body.message,/expired/i);
  }finally{h.close();}
});
