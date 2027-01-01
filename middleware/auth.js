import {authAdmin,db} from '../config/firebase.js';
import {verifyAdminToken} from '../services/adminSession.js';
export async function requireAuth(req,res,next){
 try{
  const token=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  if(!token)return res.status(401).json({message:'Authentication required.'});
  const adminProfile=await verifyAdminToken(token);
  if(adminProfile){req.user=adminProfile;req.adminSession=true;return next();}
  if(!authAdmin)return res.status(401).json({message:'Authentication required.'});
  const decoded=await authAdmin.verifyIdToken(token);
  const profile=await db.get(`users/${decoded.uid}`);
  if(!profile||profile.status!=='active')return res.status(403).json({message:'Account is unavailable.'});
  req.user={...profile,uid:decoded.uid};req.adminSession=false;next();
 }catch{return res.status(401).json({message:'Your session is invalid. Please sign in again.'});}
}
export async function optionalAuth(req,res,next){
 try{
  const token=(req.headers.authorization||'').replace(/^Bearer\s+/i,'');
  if(token&&authAdmin){
   const decoded=await authAdmin.verifyIdToken(token);
   const profile=await db.get(`users/${decoded.uid}`);
   if(profile?.status==='active')req.user={...profile,uid:decoded.uid};
  }
 }catch{/* Public reads remain available when an optional session is stale. */}
 next();
}
export const allow=(...roles)=>(req,res,next)=>roles.includes(req.user?.role)&&(!roles.includes('super_admin')||req.adminSession===true)?next():res.status(403).json({message:'You do not have permission for this action.'});
