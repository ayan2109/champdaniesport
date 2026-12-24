import { Router } from 'express';
import { db } from '../config/firebase.js';
import { requireAuth, allow } from '../middleware/auth.js';
import { getPlacementPoints, calculateMatchScore, compareTeamStandings } from '../utils/scoringMath.js';

const r = Router();
const now = () => Date.now();
const obj = value => value && typeof value === 'object' ? value : {};
const placePts = getPlacementPoints;
const sortTeams = rows => rows.sort(compareTeamStandings);
const sortPlayers = rows => rows.sort((a, b) =>
  b.totalKills - a.totalKills || b.averageKills - a.averageKills || b.highestKills - a.highestKills || a.name.localeCompare(b.name)
);

function getPlayers(result) {
  return Array.isArray(result.players) ? result.players : [];
}

async function recalc(tournamentId) {
  const [allMatchesRaw, publicPlayersRaw, usersRaw] = await Promise.all([db.get('scoringMatches'), db.get('publicPlayers'), db.get('users')]);
  const allMatches = obj(allMatchesRaw);
  const publicPlayers = obj(publicPlayersRaw);
  const users = obj(usersRaw);
  const ffNameByGameUid = new Map();
  for (const profile of [...Object.values(publicPlayers), ...Object.values(users)]) {
    const gameUid = String(profile?.ffUid || profile?.gameUid || '').trim();
    const ffName = String(profile?.ffName || '').trim();
    if (gameUid && ffName) ffNameByGameUid.set(gameUid, ffName);
  }
  const tournamentMatches = Object.values(allMatches).filter(match =>
    String(match.tournamentId || '') === String(tournamentId)
  );
  const matches = tournamentMatches.filter(match =>
    String(match.status || '').toLowerCase() === 'published'
  );

  // Never erase a previously calculated leaderboard merely because an older
  // deployment used a different match path/schema or this tournament has no
  // match records in the currently queried collection. Keep the cached snapshot
  // and surface a warning so the mismatch can be investigated.
  if (matches.length === 0) {
    const cached = await db.get(`scoringStandings/${tournamentId}`);
    if (cached && (Array.isArray(cached.teams) && cached.teams.length ||
                   Array.isArray(cached.players) && cached.players.length)) {
      const reason = tournamentMatches.length === 0
        ? 'No matching scoringMatches records were found; showing the last saved standings snapshot.'
        : 'No published matches are currently available; showing the last saved published standings snapshot.';
      return { ...cached, sourceWarning: reason };
    }
  }

  const teamMap = {};
  const playerMap = {};
  const stageGroups = {};
  const playerStageGroups = {};

  for (const match of matches) {
    const stage = match.stage || 'qualifier';
    const groupId = String(match.groupId || 'Overall');

    for (const result of Array.isArray(match.results) ? match.results : []) {
      const players = getPlayers(result);
      const playerKills = players.reduce((sum, player) => sum + Math.max(0, Number(player.kills) || 0), 0);
      const kills = playerKills;
      const placement = Number(result.placement) || 0;
      const placementScore = placePts(placement);
      const points = kills;
      const totalPoints = placementScore + points;
      const booyah = placement === 1 ? 1 : 0;

      const team = teamMap[result.teamId] ||= {
        teamId: result.teamId, name: result.teamName || 'Unknown team',
        matches: 0, booyahs: 0, totalKills: 0, placementPoints: 0,
        points: 0, totalPoints: 0, history: [], stageStats: {}
      };
      team.matches += 1;
      team.booyahs += booyah;
      team.totalKills += kills;
      team.placementPoints += placementScore;
      team.points += points;
      team.totalPoints += totalPoints;
      team.history.push({
        matchId: match.id, stage, groupId, matchNumber: match.matchNumber,
        placement, kills, points, placementPoints: placementScore, totalPoints
      });
      const stageStat = team.stageStats[stage] ||= {
        stage, matches: 0, booyahs: 0, totalKills: 0, placementPoints: 0, points: 0, totalPoints: 0
      };
      stageStat.matches += 1;
      stageStat.booyahs += booyah;
      stageStat.totalKills += kills;
      stageStat.placementPoints += placementScore;
      stageStat.points += points;
      stageStat.totalPoints += totalPoints;

      const groupTeams = stageGroups[stage] ||= {};
      const group = groupTeams[groupId] ||= {};
      const groupTeam = group[result.teamId] ||= {
        teamId: result.teamId, name: result.teamName || 'Unknown team',
        matches: 0, booyahs: 0, totalKills: 0, placementPoints: 0, points: 0, totalPoints: 0
      };
      groupTeam.matches += 1;
      groupTeam.booyahs += booyah;
      groupTeam.totalKills += kills;
      groupTeam.placementPoints += placementScore;
      groupTeam.points += points;
      groupTeam.totalPoints += totalPoints;

      for (const player of players) {
        const uid = String(player.uid || '').trim();
        if (!uid) continue;
        const playerKillsValue = Math.max(0, Number(player.kills) || 0);
        const p = playerMap[uid] ||= {
          uid, name: ffNameByGameUid.get(uid) || player.ffName || player.name || 'Player',
          matches: 0, totalKills: 0, highestKills: 0, booyahParticipation: 0,
          teamHistory: [], stageStats: {}
        };
        p.matches += 1;
        p.totalKills += playerKillsValue;
        p.highestKills = Math.max(p.highestKills, playerKillsValue);
        p.booyahParticipation += booyah;
        const teamHistory = p.teamHistory.find(item => item.teamId === result.teamId);
        if (teamHistory) teamHistory.matches += 1;
        else p.teamHistory.push({ teamId: result.teamId, teamName: result.teamName || 'Unknown team', matches: 1 });
        p.latestTeamId = result.teamId;
        p.latestTeamName = result.teamName || 'Unknown team';
        const ps = p.stageStats[stage] ||= { stage, matches: 0, totalKills: 0, booyahs: 0, highestKills: 0 };
        ps.matches += 1;
        ps.totalKills += playerKillsValue;
        ps.booyahs += booyah;
        ps.highestKills = Math.max(ps.highestKills, playerKillsValue);

        const stagePlayers = playerStageGroups[stage] ||= {};
        const groupPlayers = stagePlayers[groupId] ||= {};
        const gp = groupPlayers[uid] ||= {
          uid, name: ffNameByGameUid.get(uid) || player.ffName || player.name || 'Player', teamId: result.teamId,
          teamName: result.teamName || 'Unknown team', matches: 0, totalKills: 0,
          highestKills: 0, booyahParticipation: 0
        };
        gp.matches += 1;
        gp.totalKills += playerKillsValue;
        gp.highestKills = Math.max(gp.highestKills, playerKillsValue);
        gp.booyahParticipation += booyah;
        gp.teamId = result.teamId;
        gp.teamName = result.teamName || 'Unknown team';
      }
    }
  }

  const teams = sortTeams(Object.values(teamMap));
  teams.forEach((team, index) => {
    team.rank = index + 1;
    team.averageKills = Number((team.totalKills / Math.max(1, team.matches)).toFixed(2));
  });

  const players = Object.values(playerMap).map(player => ({
    ...player,
    teamId: player.latestTeamId,
    teamName: player.latestTeamName,
    averageKills: Number((player.totalKills / Math.max(1, player.matches)).toFixed(2)),
    mvpScore: player.totalKills
  }));
  sortPlayers(players).forEach((player, index) => { player.rank = index + 1; });

  for (const [stage, groups] of Object.entries(stageGroups)) {
    for (const [groupId, group] of Object.entries(groups)) {
      const rows = sortTeams(Object.values(group));
      groups[groupId] = Object.fromEntries(rows.map((row, index) => [row.teamId, { ...row, rank: index + 1 }]));
    }
  }
  for (const [stage, groups] of Object.entries(playerStageGroups)) {
    for (const [groupId, group] of Object.entries(groups)) {
      const rows = Object.values(group).map(player => ({
        ...player,
        averageKills: Number((player.totalKills / Math.max(1, player.matches)).toFixed(2)),
        mvpScore: player.totalKills
      }));
      sortPlayers(rows).forEach((player, index) => { player.rank = index + 1; });
      groups[groupId] = Object.fromEntries(rows.map(player => [player.uid, player]));
    }
  }

  const standings = {
    teams, players, stageGroups, playerStageGroups,
    mvp: players[0] ? { ...players[0], metric: 'Most total kills; ties by average kills, then highest single-match kills' } : null,
    publishedMatches: matches.length,
    updatedAt: now()
  };
  await db.set(`scoringStandings/${tournamentId}`, standings);
  return standings;
}

// Leaderboard season picker includes completed and archived seasons for historical results.
r.get('/scoring/tournaments', async (req, res, next) => {
  try {
    const [all, registrations] = await Promise.all([db.get('tournaments'), db.get('tournamentRegistrations')]);
    const rows = Object.values(obj(all)).filter(t => t && t.status !== 'draft')
      .sort((a, b) => Number(b.createdAt || b.startAt || 0) - Number(a.createdAt || a.startAt || 0))
      .map(t => ({
        id: t.id, title: t.title, status: t.status,
        createdAt: t.createdAt || 0, startAt: t.startAt || 0,
        seasonNumber: t.seasonNumber || null,
        registeredTeams: Object.values(obj(obj(registrations)[t.id])).filter(x => x.status === 'confirmed').length
      }));
    res.json(rows);
  } catch (error) { next(error); }
});

// Resolve the signed-in player's tournament team(s) using account UID and Free Fire UID.
r.get('/scoring/my-team-ids', requireAuth, async (req, res, next) => {
  try {
    const tournamentId = String(req.query.tournamentId || '');
    if (!tournamentId) return res.json({ teamIds: [] });
    const [registrations, teamMembership, profile] = await Promise.all([
      db.get(`tournamentRegistrations/${tournamentId}`),
      db.get(`teamMembership/${req.user.uid}`),
      db.get(`users/${req.user.uid}`)
    ]);
    const ids = new Set();
    if (typeof teamMembership === 'string' && !teamMembership.startsWith('__')) ids.add(teamMembership);
    const myGameUid = String(profile?.ffUid || req.user.ffUid || '').trim();
    for (const entry of Object.values(obj(registrations))) {
      if (!entry || entry.status !== 'confirmed') continue;
      const isCaptain = String(entry.captainUid || '') === String(req.user.uid);
      const isRosterMember = (Array.isArray(entry.players) ? entry.players : []).some(player =>
        String(player?.uid || '') === String(req.user.uid) ||
        (myGameUid && String(player?.gameUid || player?.uid || '').trim() === myGameUid)
      );
      if (isCaptain || isRosterMember) ids.add(String(entry.teamId || entry.id || ''));
    }
    ids.delete('');
    res.json({ teamIds: [...ids] });
  } catch (error) { next(error); }
});

r.get('/scoring/leaderboard', async (req, res, next) => {
  try {
    const tournamentId = String(req.query.tournamentId || '');
    if (!tournamentId) return res.json({ teams: [], players: [], stageGroups: {}, playerStageGroups: {}, mvp: null });
    res.json(await recalc(tournamentId));
  } catch (error) { next(error); }
});

r.get('/scoring/matches/:tid', requireAuth, allow('super_admin'), async (req, res, next) => {
  try {
    const all = obj(await db.get('scoringMatches'));
    res.json(Object.values(all).filter(match => match.tournamentId === req.params.tid)
      .sort((a, b) => (a.scheduledAt || a.createdAt) - (b.scheduledAt || b.createdAt)));
  } catch (error) { next(error); }
});

r.post('/admin/scoring/matches', requireAuth, allow('super_admin'), async (req, res, next) => {
  try {
    const body = req.body || {};
    const tournamentId = String(body.tournamentId || '');
    const stage = String(body.stage || '');
    const groupId = String(body.groupId || '').trim();
    const matchNumber = Number(body.matchNumber);
    if (!tournamentId || !['qualifier', 'semi_final', 'grand_final'].includes(stage) || !groupId || !Number.isInteger(matchNumber) || matchNumber < 1) {
      return res.status(400).json({ message: 'Tournament, stage, group and valid match number are required.' });
    }
    const tournament = await db.get(`tournaments/${tournamentId}`);
    if (!tournament) return res.status(404).json({ message: 'Tournament not found.' });
    const existing = obj(await db.get('scoringMatches'));
    if (Object.values(existing).some(match => match.tournamentId === tournamentId && match.stage === stage && match.groupId === groupId && Number(match.matchNumber) === matchNumber)) {
      return res.status(409).json({ message: 'A match with this stage, group and match number already exists.' });
    }
    const registrations = obj(await db.get(`tournamentRegistrations/${tournamentId}`));
    const teamIds = Array.isArray(body.teamIds) ? [...new Set(body.teamIds.map(String))] : [];
    if (!teamIds.length || teamIds.length > 12) return res.status(400).json({ message: 'Select between 1 and 12 teams.' });
    const selected = [];
    for (const teamId of teamIds) {
      const registration = registrations[teamId];
      if (!registration || registration.status !== 'confirmed') return res.status(400).json({ message: 'Only confirmed tournament teams can be assigned.' });
      const roster = (Array.isArray(registration.players) ? registration.players : [])
        .filter(player => player.role !== 'substitute')
        .map((player, index) => ({
          uid: String(player.gameUid || player.uid || '').trim(),
          name: String(player.name || `Player ${index + 1}`)
        })).filter(player => player.uid);
      if (roster.length !== 4) return res.status(400).json({ message: `${registration.teamName} must have exactly four active players.` });
      selected.push({ teamId, teamName: registration.teamName, players: roster });
    }
    const match = {
      id: db.key(), tournamentId, tournamentTitle: tournament.title, stage, groupId, matchNumber,
      title: String(body.title || `${stage.replace('_', ' ')} · Group ${groupId} · Match ${matchNumber}`).trim(),
      map: String(body.map || 'Bermuda'), scheduledAt: Number(body.scheduledAt || 0),
      roomId: String(body.roomId || ''), roomPassword: String(body.roomPassword || ''),
      teams: selected, status: 'draft',
      results: selected.map((team, index) => ({
        teamId: team.teamId, teamName: team.teamName, placement: index + 1,
        kills: 0, placementPoints: placePts(index + 1), points: 0,
        players: team.players.map(player => ({ ...player, kills: 0 }))
      })),
      createdAt: now(), createdBy: req.user.uid
    };
    await db.set(`scoringMatches/${match.id}`, match);
    const { roomPassword, ...safe } = match;
    res.status(201).json(safe);
  } catch (error) { next(error); }
});

r.put('/admin/scoring/matches/:id/draft', requireAuth, allow('super_admin'), async (req, res, next) => {
  try {
    const match = await db.get(`scoringMatches/${req.params.id}`);
    if (!match) return res.status(404).json({ message: 'Match not found.' });
    if (match.status === 'published') return res.status(409).json({ message: 'Open correction mode before editing published results.' });
    const registrations = obj(await db.get(`tournamentRegistrations/${match.tournamentId}`));
    const input = Array.isArray(req.body?.results) ? req.body.results : [];
    if (input.length < 1 || input.length > 12) return res.status(400).json({ message: 'A match must contain between 1 and 12 teams.' });
    const seenTeams = new Set();
    const seenPlaces = new Set();
    const cleaned = [];
    for (const row of input) {
      const teamId = String(row.teamId || '');
      const registration = registrations[teamId];
      if (!registration || registration.status !== 'confirmed') return res.status(400).json({ message: 'Only confirmed tournament teams can be scored.' });
      if (seenTeams.has(teamId)) return res.status(400).json({ message: 'A team can appear only once in a match.' });
      const placement = Number(row.placement);
      if (!Number.isInteger(placement) || placement < 1 || placement > input.length || seenPlaces.has(placement)) {
        return res.status(400).json({ message: `For a ${input.length}-team match, use each placement from 1 to ${input.length} exactly once.` });
      }
      const roster = (Array.isArray(registration.players) ? registration.players : [])
        .filter(player => player.role !== 'substitute')
        .map((player, index) => ({
          uid: String(player.gameUid || player.uid || '').trim(),
          name: String(player.name || `Player ${index + 1}`)
        })).filter(player => player.uid);
      if (roster.length !== 4) return res.status(400).json({ message: `${registration.teamName} must have exactly four active players.` });
      const suppliedPlayers = Array.isArray(row.players) ? row.players : [];
      const players = roster.map(player => {
        const supplied = suppliedPlayers.find(item => String(item.uid || '') === player.uid);
        const kills = Number(supplied?.kills);
        return { ...player, kills };
      });
      if (players.some(player => !Number.isInteger(player.kills) || player.kills < 0)) {
        return res.status(400).json({ message: `Enter a valid non-negative kill count for all four players in ${registration.teamName}.` });
      }
      const score = calculateMatchScore(placement, players);
      seenTeams.add(teamId);
      seenPlaces.add(placement);
      cleaned.push({ teamId, teamName: registration.teamName, placement, ...score, players });
    }
    match.results = cleaned;
    match.updatedAt = now();
    match.updatedBy = req.user.uid;
    await db.set(`scoringMatches/${match.id}`, match);
    res.json(match);
  } catch (error) { next(error); }
});

r.post('/admin/scoring/matches/:id/publish', requireAuth, allow('super_admin'), async (req, res, next) => {
  try {
    const match = await db.get(`scoringMatches/${req.params.id}`);
    if (!match) return res.status(404).json({ message: 'Match not found.' });
    if (match.status === 'published') return res.status(409).json({ message: 'Match already published.' });
    const results = Array.isArray(match.results) ? match.results : [];
    if (results.length < 1 || results.length > 12) return res.status(400).json({ message: 'A match must contain between 1 and 12 teams.' });
    const places = results.map(result => Number(result.placement));
    if (new Set(places).size !== results.length || new Set(results.map(result => result.teamId)).size !== results.length ||
      Array.from({ length: results.length }, (_, index) => index + 1).some(place => !places.includes(place))) {
      return res.status(400).json({ message: 'Every team must have a unique consecutive placement.' });
    }
    for (const result of results) {
      const players = getPlayers(result);
      if (players.length !== 4 || players.some(player => !Number.isInteger(Number(player.kills)) || Number(player.kills) < 0)) {
        return res.status(400).json({ message: `Correct all four player kill entries for ${result.teamName} before publishing.` });
      }
      Object.assign(result, calculateMatchScore(result.placement, players));
    }
    match.results = results.sort((a, b) => a.placement - b.placement);
    match.status = 'published';
    match.publishedAt = now();
    match.publishedBy = req.user.uid;
    await db.set(`scoringMatches/${match.id}`, match);
    const standings = await recalc(match.tournamentId);
    const report = [
      'CHAMPDANI eSPORTS', 'FREE FIRE MAX – BR',
      `${match.stage.toUpperCase()} | GROUP ${match.groupId} | MATCH ${match.matchNumber}`, '',
      ...match.results.map(result => `#${result.placement} – ${result.teamName}\n${result.placementPoints} Placement + ${result.points} Kills = ${result.totalPoints} Points${result.placement === 1 ? ' 🏆' : ''}`),
      '', `Total teams: ${match.results.length}`, `Match winner: ${match.results[0].teamName}`,
      `Highest kill team: ${[...match.results].sort((a, b) => b.kills - a.kills)[0].teamName}`,
      `Total kills: ${match.results.reduce((sum, result) => sum + result.kills, 0)}`
    ].join('\n');
    await db.set(`auditLogs/${db.key()}`, {
      actorUid: req.user.uid, actorName: req.user.name || '', actorRole: req.user.role,
      action: 'scoring.match.publish', targetId: match.id,
      details: { tournamentId: match.tournamentId, stage: match.stage, groupId: match.groupId },
      createdAt: now()
    });
    res.json({ ok: true, match, standings, whatsappText: report });
  } catch (error) { next(error); }
});

r.post('/admin/scoring/matches/:id/correct', requireAuth, allow('super_admin'), async (req, res, next) => {
  try {
    const match = await db.get(`scoringMatches/${req.params.id}`);
    if (!match || match.status !== 'published') return res.status(404).json({ message: 'Published match not found.' });
    const before = match.results;
    match.status = 'draft';
    match.updatedAt = now();
    match.correctionOpenedAt = now();
    await db.set(`scoringMatches/${match.id}`, match);
    await recalc(match.tournamentId);
    await db.set(`auditLogs/${db.key()}`, {
      actorUid: req.user.uid, actorRole: req.user.role,
      action: 'scoring.match.correction.opened', targetId: match.id,
      before, createdAt: now()
    });
    res.json({ ok: true, message: 'Correction mode opened. Edit the player kills and publish again.' });
  } catch (error) { next(error); }
});

export default r;
