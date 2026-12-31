import test, { beforeEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { db, reset, addUser, token, pay, invoke } from './fixtures/fake-services.mjs';

mock.method(console, 'error', () => {});
beforeEach(reset);
const picks = n => ({ my_team_ids: Array.from({ length: n }, (_, i) => `p${i}`), opponent_ids: [], settings: null });
async function buy(user, t = token(user)) {
  await invoke('stripe-checkout', { access_token: t, return_to: 'draft' });
  const id = Object.keys(db.checkouts).at(-1); pay(id);
  return { id, r: await invoke('stripe-verify', { access_token: t, session_id: id }) };
}

test('checkout only ever returns to the draft room or the classic board', async () => {
  const t = token(addUser('a@example.invalid'));
  for (const [sent, path] of [['draft', '/draft/'], [undefined, '/app/'], ['https://evil.example', '/app/'], ['constructor', '/app/'], ['//evil.example', '/app/']]) {
    assert.equal((await invoke('stripe-checkout', { access_token: t, return_to: sent })).status, 200);
    const c = Object.values(db.checkouts).at(-1);
    assert.equal(c.success_url, `https://overadp.com${path}?payment=success&plan=draft&session_id={CHECKOUT_SESSION_ID}`);
    assert.equal(c.cancel_url, `https://overadp.com${path}?payment=cancel`);
  }
});

test('one purchase: pay, save, end, and it cannot be used again', async () => {
  const user = addUser('a@example.invalid'), t = token(user);
  const { id, r } = await buy(user, t);
  assert.deepEqual([r.status, r.data.verified, r.data.access_granted, r.data.value], [200, true, true, 6.99]);
  assert.equal((await invoke('stripe-checkout', { access_token: t })).status, 409);
  const paid = await invoke('draft-access', { access_token: t, action: 'resume' });
  assert.equal(paid.data.authorized, true);
  await invoke('draft-access', { access_token: t, action: 'save', entitlement_id: paid.data.entitlement_id, state: picks(4) });
  assert.equal((await invoke('draft-access', { access_token: t, action: 'resume' })).data.state.my_team_ids.length, 4);
  assert.equal((await invoke('draft-access', { access_token: t, action: 'complete', entitlement_id: paid.data.entitlement_id })).data.completed, true);
  assert.equal((await invoke('stripe-verify', { access_token: t, session_id: id })).data.access_granted, false);
  assert.equal((await invoke('draft-access', { access_token: t, action: 'resume' })).data.authorized, false);
});

test('a payment is only confirmed for the person who paid, once Stripe says so', async () => {
  const user = addUser('a@example.invalid'), other = addUser('b@example.invalid'), t = token(user);
  await invoke('stripe-checkout', { access_token: t, return_to: 'draft' });
  const id = Object.keys(db.checkouts)[0];
  assert.equal((await invoke('stripe-verify', { access_token: t, session_id: id })).status, 409);
  pay(id);
  assert.equal((await invoke('stripe-verify', { access_token: token(other), session_id: id })).status, 403);
  assert.equal((await invoke('stripe-verify', { access_token: t, session_id: 'cs_made_up' })).status, 404);
  db.stripe = 'down';
  assert.equal((await invoke('stripe-verify', { access_token: t, session_id: id })).status, 500);
});

test('an outage is never reported as an expired login', async () => {
  const user = addUser('a@example.invalid'), t = token(user);
  const calls = [['draft-access', { access_token: t, action: 'resume' }], ['stripe-checkout', { access_token: t }], ['stripe-verify', { access_token: t, session_id: 'x' }],
    ['auth-refresh', { refresh_token: `refresh:${user.id}:1` }], ['auth-login', { email: user.email, password: 'password1' }], ['auth-reset', { access_token: token(user, 'recovery'), password: 'newpassword' }]];
  for (const mode of ['down', 'paused']) for (const [name, body] of calls) { db.mode = mode; assert.equal((await invoke(name, body)).status, 503, `${name} while ${mode}`); }
  db.mode = 'up'; db.expired.add(t);
  assert.equal((await invoke('draft-access', { access_token: t, action: 'resume' })).status, 401);
  assert.equal((await invoke('auth-refresh', { refresh_token: 'refresh:nobody:1' })).status, 401);
  assert.equal((await invoke('auth-login', { email: user.email, password: 'wrong-one' })).status, 401);
});

test('password reset needs a fresh emailed link, not just a login', async () => {
  const user = addUser('a@example.invalid'), hour = 3600e3;
  assert.equal((await invoke('auth-reset', { email: ' A@example.invalid ' })).data.sent, true);
  assert.deepEqual(db.sentEmails, [{ email: 'a@example.invalid', redirectTo: 'https://overadp.com/draft/' }]);
  for (const t of [token(user), token(user, 'recovery', Date.now() - 2 * hour), 'junk', token({ id: 'nobody' }, 'recovery')]) {
    const r = await invoke('auth-reset', { access_token: t, password: 'newpassword' });
    assert.deepEqual([r.status, r.data.code], [401, 'link_expired']);
  }
  assert.equal(db.users[user.id].password, 'password1');
  assert.equal((await invoke('auth-reset', { access_token: token(user, 'recovery'), password: 'short' })).status, 400);
  assert.deepEqual((await invoke('auth-reset', { access_token: token(user, 'otp'), password: 'newpassword' })).data, { email: user.email });
  assert.equal((await invoke('auth-login', { email: user.email, password: 'newpassword' })).status, 200);
  db.emailWorks = false;
  assert.deepEqual((await invoke('auth-reset', { email: user.email })).status, 503);
});
