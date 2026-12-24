import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const source = readFileSync(new URL('../../src/pages/TournamentsPage.jsx', import.meta.url), 'utf8');

test('roster editor renders save and UID validation messages', () => {
  assert.match(source, /roster-edit-message[\s\S]*?role="alert"/);
  assert.match(source, /catch \(e\) \{ setMsg\(e\.message\); \} finally \{ setRosterBusy\(false\); \}/);
});
