import {db} from '../config/firebase.js';
import {env} from '../config/env.js';
import {createOtpDelivery} from './otpDelivery.js';
import {createOtpService} from './otpCore.js';

const secret = () => {
  if (env.otpSecret && env.otpSecret.length >= 32) return env.otpSecret;
  if (env.nodeEnv === 'production') throw new Error('Configure OTP_SECRET with at least 32 characters.');
  return 'champdani-esports-development-secret-change-me';
};

const deliverOtp = createOtpDelivery({config:env});
export const {sendOtp, verifyOtp, consumeTicket, restoreTicket} = createOtpService({db, secret, deliver: deliverOtp});
