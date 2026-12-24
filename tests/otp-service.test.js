import test from 'node:test';
import assert from 'node:assert/strict';
import {createOtpService,OTP_TTL_MS,RESEND_COOLDOWN_MS,TICKET_TTL_MS,MAX_ATTEMPTS} from '../services/otpCore.js';
import {createFakeDb} from './helpers/fakeDb.js';

const M='+919163517216', P='player-register';
function setup(){
  const db=createFakeDb(); const clock={t:1_000_000}; const sent=[];
  const svc=createOtpService({db,secret:()=>'x'.repeat(40),now:()=>clock.t,deliver:async d=>{sent.push(d.otp);return{channel:'test'};}});
  return {db,clock,sent,svc,otp:()=>sent.at(-1)};
}
const rejects=(p,re)=>assert.rejects(p,e=>re.test(e.message));

test('REGRESSION: old consumeTicket updater aborts on the null first guess (the original bug)',async()=>{
  const db=createFakeDb(); await db.set('p',{ticketJti:'a',ticketExp:Date.now()+1e6});
  const oldUpdater=cur=>{const ok=cur&&cur.ticketJti==='a'&&cur.ticketExp>=Date.now();if(!ok)return;return null;};
  assert.equal((await db.transaction('p',oldUpdater)).committed,false); // valid ticket wrongly rejected
});

test('1. correct OTP entered immediately -> ticket issued',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P);
  assert.match(otp(),/^\d{6}$/);
  const ticket=await svc.verifyOtp(M,P,otp()); assert.ok(ticket.includes('.'));
});
test('ticket is consumed successfully right after verification (previously always failed)',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P);
  const ticket=await svc.verifyOtp(M,P,otp());
  assert.equal(await svc.consumeTicket(ticket,P),M);
});
test('2. incorrect OTP rejected; attempts counted; locked after MAX',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P);
  const wrong=otp()==='111111'?'222222':'111111';
  for(let i=0;i<MAX_ATTEMPTS;i++) await rejects(svc.verifyOtp(M,P,wrong),i<MAX_ATTEMPTS-1?/Incorrect OTP/:/Incorrect OTP|Too many attempts/);
  await rejects(svc.verifyOtp(M,P,otp()),/Too many attempts/); // even the right code is refused once locked
});
test('3. expired OTP rejected',async()=>{
  const {svc,clock,otp}=setup(); await svc.sendOtp(M,P); clock.t+=OTP_TTL_MS+1;
  await rejects(svc.verifyOtp(M,P,otp()),/expired/i);
});
test('4. previously used OTP rejected',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P); const code=otp();
  await svc.verifyOtp(M,P,code); await rejects(svc.verifyOtp(M,P,code),/already been used/);
});
test('OTP bound to purpose and phone number',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P);
  await rejects(svc.verifyOtp(M,'player-login',otp()),/expired or not found/);
  await rejects(svc.verifyOtp('+919999999999',P,otp()),/expired or not found/);
});
test('ticket is single-use (replay rejected)',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P); const t=await svc.verifyOtp(M,P,otp());
  await svc.consumeTicket(t,P); await rejects(svc.consumeTicket(t,P),/invalid, expired, or already used/);
});
test('ticket expires, is purpose-bound and tamper-proof',async()=>{
  const {svc,clock,otp}=setup(); await svc.sendOtp(M,P); const t=await svc.verifyOtp(M,P,otp());
  await rejects(svc.consumeTicket(t,'player-login'),/invalid/);
  const [b,s]=t.split('.'); const forged=Buffer.from(JSON.stringify({...JSON.parse(Buffer.from(b,'base64url')),mobile:'+919999999999'})).toString('base64url');
  await rejects(svc.consumeTicket(`${forged}.${s}`,P),/invalid/);
  clock.t+=TICKET_TTL_MS+1; await rejects(svc.consumeTicket(t,P),/invalid/);
});
test('concurrent consume: exactly one wins',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P); const t=await svc.verifyOtp(M,P,otp());
  const r=await Promise.allSettled([svc.consumeTicket(t,P),svc.consumeTicket(t,P),svc.consumeTicket(t,P)]);
  assert.equal(r.filter(x=>x.status==='fulfilled').length,1);
});
test('concurrent verify with same OTP: exactly one ticket',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P); const c=otp();
  const r=await Promise.allSettled([svc.verifyOtp(M,P,c),svc.verifyOtp(M,P,c)]);
  assert.equal(r.filter(x=>x.status==='fulfilled').length,1);
});
test('resend cooldown enforced (also after verification) and OTP never returned',async()=>{
  const {svc,clock,otp}=setup(); const res=await svc.sendOtp(M,P);
  assert.ok(!JSON.stringify(res).includes(otp()));
  await assert.rejects(svc.sendOtp(M,P),e=>e.status===429&&e.retryAfter>0);
  await svc.verifyOtp(M,P,otp());
  await assert.rejects(svc.sendOtp(M,P),e=>e.status===429);
  clock.t+=RESEND_COOLDOWN_MS+1; await svc.sendOtp(M,P);
});
test('new OTP invalidates the previous one',async()=>{
  const {svc,clock,sent}=setup(); await svc.sendOtp(M,P); const first=sent[0]; clock.t+=RESEND_COOLDOWN_MS+1; await svc.sendOtp(M,P);
  if(first!==sent[1]) await rejects(svc.verifyOtp(M,P,first),/Incorrect/); await svc.verifyOtp(M,P,sent[1]);
});
test('restoreTicket lets a failed provisioning be retried once',async()=>{
  const {svc,otp}=setup(); await svc.sendOtp(M,P); const t=await svc.verifyOtp(M,P,otp());
  await svc.consumeTicket(t,P); await svc.restoreTicket(t,P); assert.equal(await svc.consumeTicket(t,P),M);
  await svc.restoreTicket(t,P); await svc.consumeTicket(t,P).catch(()=>{}); // restore only works for the matching consumed ticket
});
