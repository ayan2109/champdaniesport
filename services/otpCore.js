import crypto from 'node:crypto';

export const OTP_TTL_MS = 5 * 60 * 1000;
export const RESEND_COOLDOWN_MS = 60 * 1000;
export const MAX_ATTEMPTS = 5;
export const TICKET_TTL_MS = 600000;
export const PURPOSES = new Set(['player-register', 'player-login', 'admin-login']);

const httpError = (message, status = 400, extra = {}) => Object.assign(new Error(message), { status, ...extra });

/**
 * Jupiter-style OTP lifecycle, adapted for CHAMPDANI eSPORTS.
 * OTP records live under the Champdani Firebase namespace via the injected db wrapper.
 * A successful OTP verification replaces the OTP hash with a short-lived ticket JTI.
 * Ticket consumption is performed on the ticketJti child path, matching Jupiter's
 * known-working transaction pattern (including the initial-null local-cache retry).
 */
export function createOtpService({ db, secret, deliver, now = () => Date.now() }) {
  const hmac = value => crypto.createHmac('sha256', secret()).update(value).digest('hex');
  const safeEqual = (a, b) => {
    const left = Buffer.from(String(a || ''));
    const right = Buffer.from(String(b || ''));
    return left.length === right.length && crypto.timingSafeEqual(left, right);
  };
  const key = (mobile, purpose) => crypto.createHash('sha256').update(`${purpose}|${mobile}`).digest('hex');
  const pathFor = (mobile, purpose) => `auth/otp/${key(mobile, purpose)}`;
  const digest = (mobile, purpose, otp) => hmac(`${mobile}|${purpose}|${otp}`);

  async function sendOtp(mobile, purpose) {
    if (!PURPOSES.has(purpose)) throw httpError('Invalid OTP purpose.');
    const path = pathFor(mobile, purpose);
    const previous = await db.get(path);
    const t = now();
    if (previous?.sentAt && t - previous.sentAt < RESEND_COOLDOWN_MS) {
      const retryAfter = Math.ceil((RESEND_COOLDOWN_MS - (t - previous.sentAt)) / 1000);
      throw httpError('Please wait before requesting another OTP.', 429, { retryAfter });
    }
    const otp = String(crypto.randomInt(100000, 1000000));
    await db.set(path, {
      hash: digest(mobile, purpose, otp),
      sentAt: t,
      expiresAt: t + OTP_TTL_MS,
      attempts: 0
    });
    try {
      const delivery = await deliver({ mobile, purpose, otp, ttlMinutes: 5 });
      return { expiresInSeconds: 300, resendAfterSeconds: 60, delivery: delivery.channel };
    } catch (error) {
      await db.remove(path).catch(() => {});
      throw error;
    }
  }

  async function verifyOtp(mobile, purpose, otp) {
    if (!PURPOSES.has(purpose) || !/^\d{6}$/.test(String(otp || ''))) {
      throw httpError('Enter a valid 6-digit OTP.');
    }
    const path = pathFor(mobile, purpose);
    const t = now();
    const jti = crypto.randomBytes(24).toString('hex');
    const exp = t + TICKET_TTL_MS;
    const expected = digest(mobile, purpose, otp);
    const result = await db.transaction(path, current => {
      // A null local-cache guess must be returned (not undefined), allowing RTDB
      // to compare with the server value and retry the updater with that value.
      if (!current) return current;
      if (!current.hash || Number(current.expiresAt) < t || (current.attempts || 0) >= MAX_ATTEMPTS) return undefined;
      if (safeEqual(current.hash, expected)) {
        return { ticketJti: jti, ticketExp: exp, sentAt: current.sentAt };
      }
      return { ...current, attempts: (current.attempts || 0) + 1 };
    });
    if (result.committed && result.snapshot.val()?.ticketJti === jti) {
      const body = Buffer.from(JSON.stringify({ mobile, purpose, jti, exp })).toString('base64url');
      return `${body}.${hmac(body)}`;
    }
    const latest = await db.get(path);
    if (!latest?.hash && (latest?.ticketJti || latest?.ticketExp)) throw httpError('This OTP has already been used. Request a new one.');
    if (!latest?.hash || Number(latest.expiresAt) < t) throw httpError('OTP expired or not found. Request a new one.');
    if ((latest.attempts || 0) >= MAX_ATTEMPTS) throw httpError('Too many attempts. Request a new OTP.', 429);
    throw httpError('Incorrect OTP.');
  }

  function parseTicket(ticket, purpose) {
    const [body, signature, ...extra] = String(ticket || '').split('.');
    if (!body || !signature || extra.length || !safeEqual(signature, hmac(body))) throw new Error('bad-signature');
    let payload;
    try { payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }
    catch { throw new Error('malformed-payload'); }
    if (!payload?.mobile || !payload?.jti || payload.purpose !== purpose) throw new Error('wrong-purpose');
    if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) < now()) throw new Error('ticket-expired');
    return payload;
  }

  async function consumeTicket(ticket, purpose) {
    try {
      const payload = parseTicket(ticket, purpose);
      const path = pathFor(payload.mobile, purpose);
      const t = now();
      const parent = await db.get(path);
      if (!parent || parent.ticketJti !== payload.jti || Number(parent.ticketExp) < t) throw new Error('ticket-not-current');

      // Important: returning null (not undefined) for the initial null cache guess
      // lets Firebase compare with server state and invoke the updater again.
      const consumedMarker = `__CONSUMED__:${payload.jti}`;
      const result = await db.transaction(`${path}/ticketJti`, current => {
        if (current === payload.jti) return consumedMarker;
        if (current == null) return null;
        return undefined;
      });
      if (!result.committed || result.snapshot.val() !== consumedMarker) throw new Error('ticket-not-current');
      return payload.mobile;
    } catch (error) {
      throw httpError('Verification ticket is invalid, expired, or already used. Please request a new OTP.', 400, { reason: error.message });
    }
  }

  async function restoreTicket(ticket, purpose) {
    try {
      const payload = parseTicket(ticket, purpose);
      const path = pathFor(payload.mobile, purpose);
      const parent = await db.get(path);
      if (!parent || Number(parent.ticketExp) < now()) return;
      // Restore only this ticket's consumed marker; never overwrite a newer ticket.
      const consumedMarker = `__CONSUMED__:${payload.jti}`;
      await db.transaction(`${path}/ticketJti`, current => {
        if (current === consumedMarker) return payload.jti;
        if (current == null) return null;
        return undefined;
      });
    } catch { /* best effort; caller must not mask the original provisioning error */ }
  }

  return { sendOtp, verifyOtp, consumeTicket, restoreTicket };
}
