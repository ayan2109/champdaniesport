import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDb } from './helpers/fakeDb.js';
import { confirmRegistrationRecord } from '../services/registrationConfirmation.js';

const seed = (db, records) => db.store.set('tournamentRegistrations/t1', structuredClone(records));
const transactionDb = raw => ({ ref: path => ({ transaction: fn => raw.transaction(path, fn) }) });

test('confirms a registration when the transaction first sees an empty local cache', async () => {
  const db = createFakeDb();
  seed(db, { r1: { id: 'r1', status: 'pending_payment_verification' } });
  const result = await confirmRegistrationRecord({ db: transactionDb(db), tournamentId: 't1', registrationId: 'r1', paymentId: 'p1', maxTeams: 250, confirmedAt: 123 });
  assert.equal(result.registrations.r1.status, 'confirmed');
  assert.equal(result.registrations.r1.paymentStatus, 'verified');
  assert.equal(result.registrations.r1.paymentId, 'p1');
});

test('is idempotent for an already confirmed registration', async () => {
  const db = createFakeDb();
  seed(db, { r1: { id: 'r1', status: 'confirmed', paymentId: 'p1', confirmedAt: 100 } });
  const result = await confirmRegistrationRecord({ db: transactionDb(db), tournamentId: 't1', registrationId: 'r1', paymentId: 'p1', maxTeams: 1, confirmedAt: 200 });
  assert.equal(result.registrations.r1.confirmedAt, 100);
});

test('rejects a new confirmation when tournament capacity is full', async () => {
  const db = createFakeDb();
  seed(db, { r1: { id: 'r1', status: 'pending' }, r2: { id: 'r2', status: 'confirmed' } });
  await assert.rejects(
    confirmRegistrationRecord({ db: transactionDb(db), tournamentId: 't1', registrationId: 'r1', paymentId: 'p1', maxTeams: 1, confirmedAt: 123 }),
    error => error.code === 'TOURNAMENT_FULL'
  );
});

test('reports a missing registration distinctly', async () => {
  const db = createFakeDb();
  seed(db, { r2: { id: 'r2', status: 'confirmed' } });
  await assert.rejects(
    confirmRegistrationRecord({ db: transactionDb(db), tournamentId: 't1', registrationId: 'r1', paymentId: 'p1', maxTeams: 10, confirmedAt: 123 }),
    error => error.code === 'REGISTRATION_MISSING'
  );
});
