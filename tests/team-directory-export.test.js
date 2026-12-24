import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync, spawnSync} from 'node:child_process';
import {writeFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import {createFakeDb} from './helpers/fakeDb.js';
import {seedTeams} from './helpers/seedTeams.js';
import {allow} from '../middleware/auth.js';
import {buildTeamDirectory, cleanText} from '../services/teamDirectoryData.js';
import {renderTeamDirectoryPdf, pdfFileName, isoDateIST} from '../services/teamDirectoryPdf.js';
import {createTeamDirectoryHandler} from '../services/teamDirectoryExport.js';

const routes = await readFile(new URL('../routes/platform.js', import.meta.url), 'utf8');
const adminPage = await readFile(new URL('../../src/pages/AdminPage.jsx', import.meta.url), 'utf8');
const apiClient = await readFile(new URL('../../src/services/api.js', import.meta.url), 'utf8');
const hasPoppler = spawnSync('pdftotext', ['-v']).status !== null && spawnSync('pdftotext', ['-v']).error === undefined;
const pdfText = (buffer, layout = true) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pdf-'));
  try { const f = path.join(dir, 'x.pdf'); writeFileSync(f, buffer); return execFileSync('pdftotext', [...(layout ? ['-layout'] : []), f, '-'], {maxBuffer: 1 << 28}).toString('utf8'); }
  finally { rmSync(dir, {recursive: true, force: true}); }
};
const pageCountOf = (buffer) => (buffer.toString('latin1').match(/\/Type \/Page\b(?!s)/g) || []).length;
const countingDb = (db) => { let reads = 0, writes = 0; return {db: {...db, get: async (p) => { reads++; return db.get(p); }, set: async (...a) => { writes++; return db.set(...a); }, update: async (...a) => { writes++; return db.update(...a); }, remove: async (...a) => { writes++; return db.remove(...a); }, transaction: async (...a) => { writes++; return db.transaction(...a); }}, stats: () => ({reads, writes})}; };

// ---------------------------------------------------------------- wiring / authorization
test('export route is Super Admin only and registered once', () => {
  const matches = routes.match(/r\.get\('\/admin\/team-directory\/pdf'[^\n]*/g) || [];
  assert.equal(matches.length, 1);
  assert.match(matches[0], /requireAuth,allow\('super_admin'\),createTeamDirectoryHandler/);
  assert.doesNotMatch(routes, /team-directory[^\n]*allow\('payment_collector'/);
});

async function withServer(handler, fn, {rolesFromHeader = true} = {}) {
  const app = express();
  // Test stand-in for requireAuth: derives the user from a server-side test header; the REAL allow() is used.
  app.get('/admin/team-directory/pdf', (req, res, next) => { const role = req.headers['x-test-role']; if (!role) return res.status(401).json({message: 'Authentication required.'}); req.user = {uid: 'u1', name: 'Tester', role}; next(); }, allow('super_admin'), handler);
  app.use((err, req, res, next) => res.status(500).json({message: 'boom', detail: err.message}));
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn((role, query = '') => fetch(`${base}/admin/team-directory/pdf${query}`, {headers: role ? {'x-test-role': role} : {}})); }
  finally { await new Promise((r) => server.close(r)); }
}

test('Super Admin gets a real PDF; players, collectors and anonymous callers are denied', async () => {
  const db = seedTeams(createFakeDb(), {count: 5});
  const audits = [];
  await withServer(createTeamDirectoryHandler({db, audit: async (...a) => { audits.push(a); }}), async (call) => {
    const ok = await call('super_admin');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('content-type'), 'application/pdf');
    assert.match(ok.headers.get('content-disposition'), /^attachment; filename="CHAMPDANI_ESPORTS_Team_Directory_\d{4}-\d{2}-\d{2}\.pdf"$/);
    assert.match(ok.headers.get('cache-control'), /no-store/);
    const body = Buffer.from(await ok.arrayBuffer());
    assert.equal(body.subarray(0, 5).toString(), '%PDF-');
    assert.match(body.subarray(-16).toString('latin1'), /%%EOF\s*$/);
    assert.equal(Number(ok.headers.get('content-length')), body.length);
    for (const role of ['player', 'payment_collector', 'admin', 'SUPER_ADMIN', '']) {
      const denied = await call(role || 'nobody');
      assert.equal(denied.status, 403, `role "${role}" must be denied`);
      assert.equal(denied.headers.get('content-type')?.includes('pdf'), false);
    }
    assert.equal((await call(null)).status, 401);
  });
  assert.equal(audits.length, 1);
  assert.equal(audits[0][1], 'team.directory.export');
});

test('handler re-checks the role even if middleware were bypassed, and ignores frontend-supplied role values', async () => {
  const handler = createTeamDirectoryHandler({db: seedTeams(createFakeDb(), {count: 1})});
  let status = 0, body = null;
  await handler({user: {role: 'player'}, query: {role: 'super_admin'}, body: {role: 'super_admin'}, headers: {'x-role': 'super_admin'}}, {status(c) { status = c; return this; }, json(b) { body = b; return this; }}, () => {});
  assert.equal(status, 403);
  assert.ok(body.message);
});

test('real platform router rejects unauthenticated requests to the export endpoint', async () => {
  const {default: router} = await import('../routes/platform.js');
  const app = express(); app.use('/api', router);
  const server = http.createServer(app); await new Promise((r) => server.listen(0, r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/team-directory/pdf`);
    assert.equal(res.status, 401);
    const res2 = await fetch(`http://127.0.0.1:${server.address().port}/api/admin/team-directory/pdf`, {headers: {authorization: 'Bearer not-a-real-token'}});
    assert.ok([401, 403].includes(res2.status));
  } finally { await new Promise((r) => server.close(r)); }
});

test('audit failure never blocks the download; render failure returns JSON error, not a broken PDF', async () => {
  const db = seedTeams(createFakeDb(), {count: 2});
  await withServer(createTeamDirectoryHandler({db, audit: async () => { throw new Error('audit down'); }}), async (call) => { assert.equal((await call('super_admin')).status, 200); });
  await withServer(createTeamDirectoryHandler({db, render: async () => { throw new Error('render exploded'); }}), async (call) => {
    const res = await call('super_admin');
    assert.equal(res.status, 500);
    assert.equal(res.headers.get('content-type').includes('application/json'), true);
  });
});

test('concurrent exports are capped (429) and the slot is released afterwards', async () => {
  const db = seedTeams(createFakeDb(), {count: 1});
  let release; const gate = new Promise((r) => { release = r; });
  const slow = async (d) => { await gate; return renderTeamDirectoryPdf(d); };
  await withServer(createTeamDirectoryHandler({db, render: slow}), async (call) => {
    const a = call('super_admin'), b = call('super_admin');
    await new Promise((r) => setTimeout(r, 150));
    const c = await call('super_admin');
    assert.equal(c.status, 429);
    release();
    assert.equal((await a).status, 200); assert.equal((await b).status, 200);
    assert.equal((await call('super_admin')).status, 200);
  });
});

// ---------------------------------------------------------------- data completeness & safety
test('every team appears exactly once; duplicates by id are skipped; malformed records do not crash', async () => {
  const db = seedTeams(createFakeDb(), {count: 20});
  const teams = db.store.get('teams');
  teams.dupKey = {...teams.team_0003}; // same id under a different key
  db.store.set('teams', teams);
  const dir = await buildTeamDirectory(db);
  const ids = dir.teams.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate teams');
  assert.equal(dir.summary.duplicateTeamsSkipped, 1);
  assert.equal(dir.summary.malformedTeamsSkipped, 1); // 'garbage' string record
  for (let i = 0; i < 20; i++) assert.ok(ids.includes(`team_${String(i).padStart(4, '0')}`));
  assert.equal(dir.summary.totalTeams, dir.teams.length);
});

test('no pagination loss: 1,500 teams are all retrieved with a constant number of Firebase reads and zero writes', async () => {
  const base = seedTeams(createFakeDb(), {count: 1500, withEdgeCases: false});
  const {db, stats} = countingDb(base);
  const dir = await buildTeamDirectory(db);
  assert.equal(dir.teams.length, 1500);
  assert.equal(stats().reads, 7, 'bulk reads only (no N+1)');
  assert.equal(stats().writes, 0, 'export is strictly read-only');
});

test('all players are included (no fixed roster size) and substitutes are preserved', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 8}));
  const t0 = dir.teams.find((t) => t.id === 'team_0000'); // i%3==0 and i%7==0 -> 7 players
  assert.equal(t0.roster.length, 7);
  assert.equal(t0.roster.filter((p) => p.role === 'Substitute').length, 3);
  assert.equal(t0.roster[0].role, 'Captain');
  const db = createFakeDb();
  const members = {}; for (let i = 0; i < 12; i++) members[`ff_${900000 + i}`] = {uid: `ff_${900000 + i}`, gameUid: String(900000 + i), name: `P${i}`, role: 'member'};
  db.store.set('teams', {big: {id: 'big', name: 'Big', members, status: 'active'}});
  assert.equal((await buildTeamDirectory(db)).teams[0].roster.length, 12);
});

test('Free Fire UIDs and Firebase account UIDs are never mixed', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 3}));
  const t = dir.teams.find((x) => x.id === 'team_0001');
  const cap = t.roster.find((p) => p.role === 'Captain');
  assert.match(cap.accountUid, /^fbuid/); assert.match(cap.gameUid, /^\d+$/);
  for (const p of t.roster.filter((x) => x.role !== 'Captain')) { assert.equal(p.accountUid, ''); assert.match(p.gameUid, /^\d+$/); }
  const community = (await buildTeamDirectory(seedTeams(createFakeDb(), {count: 1}))).teams.find((x) => x.id === 'team_edge1');
  const prof = community.roster.find((p) => p.accountUid === 'acctA');
  assert.equal(prof.gameUid, '555000111'); assert.equal(prof.gameUidSource, 'player profile');
  assert.equal(community.roster.find((p) => p.accountUid === 'acctB').gameUid, '');
});

test('Team HQ roster and historical registration rosters are kept separate', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 7}));
  const t = dir.teams.find((x) => x.id === 'team_0000');
  assert.equal(t.registrations.length, 2);
  const winter = t.registrations.find((r) => r.tournamentId === 't2');
  assert.equal(winter.players.length, 4);
  assert.ok(winter.players.every((p) => p.name.endsWith('(old)')), 'historical names untouched');
  assert.ok(t.roster.every((p) => !p.name.endsWith('(old)')), 'current roster never absorbs historical registration players');
  assert.equal(t.roster.length, 7); assert.equal(winter.players.length, 4);
  assert.equal(winter.tournamentTitle, 'Winter Clash Invitational');
});

test('registration-only entries are separated from Team HQ teams and not counted as teams', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 2}));
  assert.equal(dir.registrationOnly.length, 1);
  assert.equal(dir.registrationOnly[0].name, 'Pending Payment FC');
  assert.ok(!dir.teams.some((t) => t.id === 'orphan1'));
  assert.equal(dir.summary.registrationOnlyEntries, 1);
});

test('security-sensitive fields never reach the report dataset', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 6}));
  const blob = JSON.stringify(dir);
  for (const forbidden of ['SHOULD_NEVER_APPEAR', 'private.example', 'receipt', 'secretCode', 'otp', 'token', 'password', 'screenshot']) assert.equal(blob.toLowerCase().includes(forbidden.toLowerCase()), false, `leaked: ${forbidden}`);
  const reg = dir.teams.find((t) => t.id === 'team_0001').registrations[0];
  assert.deepEqual(Object.keys(reg).sort(), ['captainName', 'confirmedAt', 'createdAt', 'id', 'paymentAmount', 'paymentCurrency', 'paymentMethod', 'paymentStatus', 'players', 'status', 'teamId', 'teamName', 'tournamentId', 'tournamentTitle'].sort());
});

test('text is sanitized: control, zero-width and bidi-override characters are removed; values are bounded', () => {
  assert.equal(cleanText('A\u0000B\u202EC\u200BD\n\tE'), 'A B C D E'.replace(/ /g, ' '));
  assert.equal(cleanText(null), ''); assert.equal(cleanText({a: 1}), ''); assert.equal(cleanText(undefined), '');
  assert.ok(cleanText('x'.repeat(5000), 100).length <= 100);
});

test('empty database yields a valid empty dataset', async () => {
  const dir = await buildTeamDirectory(createFakeDb());
  assert.equal(dir.teams.length, 0); assert.equal(dir.summary.totalTeams, 0); assert.equal(dir.summary.totalPlayers, 0);
});

test('Firebase array-shaped collections are handled', async () => {
  const db = createFakeDb();
  db.store.set('teams', [null, {id: 'a1', name: 'Array Team', status: 'active', members: [{uid: 'ff_123456', gameUid: '123456', name: 'M1', role: 'leader'}]}]);
  const dir = await buildTeamDirectory(db);
  assert.equal(dir.teams.length, 1); assert.equal(dir.teams[0].roster[0].gameUid, '123456');
});

// ---------------------------------------------------------------- PDF
test('PDF is a real, multi-page PDF with metadata, page numbers and a clean end marker', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 12}));
  const {buffer, pageCount} = await renderTeamDirectoryPdf(dir);
  assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
  assert.match(buffer.subarray(-16).toString('latin1'), /%%EOF\s*$/);
  assert.equal(pageCountOf(buffer), pageCount);
  assert.ok(pageCount >= 6);
  assert.match(buffer.toString('latin1'), /\/Title/);
});

test('empty database still produces a valid PDF', async () => {
  const {buffer, pageCount} = await renderTeamDirectoryPdf(await buildTeamDirectory(createFakeDb()));
  assert.equal(buffer.subarray(0, 5).toString(), '%PDF-'); assert.ok(pageCount >= 3);
  if (hasPoppler) assert.match(pdfText(buffer), /No teams are recorded/);
});

test('PDF text contains every team, every player, every UID and "Page X of Y"', {skip: !hasPoppler && 'poppler pdftotext not installed'}, async () => {
  const db = seedTeams(createFakeDb(), {count: 25});
  const dir = await buildTeamDirectory(db);
  const {buffer, pageCount} = await renderTeamDirectoryPdf(dir);
  const text = pdfText(buffer).replace(/\s+/g, ' ');
  for (const t of dir.teams.filter((x) => x.id.startsWith('team_0'))) {
    assert.ok(text.includes(t.name), `missing team ${t.name}`);
    for (const p of t.roster) { assert.ok(text.includes(p.name), `missing player ${p.name}`); assert.ok(text.includes(p.gameUid), `missing UID ${p.gameUid}`); }
  }
  assert.ok(!text.includes(`Page 1 of ${pageCount}`), 'cover page carries no footer'); assert.ok(text.includes(`Page 2 of ${pageCount}`)); assert.ok(text.includes(`Page ${pageCount} of ${pageCount}`));
  assert.ok(text.includes('TEAM DIRECTORY') && text.includes('Complete Team & Player Database'));
  assert.ok(text.includes('SHOULD_NEVER_APPEAR') === false);
  assert.ok(text.includes('Total teams') || text.includes('TOTAL TEAMS'));
});

test('long UIDs wrap instead of being cut off, and hostile names are rendered inert', {skip: !hasPoppler && 'poppler pdftotext not installed'}, async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 1}));
  const {buffer} = await renderTeamDirectoryPdf(dir);
  const squashed = pdfText(buffer, false).replace(/\s+/g, '');
  // The 64-digit UID wraps over several lines inside its own column; join those wrapped lines and compare.
  const wrapped = pdfText(buffer, false).split('\n').map((l) => l.trim()).filter((l) => /^1{5,}$/.test(l));
  assert.ok(wrapped.length >= 2, 'long UID wrapped over multiple lines');
  assert.equal(wrapped.join(''), '1'.repeat(64), 'every digit of the long UID is present (nothing cut off)');
  assert.ok(squashed.includes('Evil<b>&amp;"name"'), 'markup characters are printed literally, not interpreted');
});

test('large dataset (1,200 teams) renders without blocking the event loop for long stretches', async () => {
  const dir = await buildTeamDirectory(seedTeams(createFakeDb(), {count: 1200, withEdgeCases: false}));
  let maxGap = 0, last = Date.now(); const timer = setInterval(() => { const n = Date.now(); maxGap = Math.max(maxGap, n - last); last = n; }, 10);
  const started = Date.now();
  const {buffer, pageCount} = await renderTeamDirectoryPdf(dir);
  clearInterval(timer);
  assert.ok(pageCount > 1200, `pages: ${pageCount}`);
  assert.equal(buffer.subarray(0, 5).toString(), '%PDF-');
  assert.ok(Date.now() - started < 120000);
  assert.ok(maxGap < 1500, `event loop stalled for ${maxGap}ms`);
}, {timeout: 180000});

test('file name is meaningful and date-stamped in IST', () => {
  const ms = Date.UTC(2026, 11, 3, 20, 0, 0); // 21:30 IST on 3 Dec... actually 01:30 IST on 4 Dec
  assert.equal(isoDateIST(ms), '2026-12-04');
  assert.equal(pdfFileName(Date.UTC(2026, 11, 3, 5, 0, 0)), 'CHAMPDANI_ESPORTS_Team_Directory_2026-12-03.pdf');
});

// ---------------------------------------------------------------- frontend wiring
test('Super Admin Teams tab has the Export All Teams PDF button with loading/disabled/notification handling', () => {
  assert.match(adminPage, /Export All Teams PDF/);
  assert.match(adminPage, /apiBlob\('\/admin\/team-directory\/pdf'\)/);
  assert.match(adminPage, /disabled=\{exportingPdf\|\|teams\.length===0\}/);
  assert.match(adminPage, /Generating PDF…/);
  assert.match(adminPage, /Team Directory PDF downloaded/);
  assert.match(adminPage, /Could not export the Team Directory PDF/);
  // existing Teams controls remain
  assert.match(adminPage, /Delete team/); assert.match(adminPage, /View details/); assert.match(adminPage, /'Suspend':'Reactivate'|Suspend/);
  assert.match(apiClient, /export async function apiBlob/);
  assert.match(apiClient, /application\/pdf/);
});
