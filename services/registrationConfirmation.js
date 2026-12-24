/**
 * Confirm a single tournament registration using an RTDB transaction.
 * Important: never return undefined for a missing local-cache snapshot. The
 * Admin SDK may first invoke the updater with null before fetching server data;
 * returning undefined aborts the transaction before it can retry with the
 * authoritative value. Returning the unchanged value allows the compare-and-set
 * to retry against server data. The caller must inspect the resulting snapshot.
 */
export async function confirmRegistrationRecord({ db, tournamentId, registrationId, paymentId, maxTeams, confirmedAt }) {
  const path = `tournamentRegistrations/${tournamentId}`;
  const tx = await db.ref(path).transaction(current => {
    const records = current && typeof current === 'object' ? current : null;
    if (!records || !records[registrationId]) return current ?? null;

    const live = records[registrationId];
    const alreadyConfirmed = live.status === 'confirmed';
    const confirmedOthers = Object.entries(records)
      .filter(([id, entry]) => id !== registrationId && entry?.status === 'confirmed').length;

    // Preserve capacity enforcement for new confirmations, while allowing an
    // idempotent retry for a registration that has already been confirmed.
    if (!alreadyConfirmed && confirmedOthers >= Number(maxTeams || 999)) return current;

    records[registrationId] = {
      ...live,
      status: 'confirmed',
      paymentStatus: 'verified',
      confirmedAt: live.confirmedAt || confirmedAt,
      paymentId
    };
    return records;
  }, undefined, false);

  const snapshot = tx.snapshot?.val?.() ?? null;
  const confirmed = snapshot?.[registrationId]?.status === 'confirmed'
    && snapshot?.[registrationId]?.paymentId === paymentId;

  if (!confirmed) {
    const exists = Boolean(snapshot?.[registrationId]);
    const confirmedOthers = Object.entries(snapshot || {})
      .filter(([id, entry]) => id !== registrationId && entry?.status === 'confirmed').length;
    const full = exists && confirmedOthers >= Number(maxTeams || 999)
      && snapshot[registrationId]?.status !== 'confirmed';
    const message = !exists
      ? `Registration ${registrationId} was not present at ${path} when the server transaction completed.`
      : full
        ? `Tournament capacity reached: ${confirmedOthers}/${Number(maxTeams || 999)} confirmed teams.`
        : `Registration transaction did not confirm ${registrationId}; resulting status: ${snapshot[registrationId]?.status || 'unknown'}.`;
    throw Object.assign(new Error(message), {
      status: full ? 409 : 404,
      code: !exists ? 'REGISTRATION_MISSING' : full ? 'TOURNAMENT_FULL' : 'REGISTRATION_NOT_CONFIRMED'
    });
  }

  return { transaction: tx, registrations: snapshot };
}
