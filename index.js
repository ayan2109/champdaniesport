import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import { env, findShadowedEnvKeys } from './config/env.js';
import { buildCorsOptions } from './config/cors.js';
import authRoutes from './routes/auth.js';
import adminSessionRoutes from './routes/adminSession.js';
import platformRoutes from './routes/platform.js';
import scoringRoutes from './routes/scoring.js';
import webPushRoutes from './routes/webPush.js';
import { firebaseReady } from './config/firebase.js';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', env.nodeEnv === 'production' ? 1 : false);
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// Must run before routes/rate limits so browser preflight OPTIONS requests pass.
app.use(cors(buildCorsOptions(env.clientOrigin)));

app.use(express.json({ limit: '3mb' }));
app.use('/api', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 250,
  standardHeaders: true,
  legacyHeaders: false
}));
app.get('/api/health', (_, res) => res.json({
  ok: true,
  service: 'champdani-esports-api',
  dependencies: { firebaseAdmin: firebaseReady },
  time: Date.now()
}));
app.use('/api/admin-session', adminSessionRoutes);
app.use('/api/public/registrations', rateLimit({windowMs:60*60*1000,limit:10,standardHeaders:true,legacyHeaders:false}));
app.use('/api/auth', rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false
}), authRoutes);
// Scoring routes are a separate router and must be mounted explicitly.
// Without this mount, /scoring/* and /admin/scoring/* return 404, which
// leaves the scoring team picker empty and hides tournament leaderboards.
app.use('/api', scoringRoutes);
app.use('/api', webPushRoutes);
app.use('/api', platformRoutes);
app.use((req, res) => res.status(404).json({ message: 'Endpoint not found.' }));
app.use((err, req, res, next) => {
  console.error('[API]', err);
  res.status(err.status || 500).json({
    message: err.status ? err.message : 'An unexpected server error occurred.',
    ...(err.retryAfter ? { retryAfter: err.retryAfter } : {})
  });
});

app.listen(env.port, '0.0.0.0', () => {
  console.log(`CHAMPDANI eSPORTS API listening on ${env.port}`);
  console.log(`[OTP] Delivery channel: ${env.otpDelivery}; template: ${env.whatsappOtpTemplateName}; language: ${env.whatsappOtpLanguageCode} (template from ${env.whatsappOtpTemplateNameSource}, language from ${env.whatsappOtpLanguageCodeSource})`);
  const shadowed=findShadowedEnvKeys();
  if(shadowed.length)console.warn(`[OTP] WARNING: these server/.env keys are overridden by OS/shell environment variables and the .env value is ignored: ${shadowed.join(', ')}`);
});
