export const PLACEMENT_POINTS = Object.freeze([12, 9, 7, 5, 4, 3, 2, 1, 0, 0, 0, 0]);

export function getPlacementPoints(position) {
  const place = Number(position);
  if (!Number.isInteger(place) || place < 1 || place > 12) return 0;
  return PLACEMENT_POINTS[place - 1];
}

export function sumPlayerKills(players) {
  if (!Array.isArray(players)) throw new TypeError('Player kill records are required.');
  return players.reduce((sum, player) => {
    const kills = Number(player?.kills);
    if (!Number.isInteger(kills) || kills < 0) throw new RangeError('Player kills must be non-negative whole numbers.');
    return sum + kills;
  }, 0);
}

export function calculateMatchScore(placement, players) {
  const kills = sumPlayerKills(players);
  const placementScore = getPlacementPoints(placement);
  return {
    kills,
    points: kills,
    placementPoints: placementScore,
    totalPoints: placementScore + kills
  };
}

export function compareTeamStandings(a, b) {
  return Number(b?.totalPoints || 0) - Number(a?.totalPoints || 0)
    || Number(b?.totalKills || 0) - Number(a?.totalKills || 0)
    || Number(b?.booyahs || 0) - Number(a?.booyahs || 0)
    || String(a?.name || '').localeCompare(String(b?.name || ''));
}
