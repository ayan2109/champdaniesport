import { authAdmin, db } from '../config/firebase.js';

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** Create/recover the Firebase phone identity for an OTP-verified E.164 number. */
export async function createPhoneAuthUser(mobile, displayName, deps = {}) {
  const admin = deps.authAdmin || authAdmin;
  const database = deps.db || db;
  if (!admin) throw httpError(503, 'Authentication service is not configured.', 'AUTH_NOT_CONFIGURED');
  try {
    const user = await admin.createUser({ phoneNumber: mobile, displayName });
    return { uid: user.uid, created: true };
  } catch (error) {
    if (error?.code !== 'auth/phone-number-already-exists') {
      throw httpError(502, 'Could not create the Firebase phone-auth account. Please try again.', 'AUTH_CREATE_FAILED');
    }
    let existing;
    try { existing = await admin.getUserByPhoneNumber(mobile); }
    catch { throw httpError(502, 'The phone-auth account could not be recovered. Please try again.', 'AUTH_LOOKUP_FAILED'); }
    if (existing.disabled) throw httpError(403, 'This Firebase phone account is disabled. Contact support.', 'AUTH_ACCOUNT_DISABLED');
    const localProfile = await database.get(`users/${existing.uid}`);
    if (localProfile) throw httpError(409, 'This mobile number already has a CHAMPDANI eSPORTS account. Please log in instead.', 'ACCOUNT_EXISTS');
    await admin.updateUser(existing.uid, { displayName });
    return { uid: existing.uid, created: false };
  }
}

/** Keep legacy Champdani Firebase UIDs while attaching the verified phone if possible. */
export async function ensurePhoneAuthNumber(uid, mobile, deps = {}) {
  const admin = deps.authAdmin || authAdmin;
  if (!admin) throw httpError(503, 'Authentication service is not configured.', 'AUTH_NOT_CONFIGURED');
  const user = await admin.getUser(uid);
  if (user.disabled) throw httpError(403, 'This Firebase account is disabled. Contact support.', 'AUTH_ACCOUNT_DISABLED');
  if (user.phoneNumber === mobile) return { linked: true };
  if (user.phoneNumber && user.phoneNumber !== mobile) {
    throw httpError(409, 'This Firebase account is linked to a different mobile number.', 'PHONE_NUMBER_MISMATCH');
  }
  try {
    await admin.updateUser(uid, { phoneNumber: mobile });
    return { linked: true };
  } catch (error) {
    if (error?.code === 'auth/phone-number-already-exists') {
      console.warn(`[CHAMPDANI Auth] ${mobile} is attached to another Firebase UID; preserving existing UID ${uid}.`);
      return { linked: false, reason: 'phone-number-already-exists' };
    }
    throw httpError(502, 'Could not update the Firebase phone-auth profile. Please try again.', 'AUTH_PHONE_UPDATE_FAILED');
  }
}

export async function rollbackPhoneAuthUser(handle, deps = {}) {
  const admin = deps.authAdmin || authAdmin;
  if (handle?.created && handle.uid && admin) await admin.deleteUser(handle.uid).catch(() => {});
}
