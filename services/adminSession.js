import crypto from 'node:crypto';
import {env} from '../config/env.js';
import {db} from '../config/firebase.js';

const encode=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
const sign=value=>crypto.createHmac('sha256',env.adminSessionSecret).update(value).digest('base64url');
const safeEqual=(a,b)=>{
  const left=Buffer.from(String(a||'')),right=Buffer.from(String(b||''));
  return left.length===right.length&&crypto.timingSafeEqual(left,right);
};
export function issueAdminToken(user){
  if(!env.adminSessionSecret||env.adminSessionSecret.length<32)throw Object.assign(new Error('ADMIN_SESSION_SECRET must contain at least 32 characters.'),{status:503});
  const payload=encode({sub:user.uid,role:'super_admin',name:user.name||'Super Admin',iat:Date.now(),exp:Date.now()+env.adminSessionTtlSeconds*1000});
  const body=`${payload}.${sign(payload)}`;
  return body;
}
export async function verifyAdminToken(token){
  if(!env.adminSessionSecret||env.adminSessionSecret.length<32)return null;
  const [payload,signature,extra]=String(token||'').split('.');
  if(!payload||!signature||extra)return null;
  if(!safeEqual(sign(payload),signature))return null;
  try{
    const data=JSON.parse(Buffer.from(payload,'base64url').toString('utf8'));
    if(data.role!=='super_admin'||!data.sub||Number(data.exp)<=Date.now())return null;
    const profile=await db.get(`users/${data.sub}`);
    if(!profile||profile.role!=='super_admin'||profile.status!=='active')return null;
    return {...profile,uid:data.sub,role:'super_admin'};
  }catch{return null;}
}
export async function authenticateAdminCredentials(username,password){
  if(!env.adminLoginUsername||!env.adminLoginPassword||!env.adminSessionSecret||env.adminSessionSecret.length<32){
    throw Object.assign(new Error('Admin login is not configured. Set ADMIN_LOGIN_USERNAME, ADMIN_LOGIN_PASSWORD and ADMIN_SESSION_SECRET in Railway.'),{status:503});
  }
  if(!safeEqual(username,env.adminLoginUsername)||!safeEqual(password,env.adminLoginPassword))return null;
  const users=await db.get('users')||{};
  const admin=Object.values(users).find(user=>user?.role==='super_admin'&&user?.status==='active');
  if(!admin)return null;
  return {...admin,uid:admin.uid||Object.keys(users).find(key=>users[key]===admin)};
}
