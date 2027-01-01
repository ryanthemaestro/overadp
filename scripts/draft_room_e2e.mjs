// Runs the draft room in Chrome against the real Netlify functions, with
// in-memory Supabase and Stripe. Nothing here reaches a real account or card.
//   npm install --no-save playwright-core
//   node scripts/draft_room_e2e.mjs [folder for screenshots]
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createRequire } from 'node:module';
import { db, reset, addUser, token, pay, invoke, env } from '../tests/fixtures/fake-services.mjs';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright-core'), E = require('../site/draft/engine.js');

const SITE = new URL('../site/', import.meta.url).pathname, shots = process.argv[2];
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml' };
const server = http.createServer(async (q, r) => {
  const u = new URL(q.url, env.SITE_URL), fn = u.pathname.match(/^\/\.netlify\/functions\/([\w-]+)$/);
  if (fn) {
    let body = ''; for await (const c of q) body += c;
    const x = await invoke(fn[1], JSON.parse(body)); r.writeHead(x.status, { 'content-type': 'application/json' }); return r.end(JSON.stringify(x.data));
  }
  if (u.pathname.startsWith('/fake-stripe/')) {
    const c = db.checkouts[u.pathname.split('/').pop()];
    if (u.searchParams.has('pay')) { pay(c.id); r.writeHead(303, { location: c.success_url.replace('{CHECKOUT_SESSION_ID}', c.id) }); return r.end(); }
    r.writeHead(200, { 'content-type': 'text/html' }); return r.end(`<h1>Fake Stripe</h1><a id="pay" href="?pay">Pay</a> <a id="cancel" href="${c.cancel_url}">Cancel</a>`);
  }
  const f = path.join(SITE, path.normalize(u.pathname), u.pathname.endsWith('/') ? 'index.html' : '');
  fs.readFile(f, (e, d) => { r.writeHead(e ? 404 : 200, { 'content-type': TYPES[path.extname(f)] || 'text/plain' }); r.end(e ? '' : d); });
}).listen(0, '127.0.0.1');
await new Promise(ok => server.once('listening', ok));
env.SITE_URL = `http://localhost:${server.address().port}`;

const browser = await chromium.launch({ channel: 'chrome' }), URL_ = env.SITE_URL + '/draft/', PHONE = { width: 390, height: 844 }, DESK = { width: 1280, height: 860 };
const errors = [];
const read = f => JSON.parse(fs.readFileSync(path.join(SITE, 'app/data', f)));
const order = [...read('players.json')].filter(p => p.adp < 200).sort((a, b) => a.adp - b.adp).map(p => String(p.player_id)).concat(read('k_def.json').map(p => String(p.player_id)));
const league = (slot = 6, teams = 12) => ({ teams, slot, scoring: 'half_ppr', slots: { ...E.DEFAULT_SLOTS } });
const draftOf = (n, slot, from = 0) => ({ settings: league(slot), picks: [...order.slice(from), ...order.slice(0, from)].slice(0, n) });
const login = user => { const t = token(user); return { oa_access_token: t, oa_refresh_token: `refresh:${user.id}:1`, oa_user: { email: user.email } }; };

async function open({ size = PHONE, store = {}, url = URL_ } = {}) {
  const ctx = await browser.newContext({ viewport: size, hasTouch: size.width < 700, permissions: ['clipboard-read', 'clipboard-write'] });
  await ctx.route(/googletagmanager|fonts\.g/, r => r.abort());
  await ctx.addInitScript(s => { if (!sessionStorage.seeded) { sessionStorage.seeded = 1; for (const k in s) localStorage[k] = JSON.stringify(s[k]); } }, store);
  const p = await ctx.newPage(); p.on('pageerror', e => errors.push(e.message)); await p.goto(url); await ready(p); return p;
}
const ready = p => p.waitForFunction(() => !document.getElementById('start').disabled && document.getElementById('start').textContent !== 'Loading players');
const text = (p, s) => p.textContent(s), has = (p, s) => p.locator(s).count().then(Boolean), tap = async (p, s) => { await p.waitForTimeout(370); await p.click(s); };
const dlg = (p, label) => p.click(`#dlg button:has-text("${label}")`);
const local = p => p.evaluate(() => JSON.parse(localStorage.overadp_room_live || 'null'));
const shot = async (p, name) => { if (shots) { fs.mkdirSync(shots, { recursive: true }); await p.screenshot({ path: path.join(shots, name + '.png') }); } };
const account = async u => (await invoke('draft-access', { access_token: token(u), action: 'resume' })).data;
const until = async (what, f) => { for (let i = 0; i < 60; i++) { if (await f()) return; await new Promise(r => setTimeout(r, 100)); } throw new Error('Timed out: ' + what); };
const serverPicks = async u => { const s = (await account(u)).state; return s ? s.my_team_ids.length + s.opponent_ids.length : -1; };
// An account whose one purchase already has a draft on it.
async function paidUser(email, d) {
  const u = addUser(email), t = token(u); await invoke('stripe-checkout', { access_token: t }); const id = Object.keys(db.checkouts).at(-1); pay(id);
  await invoke('stripe-verify', { access_token: t, session_id: id });
  if (d) await invoke('draft-access', { access_token: t, action: 'save', entitlement_id: (await account(u)).entitlement_id, state: E.toSaved(d.settings, d.picks) });
  return u;
}
async function atGate(p) { await p.click('[data-resume=live]'); await p.waitForSelector('#unlock'); assert.match(await text(p, '#when'), /pick 43/); }
async function fillAuth(p, email, password = 'password1') { if (email) await p.fill('#email', email); await p.fill('#pass', password); await p.click('#authGo'); }

const steps = {
  async 'practice, undo, finish page, copy team'() {
    const p = await open(); await p.click('#start');
    for (let i = 0; i < 15; i++) { assert.equal(await text(p, '#who'), 'Your pick'); await tap(p, '.best .go'); }
    assert.equal(await text(p, '#who'), 'Draft complete'); assert.equal(await p.locator('.recap .slot').count(), 15); assert.equal(await p.locator('.recap .slot', { hasText: 'Open' }).count(), 0);
    await p.click('#undo'); assert.equal(await text(p, '#who'), 'Your pick'); await tap(p, '.best .go'); await shot(p, 'practice-done');
    await p.click('#share'); const copied = await p.evaluate(() => navigator.clipboard.readText());
    assert.match(copied, /^My practice draft \(12 teams, pick 6\)\nQB: .+, [A-Z]+\n/); assert.equal(copied.split('\n').filter(l => /^\w+: /.test(l)).length, 15);
  },
  async 'live: search, double tap, skip, correct a pick'() {
    const p = await open(); await p.click('[data-mode=live]'); await p.click('[data-slot="2"]'); await p.click('#start');
    await p.fill('#q', 'jamarr c'); await p.waitForTimeout(400); await p.press('#q', 'Enter'); assert.equal(await text(p, '#who'), 'Your pick'); await p.waitForTimeout(400);
    await p.evaluate(() => { const go = () => (document.querySelector('.best .go') || document.querySelector('#list .row')).click(); go(); go(); }); assert.match(await text(p, '#when'), /pick 3/);
    await tap(p, '[data-p="-"]'); await p.click('nav [data-tab=board]'); await p.click('[data-edit="2"]'); await p.fill('#q', 'bijan'); await tap(p, '#list .row'); assert.match(await text(p, '[data-edit="2"]'), /Bijan/);
  },
  async 'new customer: sign up, pay, back to the same pick, unlocked and saved'() {
    const p = await open({ store: { overadp_room_live: draftOf(42) } }); await atGate(p); await shot(p, 'gate');
    await p.click('#unlock'); assert.equal(await text(p, '#authTitle'), 'Create your login'); await shot(p, 'sign-up');
    await fillAuth(p, 'new@example.invalid'); await p.waitForURL(/fake-stripe/);
    assert.equal(Object.values(db.checkouts)[0].amount_total, 699); await p.click('#pay'); await p.waitForSelector('#notice:has-text("Payment received")');
    assert.equal(p.url(), URL_); assert.match(await text(p, '#when'), /pick 43/); assert.ok(await has(p, '.best .go')); assert.ok(!await has(p, '.gate')); await shot(p, 'paid');
    const events = await p.evaluate(() => JSON.stringify([...dataLayer].map(a => [...a]))); assert.match(events, /"purchase",\{"transaction_id":"cs_test/); assert.match(events, /"ignore_referrer":true/);
    const user = Object.values(db.users)[0]; await until('draft saved to account', async () => await serverPicks(user) === 42);
    await tap(p, '.best .go'); assert.ok(!await p.isVisible('#notice')); await until('next pick saved', async () => await serverPicks(user) === 43);
    await p.reload(); await ready(p); await p.click('[data-resume=live]'); assert.match(await text(p, '#when'), /pick 44/);
  },
  async 'cancel at Stripe: same pick, still locked, can try again'() {
    const u = addUser('c@example.invalid'), p = await open({ store: { ...login(u), overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await p.waitForURL(/fake-stripe/); await p.click('#cancel');
    await p.waitForSelector('#unlock:enabled'); assert.equal(p.url(), URL_); assert.match(await text(p, '#when'), /pick 43/); await p.click('#unlock'); await p.waitForURL(/fake-stripe/);
    await p.goBack(); await p.waitForSelector('#unlock:enabled, [data-resume=live]');
  },
  async 'login expires while paying: renewed quietly'() {
    const u = addUser('d@example.invalid'), mine = login(u), p = await open({ store: { ...mine, overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await p.waitForURL(/fake-stripe/);
    db.expired.add(mine.oa_access_token); await p.click('#pay'); await p.waitForSelector('#notice:has-text("Payment received")'); assert.ok(await has(p, '.best .go'));
  },
  async 'login lost completely while paying: log in, then unlocked'() {
    const u = addUser('e@example.invalid'), mine = login(u), p = await open({ store: { ...mine, overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await p.waitForURL(/fake-stripe/);
    db.expired.add(mine.oa_access_token); db.revoked.add(mine.oa_refresh_token); await p.click('#pay'); await p.waitForSelector('#auth[open]'); assert.match(await text(p, '#authText'), /used at checkout/);
    await fillAuth(p, u.email, 'wrong-password'); await p.waitForSelector('#authError:has-text("Invalid login")'); await fillAuth(p, u.email);
    await p.waitForSelector('#notice:has-text("Payment received")'); assert.match(await text(p, '#when'), /pick 43/); assert.ok(await has(p, '.best .go'));
  },
  async 'Stripe down on return: stays unlocked, then confirms'() {
    const u = addUser('f@example.invalid'), p = await open({ store: { ...login(u), overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await p.waitForURL(/fake-stripe/); db.stripe = 'down';
    await p.click('#pay'); await p.waitForSelector('#dlg:has-text("Still confirming")'); await until('open meanwhile', () => has(p, '.best .go')); db.stripe = 'up'; await dlg(p, 'Check again');
    await p.waitForSelector('#notice:has-text("Payment received")'); assert.ok(await has(p, '.best .go'));
  },
  async 'a made-up payment link unlocks nothing'() {
    const u = addUser('g@example.invalid'), p = await open({ store: { ...login(u), overadp_room_live: draftOf(42) }, url: URL_ + '?payment=success&session_id=cs_made_up' });
    await p.waitForSelector('#dlg:has-text("not confirmed a payment")'); await dlg(p, 'OK'); await p.waitForSelector('#unlock'); assert.ok(!await has(p, '.best'));
  },
  async 'email already has a login: switches to log in, then checkout'() {
    addUser('h@example.invalid'); const p = await open({ store: { overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await fillAuth(p, 'h@example.invalid', 'other-password');
    await p.waitForSelector('#authError:has-text("already has a login")'); assert.equal(await text(p, '#authTitle'), 'Log in'); await fillAuth(p, null); await p.waitForURL(/fake-stripe/);
  },
  async 'closing the login box does not go to checkout'() {
    const p = await open({ store: { overadp_room_live: draftOf(42) } }); await atGate(p); await p.click('#unlock'); await p.click('#authClose'); assert.ok(await has(p, '#unlock')); assert.equal(Object.keys(db.checkouts).length, 0);
  },
  async 'one purchase, one draft: a finished paid draft cannot be reused'() {
    const d = draftOf(180), u = await paidUser('i@example.invalid', d), p = await open({ store: { ...login(u), overadp_room_live: d } });
    assert.match(await text(p, '#resume'), /live draft is finished/); await p.click('[data-mode=live]'); await until('account loaded', async () => /already have a paid draft/.test(await text(p, '#modes')));
    await p.click('#start'); await p.waitForSelector('#dlg:has-text("End your paid draft?")'); await shot(p, 'end-paid'); await dlg(p, 'Keep my paid draft'); assert.equal((await local(p)).picks.length, 180); assert.equal((await account(u)).authorized, true);
    await p.click('#start'); await dlg(p, 'End it and start'); await p.waitForSelector('#room:not([hidden])'); assert.match(await text(p, '#when'), /pick 1\./); assert.equal((await account(u)).authorized, false);
    await p.click('#options'); await dlg(p, 'Leave'); // an open draft saves itself when the page closes
    await p.evaluate(d => { localStorage.overadp_room_live = JSON.stringify(d); }, draftOf(42, 6, 5)); await p.reload(); await ready(p); await atGate(p);
  },
  async 'start pressed before the account answers: still asked first'() {
    const d = draftOf(180), u = await paidUser('j@example.invalid', d), p = await open(); await p.route('**/draft-access', async r => { await new Promise(x => setTimeout(x, 1200)); r.continue(); });
    await p.evaluate(s => { for (const k in s) localStorage[k] = JSON.stringify(s[k]); }, login(u)); await p.reload(); await ready(p); await p.click('[data-mode=live]'); await p.click('#start'); await p.waitForSelector('#dlg:has-text("End your paid draft?")');
  },
  async 'log in mid-draft with a finished paid draft: buy this one'() {
    const u = await paidUser('k@example.invalid', draftOf(180)), p = await open({ store: { overadp_room_live: draftOf(42, 6, 7) } }); await atGate(p); await p.click('#unlock'); await p.click('#authSwap'); await fillAuth(p, u.email);
    await p.waitForSelector('#dlg:has-text("Your paid draft is finished")'); assert.equal((await local(p)).picks.length, 42); await dlg(p, 'Not now'); assert.ok(await has(p, '#unlock')); await p.click('#unlock');
    await p.waitForSelector('#dlg[open]'); await dlg(p, 'Unlock this draft'); await p.waitForURL(/fake-stripe/); await p.click('#pay'); await p.waitForSelector('#notice:has-text("Payment received")'); assert.match(await text(p, '#when'), /pick 43/);
    await until('new draft on account', async () => await serverPicks(u) === 42);
  },
  async 'log in mid-draft with another open paid draft: person chooses'() {
    for (const [choice, n] of [['Use my purchase', 42], ['Open the other', 60]]) {
      reset(); const u = await paidUser('l@example.invalid', draftOf(60)), p = await open({ store: { overadp_room_live: draftOf(42, 6, 7) } }); await atGate(p); await p.click('#unlock'); await p.click('#authSwap'); await fillAuth(p, u.email);
      await p.waitForSelector('#dlg:has-text("another draft open")'); await dlg(p, choice); assert.ok(!await has(p, '.gate')); assert.equal((await local(p)).picks.length, n); await until('account matches', async () => await serverPicks(u) === n); assert.equal(Object.keys(db.checkouts).length, 1); await p.context().close();
    }
  },
  async 'second device: log in and pick up where you were'() {
    const u = await paidUser('m@example.invalid', draftOf(61)), p = await open(); await p.click('#login'); await fillAuth(p, u.email); await p.waitForSelector('[data-resume=live]'); assert.match(await text(p, '#acct'), /m@example/); await p.click('[data-resume=live]'); assert.match(await text(p, '#when'), /pick 62/); assert.ok(!await has(p, '.gate'));
    await p.click('#options'); await dlg(p, 'Leave'); await p.click('#logout'); assert.ok(await has(p, '#login')); await p.click('[data-resume=live]'); for (let i = 0; i < 20 && !await has(p, '.gate'); i++) await tap(p, '#list .row'); assert.ok(await has(p, '.gate'));
  },
  async 'account service down or paused: a paying customer is not locked out'() {
    for (const mode of ['down', 'paused']) {
      reset(); const u = await paidUser('n@example.invalid', draftOf(42)); db.mode = mode; const p = await open({ store: { ...login(u), overadp_room_live: draftOf(42) } }); await p.waitForTimeout(500);
      await p.click('[data-resume=live]'); assert.ok(await has(p, '.best .go'), mode); assert.ok(!await has(p, '.gate')); assert.ok(await p.evaluate(() => localStorage.oa_access_token)); await p.context().close();
    }
  },
  async 'end a paid draft from Options'() {
    const u = await paidUser('o@example.invalid', draftOf(50)), p = await open({ store: { ...login(u), overadp_room_live: draftOf(50) } }); await p.waitForTimeout(400); await p.click('[data-resume=live]'); await p.click('#options'); await dlg(p, 'Clear this draft'); assert.match(await text(p, '#dlgTitle'), /End this paid draft/);
    await dlg(p, 'End my paid draft'); await p.waitForSelector('#setup:not([hidden])'); assert.equal((await account(u)).authorized, false); assert.equal(await local(p), null);
  },
  async 'owner: full access, starts again without paying'() {
    const u = addUser('owner@example.invalid'), p = await open({ size: DESK, store: { ...login(u), overadp_room_live: draftOf(180) } }); await p.click('[data-mode=live]'); await until('owner', async () => /full access/.test(await text(p, '#modes')));
    await p.click('#start'); await p.waitForSelector('#room:not([hidden])'); assert.match(await text(p, '#when'), /pick 1\./); assert.equal((await account(u)).authorized, true);
  },
  async 'forgot password: email, link, new password, logged in'() {
    const u = addUser('q@example.invalid'), p = await open(); await p.click('#login'); await p.click('#authForgot'); await p.fill('#email', u.email); await p.click('#authGo'); await p.waitForSelector('#authText:has-text("reset link is on its way")'); assert.equal(db.sentEmails[0].redirectTo, URL_);
    const link = await open({ url: `${URL_}#access_token=${token(u, 'recovery')}&refresh_token=x&type=recovery` }); assert.equal(link.url(), URL_); assert.equal(await text(link, '#authTitle'), 'Choose a new password'); await shot(link, 'new-password');
    await fillAuth(link, null, 'brand-new-one'); await link.waitForSelector('#logout'); assert.equal(db.users[u.id].password, 'brand-new-one');
    assert.ok(!/recovery|access_token/.test(await link.evaluate(() => JSON.stringify([...dataLayer].map(a => [...a])))));
  },
  async 'forgot password: expired link, and email that cannot be sent'() {
    const u = addUser('r@example.invalid'), old = await open({ url: `${URL_}#access_token=${token(u, 'recovery', Date.now() - 9e6)}&type=recovery` }); await fillAuth(old, null, 'brand-new-one'); await old.waitForSelector('#authText:has-text("expired")'); assert.equal(db.users[u.id].password, 'password1');
    const p = await open({ url: URL_ + '#error=access_denied&error_code=otp_expired' }); assert.match(await text(p, '#authText'), /expired/); db.emailWorks = false; await p.fill('#email', u.email); await p.click('#authGo'); await p.waitForSelector('#authError:has-text("overadp@gmail.com")'); await shot(p, 'email-failed');
  },
  async 'classic board: logging in from Unlock only goes to checkout if it is not paid for'() {
    for (const paid of [true, false]) {
      reset(); const u = paid ? await paidUser('s@example.invalid', draftOf(3)) : addUser('s@example.invalid'), ctx = await browser.newContext({ viewport: DESK }), p = await ctx.newPage(), alerts = [];
      await ctx.route(/googletagmanager|fonts\.g/, r => r.abort()); p.on('dialog', d => { alerts.push(d.message()); d.accept(); }); await p.goto(env.SITE_URL + '/app/'); await p.waitForFunction(() => typeof allPlayers !== 'undefined' && allPlayers.length > 800);
      await p.click('#upgradeBtn'); await p.click('.upgrade-primary'); await p.click('#authSwitch a'); await p.fill('#authEmail', u.email); await p.fill('#authPassword', 'password1'); await p.click('#authSubmitBtn');
      if (paid) { await p.waitForFunction(() => isPaid()); await p.waitForTimeout(1500); assert.ok(!await p.isVisible('#upgradeOverlay')); } else await p.waitForURL(/fake-stripe/);
      assert.deepEqual(alerts, []); await ctx.close();
    }
  },
  async 'every size: nothing overflows, buttons are big enough'() {
    for (const size of [{ width: 320, height: 568 }, { width: 360, height: 640 }, { width: 768, height: 1024 }, DESK]) {
      const p = await open({ size, store: { ...login(addUser(`a.very.long.address.${size.width}@example.invalid`)), overadp_room_live: draftOf(42) } });
      const ok = async where => { const x = await p.evaluate(() => ({ over: document.documentElement.scrollWidth - innerWidth, small: [...document.querySelectorAll('button')].filter(b => b.offsetParent && b.getBoundingClientRect().height < 43.5).map(b => b.textContent), wide: [...document.querySelectorAll('dialog[open]')].some(d => d.scrollWidth > d.clientWidth) })); assert.deepEqual(x, { over: 0, small: [], wide: false }, `${where} at ${size.width}`); };
      await p.waitForTimeout(300); await ok('setup'); await atGate(p); await ok('gate'); await p.click('#options'); await dlg(p, 'Leave'); await p.click('#logout'); await p.click('#login'); await ok('login'); await p.click('#authClose');
      await p.evaluate(d => { localStorage.overadp_room_live = JSON.stringify(d); }, draftOf(180)); await p.reload(); await ready(p); await p.click('[data-resume=live]'); await ok('finish'); assert.equal(await p.isVisible('.recap'), size.width < 900); if (size === DESK) await shot(p, 'finish-desktop'); if (size.width === 360) await shot(p, 'finish-phone'); await p.context().close();
    }
  },
};
const only = process.env.ONLY; let failed = 0;
for (const [name, run] of Object.entries(steps)) {
  if (only && !name.includes(only)) continue;
  reset(); const quiet = console.error; console.error = () => {};
  try { await run(); console.log('ok   ' + name); } catch (e) { failed++; console.log('FAIL ' + name + '\n     ' + String(e.message).slice(0, 700) + '\n     ' + (e.stack.match(/draft_room_e2e\.mjs:\d+/) || '')); }
  console.error = quiet; for (const c of browser.contexts()) await c.close();
}
console.log(errors.length ? 'page errors: ' + [...new Set(errors)].join(' | ') : 'no page errors'); await browser.close(); server.close();
process.exit(failed || errors.length ? 1 : 0);
