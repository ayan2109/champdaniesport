import admin from 'firebase-admin';import {env} from './env.js';
if(!env.firebaseClientEmail||!env.firebasePrivateKey){if(env.nodeEnv==='production')throw new Error('Firebase Admin credentials are required.');console.warn('[Firebase] Admin credentials missing. API will start, but database/auth routes require server/.env.');}
if(!admin.apps.length&&env.firebaseClientEmail&&env.firebasePrivateKey){admin.initializeApp({credential:admin.credential.cert({projectId:env.firebaseProjectId,clientEmail:env.firebaseClientEmail,privateKey:env.firebasePrivateKey.replace(/\\n/g,'\n')}),databaseURL:env.firebaseDatabaseUrl,storageBucket:env.firebaseStorageBucket});}
export const firebaseReady=Boolean(admin.apps.length);
export const storageBucket=admin.apps.length?admin.storage().bucket():null;
export const authAdmin=admin.apps.length?admin.auth():null;const root=()=>admin.apps.length?admin.database().ref('champdaniEsports'):null;
export const db={ref(path=''){const r=root();if(!r)throw new Error('Firebase Admin is not configured.');return path?r.child(path):r;},async get(p){const s=await this.ref(p).get();return s.exists()?s.val():null;},async set(p,v){await this.ref(p).set(v);},async update(v){await this.ref().update(v);},async remove(p){await this.ref(p).remove();},async transaction(p,fn){return this.ref(p).transaction(fn);},key(){return this.ref().push().key;}};
