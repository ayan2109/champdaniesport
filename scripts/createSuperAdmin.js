
import { authAdmin, db } from '../config/firebase.js';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';

if (!authAdmin) {
  throw new Error('Firebase Admin credentials not configured.');
}

const rl = readline.createInterface({ input, output });

const isUserNotFound = (error) =>
  error.code === 'auth/user-not-found';

try {
  const name = (await rl.question('Super Admin name: ')).trim();

  const mobile = (await rl.question('Mobile number (+91...): '))
    .replace(/[\s()-]/g, '');

  if (!name) throw new Error('Admin name is required.');

  if (!/^\+[1-9]\d{9,14}$/.test(mobile)) {
    throw new Error('Invalid mobile number. Use +91XXXXXXXXXX format.');
  }

  // 1. Find existing UID from RTDB
  const mappedUid = await db.get(`mobileLookups/${mobile}`);

  let uid = mappedUid || null;
  let authUser = null;

  // 2. If UID exists, check its Authentication account
  if (uid) {
    try {
      authUser = await authAdmin.getUser(uid);
    } catch (error) {
      if (!isUserNotFound(error)) throw error;
    }

    // Restore Authentication using the SAME UID
    if (!authUser) {
      console.log('Restoring deleted Authentication account...');

      authUser = await authAdmin.createUser({
        uid,
        phoneNumber: mobile,
        displayName: name,
        disabled: false
      });

      console.log('Authentication account restored:', uid);
    } else if (authUser.phoneNumber !== mobile) {
      throw new Error(
        'Existing UID belongs to a different phone number. Stopping safely.'
      );
    }
  } else {
    // 3. No RTDB mapping: check Authentication by phone
    try {
      authUser = await authAdmin.getUserByPhoneNumber(mobile);
      uid = authUser.uid;
      console.log('Existing Authentication account found:', uid);
    } catch (error) {
      if (!isUserNotFound(error)) throw error;
    }

    // Create a new account only if neither record exists
    if (!authUser) {
      authUser = await authAdmin.createUser({
        phoneNumber: mobile,
        displayName: name,
        disabled: false
      });

      uid = authUser.uid;
      console.log('New Authentication account created:', uid);
    }
  }

  // 4. Create profile only if missing
  const profile = {
    uid,
    name,
    mobile,
    role: 'super_admin',
    status: 'active',
    createdAt: Date.now()
  };

  const profileResult = await db.ref(`users/${uid}`).transaction(
    current => current || profile
  );

  const savedProfile = profileResult.snapshot.val();

  if (
    savedProfile?.role !== 'super_admin' ||
    savedProfile?.mobile !== mobile
  ) {
    throw new Error(
      'Existing users profile conflicts with Super Admin details. No overwrite performed.'
    );
  }

  // 5. Create mobile lookup only if missing
  const lookupResult = await db.ref(`mobileLookups/${mobile}`).transaction(
    current => current || uid
  );

  if (lookupResult.snapshot.val() !== uid) {
    throw new Error('Mobile lookup belongs to another UID. Stopping safely.');
  }

  console.log('\n================================');
  console.log('SUPER ADMIN RESTORED SUCCESSFULLY');
  console.log('================================');
  console.log('Name:', savedProfile.name);
  console.log('Mobile:', mobile);
  console.log('UID:', uid);
  console.log('Role:', savedProfile.role);
  console.log('Authentication: Verified');
  console.log('RTDB Profile: Verified');
  console.log('Mobile Lookup: Verified');
  console.log('================================');

} catch (error) {
  console.error('\nERROR:', error.message);
  process.exitCode = 1;
} finally {
  rl.close();
}
