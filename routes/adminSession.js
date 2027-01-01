import {Router} from 'express';
import rateLimit from 'express-rate-limit';
import {authenticateAdminCredentials,issueAdminToken,verifyAdminToken} from '../services/adminSession.js';

const r=Router();
const loginLimit=rateLimit({windowMs:15*60*1000,limit:8,standardHeaders:true,legacyHeaders:false,message:{message:'Too many admin login attempts. Please try again later.'}});
r.post('/login',loginLimit,async(req,res,next)=>{
  try{
    const username=String(req.body?.username||'').slice(0,128);
    const password=String(req.body?.password||'').slice(0,256);
    if(!username||!password)return res.status(400).json({message:'Username and password are required.'});
    const user=await authenticateAdminCredentials(username,password);
    if(!user)return res.status(401).json({message:'Invalid admin credentials or admin account unavailable.'});
    const token=issueAdminToken(user);
    res.json({token,expiresIn:undefined,profile:{uid:user.uid,name:user.name||'Super Admin',role:'super_admin',status:'active'}});
  }catch(error){next(error);}
});
r.get('/session',async(req,res)=>{
  const token=String(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  const profile=await verifyAdminToken(token);
  if(!profile)return res.status(401).json({message:'Admin session expired. Please sign in again.'});
  res.json({profile:{uid:profile.uid,name:profile.name||'Super Admin',role:'super_admin'}});
});
export default r;
