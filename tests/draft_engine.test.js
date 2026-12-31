const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const E = require('../site/draft/engine.js');

const read = f => fs.readFileSync(path.join(__dirname, '../site/app', f), 'utf8');
const html = read('index.html'), RAW = JSON.parse(read('data/players.json')), KDEF = JSON.parse(read('data/k_def.json')), SCARCITY = JSON.parse(read('data/scarcity.json'));
const league = (teams = 12, slot = 6, slots = {}, scoring = 'half_ppr') => ({ teams, slot, scoring, slots: { ...E.DEFAULT_SLOTS, ...slots } });
const board = s => E.preparePlayers([...RAW, ...KDEF], s, SCARCITY);
const seeded = a => () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };

// The classic board's own functions, run unchanged.
function classic(raw, s) {
  const names = ['injuryStatusInfo', 'frontLoadedAvailability', 'playerWeeklyAvailability', 'injuryAvailabilityAdjustment', 'computeClientVBD', 'getPositionCounts',
    'getRosterPlan', 'rosterNeeds', 'mandatoryRosterNeeds', 'formatMandatoryNeeds', 'getRosterDraftConstraint', 'rosterCoverage', 'sigmoid', 'boundedRecommendationSignal',
    'snakeSlotForPick', 'nextOwnPickAtOrAfter', 'nextOwnPickAfter', 'ownPickInRound', 'getLiveDraftTiming', 'adpGuardedScore', 'getRecommendations', 'avoidInfo',
    'adpFirstOrder', 'adpFirstPool', 'skippedAtPrice', 'adjustScoring'];
  const code = names.map(n => html.match(new RegExp(`^function ${n}\\([\\s\\S]*?^}`, 'm'))[0]).join('\n');
  const saved = E.toSaved(s, []).settings;
  return new Function('allPlayers', 'rosterConfig', 'scarcityData', 'scoringFormat', `
    let myTeamIds=[],opponentIds=[],recommendedIds=new Set(),replacementLevels={},boardOrderCache=null,shown=[];
    const playerMap=Object.fromEntries(allPlayers.map(p=>[p.player_id,p]));
    const annotateDraftRisks=()=>{},updateLiveValueVsAdp=()=>{},renderRecommendations=r=>{shown=r};
    ${html.match(/^const AVOID_\w+=.*;$/gm).join('\n')}
    ${code}
    adjustScoring();[...allPlayers].filter(p=>p.position!=='K'&&p.position!=='DEF').sort((a,b)=>(b.projected_points||0)-(a.projected_points||0)).forEach((p,i)=>{p.model_rank=i+1});
    return (mine,others)=>{myTeamIds=mine;opponentIds=others;computeClientVBD();getRecommendations();return {list:shown.map(p=>p.player_id),skipped:skippedAtPrice(getLiveDraftTiming()).map(p=>p.player_id)};};
  `)(structuredClone(raw), { num_teams: s.teams, draft_slot: s.slot, bench_size: s.slots.BENCH, roster_slots: saved.slots, flex_eligible: ['rb', 'wr', 'te'] }, SCARCITY, s.scoring);
}

test('suggests the same players as the classic board', () => {
  // Add injuries to early players so those rules are compared too.
  const raw = structuredClone([...RAW, ...KDEF]);
  const early = raw.filter(p => p.adp < 100 && p.position !== 'DEF').sort((a, b) => a.adp - b.adp);
  [[8, { injury_status: 'IR', season_outlook: 'season_out' }], [15, { injury_status: 'Questionable' }], [22, { injury_status: 'SUS', suspension_games: 6 }], [33, { injury_status: 'PUP' }],
    [41, { injury_status: 'INJ', season_outlook: 'expected_absence', expected_games_missed: 3.5 }], [52, { injury_status: 'Doubtful' }]].forEach(([i, x]) => Object.assign(early[i], x));
  let compared = 0;
  for (const s of [league(12, 6), league(10, 1), league(14, 14), league(8, 3, { BENCH: 4, FLEX: 2 }), league(12, 9, { K: 0, DEF: 0 }, 'ppr'), league(12, 2, {}, 'standard')]) {
    const players = E.preparePlayers(raw, s, SCARCITY), app = classic(raw, s), others = E.makeOpponents(s, players, seeded(s.teams * 100 + s.slot)), picks = [];
    while (picks.length < E.totalPicks(s)) {
      if (!E.isMine(s, picks.length)) { picks.push(E.opponentPick(s, players, picks, others)); continue; }
      const r = E.recommend(s, players, picks), saved = E.toSaved(s, picks), c = app(saved.my_team_ids, saved.opponent_ids);
      if (!r.list[0].special) { assert.deepEqual(r.list.map(p => p.id), c.list, `${s.teams} teams, pick ${picks.length + 1}`); compared++; }
      picks.push(r.list[0].id);
    }
  }
  assert.ok(compared > 60);
});

test('every practice draft ends with full, legal rosters for all teams', () => {
  for (const s of [league(12, 1), league(8, 8), league(14, 7), league(10, 5, { QB: 0, TE: 0, BENCH: 3 }), league(14, 2, { WR: 3, FLEX: 2, BENCH: 8 })]) {
    const players = board(s), others = E.makeOpponents(s, players, seeded(s.slot)), picks = [];
    while (picks.length < E.totalPicks(s)) picks.push(E.isMine(s, picks.length) ? E.recommend(s, players, picks).list[0].id : E.opponentPick(s, players, picks, others));
    assert.equal(new Set(picks).size, picks.length);
    for (let t = 1; t <= s.teams; t++) {
      const roster = E.rosterOf(s, players, picks, t);
      assert.equal(roster.length, E.rounds(s));
      assert.ok(E.lineup(s, roster).every(x => x.player), `team ${t} has an empty spot`);
    }
  }
});

test('snake order and next pick', () => {
  const s = league(12, 12);
  assert.deepEqual([0, 11, 12, 13, 23, 24].map(n => E.teamAt(s, n)), [1, 12, 12, 11, 1, 1]);
  assert.equal(E.nextMine(s, 13), 35);
  assert.equal(E.nextMine(s, 180), -1);
});

test('warns about AVOID players only when they are due', () => {
  const s = league(12, 6), players = board(s), jacobs = players.find(p => p.name === 'Josh Jacobs');
  assert.match(jacobs.avoid, /% below his draft price/);
  const order = players.filter(p => p !== jacobs).sort((a, b) => a.order - b.order).map(p => p.id);
  assert.ok(!E.recommend(s, players, order.slice(0, 5)).skipped.includes(jacobs));
  const r = E.recommend(s, players, order.slice(0, 29));
  assert.ok(r.skipped.includes(jacobs) && !r.list.includes(jacobs));
});

test('saved drafts restore in the same order, including skipped picks', () => {
  const s = league(10, 4), players = board(s), picks = players.slice(0, 27).map(p => p.id);
  picks[3] = E.SKIPPED; picks[11] = E.SKIPPED; picks[26] = E.SKIPPED;
  assert.deepEqual(E.fromSaved(JSON.parse(JSON.stringify(E.toSaved(s, picks)))), { settings: s, picks });
  assert.equal(E.fromSaved({ my_team_ids: ['a'], opponent_ids: [], settings: null }), null);
});

test('a classic board filled in out of order keeps every player', () => {
  const settings = E.toSaved(league(12, 6), []).settings;
  const r = E.fromSaved({ my_team_ids: ['me'], opponent_ids: Array.from({ length: 30 }, (_, i) => 'o' + i), settings });
  assert.equal(r.picks.filter(id => id !== E.SKIPPED).length, 31);
});

test('scoring format changes projections but not the ADP order', () => {
  const half = board(league()), ppr = board(league(12, 6, {}, 'ppr')), wr = p => p.name === "Ja'Marr Chase";
  assert.ok(ppr.find(wr).points > half.find(wr).points);
  assert.equal(ppr.find(wr).order, half.find(wr).order);
});
