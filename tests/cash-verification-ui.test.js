import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../src/pages/TournamentsPage.jsx', import.meta.url), 'utf8');

test('change payment method is hidden after registration confirmation', () => {
  assert.ok(source.includes("registered.payment?.method && registered.registration.status !== 'confirmed' && registered.payment?.status !== 'verified'"));
});

test('cash secret code is hidden once cash is verified or registration is confirmed', () => {
  assert.ok(source.includes("registered.payment.cashStatus !== 'verified' && registered.payment.status !== 'verified' && registered.registration.status !== 'confirmed'"));
  assert.ok(source.includes('YOUR SECRET CODE'));
});
