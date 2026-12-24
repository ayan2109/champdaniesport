import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../src/pages/TournamentsPage.jsx', import.meta.url), 'utf8');

test('confirmed referral-waived registration opens the existing registration success animation', () => {
  assert.ok(source.includes("if (result.referralWaived && result.registration?.status === 'confirmed')"));
  assert.ok(source.includes('setSuccessData({ tournament: t.title, team: result.registration.teamName || teamName, registrationId: result.registration.id, referralWaived: true })'));
  assert.ok(source.includes('registration-success-overlay'));
  assert.ok(source.includes('success-burst'));
});

test('referral success animation explicitly confirms the waived form charge', () => {
  assert.ok(source.includes('Your ₹200 Form Charge is completely FREE through Dual Referral Rewards. Your team has successfully secured its tournament slot.'));
});
