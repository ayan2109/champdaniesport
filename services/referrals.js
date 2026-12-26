import crypto from 'node:crypto';

const stamp = () => Date.now();
const hashCode = value => crypto.createHash('sha256').update(String(value).trim().toUpperCase()).digest('hex');
const makeCode = () => crypto.randomBytes(6).toString('base64url').replace(/[-_]/g,'').slice(0,10).toUpperCase();

/** One eligible paid registration earns exactly ONE referral code per tournament. */
export async function generateReferralCodes({db, registration, payment}) {
  const paymentVerified = registration?.paymentStatus === 'verified' || payment?.status === 'verified';
  const referralWaived = registration?.paymentMethod === 'referral'
    && registration?.paymentStatus === 'waived'
    && registration?.referralDiscount?.applied === true;
  // Online receipt submission makes the code visible immediately, but it stays
  // pending_review until an admin verifies the payment. Pending codes cannot redeem.
  const receiptSubmitted = registration?.paymentMethod === 'online'
    && registration?.status === 'confirmed'
    && registration?.paymentStatus === 'pending_review'
    && payment?.status === 'pending_review'
    && Boolean(payment?.receiptUrl || payment?.receiptPublicId);
  if (!registration || registration.status !== 'confirmed' || (!paymentVerified && !referralWaived && !receiptSubmitted) || !registration.captainUid || !registration.tournamentId || !registration.id) return [];
  const initialCodeStatus = receiptSubmitted ? 'pending_review' : 'available';

  const mappingPath = `referralCodesByRegistration/${registration.tournamentId}/${registration.id}`;
  const existing = await db.get(mappingPath);
  const existingIds = Array.isArray(existing) ? existing : existing ? [existing] : [];
  if (existingIds.length) {
    // Earlier faulty releases issued two codes. Keep one canonical code and
    // retire any still-available extras without erasing historical redemptions.
    const records = await Promise.all(existingIds.map(id => db.get(`referralCodes/${id}`)));
    const selectedIndex = records.findIndex(record => record?.status === 'used');
    const keepId = existingIds[selectedIndex >= 0 ? selectedIndex : 0];
    for (const [index, record] of records.entries()) {
      if (index !== (selectedIndex >= 0 ? selectedIndex : 0) && record?.status === 'available') {
        await db.ref(`referralCodes/${record.id}`).transaction(current => {
          if (current?.status === 'available') { current.status = 'superseded'; current.supersededAt = stamp(); current.supersededReason = 'One-code-per-registration policy'; }
          return current;
        });
      }
    }
    if (existingIds.length !== 1) await db.set(mappingPath, [keepId]);
    // Once the admin approves payment, promote the already-issued pending code.
    if (paymentVerified) {
      await db.ref(`referralCodes/${keepId}`).transaction(current => {
        if (current?.status === 'pending_review') { current.status = 'available'; current.activatedAt = stamp(); }
        return current;
      });
    }
    return [keepId];
  }

  // Reserve the registration's generation slot first, so concurrent payment
  // confirmation retries cannot issue multiple active codes.
  const lockPath = `referralCodeGeneration/${registration.tournamentId}/${registration.id}`;
  const token = crypto.randomUUID();
  const lock = await db.ref(lockPath).transaction(current => {
    if (current?.status === 'complete') return current;
    if (current?.status === 'generating' && Number(current.startedAt) > stamp() - 2 * 60 * 1000) return current;
    return { status: 'generating', token, startedAt: stamp() };
  });
  const lockValue = lock.snapshot.val();
  if (lockValue?.status === 'complete') {
    const ids = await db.get(mappingPath);
    return Array.isArray(ids) ? ids.slice(0, 1) : ids ? [ids] : [];
  }
  if (!lock.committed || lockValue?.token !== token) {
    // Another confirmation request is generating it; re-read the canonical
    // mapping rather than creating a second code.
    const ids = await db.get(mappingPath);
    if (Array.isArray(ids) && ids.length) return ids.slice(0, 1);
    throw new Error('Referral code is being generated. Please retry shortly.');
  }

  try {
    let codeId = null;
    for (let attempt = 0; attempt < 20 && !codeId; attempt++) {
      const code = makeCode(), hash = hashCode(code), candidateId = db.key();
      const lookup = await db.ref(`referralCodeLookup/${hash}`).transaction(value => value || candidateId);
      if (!lookup.committed || lookup.snapshot.val() !== candidateId) continue;
      const record = { id: candidateId, code, codeHash: hash, ownerUid: registration.captainUid, tournamentId: registration.tournamentId, registrationId: registration.id, status: initialCodeStatus, createdAt: stamp() };
      await db.set(`referralCodes/${candidateId}`, record);
      codeId = candidateId;
    }
    if (!codeId) throw new Error('Unable to generate a unique referral code.');
    await db.set(mappingPath, [codeId]);
    await db.ref(lockPath).transaction(current => current?.token === token ? { status: 'complete', codeIds: [codeId], completedAt: stamp() } : current);
    return [codeId];
  } catch (error) {
    await db.ref(lockPath).transaction(current => current?.token === token ? null : current);
    throw error;
  }
}

export async function reserveDualReferralCodes({db,codes,tournamentId,uid,registrationId}) {
  if(!Array.isArray(codes)||codes.length!==2||!codes.every(x=>String(x||'').trim())) throw Object.assign(new Error('Enter both referral codes.'),{status:400});
  const normalized=codes.map(x=>String(x).trim().toUpperCase());
  if(normalized[0]===normalized[1]) throw Object.assign(new Error('Both referral codes must be different.'),{status:400});
  const records=[];
  for(const code of normalized){
    const codeId=await db.get(`referralCodeLookup/${hashCode(code)}`);
    if(!codeId) throw Object.assign(new Error('Invalid referral code.'),{status:400});
    const record=await db.get(`referralCodes/${codeId}`);
    if(!record||record.code!==code||record.tournamentId!==tournamentId) throw Object.assign(new Error('Invalid referral code for this tournament.'),{status:400});
    if(record.ownerUid===uid) throw Object.assign(new Error('You cannot use your own referral code.'),{status:400});
    if(record.status!=='available') throw Object.assign(new Error('This referral code has already been used.'),{status:409});
    const ownerReg=await db.get(`tournamentRegistrations/${tournamentId}/${record.registrationId}`);
    const ownerPayment=ownerReg?.paymentId?await db.get(`payments/${ownerReg.paymentId}`):null;
    if(!ownerReg||ownerReg.status!=='confirmed'||(ownerReg.paymentStatus!=='verified'&&ownerPayment?.status!=='verified')) throw Object.assign(new Error('Both codes must belong to successfully paid and confirmed users.'),{status:400});
    records.push(record);
  }
  if(records[0].ownerUid===records[1].ownerUid) throw Object.assign(new Error('Both referral codes must belong to two different users.'),{status:400});
  const reservationId=registrationId;
  const reserved=[];
  try{
    for(const record of records){
      const tx=await db.ref(`referralCodes/${record.id}`).transaction(current=>{
        if(!current) return current??null;
        if(current.status!=='available') return current;
        current.status='reserved';current.reservationId=reservationId;current.reservedByUid=uid;current.reservedAt=stamp();return current;
      });
      if(!tx.committed||tx.snapshot.val()?.reservationId!==reservationId) throw Object.assign(new Error('A referral code was just used. Please try another pair.'),{status:409});
      reserved.push(record.id);
    }
    return {records,reserved,reservationId};
  }catch(error){await releaseReferralReservations({db,reserved,reservationId});throw error;}
}

export async function releaseReferralReservations({db,reserved=[],reservationId}) {
  for(const codeId of reserved) await db.ref(`referralCodes/${codeId}`).transaction(current=>{
    if((current?.status==='reserved'&&current.reservationId===reservationId)||(current?.status==='used'&&current.redeemedByRegistrationId===reservationId)){current.status='available';delete current.reservationId;delete current.reservedByUid;delete current.reservedAt;delete current.redeemedByUid;delete current.redeemedByRegistrationId;delete current.redeemedAt;return current;}return current;
  });
}

export async function finalizeReferralRedemption({db,reserved=[],reservationId,registrationId,uid}) {
  const updates={};
  for(const codeId of reserved){
    const tx=await db.ref(`referralCodes/${codeId}`).transaction(current=>{
      if(!current)return current??null;
      if(current.status!=='reserved'||current.reservationId!==reservationId)return current;
      current.status='used';current.redeemedByUid=uid;current.redeemedByRegistrationId=registrationId;current.redeemedAt=stamp();delete current.reservationId;delete current.reservedByUid;delete current.reservedAt;return current;
    });
    if(!tx.committed||tx.snapshot.val()?.status!=='used'||tx.snapshot.val()?.redeemedByRegistrationId!==registrationId) throw new Error('Referral redemption finalization failed.');
    updates[`referralRedemptions/${registrationId}/${codeId}`]={codeId,ownerUid:tx.snapshot.val().ownerUid,redeemedByUid:uid,redeemedAt:tx.snapshot.val().redeemedAt};
  }
  if(Object.keys(updates).length) await db.update(updates);
}

/** Retire active referral codes for a deleted team registration without erasing redemption history. */
export async function revokeReferralCodesForRegistration({db,tournamentId,registrationId,reason='Associated team deleted'}) {
  const mappingPath=`referralCodesByRegistration/${tournamentId}/${registrationId}`;
  const mapped=await db.get(mappingPath);
  const ids=Array.isArray(mapped)?mapped:(mapped?[mapped]:[]);
  let revoked=0;
  for(const codeId of ids){
    const tx=await db.ref(`referralCodes/${codeId}`).transaction(current=>{
      if(!current||!['available','reserved','pending_review'].includes(current.status))return current;
      current.status='revoked';current.revokedAt=stamp();current.revokedReason=reason;
      delete current.reservationId;delete current.reservedByUid;delete current.reservedAt;
      return current;
    });
    if(tx.committed&&tx.snapshot.val()?.status==='revoked')revoked++;
  }
  await db.remove(mappingPath);
  await db.remove(`referralCodeGeneration/${tournamentId}/${registrationId}`);
  return {revoked,retained:ids.length-revoked};
}
