const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const html = fs.readFileSync(path.join(__dirname, '../site/app/index.html'), 'utf8');
const NAMES = ['computeClientVBD', 'getPositionCounts', 'getRosterPlan', 'rosterNeeds', 'mandatoryRosterNeeds',
  'formatMandatoryNeeds', 'getRosterDraftConstraint', 'rosterCoverage', 'sigmoid', 'boundedRecommendationSignal',
  'snakeSlotForPick', 'nextOwnPickAtOrAfter', 'nextOwnPickAfter', 'ownPickInRound', 'getLiveDraftTiming',
  'adpGuardedScore', 'getRecommendations', 'avoidInfo', 'adpFirstOrder', 'adpFirstPool', 'skippedAtPrice'];

function engine(players, roster = {}, valueLost = {}) {
  const constants = html.match(/^const AVOID_\w+=.*;$/gm).join('\n');
  const functions = NAMES.map(name => {
    const match = html.match(new RegExp(`^function ${name}\\([\\s\\S]*?^}`, 'm'));
    assert.ok(match, `${name} is missing from the app`);
    return match[0];
  }).join('\n');
  return new Function('allPlayers', 'rosterConfig', 'valueLost', `
    let myTeamIds=[],opponentIds=[],recommendedIds=new Set(),scarcityData=[],replacementLevels={},boardOrderCache=null,shown=[];
    const playerMap=Object.fromEntries(allPlayers.map(p=>[p.player_id,p]));
    const annotateDraftRisks=()=>{},updateLiveValueVsAdp=()=>{},renderRecommendations=r=>{shown=r};
    const injuryAvailabilityAdjustment=p=>({reason:'',adjustedProjection:p.projected_points||0,adjustedVbd:p.vbd||0,penalty:0,valueLost:valueLost[p.player_id]||0});
    ${constants}
    ${functions}
    return {avoidInfo,
      picks(mine=[],opponents=[]){myTeamIds=mine;opponentIds=opponents;computeClientVBD();getRecommendations();return shown.map(p=>p.player_id);},
      skipped(mine=[],opponents=[]){myTeamIds=mine;opponentIds=opponents;return skippedAtPrice(getLiveDraftTiming()).map(p=>p.player_id);}};
  `)(players, {
    num_teams: 12, draft_slot: 1, bench_size: 6, flex_eligible: ['rb', 'wr', 'te'],
    roster_slots: { qb: 1, rb: 2, wr: 2, te: 1, flex: 1, k: 1, defense: 1, bench: 6, ...roster },
  }, valueLost);
}

function board() {
  const cycle = ['RB', 'WR', 'WR', 'RB', 'QB', 'TE'];
  const skill = Array.from({ length: 190 }, (_, i) => ({
    player_id: `p${i + 1}`, player_name: `Player ${i + 1}`, position: cycle[i % 6], adp: i + 1, model_rank: i + 1,
    projected_points: 300 - i, model_points: 300 - i, adp_implied_points: 300 - i, games_missed_lag1: 0,
  }));
  const special = ['K', 'DEF'].flatMap(position => Array.from({ length: 14 }, (_, i) => ({
    player_id: `${position}${i + 1}`, position, adp: 200, stream_score: 100 - i, stream_rank: i + 1,
  })));
  return [...skill, ...special];
}
const flag = (players, id, gap = 0.6, missed = 0) => {
  const p = players.find(x => x.player_id === id);
  p.model_points = p.adp_implied_points * gap;
  p.games_missed_lag1 = missed;
};

test('follows ADP and skips flagged players', () => {
  const players = board();
  flag(players, 'p1');
  const app = engine(players);
  assert.deepEqual(app.picks(), ['p2', 'p3', 'p4', 'p5', 'p6']);
  assert.deepEqual(app.skipped(), ['p1']);
});

test('avoid rule: 25% gap, first 120 picks, real ADP and model points only', () => {
  const app = engine(board());
  const p = { position: 'WR', adp: 60, model_points: 75, adp_implied_points: 100, games_missed_lag1: 7 };
  assert.equal(app.avoidInfo(p).reason, 'Model is 25% below his draft price; missed 7 games last year');
  assert.equal(app.avoidInfo({ ...p, games_missed_lag1: 2 }).reason, 'Model is 25% below his draft price');
  assert.equal(app.avoidInfo({ ...p, model_points: 76 }), null);
  assert.equal(app.avoidInfo({ ...p, adp: 121 }), null);
  assert.equal(app.avoidInfo({ ...p, model_points: null }), null);
  assert.equal(app.avoidInfo({ ...p, adp_implied_points: null }), null);
});

test('never recommends a third quarterback', () => {
  const app = engine(board());
  const picks = app.picks(['p5', 'p11'], ['p1', 'p2', 'p3', 'p4', 'p6', 'p7', 'p8', 'p9', 'p10', 'p12', 'p13', 'p14', 'p15', 'p16']);
  assert.ok(picks.length === 5 && !picks.includes('p17'), picks.join());
});

test('moves injured players back', () => {
  assert.ok(!engine(board(), {}, { p1: 60 }).picks().includes('p1'));
});

test('two-quarterback leagues keep the opportunity-cost ranking', () => {
  const players = board();
  flag(players, 'p1');
  assert.ok(engine(players, { qb: 2 }).picks().includes('p1'));
});

test('a full 12-team draft always completes a legal roster', () => {
  const players = board();
  for (const slot of [1, 6, 12]) {
    const app = engine(players);
    const order = players.filter(p => p.adp < 200);
    const mine = [], opponents = [], taken = new Set();
    for (let pick = 0; pick < 180; pick++) {
      const round = Math.floor(pick / 12), seat = round % 2 ? 12 - pick % 12 : pick % 12 + 1;
      let id;
      if (seat === slot) {
        id = app.picks([...mine], [...opponents])[0];
        assert.ok(id && !taken.has(id), `no legal pick in round ${round + 1}`);
        mine.push(id);
      } else {
        id = (order.find(p => !taken.has(p.player_id)) || players.find(p => !taken.has(p.player_id))).player_id;
        opponents.push(id);
      }
      taken.add(id);
    }
    const count = pos => mine.filter(id => players.find(p => p.player_id === id).position === pos).length;
    assert.equal(mine.length, 15);
    assert.ok(count('QB') >= 1 && count('QB') <= 2 && count('RB') >= 2 && count('WR') >= 2 && count('TE') >= 1 && count('K') === 1 && count('DEF') === 1,
      ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'].map(p => `${p}${count(p)}`).join(' '));
  }
});
