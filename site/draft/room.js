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
  const PENDING = 'overadp_room_checkout'; // a Stripe checkout we have not confirmed yet
  const back = window.oaReturn || {};
  if (back.payment === 'success' && back.session) write(PENDING, back.session);
  const signedIn = () => Boolean(read('oa_access_token', null));
  // used: the purchase already has picks on it, so a different draft needs a new one.
  const account = { state: signedIn() ? 'checking' : 'free', entitlement: null, owner: false, used: false };
  let notice = '', busy = false, unconfirmed = false, settled = Promise.resolve();
  const done = d => d.picks.length >= E.totalPicks(d.settings);

  async function call(name, body) {
    const res = await fetch(API + name, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout?.(15000) });
    return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
  }
  // Sends the login with the request, and renews it once if it has expired.
  async function authed(name, body) {
    const send = () => call(name, { access_token: read('oa_access_token', null), ...body });
    const r = await send();
    if (r.status !== 401 || !read('oa_refresh_token', null)) return r;
    const f = await call('auth-refresh', { refresh_token: read('oa_refresh_token', null) }), s = f.ok && f.data.session;
    if (!s || !s.access_token) return f.status === 401 ? r : { ok: false, status: 503, data: {} };
    write('oa_access_token', s.access_token);
    if (s.refresh_token) write('oa_refresh_token', s.refresh_token);
    return send();
  }
  const access = (action, extra = {}) => authed('draft-access', { action, ...extra });
  function setLogin(session, user) {
    write('oa_access_token', session ? session.access_token : null); write('oa_refresh_token', session ? session.refresh_token : null); write('oa_user', user || null);
    Object.assign(account, { state: session ? 'checking' : 'free', entitlement: null, owner: false, used: false });
  }

  // These two return false when they have left a question on screen for the person.
  async function checkAccount() {
    let clear = true;
    if (!signedIn()) account.state = 'free';
    else try {
      const r = await access('resume');
      if (r.ok && r.data.authorized) {
        account.entitlement = r.data.entitlement_id; account.owner = r.data.role === 'owner';
        clear = matchDrafts(E.fromSaved(r.data.state));
      } else if (r.status === 401) setLogin(null);
      else account.state = r.ok && !unconfirmed ? 'free' : 'unknown';
    } catch { account.state = 'unknown'; }
    render();
    return clear;
  }
  // The account holds one draft. Work out what that means for the one on this device.
  function matchDrafts(theirs) {
    const here = saved.live && (saved.live.picks.length || (draft && mode === 'live')) ? saved.live : null;
    let there = validDraft(theirs) && theirs.picks.length ? theirs : null;
    const same = there && here && here.picks.length > 0 && E.sameDraft(here, there);
    if (account.owner && here && !same && there && done(there)) there = null; // the owner can always start another
    const openTheirs = () => { saved.live = there; write('overadp_room_live', there); if (draft && mode === 'live') openDraft('live', there); };
    account.used = Boolean(there); account.state = 'paid';
    if (there && here && !same && !done(here) && (done(there) || here.picks.length)) {
      account.state = 'free';
      if (done(there)) ask('Your paid draft is finished', `Your last purchase was used on a ${there.settings.teams}-team draft that is complete. Unlocking this one is a new $6.99 purchase, and it clears the finished draft from your account.`, [['Unlock this draft', async () => { if (await endPaid()) checkout(); }, 'go']], 'Not now');
      else ask('You have another draft open', `${account.owner ? 'Your account' : 'Your purchase covers one draft, and your account'} already has one at pick ${there.picks.length + 1}. This device has a different one at pick ${here.picks.length + 1}. The one you don't choose is removed.`, [
        [account.owner ? 'Keep this draft' : 'Use my purchase for this draft', () => { account.state = 'paid'; pushLive(); render(); }],
        ['Open the other draft', () => { account.state = 'paid'; openTheirs(); render(); }]], 'Decide later');
      return false;
    }
    // Another device may be further along. Never replace a longer draft with a shorter one.
    if (there && (!here || (same ? there.picks.length > here.picks.length : true))) openTheirs();
    else pushLive();
    return true;
  }
  // If the account service cannot be reached, never lock someone out mid-draft.
  const unlimited = () => account.state !== 'free';
  const paidOnce = () => account.state === 'paid' && !account.owner;
  let saveTimer = 0;
  function save() {
    saved[mode] = draft; write('overadp_room_' + mode, draft);
    if (mode === 'live') pushLive();
  }
  function pushLive() {
    // A finished draft from before the purchase is not the one that was paid for.
    if (account.state !== 'paid' || !saved.live || (done(saved.live) && !account.used)) return;
    if (saved.live.picks.length) account.used = true;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(async () => {
      try {
        const r = await access('save', { entitlement_id: account.entitlement, state: E.toSaved(saved.live.settings, saved.live.picks) });
        if (r.status === 409 || (r.ok && !r.data.authorized)) { account.state = 'free'; render(); }
      } catch { /* saved on this device; the next pick retries */ }
    }, 500);
  }
  async function endPaid() {
    clearTimeout(saveTimer);
    try {
      const r = await access(account.owner ? 'reset' : 'complete', { entitlement_id: account.entitlement });
      if (!r.ok) throw new Error();
      account.used = false;
      if (!account.owner) { account.state = 'free'; account.entitlement = null; }
      return true;
    } catch { ask('Your draft was not cleared', 'We could not reach your account. Your picks are unchanged. Try again in a moment.', [], 'OK'); return false; }
  }

  // ---------- paying: Stripe sends people back here, and the same draft carries on
  async function unlock() {
    if (busy) return;
    ga('live_gate_continue', {});
    if (!signedIn()) return openAuth('register', true);
    busy = true; render();
    const clear = await checkAccount(); // it may already be paid for on another device
    busy = false;
    if (account.state === 'paid') notice = 'This draft is unlocked.';
    if (account.state === 'unknown') notice = 'We cannot reach your account right now, so your suggestions stay on.';
    render();
    if (clear && account.state === 'free') signedIn() ? checkout() : openAuth('login', true, 'Your login expired. Your picks are safe on this device.');
  }
  async function checkout() {
    busy = true; render();
    try {
      const r = await authed('stripe-checkout', { return_to: 'draft', attribution: read('oa_attribution', {}) }), value = Number(r.data.value);
      if (r.ok && r.data.url && value > 0) {
        const currency = r.data.currency || 'USD';
        ga('begin_checkout', { plan_type: 'draft', value, currency, items: [{ item_id: r.data.item_id, item_name: r.data.item_name, price: value, quantity: 1 }] });
        ga('checkout_started', { plan_type: 'draft' });
        location.href = r.data.url;
        return; // stay busy until the page changes
      }
      busy = false;
      if (r.status === 401) { setLogin(null); render(); return openAuth('login', true, 'Your login expired. Your picks are safe on this device.'); }
      if (r.status === 409) return void checkAccount();
      throw new Error(r.data.error || 'no checkout');
    } catch (e) {
      busy = false; render(); ga('checkout_error', { plan_type: 'draft', error_message: String(e && e.message).slice(0, 120) });
      ask('Checkout did not open', 'You have not been charged. Your picks are safe.', [['Try again', checkout, 'go']], 'Not now');
    }
  }
  async function finishCheckout() {
    const id = read(PENDING, null);
    unconfirmed = false;
    if (!id) return;
    if (!signedIn()) return openAuth('login', false, 'Log in with the email you used at checkout and your draft unlocks.');
    notice = 'Confirming your payment.'; render();
    let r = { ok: false, status: 0, data: {} };
    try { r = await authed('stripe-verify', { session_id: id }); } catch { /* handled below */ }
    notice = '';
    if (r.ok && r.data.verified) {
      write(PENDING, null);
      const value = Number(r.data.value), currency = r.data.currency || 'USD', transaction_id = r.data.transaction_id || id;
      ga('purchase_complete', { verification_method: 'stripe', plan_type: 'draft', value, currency, transaction_id });
      ga('purchase', { transaction_id, value, currency, items: [{ item_id: 'overadp_draft', item_name: 'OverADP Single Draft', price: value, quantity: 1 }] });
      if (r.data.access_granted) notice = 'Payment received. This draft is unlocked.';
      return;
    }
    ga('purchase_verification_failed', { reason: `status_${r.status}` });
    if (r.status === 401) { setLogin(null); openAuth('login', false, 'Log in with the email you used at checkout and your draft unlocks.'); }
    else if (r.status === 403) ask('That payment is on a different login', 'Log in with the email you used at checkout.', [['Switch login', () => { setLogin(null); render(); openAuth('login', false); }, 'go']], 'Not now');
    else if (r.status === 404 || r.status === 409) { write(PENDING, null); ask('Stripe has not confirmed a payment', 'You can unlock this draft again. If you did pay, write to overadp@gmail.com and we will fix it.', [], 'OK'); }
    else { unconfirmed = true; ask('Still confirming your payment', 'Your draft stays unlocked in the meantime.', [['Check again', settle, 'go']], 'Back to my draft'); }
  }
  // Confirm any payment first, then load what the account has.
  const settle = () => settled = finishCheckout().then(checkAccount);

  // ---------- login
  const AUTH = {
    register: { title: 'Create your login', go: 'Create login', swap: 'I already have a login', to: 'login', pass: 'new-password' },
    login: { title: 'Log in', go: 'Log in', swap: 'Create a login', to: 'register', pass: 'current-password' },
    forgot: { title: 'Reset your password', go: 'Email me a link', swap: 'Back to log in', to: 'login' },
    reset: { title: 'Choose a new password', go: 'Save and log in', pass: 'new-password' },
  };
  let authMode = 'login', toCheckout = false;
  function setAuth(m, text) {
    const a = AUTH[m]; authMode = m;
    $('authTitle').textContent = a.title; $('authError').textContent = '';
    $('authText').textContent = text || (m === 'register' && toCheckout ? 'Your purchase is saved to this login. Next is secure checkout with Stripe, then you come back to this pick.' : m === 'forgot' ? 'Open the link on this device to come back to your draft.' : '');
    $('authGo').textContent = m === 'register' && toCheckout ? 'Continue to checkout' : a.go; $('authGo').disabled = false;
    $('emailBox').hidden = $('email').disabled = m === 'reset'; $('passBox').hidden = $('pass').disabled = !a.pass; $('pass').autocomplete = a.pass || 'off'; $('pass').placeholder = a.pass === 'new-password' ? 'At least 6 characters' : '';
    $('authSwap').hidden = !a.swap; $('authSwap').textContent = a.swap || ''; $('authForgot').hidden = m !== 'login';
  }
  function openAuth(m, forCheckout, text) { toCheckout = forCheckout; setAuth(m, text); if (!$('auth').open) $('auth').showModal(); }
  async function submitAuth() {
    let email = $('email').value.trim();
    const password = $('pass').value, m = authMode, fail = text => { setAuth(authMode, $('authText').textContent); $('authError').textContent = text; };
    $('authGo').disabled = true; $('authGo').textContent = 'One moment'; $('authError').textContent = '';
    try {
      if (m === 'forgot') {
        const r = await call('auth-reset', { email });
        if (r.ok) return setAuth('login', `If ${email} has a login, a reset link is on its way. Open it on this device to come back to your draft.`);
        return fail(r.status === 429 ? 'Wait a minute before asking for another link.' : 'We could not send that email. If you have not paid yet, create a login with a different email and keep your picks. Otherwise write to overadp@gmail.com.');
      }
      if (m === 'reset') {
        const r = await call('auth-reset', { access_token: back.recovery, password });
        if (r.data.code === 'link_expired') return setAuth('forgot', 'That link has expired. Ask for a new one.');
        if (!r.ok) return fail(r.data.error || 'Your password was not changed. Try again in a moment.');
        email = r.data.email;
      }
      const r = await call(m === 'register' ? 'auth-register' : 'auth-login', { email, password });
      if (r.data.code === 'account_exists' || r.data.code === 'account_created') { setAuth('login'); return fail(r.data.code === 'account_exists' ? 'That email already has a login. Enter its password.' : 'Your login was created. Log in to continue.'); }
      if (!r.ok || !r.data.session) return fail(r.data.error || 'We could not log you in. Try again in a moment.');
      setLogin(r.data.session, r.data.user); ga(m === 'register' ? 'sign_up' : 'login', { method: 'email' });
    } catch { return fail('We could not reach your account. Check your connection and try again.'); }
    $('pass').value = ''; $('auth').close(); render();
    if (await settle() && toCheckout && account.state === 'free') checkout();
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
    $('q').value = ''; filter = 'All'; notice = ''; save(); render(); $('draft').scrollTop = 0;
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
      return `<div class="gate"><h2>Keep your suggestions going</h2><p>Your first ${FREE_ROUNDS} rounds were free. Unlock the rest of this draft, including avoid warnings, for $6.99, one time. You come straight back to this pick.</p><button class="go big" id="unlock" ${busy ? 'disabled' : ''}>${busy ? 'Opening checkout' : 'Unlock this draft'}</button><p class="soft small">One purchase covers one draft. <a href="/terms/" target="_blank">Terms</a> · <a href="/privacy/" target="_blank">Privacy</a> · <a href="/refunds/" target="_blank">Refunds</a></p></div><h3>Or record your own pick</h3>`;
    }
    const s = draft.settings, r = E.recommend(s, players, draft.picks), p = r.list[0];
    if (!p) return '';
    const points = p.special ? '' : ` · ${Math.round(p.points)} projected, range ${Math.round(p.low)} to ${Math.round(p.high)}`;
    return `<div class="best">${tag(p)}<h2>${esc(p.name)}</h2><div class="soft">${esc(p.team)}${p.bye ? ` · bye ${p.bye}` : ''}${points}</div><ul>${E.reasons(s, players, draft.picks, p, r.needs).map(x => `<li>${esc(x)}</li>`).join('')}</ul><button class="go big" data-p="${esc(p.id)}">Draft ${esc(p.name)}</button></div>` +
      (r.list.length > 1 ? `<h3>Or take</h3>${r.list.slice(1).map(x => row(x, E.reasons(s, players, draft.picks, x, r.needs)[1])).join('')}` : '') +
      (r.skipped.length ? `<div class="skip"><h3>Skipped at this price</h3>${r.skipped.map(x => `<p><b>${esc(x.name)}</b>, ${x.pos}, ADP ${x.adp.toFixed(1)}<br><span class="soft">${esc(x.avoid)}</span></p>`).join('')}</div>` : '') + '<h3>Someone else</h3>';
  }
  const teamRows = s => E.lineup(s, E.rosterOf(s, players, draft.picks, s.slot)).map(({ label, player: p }) => `<div class="slot"><span>${label}</span>${p ? `${label === p.pos ? '' : tag(p)}<div><b>${esc(p.name)}</b></div><span class="soft">${p.bye ? 'bye ' + p.bye : ''}</span>` : '<div class="soft">Open</div>'}</div>`).join('');
  function drawTeam() { $('team').innerHTML = '<h2 class="sec">My team</h2>' + teamRows(draft.settings); }
  function drawBoard() {
    const s = draft.settings, teams = Array.from({ length: s.teams }, (_, i) => i + 1), live = mode === 'live';
    $('board').innerHTML = `<h2 class="sec">All picks</h2>${live && now() ? '<p class="soft">Tap a pick to correct it.</p>' : ''}<div class="scroll"><table><tr><th scope="col">Round</th>${teams.map(t => `<th scope="col" class="${t === s.slot ? 'me' : ''}">${teamName(t)}</th>`).join('')}</tr>` +
      Array.from({ length: E.rounds(s) }, (_, r) => `<tr><th scope="row">${r + 1}</th>${teams.map(t => {
        const n = r * s.teams + (r % 2 ? s.teams - t : t - 1), id = draft.picks[n], p = byId(id), text = p ? esc(p.name) : id === E.SKIPPED ? 'Unknown' : '';
        return `<td class="${t === s.slot ? 'me' : ''}"${p ? ` style="--c:var(--${p.pos})"` : ''}>${text && live ? `<button data-edit="${n}" aria-label="Correct pick ${n + 1}, ${text}">${text}</button>` : text}</td>`;
      }).join('')}</tr>`).join('') + '</table></div>';
  }
  const canShare = Boolean(navigator.share) && matchMedia('(pointer:coarse)').matches;
  async function shareTeam() {
    const text = E.teamText(draft.settings, players, draft.picks, mode === 'practice' ? 'My practice draft' : 'My fantasy team');
    ga('team_shared', { mode, method: canShare ? 'share' : 'copy' });
    if (canShare) return navigator.share({ text }).catch(() => { /* closed without sharing */ });
    try { await navigator.clipboard.writeText(text); $('share').textContent = 'Copied'; } catch { ask('Your team was not copied', 'Your browser blocked it. You can select it under My team instead.', [], 'OK'); }
  }
  function drawDone() {
    const s = draft.settings, x = E.summary(s, players, draft.picks);
    const shareButton = `<button id="share">${canShare ? 'Share' : 'Copy'} my team</button>`;
    return `<h2 class="end">${mode === 'practice' ? 'Practice draft done' : 'Your team is set'}</h2><div class="nums"><div><b>${x.points.toLocaleString()}</b>projected points from starters</div>${x.value ? `<div><b>+${Math.round(x.value.gain)}</b>picks later than ADP for ${esc(x.value.player.name)}</div>` : ''}${x.bye ? `<div><b>Week ${x.bye.week}</b>${plural(x.bye.count, 'starter')} off, your hardest bye</div>` : ''}</div>` +
      (mode === 'practice' ? '<div class="ends"><button class="go big" id="again">Practice again</button><button id="goLive">Set up my live draft</button>' + shareButton + '<button data-tab="board">See all picks</button></div>'
        : '<h3>What to do next</h3><p>Playing on Yahoo? Connect your league for weekly lineup and waiver help.</p><div class="ends"><a class="btn go big" href="/yahoo/">Open Team Hub</a>' + shareButton + '<button data-tab="board">See all picks</button></div>') +
      `<div class="recap"><h3>My team</h3>${teamRows(s)}</div>`;
  }
  function drawRoom() {
    $('notice').textContent = notice; $('notice').hidden = !notice;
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
    $('acct').innerHTML = signedIn() ? `<span class="soft">${esc((read('oa_user', null) || {}).email || 'Logged in')}</span><button id="logout">Log out</button>` : '<button id="login">Log in</button>';
    $('setupTitle').textContent = changingSetup ? 'Change your setup' : 'Set up your draft';
    $('teams').innerHTML = [8, 10, 12, 14].map(t => choice('teams', t, t === form.teams, t)).join('');
    $('slots').innerHTML = Array.from({ length: form.teams }, (_, i) => choice('slot', i + 1, i + 1 === form.slot, i + 1)).join('');
    $('scoring').innerHTML = Object.entries(SCORING).map(([k, v]) => choice('scoring', k, k === form.scoring, v)).join('');
    const S = form.slots;
    $('rosterLine').textContent = [...E.POSITIONS.slice(0, 4), 'FLEX', 'K', 'DEF', 'BENCH'].filter(k => S[k]).map(k => `${S[k]} ${k === 'FLEX' ? 'flex' : k === 'BENCH' ? 'bench' : k}`).join(', ');
    $('roster').innerHTML = Object.keys(LIMITS).map(k => `<div class="step"><span>${LABEL[k] || k}</span><button data-step="${k}" data-by="-1" aria-label="Fewer ${LABEL[k] || k}" ${S[k] <= LIMITS[k][0] ? 'disabled' : ''}>−</button><b aria-live="polite">${S[k]}</b><button data-step="${k}" data-by="1" aria-label="More ${LABEL[k] || k}" ${S[k] >= LIMITS[k][1] ? 'disabled' : ''}>+</button></div>`).join('');
    $('modeBox').hidden = changingSetup;
    $('modes').innerHTML = choice('mode', 'practice', mode === 'practice', '<b>Practice</b><span>Free. The computer drafts for the other teams.</span>') +
      choice('mode', 'live', mode === 'live', `<b>Live draft</b><span>You tap each player as he's taken in your league. ${paidOnce() && account.used ? 'You already have a paid draft. Starting another is a new $6.99 purchase.' : account.state === 'paid' ? 'Your account has full access.' : `The first ${FREE_ROUNDS} rounds are free, then $6.99.`}</span>`);
    const open = changingSetup ? [] : ['live', 'practice'].filter(m => saved[m] && saved[m].picks.length && (m === 'live' || !done(saved[m])));
    $('resume').innerHTML = raw ? open.map(m => done(saved[m]) ? '<div class="card"><p>Your live draft is finished.</p><button data-resume="live">See my team</button></div>' : `<div class="card"><p>You have a ${m} draft open at pick ${saved[m].picks.length + 1}.</p><button class="go" data-resume="${m}">Resume ${m} draft</button></div>`).join('') : '';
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
    if (mode === 'live' && account.state === 'paid' && account.used && !await endPaid()) return;
    saved[mode] = null; write('overadp_room_' + mode, null); leave();
  }
  function startOver() {
    const paid = mode === 'live' && paidOnce() && account.used;
    ask(paid ? 'End this paid draft?' : 'Clear this draft?', paid ? 'This ends the draft you paid for. A new live draft would need a new purchase. To fix a wrong pick, use Undo or tap it in All picks.' : 'This removes every pick you have entered.', [[paid ? 'End my paid draft' : 'Clear all picks', clearDraft, 'stop']], 'Keep my draft');
  }
  function options() {
    const s = draft.settings;
    ask('Options', `${mode === 'practice' ? 'Practice' : 'Live'} draft, ${s.teams} teams, pick ${s.slot}, ${SCORING[s.scoring]}. Picks are saved on this device.`, [
      ['Change setup, keep picks', () => { form = structuredClone(s); changingSetup = true; render(); }], ['Leave and finish later', leave], ['Clear this draft', startOver, 'stop']], 'Back to draft');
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
    else if (b.id === 'share') shareTeam();
    else if (b.id === 'login') openAuth('login', false);
    else if (b.id === 'logout') { setLogin(null); render(); }
    else if (b.id === 'again') openDraft('practice', { settings: draft.settings, picks: [] });
    else if (b.id === 'goLive') { form = structuredClone(draft.settings); mode = 'live'; leave(); }
    else if (b.id === 'start') start();
  });
  async function start() {
    if (!raw) return loadBoard();
    if (mode === 'live' && !changingSetup && account.state === 'checking') {
      $('start').disabled = true; $('start').textContent = 'Checking your account'; await settled; $('start').disabled = false;
      if (draft || document.querySelector('dialog[open]')) return;
    }
    if (!E.rounds(form)) return ask('Add a roster spot', 'Your roster needs at least one spot.', [], 'OK');
    const settings = structuredClone(form);
    if (changingSetup) {
      if (draft.picks.length > E.totalPicks(settings)) return ask('Too many picks for that setup', `You have entered ${draft.picks.length} picks, but that setup only has ${E.totalPicks(settings)}.`, [], 'OK');
      write('overadp_room_setup', settings); return openDraft(mode, { settings, picks: draft.picks });
    }
    const go = () => { write('overadp_room_setup', settings); ga('draft_started', { mode, teams: settings.teams, scoring: settings.scoring }); openDraft(mode, { settings, picks: [] }); };
    const old = saved[mode];
    if (mode === 'live' && paidOnce() && account.used) return ask('End your paid draft?', 'One purchase covers one draft. Starting another ends the one you paid for. Your new draft has 3 free rounds, then it is $6.99.', [['End it and start a new draft', async () => { if (await endPaid()) go(); }, 'stop']], 'Keep my paid draft');
    if (mode === 'live' && old && old.picks.length && old.picks.length < E.totalPicks(old.settings)) return ask('Replace your open live draft?', `It has ${old.picks.length} picks entered. Starting a new one removes them.`, [['Start a new draft', go, 'stop']], 'Go back');
    go();
  }
  $('q').addEventListener('input', drawList);
  $('q').addEventListener('keydown', e => { if (e.key === 'Enter' && $('q').value.trim()) { e.preventDefault(); const b = $('list').querySelector('.row'); if (b) take(b.dataset.p); } });
  document.addEventListener('visibilitychange', () => { if (document.hidden && draft) write('overadp_room_' + mode, draft); });

  $('authForm').addEventListener('submit', e => { e.preventDefault(); if (!$('authGo').disabled) submitAuth(); });
  $('authSwap').addEventListener('click', () => setAuth(AUTH[authMode].to));
  $('authForgot').addEventListener('click', () => setAuth('forgot'));
  $('authClose').addEventListener('click', () => { toCheckout = false; $('auth').close(); });
  $('auth').addEventListener('cancel', () => { toCheckout = false; });
  // Coming back from Stripe with the Back button restores this page as it was left.
  addEventListener('pageshow', e => { if (e.persisted) { busy = false; render(); } });

  render();
  const board = loadBoard();
  settle();
  if (back.payment) board.then(() => { if (raw && saved.live && !draft) openDraft('live', saved.live); });
  if (back.recovery) openAuth('reset', false); else if (back.linkError) openAuth('forgot', false, 'That link has expired. Ask for a new one.');
})();
