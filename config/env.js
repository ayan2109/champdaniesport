import dotenv from 'dotenv';
import fs from 'node:fs';
import {fileURLToPath} from 'node:url';

// Resolve the backend env file relative to this module so both
// `npm run server:dev` from the root and `npm run dev` inside /server work.
const envFilePath=fileURLToPath(new URL('../.env',import.meta.url));
dotenv.config({path:envFilePath});

// WhatsApp template settings. The canonical names are *_TEMPLATE_NAME and
// *_LANGUAGE_CODE; the shorter *_TEMPLATE / *_LANGUAGE names (used by an older
// root .env.example) are accepted as aliases so a value is never silently ignored.
// The language code must be the exact Meta locale of the template translation
// (a template shown as "English" in WhatsApp Manager is `en`, not `en_US`).
export function resolveWhatsappTemplateConfig(source=process.env){
  const pick=(...names)=>{
    for(const name of names){
      const value=String(source[name]??'').trim();
      if(value)return {value,name};
    }
    return {value:'',name:null};
  };
  const template=pick('WHATSAPP_OTP_TEMPLATE_NAME','WHATSAPP_OTP_TEMPLATE');
  const language=pick('WHATSAPP_OTP_LANGUAGE_CODE','WHATSAPP_OTP_LANGUAGE');
  return {
    templateName:template.value||'champdaniesports_otp',
    templateNameSource:template.name||'default',
    languageCode:language.value||'en',
    languageCodeSource:language.name||'default'
  };
}
const whatsappTemplate=resolveWhatsappTemplateConfig();

// Diagnostics only (names, never values): dotenv does NOT override variables that
// already exist in the OS/shell environment, which silently masks edits to .env.
export function findShadowedEnvKeys(){
  try{
    const parsed=dotenv.parse(fs.readFileSync(envFilePath));
    return Object.keys(parsed).filter(k=>k.startsWith('WHATSAPP_')||k==='OTP_DELIVERY').filter(k=>process.env[k]!==parsed[k]);
  }catch{return [];}
}

export const env={
  nodeEnv:process.env.NODE_ENV||'development',
  port:Number(process.env.PORT||5000),
  clientOrigin:process.env.CLIENT_ORIGIN||'http://localhost:5173',
  webPushSiteUrl:process.env.WEB_PUSH_SITE_URL||'https://champdaniesport.web.app',
  firebaseProjectId:process.env.FIREBASE_PROJECT_ID||'champdaniesport',
  firebaseClientEmail:process.env.FIREBASE_CLIENT_EMAIL,
  firebasePrivateKey:process.env.FIREBASE_PRIVATE_KEY,
  firebaseDatabaseUrl:process.env.FIREBASE_DATABASE_URL||'https://champdaniesport-default-rtdb.firebaseio.com',
  firebaseStorageBucket:process.env.FIREBASE_STORAGE_BUCKET||'champdaniesport.firebasestorage.app',
  cloudinaryCloudName:process.env.CLOUDINARY_CLOUD_NAME,
  cloudinaryApiKey:process.env.CLOUDINARY_API_KEY,
  cloudinaryApiSecret:process.env.CLOUDINARY_API_SECRET,
  cloudinaryFolder:process.env.CLOUDINARY_PAYMENT_FOLDER||'champdani/payment-receipts',
  otpSecret:process.env.OTP_HMAC_SECRET||process.env.OTP_SECRET,
  cashCodeEncryptionKey:process.env.CASH_CODE_ENCRYPTION_KEY,
  otpDelivery:process.env.OTP_DELIVERY||'whatsapp',
  whatsappPhoneNumberId:process.env.WHATSAPP_PHONE_NUMBER_ID,
  whatsappAccessToken:process.env.WHATSAPP_ACCESS_TOKEN,
  whatsappOtpTemplateName:whatsappTemplate.templateName,
  whatsappOtpTemplateNameSource:whatsappTemplate.templateNameSource,
  whatsappOtpLanguageCode:whatsappTemplate.languageCode,
  whatsappOtpLanguageCodeSource:whatsappTemplate.languageCodeSource,
  whatsappGraphApiVersion:process.env.WHATSAPP_GRAPH_API_VERSION||'v23.0',
  smsApiUrl:process.env.SMS_API_URL,
  smsApiKey:process.env.SMS_API_KEY,
  smsSenderId:process.env.SMS_SENDER_ID
};
