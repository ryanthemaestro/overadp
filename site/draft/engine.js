// Draft rules and recommendations for the OverADP draft room.
// No DOM, storage or network here, so tests can run it directly.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.DraftEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const POSITIONS = ['QB', 'RB', 'WR', 'TE', 'K', 'DEF'];
  const FLEX = ['RB', 'WR', 'TE'];
  const SKIPPED = '-';
  const DEFAULT_SLOTS = { QB: 1, RB: 2, WR: 2, TE: 1, FLEX: 1, K: 1, DEF: 1, BENCH: 6 };

  // Same AVOID rule as avoidInfo() in site/app/index.html.
  const AVOID_GAP = -0.25, AVOID_MAX_ADP = 120, AVOID_MIN_GAMES_MISSED = 4;
  function avoidReason(p) {
    if (p.position === 'K' || p.position === 'DEF') return '';
    const adp = Number(p.adp), model = p.model_points == null ? NaN : Number(p.model_points);
    const implied = Number(p.adp_implied_points);
    if (!(adp > 0 && adp <= AVOID_MAX_ADP) || !Number.isFinite(model) || !(implied > 0)) return '';
    const gap = model / implied - 1;
    if (gap > AVOID_GAP) return '';
    const missed = Math.round(Number(p.games_missed_lag1) || 0);
    return `Model is ${Math.round(Math.abs(gap) * 100)}% below his draft price` +
      (missed >= AVOID_MIN_GAMES_MISSED ? `; missed ${missed} games last year` : '');
  }

  // Injury handling matches injuryAvailabilityAdjustment() in the classic board.
  const DEFAULT_MISSED = { q: 0.45, d: 0.8, o: 1, ir: 4, res: 4, pup: 4, nfi: 4, sus: 1, other: 0.2 };
  function injuryTier(p) {
    const key = String(p.injury_status || '').trim().toLowerCase(), outlook = String(p.season_outlook || '').trim().toLowerCase();
    const rules = [[/^question/, 'q'], [/^doubt/, 'd'], [/^out$/, 'o'], [/^ir$|injured reserve/, 'ir'], [/^res$|^reserve/, 'res'],
      [/^pup$|physically unable/, 'pup'], [/^nfi$|non-football injury/, 'nfi'], [/practice squad injured/, 'ir'], [/^sus$|susp/, 'sus'],
      [/^(dnr|na)$/, 'other'], [/^prob/, 'q']];
    for (const [rule, tier] of rules) if (rule.test(key)) return tier;
    const byOutlook = { expected_week_1: 'q', monitor_week_1: 'q', expected_absence: 'o', season_out: 'ir' }[outlook];
    if (byOutlook) return byOutlook;
    if (/^(inj|injury|injured)$/.test(key)) return 'q';
    return key ? 'other' : null;
  }
  function gamesMissed(p) {
    const tier = injuryTier(p);
    if (!tier) return 0;
    const outlook = String(p.season_outlook || '').toLowerCase(), given = Number(p.expected_games_missed), games = Number(p.suspension_games);
    let missed = Number.isFinite(given) ? Math.max(0, Math.min(17, given)) : null;
    if (outlook === 'season_out') missed = 17;
    else if (outlook === 'expected_week_1') missed = Math.max(missed || 0, 0.05);
    else if (outlook === 'monitor_week_1') missed = Math.max(missed || 0, 0.45);
    else if (outlook === 'expected_absence') missed = Math.max(missed || 0, 1);
    if (tier === 'sus' && Number.isFinite(games) && games >= 0) missed = games;
    if (missed === null || (missed === 0 && ['ir', 'res', 'pup', 'nfi', 'sus'].includes(tier))) missed = DEFAULT_MISSED[tier];
    return Math.min(17, missed);
  }
  function injuryCost(points, missed, replacement, teams, bench) {
    if (!missed) return 0;
    const spare = Math.max(1, bench), part = missed % 1;
    const capture = Math.max(0.45, Math.min(0.8, 0.78 - (Math.max(8, teams) - 10) * 0.025 - (spare - 6) * 0.02));
    const kept = points * (17 - missed) / 17 + replacement * missed / 17 * capture;
    const unsure = Math.sqrt(part * (1 - part)) * Math.max(0, (points - replacement) / 17) * 0.35;
    const stash = missed * replacement / 17 * Math.max(0.07, Math.min(0.18, 0.12 * Math.sqrt(6 / spare)));
    return Math.max(0, points - kept) + unsure + stash;
  }

  // One tidy record per player. Projections are half-PPR; other formats add or
  // remove half a point per projected catch, as the classic board does.
  function preparePlayers(raw, s = {}, scarcity = []) {
    const scoring = s.scoring || 'half_ppr', teams = s.teams || 12, bench = s.slots ? s.slots.BENCH : 6;
    const replacement = Object.fromEntries(scarcity.map(x => [x.position, Number(x.replacement_pts)]));
    const perCatch = scoring === 'ppr' ? 0.5 : scoring === 'standard' ? -0.5 : 0;
    const players = raw.map(p => {
      const special = p.position === 'K' || p.position === 'DEF';
      const adj = special ? 0 : (Number(p.projected_receptions) || 0) * perCatch;
      const adp = Number(p.adp), priced = !special && adp > 0 && adp < 200;
      const points = Math.max(0, (Number(p.projected_points) || 0) + adj);
      return {
        id: String(p.player_id), name: p.player_name, pos: p.position, team: p.team || 'FA', bye: Number(p.bye) || 0,
        adp: priced ? adp : null, points, low: Math.max(0, (Number(p.ci_low) || 0) + adj), high: Math.max(0, (Number(p.ci_high) || 0) + adj),
        special, rank: special ? Number(p.stream_rank) || 99 : 0, avoid: avoidReason(p), missed: special ? 0 : gamesMissed(p),
      };
    }).filter(p => POSITIONS.includes(p.pos));
    const byPoints = players.filter(p => !p.special).sort((a, b) => b.points - a.points);
    byPoints.forEach((p, i) => {
      // Undrafted players follow everyone with an ADP. Missed games push a player
      // back by the points he is expected to lose.
      p.order = (p.adp || 200 + (i + 1) / 10) + injuryCost(p.points, p.missed, replacement[p.pos] || p.points * 0.45, teams, bench);
    });
    players.filter(p => p.special).forEach(p => { p.order = 1000 + p.rank; });
    return players;
  }

  const rounds = s => POSITIONS.reduce((n, q) => n + s.slots[q], s.slots.FLEX + s.slots.BENCH);
  const totalPicks = s => s.teams * rounds(s);
  function teamAt(s, n) { const r = Math.floor(n / s.teams), k = n % s.teams; return r % 2 ? s.teams - k : k + 1; }
  const isMine = (s, n) => n < totalPicks(s) && teamAt(s, n) === s.slot;
  function nextMine(s, from) { for (let n = from; n < totalPicks(s); n++) if (teamAt(s, n) === s.slot) return n; return -1; }
  function picksLeft(s, picks, team) { let c = 0; for (let n = picks.length; n < totalPicks(s); n++) if (teamAt(s, n) === team) c++; return c; }
  const rosterOf = (s, picks, byId, team) => picks.map((id, n) => teamAt(s, n) === team ? byId[id] : null).filter(Boolean);

  function caps(slots) {
    return {
      QB: slots.QB ? Math.max(slots.QB + 1, 2) : 0, TE: slots.TE ? Math.max(slots.TE + 1, 2) : 0,
      RB: slots.RB + slots.FLEX + Math.ceil(slots.BENCH * 0.45), WR: slots.WR + slots.FLEX + Math.ceil(slots.BENCH * 0.5),
      K: slots.K, DEF: slots.DEF,
    };
  }

  // What a roster still needs, and whether a player can legally be added.
  function needs(s, roster, left) {
    const have = {}, missing = {}; let required = 0;
    POSITIONS.forEach(q => { have[q] = roster.filter(p => p.pos === q).length; missing[q] = Math.max(0, s.slots[q] - have[q]); required += missing[q]; });
    const flexUsed = FLEX.reduce((n, q) => n + Math.max(0, have[q] - s.slots[q]), 0);
    const flex = Math.max(0, s.slots.FLEX - flexUsed), limit = caps(s.slots), specialLeft = missing.K + missing.DEF;
    const legal = p => {
      if (p.special) return missing[p.pos] > 0;
      const fills = missing[p.pos] > 0 || (flex > 0 && FLEX.includes(p.pos));
      return left - 1 >= required + flex - (fills ? 1 : 0);
    };
    return { have, missing, flex, left, specialLeft, legal, underCap: p => have[p.pos] < limit[p.pos] };
  }

  // Next available players by ADP who fit the roster, skipping AVOID players.
  // Kickers and defenses wait until the picks reserved for them.
  function recommend(s, players, picks, count = 5) {
    const byId = index(players), taken = new Set(picks);
    const n = needs(s, rosterOf(s, picks, byId, s.slot), picksLeft(s, picks, s.slot));
    const free = players.filter(p => !taken.has(p.id) && n.legal(p)).sort((a, b) => a.order - b.order);
    if (n.specialLeft > 0 && n.left <= n.specialLeft) {
      const list = []; const open = ['DEF', 'K'].filter(q => n.missing[q] > 0);
      for (let i = 0; list.length < count && i < 5; i++) for (const q of open) { const p = free.filter(x => x.pos === q)[i]; if (p && list.length < count) list.push(p); }
      return { needs: n, list, skipped: [] };
    }
    const skill = free.filter(p => !p.special), open = skill.filter(n.underCap), pool = open.length ? open : skill;
    const clean = pool.filter(p => !p.avoid), next = nextMine(s, picks.length + 1);
    const due = Math.max(next < 0 ? 0 : next + 1, picks.length + 1 + s.teams);
    return { needs: n, list: (clean.length ? clean : pool).slice(0, count), skipped: clean.length ? pool.filter(p => p.avoid && p.adp <= due).slice(0, 3) : [] };
  }

  function reasons(s, players, picks, p, n) {
    if (p.special) return [`Ranked ${p.pos} ${p.rank} on its opening schedule`, 'You only need one, so it can wait until now'];
    const out = [p.adp ? `ADP ${p.adp.toFixed(1)}` : 'Best projection left without an ADP'];
    out.push(n.missing[p.pos] ? `Fills an open ${p.pos} spot` : n.flex && FLEX.includes(p.pos) ? 'Fills your flex' : 'Adds bench depth');
    const next = nextMine(s, picks.length + 1);
    if (next > 0 && p.adp && p.adp < next - 4) out.push(`Probably gone before you pick again at ${next + 1}`);
    if (p.missed >= 0.5) out.push(`Expected to miss about ${Math.round(p.missed) || 1} game${Math.round(p.missed) > 1 ? 's' : ''}`);
    const same = rosterOf(s, picks, index(players), s.slot).find(x => x.pos === p.pos && x.bye && x.bye === p.bye);
    if (same) out.push(`Same week ${p.bye} bye as ${same.name}`);
    return out;
  }

  // Practice opponents follow ADP with their own opinions, and fill a legal roster.
  function makeOpponents(s, players, random = Math.random) {
    const noise = () => Math.sqrt(-2 * Math.log(random() + 1e-12)) * Math.cos(2 * Math.PI * random());
    return Array.from({ length: s.teams + 1 }, () => Object.fromEntries(players.map(p => [p.id, Math.log(p.order) + 0.16 * noise()])));
  }
  function opponentPick(s, players, picks, opponents) {
    const team = teamAt(s, picks.length), byId = index(players), taken = new Set(picks);
    const n = needs(s, rosterOf(s, picks, byId, team), picksLeft(s, picks, team));
    const special = n.specialLeft > 0 && n.left <= n.specialLeft;
    const pool = players.filter(p => !taken.has(p.id) && n.legal(p) && p.special === special);
    const open = pool.filter(n.underCap);
    return (open.length ? open : pool).reduce((best, p) => !best || opponents[team][p.id] < opponents[team][best.id] ? p : best, null).id;
  }

  function lineup(s, roster) {
    const used = new Set(), out = [];
    const grab = (label, ok) => { const p = roster.filter(x => !used.has(x.id) && ok(x)).sort((a, b) => b.points - a.points)[0]; if (p) used.add(p.id); out.push({ label, player: p || null }); };
    for (const q of ['QB', 'RB', 'WR', 'TE']) for (let i = 0; i < s.slots[q]; i++) grab(q, x => x.pos === q);
    for (let i = 0; i < s.slots.FLEX; i++) grab('Flex', x => FLEX.includes(x.pos));
    for (const q of ['K', 'DEF']) for (let i = 0; i < s.slots[q]; i++) grab(q, x => x.pos === q);
    for (let i = 0; i < Math.max(s.slots.BENCH, roster.length - used.size); i++) grab('Bench', () => true);
    return out;
  }

  function summary(s, players, picks) {
    const byId = index(players), roster = rosterOf(s, picks, byId, s.slot);
    const starters = lineup(s, roster).filter(x => x.label !== 'Bench' && x.player && !x.player.special).map(x => x.player);
    const byes = {}; starters.forEach(p => { if (p.bye) byes[p.bye] = (byes[p.bye] || 0) + 1; });
    const worst = Object.entries(byes).sort((a, b) => b[1] - a[1])[0];
    const values = picks.map((id, n) => ({ p: byId[id], n })).filter(x => x.p && x.p.adp && teamAt(s, x.n) === s.slot).map(x => ({ player: x.p, gain: x.n + 1 - x.p.adp })).sort((a, b) => b.gain - a.gain);
    return { roster, points: Math.round(starters.reduce((t, p) => t + p.points, 0)), bye: worst ? { week: Number(worst[0]), count: worst[1] } : null, value: values[0] && values[0].gain >= 1 ? values[0] : null };
  }

  function teamText(s, players, picks, title) {
    const line = x => `${x.label === 'Bench' ? x.player.pos : x.label}: ${x.player.name}, ${x.player.team}`;
    const spots = lineup(s, rosterOf(s, picks, index(players), s.slot)).filter(x => x.player), bench = spots.filter(x => x.label === 'Bench');
    return [`${title} (${s.teams} teams, pick ${s.slot})`, ...spots.filter(x => x.label !== 'Bench').map(line), ...(bench.length ? ['', 'Bench', ...bench.map(line)] : []), '', 'Drafted with overadp.com'].join('\n');
  }

  // One draft open on two devices shares nearly every pick; a corrected pick or two
  // can differ. Two real drafts do not.
  function sameDraft(a, b) {
    const n = Math.min(a.picks.length, b.picks.length);
    if (a.settings.teams !== b.settings.teams || a.settings.slot !== b.settings.slot) return false;
    return a.picks.slice(0, n).filter((id, i) => id === b.picks[i]).length >= n * 0.8;
  }

  // The account service and the classic board store two ID lists, not an order.
  function toSaved(s, picks) {
    const mine = [], others = [], skipped = [];
    picks.forEach((id, n) => id === SKIPPED ? skipped.push(n) : (teamAt(s, n) === s.slot ? mine : others).push(id));
    return {
      my_team_ids: mine, opponent_ids: others,
      settings: { scoring: s.scoring, numTeams: s.teams, draftSlot: s.slot, bench: s.slots.BENCH, skipped,
        slots: { qb: s.slots.QB, rb: s.slots.RB, wr: s.slots.WR, te: s.slots.TE, flex: s.slots.FLEX, k: s.slots.K, defense: s.slots.DEF, bench: s.slots.BENCH } },
    };
  }
  function fromSaved(state) {
    const o = state && state.settings, mine = [...(state && state.my_team_ids || [])].map(String), others = [...(state && state.opponent_ids || [])].map(String);
    if (!o || !o.numTeams || !o.draftSlot) return null;
    const v = (k, d) => o.slots && o.slots[k] != null ? Number(o.slots[k]) : d, d = DEFAULT_SLOTS;
    const s = { teams: Number(o.numTeams), slot: Number(o.draftSlot), scoring: o.scoring || 'half_ppr',
      slots: { QB: v('qb', d.QB), RB: v('rb', d.RB), WR: v('wr', d.WR), TE: v('te', d.TE), FLEX: v('flex', d.FLEX), K: v('k', d.K), DEF: v('defense', d.DEF), BENCH: o.bench != null ? Number(o.bench) : v('bench', d.BENCH) } };
    const skipped = new Set(o.skipped || []), picks = [];
    for (let n = 0; n < totalPicks(s) && (mine.length || others.length || skipped.has(n)); n++) {
      const from = teamAt(s, n) === s.slot ? mine : others;
      // A board filled in out of order: keep every player, mark the gap as skipped.
      picks.push(skipped.has(n) || !from.length ? SKIPPED : from.shift());
    }
    return { settings: s, picks };
  }

  const index = players => players.byId || Object.defineProperty(players, 'byId', { value: Object.fromEntries(players.map(p => [p.id, p])) }).byId;
  return { POSITIONS, SKIPPED, DEFAULT_SLOTS, avoidReason, gamesMissed, preparePlayers, rounds, totalPicks, teamAt, isMine, nextMine, picksLeft, rosterOf: (s, players, picks, team) => rosterOf(s, picks, index(players), team), needs, recommend, reasons, makeOpponents, opponentPick, lineup, summary, teamText, sameDraft, toSaved, fromSaved, index };
});
