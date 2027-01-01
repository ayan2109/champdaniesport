import dotenv from 'dotenv';
import {fileURLToPath} from 'node:url';

// Resolve the backend env file relative to this module so both
// `npm run server:dev` from the root and `npm run dev` inside /server work.
dotenv.config({path:fileURLToPath(new URL('../.env',import.meta.url))});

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
  whatsappOtpTemplateName:process.env.WHATSAPP_OTP_TEMPLATE_NAME||'champdaniesports_otp',
  whatsappOtpLanguageCode:process.env.WHATSAPP_OTP_LANGUAGE_CODE||'en',
  whatsappGraphApiVersion:process.env.WHATSAPP_GRAPH_API_VERSION||'v23.0',
  smsApiUrl:process.env.SMS_API_URL,
  smsApiKey:process.env.SMS_API_KEY,
  smsSenderId:process.env.SMS_SENDER_ID
};
