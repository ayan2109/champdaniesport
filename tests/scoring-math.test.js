import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateMatchScore, getPlacementPoints, sumPlayerKills, compareTeamStandings } from '../utils/scoringMath.js';

test('four player kills are summed exactly once', () => {
  assert.equal(sumPlayerKills([{kills:4},{kills:3},{kills:2},{kills:1}]), 10);
});
test('first place with ten kills totals 22 points', () => {
  assert.deepEqual(calculateMatchScore(1,[{kills:4},{kills:3},{kills:2},{kills:1}]), {
    kills:10, points:10, placementPoints:12, totalPoints:22
  });
});
test('second place with ten kills totals 19 points', () => {
  assert.deepEqual(calculateMatchScore(2,[{kills:4},{kills:3},{kills:2},{kills:1}]), {
    kills:10, points:10, placementPoints:9, totalPoints:19
  });
});
test('ninth place with five kills totals five points', () => {
  assert.deepEqual(calculateMatchScore(9,[{kills:2},{kills:1},{kills:1},{kills:1}]), {
    kills:5, points:5, placementPoints:0, totalPoints:5
  });
});
test('placement scoring supports 1 to 12 team rooms', () => {
  assert.equal(getPlacementPoints(12), 0);
  assert.equal(getPlacementPoints(8), 1);
});
test('negative and fractional player kills are rejected', () => {
  assert.throws(() => sumPlayerKills([{kills:-1}]), /non-negative whole numbers/);
  assert.throws(() => sumPlayerKills([{kills:1.5}]), /non-negative whole numbers/);
});

test('team standings tie-break uses points, then Booyahs, then kills', () => {
  const booyahTeam = { name: 'Team B', totalPoints: 18, booyahs: 1, totalKills: 6 };
  const killTeam = { name: 'Team A', totalPoints: 18, booyahs: 0, totalKills: 9 };
  assert.ok(compareTeamStandings(booyahTeam, killTeam) < 0);
  const moreKills = { name: 'Team C', totalPoints: 18, booyahs: 1, totalKills: 10 };
  assert.ok(compareTeamStandings(moreKills, booyahTeam) < 0);
  const morePoints = { name: 'Team D', totalPoints: 19, booyahs: 0, totalKills: 1 };
  assert.ok(compareTeamStandings(morePoints, moreKills) < 0);
});
