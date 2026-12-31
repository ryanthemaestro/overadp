(() => {
  'use strict';
  const E = window.DraftEngine, $ = id => document.getElementById(id), API = '/.netlify/functions/';
  const FREE_ROUNDS = 3; // Live-draft rounds with suggestions before payment.
  const TAP_GUARD = 350; // The list redraws after a pick; ignore a stray second tap.
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
  const read = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } };
  const write = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode: keep going in memory */ } };
  const ga = (name, params) => { try { gtag('event', name, { ...read('oa_attribution', {}), ...params }); } catch { /* analytics is optional */ } };

  const SCORING = { standard: 'Standard', half_ppr: 'Half PPR', ppr: 'PPR' };
  const LIMITS = { QB: [0, 1], RB: [0, 4], WR: [0, 5], TE: [0, 2], FLEX: [0, 3], K: [0, 1], DEF: [0, 1], BENCH: [0, 10] };
  const LABEL = { FLEX: 'Flex (RB, WR or TE)', BENCH: 'Bench', DEF: 'Defense', K: 'Kicker' };
  const validSettings = s => s && [8, 10, 12, 14].includes(s.teams) && s.slot >= 1 && s.slot <= s.teams && SCORING[s.scoring] && s.slots && Object.entries(LIMITS).every(([k, [lo, hi]]) => s.slots[k] >= lo && s.slots[k] <= hi) && E.rounds(s) > 0;
  const validDraft = d => d && validSettings(d.settings) && Array.isArray(d.picks) && d.picks.length <= E.totalPicks(d.settings);

  let raw = null, scarcity = [], players = [], opponents = null;
  let form = read('overadp_room_setup', null);
  if (!validSettings(form)) form = { teams: 12, slot: 6, scoring: 'half_ppr', slots: { ...E.DEFAULT_SLOTS } };
  let mode = 'practice', draft = null, tab = 'draft', filter = 'All', editing = -1, changingSetup = false, lastTap = 0, gateSeen = false;
  const saved = { practice: read('overadp_room_practice', null), live: read('overadp_room_live', null) };
  for (const m of ['practice', 'live']) if (!validDraft(saved[m])) saved[m] = null;

  // ---------- account: a paid draft or the owner account has no round limit
  const account = { state: read('oa_access_token', null) ? 'checking' : 'free', entitlement: null, owner: false };
  async function call(name, body) {
    const res = await fetch(API + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  }
  async function access(action, extra = {}) {
    let r = await call('draft-access', { access_token: read('oa_access_token', null), action, ...extra });
    if (r.status === 401 && read('oa_refresh_token', null)) {
      const f = await call('auth-refresh', { refresh_token: read('oa_refresh_token', null) }), s = f.ok && f.data.session;
      if (s && s.access_token) {
        write('oa_access_token', s.access_token);
        if (s.refresh_token) write('oa_refresh_token', s.refresh_token);
        r = await call('draft-access', { access_token: s.access_token, action, ...extra });
      }
    }
    return r;
  }
  async function checkAccount() {
    if (account.state === 'free') return;
    try {
      const r = await access('resume');
      if (r.ok && r.data.authorized) {
        account.state = 'paid'; account.entitlement = r.data.entitlement_id; account.owner = r.data.role === 'owner';
        const theirs = E.fromSaved(r.data.state);
        // Another device may be further along. Never replace a longer draft with a shorter one.
        if (validDraft(theirs) && theirs.picks.length > (saved.live ? saved.live.picks.length : 0)) {
          saved.live = theirs; write('overadp_room_live', theirs);
          if (draft && mode === 'live') openDraft('live', theirs);
        }
      } else if (r.ok || r.status === 401) account.state = 'free';
      else account.state = 'unknown';
    } catch { account.state = 'unknown'; }
    render();
  }
  // If the account service cannot be reached, never lock someone out mid-draft.
  const unlimited = () => account.state !== 'free';
  let saveTimer = 0;
  function save() {
    saved[mode] = draft; write('overadp_room_' + mode, draft);
    if (mode !== 'live' || account.state !== 'paid') return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        const r = await access('save', { entitlement_id: account.entitlement, state: E.toSaved(draft.settings, draft.picks) });
        if (r.status === 409 || (r.ok && !r.data.authorized)) { account.state = 'free'; render(); }
      } catch { /* saved on this device; the next pick retries */ }
    }, 500);
  }

  // ---------- board data
  async function loadBoard() {
    $('start').disabled = true; $('start').textContent = 'Loading players';
    try {
      const get = async (file, q = '') => { const r = await fetch(`/app/data/${file}.json${q}`); if (!r.ok) throw new Error(file); return r.json(); };
      const meta = await get('metadata', '?t=' + Date.now()), v = '?v=' + encodeURIComponent([meta.injuries?.fetched_at, meta.model?.generated_at, meta.market?.fetched_at].join('|'));
      const [skill, special, sc] = await Promise.all([get('players', v), get('k_def', v), get('scarcity', v)]);
      raw = [...skill, ...special]; scarcity = sc;
      const end = meta.market?.period_end && new Date(meta.market.period_end + 'T12:00:00');
      $('boardDate').textContent = end ? `${meta.projection_season} board. ADP through ${end.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })}.` : '';
      $('start').disabled = false; render();
    } catch {
      $('start').disabled = false; $('start').textContent = 'Try again'; $('boardDate').textContent = 'The player list did not load. Check your connection.';
    }
  }

  // ---------- drafting
  const now = () => draft.picks.length, over = () => now() >= E.totalPicks(draft.settings), mine = () => E.isMine(draft.settings, now());
  const byId = id => E.index(players)[id];
  function openDraft(m, d) {
    mode = m; draft = { settings: d.settings, picks: [...d.picks] }; tab = 'draft'; filter = 'All'; editing = -1; changingSetup = false;
    players = E.preparePlayers(raw, draft.settings, scarcity); opponents = null; $('q').value = '';
    // A player can leave the board between sessions; keep his pick as unknown.
    draft.picks = draft.picks.map(id => id === E.SKIPPED || byId(id) ? id : E.SKIPPED);
    playOthers(); save(); render();
  }
  function playOthers() {
    if (mode !== 'practice') return;
    opponents ||= E.makeOpponents(draft.settings, players);
    while (!over() && !mine()) draft.picks.push(E.opponentPick(draft.settings, players, draft.picks, opponents));
  }
  function take(id) {
    const t = performance.now();
    if (t - lastTap < TAP_GUARD || (id !== E.SKIPPED && draft.picks.includes(id))) return;
    lastTap = t;
    if (editing >= 0) { draft.picks[editing] = id; editing = -1; tab = 'board'; }
    else {
      if (over()) return;
      if (id !== E.SKIPPED && mine() && !E.needs(draft.settings, E.rosterOf(draft.settings, players, draft.picks, draft.settings.slot), E.picksLeft(draft.settings, draft.picks, draft.settings.slot)).legal(byId(id)))
        return ask('That would leave a starting spot empty', `You have ${plural(E.picksLeft(draft.settings, draft.picks, draft.settings.slot), 'pick')} left and need them for your open spots. Draft ${byId(id).name} anyway?`, [['Draft him anyway', () => commit(id)]]);
      return commit(id);
    }
    afterPick();
  }
  function commit(id) {
    draft.picks.push(id); playOthers();
    if (over()) ga(mode === 'practice' ? 'practice_completed' : 'live_draft_completed', { teams: draft.settings.teams });
    afterPick();
  }
  function afterPick() {
    $('q').value = ''; filter = 'All'; save(); render(); $('draft').scrollTop = 0;
    if (!over() && !mine() && matchMedia('(pointer:fine)').matches) $('q').focus(); else $('q').blur();
  }
  function undo() {
    if (!now()) return;
    draft.picks.pop();
    if (mode === 'practice') while (now() && !mine()) draft.picks.pop();
    editing = -1; tab = 'draft'; save(); render();
  }

  // ---------- drawing
  const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const tag = p => `<span class="pos" style="color:var(--${p.pos})">${p.pos}</span>`;
  const teamName = t => t === draft.settings.slot ? 'You' : `Team ${t}`;
  const locked = () => mode === 'live' && !unlimited() && Math.floor(now() / draft.settings.teams) >= FREE_ROUNDS;
  const row = (p, note) => `<button class="row" data-p="${esc(p.id)}">${tag(p)}<div><b>${esc(p.name)}</b>${p.avoid && !locked() ? '<span class="no">Avoid</span>' : ''}<small>${esc(p.team)}${p.bye ? ` · bye ${p.bye}` : ''}${note ? ' · ' + esc(note) : ''}</small></div><span class="n">${p.adp ? p.adp.toFixed(1) + '<small>ADP</small>' : p.special ? `#${p.rank}<small>rank</small>` : '<small>no ADP</small>'}</span></button>`;
  const clean = s => s.toLowerCase().replace(/[.'’-]/g, '');
  function matches(p, q) { const words = clean(p.name).split(' '); return words.some((_, i) => words.slice(i).join(' ').startsWith(q)) || p.team.toLowerCase() === q; }
  function drawList() {
    const q = clean($('q').value.trim()), taken = new Set(draft.picks), other = mode === 'live' && !mine() && editing < 0;
    const found = players.filter(p => !taken.has(p.id) && (filter === 'All' || p.pos === filter) && (!q || matches(p, q))).sort((a, b) => a.order - b.order).slice(0, 40);
    $('list').innerHTML = (found.map(p => row(p)).join('') || '<p class="soft">No available player matches. He may already be taken: check All picks.</p>') +
      ((other || editing >= 0) && !q ? `<div class="bar"><button data-p="${E.SKIPPED}">I don't know who it was</button></div>` : '');
    $('chips').innerHTML = ['All', ...E.POSITIONS].map(x => `<button data-filter="${x}" class="${x === filter ? 'on' : ''}" aria-pressed="${x === filter}">${x}</button>`).join('');
  }
  function drawMyPick() {
    if (locked()) {
      if (!gateSeen) { gateSeen = true; ga('live_gate_shown', { round: FREE_ROUNDS + 1 }); }
      return `<div class="gate"><h2>Keep your suggestions going</h2><p>Your first ${FREE_ROUNDS} rounds were free. Unlock the rest of this draft, including avoid warnings, for $6.99, one time. Your picks come with you.</p><button class="go big" id="unlock">Unlock this draft</button></div><h3>Or record your own pick</h3>`;
    }
    const s = draft.settings, r = E.recommend(s, players, draft.picks), p = r.list[0];
    if (!p) return '';
    const points = p.special ? '' : ` · ${Math.round(p.points)} projected, range ${Math.round(p.low)} to ${Math.round(p.high)}`;
    return `<div class="best">${tag(p)}<h2>${esc(p.name)}</h2><div class="soft">${esc(p.team)}${p.bye ? ` · bye ${p.bye}` : ''}${points}</div><ul>${E.reasons(s, players, draft.picks, p, r.needs).map(x => `<li>${esc(x)}</li>`).join('')}</ul><button class="go big" data-p="${esc(p.id)}">Draft ${esc(p.name)}</button></div>` +
      (r.list.length > 1 ? `<h3>Or take</h3>${r.list.slice(1).map(x => row(x, E.reasons(s, players, draft.picks, x, r.needs)[1])).join('')}` : '') +
      (r.skipped.length ? `<div class="skip"><h3>Skipped at this price</h3>${r.skipped.map(x => `<p><b>${esc(x.name)}</b>, ${x.pos}, ADP ${x.adp.toFixed(1)}<br><span class="soft">${esc(x.avoid)}</span></p>`).join('')}</div>` : '') + '<h3>Someone else</h3>';
  }
  function drawTeam() {
    const s = draft.settings;
    $('team').innerHTML = '<h2 class="sec">My team</h2>' + E.lineup(s, E.rosterOf(s, players, draft.picks, s.slot)).map(({ label, player: p }) => `<div class="slot"><span>${label}</span>${p ? `${label === p.pos ? '' : tag(p)}<div><b>${esc(p.name)}</b></div><span class="soft">${p.bye ? 'bye ' + p.bye : ''}</span>` : '<div class="soft">Open</div>'}</div>`).join('');
  }
  function drawBoard() {
    const s = draft.settings, teams = Array.from({ length: s.teams }, (_, i) => i + 1), live = mode === 'live';
    $('board').innerHTML = `<h2 class="sec">All picks</h2>${live && now() ? '<p class="soft">Tap a pick to correct it.</p>' : ''}<div class="scroll"><table><tr><th scope="col">Round</th>${teams.map(t => `<th scope="col" class="${t === s.slot ? 'me' : ''}">${teamName(t)}</th>`).join('')}</tr>` +
      Array.from({ length: E.rounds(s) }, (_, r) => `<tr><th scope="row">${r + 1}</th>${teams.map(t => {
        const n = r * s.teams + (r % 2 ? s.teams - t : t - 1), id = draft.picks[n], p = byId(id), text = p ? esc(p.name) : id === E.SKIPPED ? 'Unknown' : '';
        return `<td class="${t === s.slot ? 'me' : ''}"${p ? ` style="--c:var(--${p.pos})"` : ''}>${text && live ? `<button data-edit="${n}" aria-label="Correct pick ${n + 1}, ${text}">${text}</button>` : text}</td>`;
      }).join('')}</tr>`).join('') + '</table></div>';
  }
  function drawDone() {
    const s = draft.settings, x = E.summary(s, players, draft.picks);
    return `<h2 class="end">${mode === 'practice' ? 'Practice draft done' : 'Your team is set'}</h2><div class="nums"><div><b>${x.points.toLocaleString()}</b>projected points from starters</div>${x.value ? `<div><b>+${Math.round(x.value.gain)}</b>picks later than ADP for ${esc(x.value.player.name)}</div>` : ''}${x.bye ? `<div><b>Week ${x.bye.week}</b>${plural(x.bye.count, 'starter')} off, your hardest bye</div>` : ''}</div>` +
      (mode === 'practice' ? '<div class="ends"><button class="go big" id="again">Practice again</button><button id="goLive">Set up my live draft</button><button data-tab="board">See all picks</button></div>'
        : '<h3>What to do next</h3><p>Playing on Yahoo? Connect your league for weekly lineup and waiver help.</p><div class="ends"><a class="btn go big" href="/yahoo/">Open Team Hub</a><button data-tab="board">See all picks</button></div>');
  }
  function drawRoom() {
    const s = draft.settings, n = now(), end = over(), my = mine() && editing < 0, next = E.nextMine(s, n), last = n ? draft.picks[n - 1] : null;
    $('room').classList.toggle('mine', my);
    if (editing >= 0) { $('who').textContent = `Correct pick ${editing + 1}`; $('when').textContent = `${teamName(E.teamAt(s, editing))}, round ${Math.floor(editing / s.teams) + 1}. Choose who was really taken.`; }
    else {
      $('who').textContent = end ? 'Draft complete' : my ? 'Your pick' : `Who did Team ${E.teamAt(s, n)} take?`;
      $('when').textContent = end ? `${n} picks made` : `Round ${Math.floor(n / s.teams) + 1}, pick ${n + 1}` + (my ? '' : next < 0 ? '. Your picks are done' : `. You're up in ${next - n}`) + (n && mode === 'live' ? `. Last: ${byId(last) ? byId(last).name : 'unknown'}` : '');
    }
    const canUndo = editing < 0 && (mode === 'live' ? n > 0 : draft.picks.some((_, i) => E.teamAt(s, i) === s.slot));
    $('undo').hidden = !canUndo && editing < 0; $('undo').textContent = editing >= 0 ? 'Cancel' : 'Undo';
    $('strip').innerHTML = end || editing >= 0 ? '' : Array.from({ length: Math.min(12, E.totalPicks(s) - n) }, (_, i) => { const t = E.teamAt(s, n + i); return `<span class="${t === s.slot ? 'me' : ''}">${t === s.slot ? 'You' : t}</span>`; }).join('');
    $('live').hidden = end && editing < 0; $('done').hidden = !end || editing >= 0;
    $('mypick').innerHTML = my ? drawMyPick() : ''; if (end) $('done').innerHTML = drawDone();
    if (!$('live').hidden) drawList();
    drawTeam(); drawBoard(); drawTabs();
  }
  function drawTabs() {
    for (const x of document.querySelectorAll('main>section')) x.classList.toggle('show', x.id === tab);
    for (const b of document.querySelectorAll('nav button')) { b.classList.toggle('on', b.dataset.tab === tab); b.setAttribute('aria-current', String(b.dataset.tab === tab)); }
  }
  const choice = (key, value, on, label) => `<button data-${key}="${value}" class="${on ? 'on' : ''}" aria-pressed="${on}">${label}</button>`;
  function drawSetup() {
    $('setupTitle').textContent = changingSetup ? 'Change your setup' : 'Set up your draft';
    $('teams').innerHTML = [8, 10, 12, 14].map(t => choice('teams', t, t === form.teams, t)).join('');
    $('slots').innerHTML = Array.from({ length: form.teams }, (_, i) => choice('slot', i + 1, i + 1 === form.slot, i + 1)).join('');
    $('scoring').innerHTML = Object.entries(SCORING).map(([k, v]) => choice('scoring', k, k === form.scoring, v)).join('');
    const S = form.slots;
    $('rosterLine').textContent = [...E.POSITIONS.slice(0, 4), 'FLEX', 'K', 'DEF', 'BENCH'].filter(k => S[k]).map(k => `${S[k]} ${k === 'FLEX' ? 'flex' : k === 'BENCH' ? 'bench' : k}`).join(', ');
    $('roster').innerHTML = Object.keys(LIMITS).map(k => `<div class="step"><span>${LABEL[k] || k}</span><button data-step="${k}" data-by="-1" aria-label="Fewer ${LABEL[k] || k}" ${S[k] <= LIMITS[k][0] ? 'disabled' : ''}>−</button><b aria-live="polite">${S[k]}</b><button data-step="${k}" data-by="1" aria-label="More ${LABEL[k] || k}" ${S[k] >= LIMITS[k][1] ? 'disabled' : ''}>+</button></div>`).join('');
    $('modeBox').hidden = changingSetup;
    $('modes').innerHTML = choice('mode', 'practice', mode === 'practice', '<b>Practice</b><span>Free. The computer drafts for the other teams.</span>') +
      choice('mode', 'live', mode === 'live', `<b>Live draft</b><span>You tap each player as he's taken in your league. ${account.state === 'paid' ? 'Your account has full access.' : `The first ${FREE_ROUNDS} rounds are free, then $6.99.`}</span>`);
    const open = changingSetup ? [] : ['live', 'practice'].filter(m => saved[m] && saved[m].picks.length && saved[m].picks.length < E.totalPicks(saved[m].settings));
    $('resume').innerHTML = raw ? open.map(m => `<div class="card"><p>You have a ${m} draft open at pick ${saved[m].picks.length + 1}.</p><button class="go" data-resume="${m}">Resume ${m} draft</button></div>`).join('') : '';
    if (raw) $('start').textContent = changingSetup ? 'Save and go back' : mode === 'practice' ? 'Start practice' : 'Start live draft';
  }
  function render() {
    const inRoom = Boolean(draft) && !changingSetup;
    $('setup').hidden = inRoom; $('room').hidden = !inRoom;
    inRoom ? drawRoom() : drawSetup();
  }

  // ---------- dialog
  function ask(title, body, actions, cancel = 'Cancel') {
    $('dlgTitle').textContent = title; $('dlgBody').innerHTML = `<p>${esc(body)}</p>`; $('dlgActs').innerHTML = '';
    for (const [label, run, cls] of [...actions, [cancel, () => {}]]) { const b = document.createElement('button'); b.textContent = label; if (cls) b.className = cls; b.onclick = () => { $('dlg').close(); run(); }; $('dlgActs').append(b); }
    $('dlg').showModal();
  }
  function leave() { draft = null; changingSetup = false; render(); $('setup').scrollTop = 0; }
  async function clearDraft() {
    if (mode === 'live' && account.state === 'paid') {
      clearTimeout(saveTimer);
      try {
        const r = await access(account.owner ? 'reset' : 'complete', { entitlement_id: account.entitlement });
        if (!r.ok) throw new Error();
        if (!account.owner) { account.state = 'free'; account.entitlement = null; }
      } catch { return ask('Your draft was not cleared', 'We could not reach your account. Your picks are unchanged. Try again in a moment.', [], 'OK'); }
    }
    saved[mode] = null; write('overadp_room_' + mode, null); leave();
  }
  function startOver() {
    const paid = mode === 'live' && account.state === 'paid' && !account.owner;
    ask(paid ? 'End this paid draft?' : 'Clear this draft?', paid ? 'This ends the draft you paid for. A new live draft would need a new purchase. To fix a wrong pick, use Undo or tap it in All picks.' : 'This removes every pick you have entered.', [[paid ? 'End my paid draft' : 'Clear all picks', clearDraft, 'stop']], 'Keep my draft');
  }
  function options() {
    const s = draft.settings;
    ask('Options', `${mode === 'practice' ? 'Practice' : 'Live'} draft, ${s.teams} teams, pick ${s.slot}, ${SCORING[s.scoring]}. Picks are saved on this device.`, [
      ['Change setup, keep picks', () => { form = structuredClone(s); changingSetup = true; render(); }], ['Leave and finish later', leave], ['Clear this draft', startOver, 'stop']], 'Back to draft');
  }
  // Payment still happens on the classic board. Hand it this draft so nothing is lost.
  function unlock() {
    const x = E.toSaved(draft.settings, draft.picks);
    write('warroom_draftDataVersion', '2026-player-coverage-v1'); write('warroom_myTeam', x.my_team_ids); write('warroom_opponentPicks', x.opponent_ids); write('warroom_settings', x.settings);
    ga('live_gate_continue', {}); location.href = '/app/?unlock=1';
  }

  // ---------- events
  document.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.closest('dialog')) return;
    const d = b.dataset;
    if (d.teams) { form.teams = +d.teams; form.slot = Math.min(form.slot, form.teams); drawSetup(); }
    else if (d.slot) { form.slot = +d.slot; drawSetup(); }
    else if (d.scoring) { form.scoring = d.scoring; drawSetup(); }
    else if (d.step) { const [lo, hi] = LIMITS[d.step]; form.slots[d.step] = Math.max(lo, Math.min(hi, form.slots[d.step] + +d.by)); drawSetup(); $('roster').querySelector(`[data-step="${d.step}"][data-by="${d.by}"]:enabled`)?.focus(); }
    else if (d.mode) { mode = d.mode; drawSetup(); }
    else if (d.resume) openDraft(d.resume, saved[d.resume]);
    else if (d.tab) { tab = d.tab; editing = -1; render(); }
    else if (d.filter) { filter = d.filter; drawList(); }
    else if (d.edit) { editing = +d.edit; tab = 'draft'; filter = 'All'; $('q').value = ''; render(); $('draft').scrollTop = 0; }
    else if (d.p) take(d.p);
    else if (b.id === 'undo') editing >= 0 ? (editing = -1, tab = 'board', render()) : undo();
    else if (b.id === 'options') options();
    else if (b.id === 'unlock') unlock();
    else if (b.id === 'again') openDraft('practice', { settings: draft.settings, picks: [] });
    else if (b.id === 'goLive') { form = structuredClone(draft.settings); mode = 'live'; leave(); }
    else if (b.id === 'start') start();
  });
  function start() {
    if (!raw) return loadBoard();
    if (!E.rounds(form)) return ask('Add a roster spot', 'Your roster needs at least one spot.', [], 'OK');
    const settings = structuredClone(form);
    if (changingSetup) {
      if (draft.picks.length > E.totalPicks(settings)) return ask('Too many picks for that setup', `You have entered ${draft.picks.length} picks, but that setup only has ${E.totalPicks(settings)}.`, [], 'OK');
      write('overadp_room_setup', settings); return openDraft(mode, { settings, picks: draft.picks });
    }
    const go = () => { write('overadp_room_setup', settings); ga('draft_started', { mode, teams: settings.teams, scoring: settings.scoring }); openDraft(mode, { settings, picks: [] }); };
    const old = saved[mode];
    if (mode === 'live' && old && old.picks.length && old.picks.length < E.totalPicks(old.settings)) return ask('Replace your open live draft?', `It has ${old.picks.length} picks entered. Starting a new one removes them.`, [['Start a new draft', go, 'stop']], 'Go back');
    go();
  }
  $('q').addEventListener('input', drawList);
  $('q').addEventListener('keydown', e => { if (e.key === 'Enter' && $('q').value.trim()) { e.preventDefault(); const b = $('list').querySelector('.row'); if (b) take(b.dataset.p); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden && draft) write('overadp_room_' + mode, draft); });

  render(); loadBoard(); checkAccount();
})();
