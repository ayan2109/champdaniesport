// Builds the complete, normalized Team Directory dataset used by the Super Admin PDF export.
//
// Design rules (see README "Team Directory PDF export"):
//  * Read-only. Nothing here writes to Firebase.
//  * Constant number of Firebase reads (7 bulk reads) regardless of team count -> no N+1 queries.
//  * Every team in `teams/` is included exactly once (duplicates by id are skipped and counted).
//  * Team HQ roster (`teams/{id}/members`) and tournament-registration rosters
//    (`tournamentRegistrations/{tid}/{rid}/players`) are kept SEPARATE and never merged.
//  * Only whitelisted fields are copied. Receipt URLs, cash codes/hashes, tokens, phone numbers and
//    any other private fields are never read into the report.
//  * Free Fire UIDs (gameUid) and Firebase Account UIDs (accountUid) are never mixed.

const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g;

/** Strip control / bidi-override / zero-width characters and collapse whitespace. */
export function cleanText(value, max = 300) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'object') return '';
  const text = String(value).replace(CONTROL_CHARS, ' ').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** RTDB can return numerically-keyed collections as arrays; treat arrays and objects uniformly. */
export function entriesOf(x) {
  if (Array.isArray(x)) return x.map((v, i) => [String(i), v]).filter(([, v]) => v !== null && v !== undefined);
  if (isObj(x)) return Object.entries(x);
  return [];
}

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const ts = (v) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const bump = (map, key) => map.set(key, (map.get(key) || 0) + 1);
const toSortedList = (map) => [...map.entries()].map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));

export const ROLE_LABELS = { leader: 'Captain', captain: 'Captain', member: 'Member', substitute: 'Substitute' };
const roleLabel = (role) => {
  const raw = cleanText(role, 30).toLowerCase();
  if (!raw) return '';
  return ROLE_LABELS[raw] || raw.charAt(0).toUpperCase() + raw.slice(1);
};
const roleRank = (role) => ({ Captain: 0, Member: 1, Substitute: 2 }[role] ?? 1);

/**
 * Team HQ roster: strictly from `teams/{id}/members`.
 * Key conventions in this project: captain key = Firebase account UID; tournament squad members use `ff_<gameUid>`;
 * community members use their account UID (their Free Fire UID then comes from their public profile, if recorded).
 */
function buildTeamRoster(team, profiles) {
  const seen = new Map();
  for (const [memberKey, memberValue] of entriesOf(team.members)) {
    const m = isObj(memberValue) ? memberValue : {};
    const rawUid = cleanText(m.uid || memberKey, 128);
    const isGameKey = rawUid.startsWith('ff_');
    const accountUid = isGameKey ? '' : rawUid;
    let gameUid = cleanText(m.gameUid || (isGameKey ? rawUid.slice(3) : ''), 128);
    let gameUidSource = gameUid ? 'recorded' : '';
    if (!gameUid && accountUid) {
      const profileUid = cleanText(profiles[accountUid]?.ffUid, 128);
      if (profileUid) { gameUid = profileUid; gameUidSource = 'player profile'; }
    }
    const isCaptain = (team.leaderUid && accountUid && accountUid === team.leaderUid) || ['leader', 'captain'].includes(cleanText(m.role, 30).toLowerCase());
    const role = isCaptain ? 'Captain' : roleLabel(m.role) || 'Member';
    const dedupeKey = gameUid ? `game:${gameUid}` : accountUid ? `account:${accountUid}` : `member:${memberKey}`;
    if (seen.has(dedupeKey)) continue; // never list the same player twice
    seen.set(dedupeKey, {
      name: cleanText(m.name || profiles[accountUid]?.name, 80) || '',
      role,
      gameUid,
      gameUidSource,
      accountUid,
      joinedAt: ts(m.joinedAt)
    });
  }
  return [...seen.values()].sort((a, b) => roleRank(a.role) - roleRank(b.role) || a.name.localeCompare(b.name));
}

/** Roster that was submitted with ONE tournament registration (historical, never merged with Team HQ roster). */
function buildRegistrationRoster(reg) {
  const out = [];
  const seen = new Set();
  const players = entriesOf(reg.players).map(([, p]) => p);
  players.forEach((p, i) => {
    if (!isObj(p)) return;
    const gameUid = cleanText(p.gameUid || p.uid, 128);
    const key = gameUid ? `game:${gameUid}` : `idx:${i}`;
    if (seen.has(key)) return;
    seen.add(key);
    const role = roleLabel(p.role) || (i === 0 ? 'Captain' : 'Member');
    out.push({
      name: cleanText(p.name, 80),
      role,
      gameUid,
      // Only the captain's Firebase account UID is stored on a registration; never guess others.
      accountUid: role === 'Captain' ? cleanText(reg.captainUid, 128) : ''
    });
  });
  return out.sort((a, b) => roleRank(a.role) - roleRank(b.role));
}

function normalizeRegistration(entry, regKey, tournamentKey, tournaments, payments) {
  const tournamentId = cleanText(entry.tournamentId || tournamentKey, 128);
  const payment = isObj(payments[entry.paymentId]) ? payments[entry.paymentId] : null;
  const tournament = isObj(tournaments[tournamentId]) ? tournaments[tournamentId] : null;
  return {
    id: cleanText(entry.id || regKey, 128),
    tournamentId,
    tournamentTitle: cleanText(tournament?.title, 120),
    teamId: cleanText(entry.teamId || entry.id || regKey, 128),
    teamName: cleanText(entry.teamName, 120),
    captainName: cleanText(entry.captainName, 80),
    status: cleanText(entry.status, 40),
    paymentMethod: cleanText(entry.paymentMethod || payment?.method, 30),
    paymentStatus: cleanText(entry.paymentStatus || payment?.status, 40),
    // Whitelisted payment fields only: no receipt URLs, no cash-collection codes/hashes/locations.
    paymentAmount: payment ? num(payment.amount) : null,
    paymentCurrency: payment ? cleanText(payment.currency, 8) : '',
    createdAt: ts(entry.createdAt),
    confirmedAt: ts(entry.confirmedAt),
    players: buildRegistrationRoster(entry)
  };
}

/**
 * @param {{get:(path:string)=>Promise<any>}} db  wrapper from config/firebase.js (or a fake in tests)
 * @param {{now?:number}} [options]
 */
export async function buildTeamDirectory(db, { now = Date.now() } = {}) {
  // 7 bulk reads, executed in parallel. Constant regardless of the number of teams.
  const [teamsRaw, regsRaw, tournamentsRaw, statsRaw, invitesRaw, paymentsRaw, profilesRaw] = await Promise.all([
    db.get('teams'), db.get('tournamentRegistrations'), db.get('tournaments'), db.get('teamStats'),
    db.get('teamInvites'), db.get('payments'), db.get('publicPlayers')
  ]);
  const tournaments = isObj(tournamentsRaw) ? tournamentsRaw : {};
  const payments = isObj(paymentsRaw) ? paymentsRaw : {};
  const stats = isObj(statsRaw) ? statsRaw : {};
  const profiles = isObj(profilesRaw) ? profilesRaw : {};

  // ---- Index registrations by team id (deduplicated by tournament/registration key).
  const regsByTeam = new Map();
  const seenRegs = new Set();
  let registrationCount = 0;
  for (const [tournamentKey, group] of entriesOf(regsRaw)) {
    for (const [regKey, entry] of entriesOf(group)) {
      if (!isObj(entry)) continue;
      const reg = normalizeRegistration(entry, regKey, tournamentKey, tournaments, payments);
      const uniq = `${reg.tournamentId}/${reg.id}`;
      if (seenRegs.has(uniq)) continue;
      seenRegs.add(uniq);
      registrationCount++;
      if (!regsByTeam.has(reg.teamId)) regsByTeam.set(reg.teamId, []);
      regsByTeam.get(reg.teamId).push(reg);
    }
  }
  const byNewest = (a, b) => (b.createdAt || 0) - (a.createdAt || 0);

  // ---- Index invitations by team id.
  const invitesByTeam = new Map();
  for (const [key, inv] of entriesOf(invitesRaw)) {
    if (!isObj(inv)) continue;
    const teamId = cleanText(inv.teamId, 128);
    if (!teamId) continue;
    if (!invitesByTeam.has(teamId)) invitesByTeam.set(teamId, []);
    invitesByTeam.get(teamId).push({
      id: cleanText(inv.id || key, 128),
      fromName: cleanText(inv.fromName || profiles[inv.fromUid]?.name, 80),
      toUid: cleanText(inv.toUid, 128),
      toName: cleanText(profiles[inv.toUid]?.name, 80),
      status: cleanText(inv.status, 30),
      createdAt: ts(inv.createdAt),
      respondedAt: ts(inv.respondedAt)
    });
  }

  // ---- Teams (each id exactly once).
  const teams = [];
  const teamIds = new Set();
  let duplicateTeamsSkipped = 0;
  let malformedTeamsSkipped = 0;
  for (const [teamKey, value] of entriesOf(teamsRaw)) {
    if (!isObj(value)) { malformedTeamsSkipped++; continue; }
    const id = cleanText(value.id || teamKey, 128);
    if (teamIds.has(id)) { duplicateTeamsSkipped++; continue; }
    teamIds.add(id);
    const roster = buildTeamRoster(value, profiles);
    const regs = (regsByTeam.get(id) || []).slice().sort(byNewest);
    const st = isObj(stats[id]) ? stats[id] : null;
    const tournamentIds = [...new Set([...regs.map((r) => r.tournamentId), cleanText(value.tournamentId, 128)].filter(Boolean))];
    teams.push({
      id,
      name: cleanText(value.name, 120) || 'Unnamed team',
      description: cleanText(value.description, 400),
      status: cleanText(value.status, 30) || 'unknown',
      source: value.source === 'tournament-registration' ? 'Tournament registration' : 'Community team (Team HQ)',
      createdAt: ts(value.createdAt),
      leaderName: cleanText(value.leaderName, 80),
      leaderUid: cleanText(value.leaderUid, 128),
      declaredMemberCount: num(value.memberCount),
      maxMembers: num(value.maxMembers),
      roster,
      registrations: regs,
      tournaments: tournamentIds.map((tid) => ({ id: tid, title: cleanText(tournaments[tid]?.title, 120) })),
      stats: st ? { matches: num(st.matches), wins: num(st.wins), points: num(st.points), winRate: num(st.winRate) } : null,
      invites: (invitesByTeam.get(id) || []).sort(byNewest),
      registrationOnly: false
    });
  }

  teams.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  teams.forEach((t, i) => { t.no = i + 1; });

  // ---- Registration-only entries: a tournament entry whose team has no `teams/` record yet
  // (e.g. awaiting payment). Listed in a separate appendix; never counted as Team HQ teams.
  const registrationOnly = [];
  for (const [teamId, regs] of regsByTeam.entries()) {
    if (teamIds.has(teamId)) continue;
    const sorted = regs.slice().sort(byNewest);
    registrationOnly.push({
      id: teamId,
      name: sorted[0].teamName || 'Unnamed team',
      status: sorted[0].status || 'unknown',
      leaderName: sorted[0].captainName,
      registrations: sorted,
      tournaments: [...new Set(sorted.map((r) => r.tournamentId))].map((tid) => ({ id: tid, title: cleanText(tournaments[tid]?.title, 120) })),
      registrationOnly: true
    });
  }
  registrationOnly.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.id.localeCompare(b.id));
  registrationOnly.forEach((t, i) => { t.no = teams.length + i + 1; });

  // ---- Summary (computed only from the data above; nothing invented).
  const teamStatus = new Map(), regStatus = new Map(), payStatus = new Map(), roles = new Map();
  const playerKeys = new Set(), gameUids = new Set(), tournamentIds = new Set();
  let rosterEntries = 0, playersMissingGameUid = 0, teamsWithoutRoster = 0, teamsWithoutRegistrations = 0, invitesTotal = 0, substitutes = 0;
  for (const t of teams) {
    bump(teamStatus, t.status);
    if (!t.roster.length) teamsWithoutRoster++;
    if (!t.registrations.length) teamsWithoutRegistrations++;
    invitesTotal += t.invites.length;
    t.tournaments.forEach((x) => tournamentIds.add(x.id));
    t.roster.forEach((p, i) => {
      rosterEntries++;
      playerKeys.add(p.gameUid ? `game:${p.gameUid}` : p.accountUid ? `account:${p.accountUid}` : `team:${t.id}:${i}`);
      if (p.gameUid) gameUids.add(p.gameUid); else playersMissingGameUid++;
      bump(roles, p.role);
      if (p.role === 'Substitute') substitutes++;
    });
  }
  for (const t of [...teams, ...registrationOnly]) t.registrations.forEach((r) => {
    bump(regStatus, r.status || 'unknown');
    bump(payStatus, r.paymentStatus || 'not recorded');
    if (r.tournamentId) tournamentIds.add(r.tournamentId);
  });

  return {
    generatedAt: now,
    teams,
    registrationOnly,
    summary: {
      totalTeams: teams.length,
      totalPlayers: playerKeys.size,
      rosterEntries,
      totalGameUids: gameUids.size,
      tournamentsRepresented: tournamentIds.size,
      registrationsTotal: registrationCount,
      registrationOnlyEntries: registrationOnly.length,
      substitutes,
      invitesTotal,
      teamsWithoutRoster,
      teamsWithoutRegistrations,
      playersMissingGameUid,
      duplicateTeamsSkipped,
      malformedTeamsSkipped,
      teamStatus: toSortedList(teamStatus),
      registrationStatus: toSortedList(regStatus),
      paymentStatus: toSortedList(payStatus),
      roles: toSortedList(roles)
    }
  };
}
