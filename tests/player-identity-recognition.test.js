import test from 'node:test';
import assert from 'node:assert/strict';
import { findHistoricalPlayerIdentity } from '../routes/auth.js';
import { createFakeDb } from './helpers/fakeDb.js';

test('finds an unlinked player in historical tournament registration roster', async () => {
  const db = createFakeDb();
  await db.set('tournamentRegistrations/season1/reg1', {
    teamName: 'TEAM ALPHA',
    players: [{ name: 'Shadow Killer', gameUid: '234567891' }]
  });
  const result = await findHistoricalPlayerIdentity(db, '234567891');
  assert.equal(result.found, true);
  assert.equal(result.linked, false);
  assert.ok(result.sources.some(source => source.type === 'registration'));
});

test('finds a player in scoring standings and team HQ roster', async () => {
  const db = createFakeDb();
  await db.set('teams/team1', { name: 'TEAM BETA', members: { 'ff_987654321': { name: 'Player', gameUid: '987654321' } } });
  await db.set('scoringStandings/season2', { players: [{ uid: '987654321', totalKills: 30 }] });
  const result = await findHistoricalPlayerIdentity(db, '987654321');
  assert.equal(result.found, true);
  assert.ok(result.sources.some(source => source.type === 'team'));
  assert.ok(result.sources.some(source => source.type === 'leaderboard'));
});

test('does not allow an already linked game UID to be claimed by a new account', async () => {
  const db = createFakeDb();
  await db.set('playerIdentity/123456789', { accountUid: 'account-existing', verificationStatus: 'verified' });
  const result = await findHistoricalPlayerIdentity(db, '123456789');
  assert.equal(result.found, true);
  assert.equal(result.linked, true);
  assert.equal(result.linkedAccountUid, 'account-existing');
});

test('returns no match for a genuinely new game UID', async () => {
  const db = createFakeDb();
  const result = await findHistoricalPlayerIdentity(db, '111222333');
  assert.equal(result.found, false);
  assert.equal(result.linked, false);
  assert.deepEqual(result.sources, []);
});
