// Test-only seed data for the Team Directory export. Mirrors the real Firebase shapes used by platform.js.
export function seedTeams(db, { count = 12, withEdgeCases = true } = {}) {
  const teams = {}, regs = {}, payments = {}, stats = {}, invites = {}, profiles = {};
  const tournaments = {
    t1: { id: 't1', title: 'Champdani eSports Season 2', status: 'registration_open' },
    t2: { id: 't2', title: 'Winter Clash Invitational', status: 'completed' }
  };
  let uid = 100000000;
  for (let i = 0; i < count; i++) {
    const id = `team_${String(i).padStart(4, '0')}`;
    const capUid = `fbuid${String(i).padStart(4, '0')}ABCDEFGHIJKLMNOPQR`;
    const size = 4 + (i % 3 === 0 ? 1 : 0) + (i % 7 === 0 ? 2 : 0); // 4, 5 or 6/7 (substitutes)
    const players = Array.from({ length: size }, (_, k) => ({ name: `Player ${i}-${k}`, uid: String(uid), gameUid: String(uid++), role: k === 0 ? 'leader' : k < 4 ? 'member' : 'substitute' }));
    const members = {};
    players.forEach((p, k) => { const key = k === 0 ? capUid : `ff_${p.gameUid}`; members[key] = { uid: key, gameUid: p.gameUid, name: p.name, role: p.role, joinedAt: 1764700000000 + k * 1000 }; });
    teams[id] = { id, name: `Team ${i} Esports`, description: `Registered for ${tournaments.t1.title}`, leaderUid: capUid, leaderName: players[0].name, members, memberCount: size, maxMembers: size, status: i % 5 === 4 ? 'suspended' : 'active', createdAt: 1764600000000 + i * 60000, source: 'tournament-registration', tournamentId: 't1' };
    const payId = `pay_${i}`;
    regs.t1 = regs.t1 || {};
    regs.t1[id] = { id, tournamentId: 't1', teamId: id, teamName: teams[id].name, captainUid: capUid, captainName: players[0].name, players, status: 'confirmed', paymentMethod: i % 2 ? 'cash' : 'online', paymentId: payId, paymentStatus: i % 4 === 0 ? 'pending_review' : 'verified', createdAt: 1764600000000 + i * 60000, confirmedAt: 1764610000000 };
    payments[payId] = { id: payId, method: i % 2 ? 'cash' : 'online', status: 'verified', amount: 50, currency: 'INR', screenshotUrl: 'https://private.example/receipt.png', secretCodeHash: 'SHOULD_NEVER_APPEAR' };
    if (i % 3 === 0) { stats[id] = { teamId: id, matches: 6 + i, wins: i % 4, points: 40 + i, winRate: 25 }; }
    if (i % 4 === 0) { invites[`inv_${i}`] = { id: `inv_${i}`, teamId: id, fromUid: capUid, fromName: players[0].name, toUid: 'someInvitedAccountUid0123456789', status: 'pending', createdAt: 1764650000000 }; }
    if (i % 6 === 0) { regs.t2 = regs.t2 || {}; regs.t2[`${id}_w`] = { id: `${id}_w`, tournamentId: 't2', teamId: id, teamName: `${teams[id].name} (Winter)`, captainUid: capUid, captainName: players[0].name, players: players.slice(0, 4).map((p) => ({ ...p, name: `${p.name} (old)` })), status: 'confirmed', paymentMethod: 'online', createdAt: 1763600000000 }; }
  }
  if (withEdgeCases) {
    // community team: members keyed by account uid, no gameUid; UID only from public profile
    profiles.acctA = { uid: 'acctA', name: 'Profile Only Player', ffUid: '555000111' };
    teams.team_edge1 = { id: 'team_edge1', name: 'Community Squad ' + 'VeryLongTeamNameWithoutSpaces'.repeat(2), leaderUid: 'acctB', leaderName: 'Cap B', members: { acctB: { uid: 'acctB', name: 'Cap B', role: 'leader', joinedAt: 1764000000000 }, acctA: { uid: 'acctA', role: 'member' } }, memberCount: 9, maxMembers: 5, status: 'active', createdAt: 1764000000000 };
    // malformed / missing fields
    teams.team_edge2 = { name: null, members: null, status: undefined };
    teams.team_edge3 = 'garbage';
    teams.team_edge4 = { id: 'team_edge4', name: 'Evil <b>&amp; "name"\u202E\u0000 ' + 'নাম', members: { x: { name: 'Zero\u200BWidth', gameUid: '1'.repeat(64) } }, status: 'active' };
    // registration-only entry (pending payment, no teams/ record)
    regs.t1.orphan1 = { id: 'orphan1', tournamentId: 't1', teamId: 'orphan1', teamName: 'Pending Payment FC', captainUid: 'capOrphan', captainName: 'Orphan Cap', players: [{ name: 'O1', gameUid: '777000111', role: 'leader' }, { name: 'O2', gameUid: '777000222', role: 'member' }], status: 'pending_payment', paymentMethod: 'online', createdAt: 1764700500000 };
  }
  db.store.set('teams', teams);
  db.store.set('tournamentRegistrations', regs);
  db.store.set('tournaments', tournaments);
  db.store.set('teamStats', stats);
  db.store.set('teamInvites', invites);
  db.store.set('payments', payments);
  db.store.set('publicPlayers', profiles);
  return db;
}
