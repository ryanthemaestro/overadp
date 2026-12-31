// In-memory Supabase and Stripe, so tests run the real Netlify functions.
// Import this before importing anything from netlify/functions.
import { createRequire, register } from 'node:module';
import { randomUUID } from 'node:crypto';

export const db = {};
export function reset() {
  Object.assign(db, { users: {}, profiles: {}, emails: [], checkouts: {}, sentEmails: [], mode: 'up', stripe: 'up', emailWorks: true, expired: new Set(), revoked: new Set() });
}
reset();

const DOWN = { name: 'AuthRetryableFetchError', status: 503, message: 'Service Unavailable' };
const PAUSED = { name: 'AuthUnknownError', message: 'Unexpected token' }; // what a paused project looks like
const outage = () => db.mode === 'paused' ? PAUSED : db.mode === 'down' ? DOWN : null;
const bad = (status, message, code) => ({ name: 'AuthApiError', status, message, code });
const b64 = x => Buffer.from(JSON.stringify(x)).toString('base64url');
export function token(user, method = 'password', at = Date.now()) {
  return `${b64({ alg: 'none' })}.${b64({ sub: user.id, jti: randomUUID(), amr: [{ method, timestamp: Math.floor(at / 1000) }] })}.sig`;
}
const session = user => ({ access_token: token(user), refresh_token: `refresh:${user.id}:${randomUUID()}` });
export function addUser(email, password = 'password1', app_metadata = {}) {
  const user = { id: randomUUID(), email, app_metadata }; db.users[user.id] = { ...user, password };
  db.profiles[user.id] = { id: user.id, email, plan: 'free', plan_type: 'draft' };
  return user;
}
const clean = u => { const { password, ...user } = u; return structuredClone(user); };
const byToken = t => { try { return db.users[JSON.parse(Buffer.from(t.split('.')[1], 'base64url')).sub]; } catch { return null; } };

export function createClient() {
  const auth = {
    async getUser(t) {
      if (outage()) return { data: { user: null }, error: outage() };
      const u = byToken(t);
      return !u || db.expired.has(t) ? { data: { user: null }, error: bad(403, 'invalid JWT', 'bad_jwt') } : { data: { user: clean(u) }, error: null };
    },
    async refreshSession({ refresh_token: r }) {
      if (outage()) return { data: {}, error: outage() };
      const u = db.users[r.split(':')[1]];
      if (!u || db.revoked.has(r)) return { data: {}, error: bad(400, 'Invalid Refresh Token', 'refresh_token_not_found') };
      return { data: { session: session(u), user: clean(u) }, error: null };
    },
    async signInWithPassword({ email, password }) {
      if (outage()) return { data: {}, error: outage() };
      const u = Object.values(db.users).find(x => x.email === email && x.password === password);
      return u ? { data: { user: clean(u), session: session(u) }, error: null } : { data: {}, error: bad(400, 'Invalid login credentials') };
    },
    async resetPasswordForEmail(email, { redirectTo }) {
      if (outage()) return { error: outage() };
      if (!db.emailWorks) return { error: bad(400, 'Email address not authorized', 'email_address_not_authorized') };
      db.sentEmails.push({ email, redirectTo }); return { error: null };
    },
    admin: {
      async createUser({ email, password }) {
        if (outage()) return { data: null, error: outage() };
        if (Object.values(db.users).some(u => u.email === email)) return { data: null, error: bad(422, 'already been registered') };
        const user = { id: randomUUID(), email, app_metadata: {} }; db.users[user.id] = { ...user, password };
        return { data: { user }, error: null };
      },
      async getUserById(id) { return outage() ? { data: null, error: outage() } : { data: { user: clean(db.users[id]) }, error: null }; },
      async updateUserById(id, change) { if (outage()) return { error: outage() }; Object.assign(db.users[id], structuredClone(change)); return { error: null }; },
      async deleteUser(id) { delete db.users[id]; },
    },
  };
  const from = table => {
    const where = []; let change = null;
    const rows = () => Object.values(db.profiles).filter(r => where.every(([k, v]) => r[k] === v));
    const q = {
      select: () => q, eq(k, v) { where.push([k, v]); return q; }, update(c) { change = c; return q; },
      async maybeSingle() { return outage() ? { data: null, error: outage() } : { data: structuredClone(rows()[0] || null), error: null }; },
      async upsert(r) { db.profiles[r.id] = { ...db.profiles[r.id], ...r }; return { error: null }; },
      async insert(r) { db.emails.push(r); return { error: null }; },
      then(ok) { if (change) rows().forEach(r => Object.assign(r, change)); ok({ error: outage() }); },
    };
    return q;
  };
  return { auth, from };
}

export class Stripe {
  prices = { retrieve: async () => ({ unit_amount: 699, currency: 'usd', product: { name: 'OverADP Single Draft' } }) };
  checkout = { sessions: {
    create: async o => {
      if (db.stripe === 'down') throw Object.assign(new Error('down'), { type: 'StripeAPIError' });
      const id = `cs_test_${randomUUID()}`;
      db.checkouts[id] = { ...o, id, status: 'open', payment_status: 'unpaid', amount_total: 699, currency: 'usd' };
      return { id, url: `/fake-stripe/${id}` };
    },
    retrieve: async id => {
      if (db.stripe === 'down') throw Object.assign(new Error('down'), { type: 'StripeAPIError' });
      if (!db.checkouts[id]) throw Object.assign(new Error('No such checkout.session'), { type: 'StripeInvalidRequestError' });
      return db.checkouts[id];
    },
  } };
}
export const pay = id => Object.assign(db.checkouts[id], { status: 'complete', payment_status: 'paid' });

// Point the functions' imports here instead of at the real packages.
export const env = { SUPABASE_URL: 'http://fake', SUPABASE_ANON_KEY: 'a', SUPABASE_SERVICE_KEY: 's', STRIPE_SECRET_KEY: 'k', STRIPE_PRICE_ID_DRAFT: 'p', SITE_URL: '', OVERADP_OWNER_EMAILS: 'owner@example.invalid' };
globalThis.Netlify = { env: { get: k => env[k] } };
globalThis.fakeServices = { createClient, Stripe };
const stub = code => `data:text/javascript,${encodeURIComponent(code)}`;
const stubs = { '@supabase/supabase-js': stub('export const createClient = (...a) => globalThis.fakeServices.createClient(...a);'), stripe: stub('export default globalThis.fakeServices.Stripe;') };
register(stub(`const stubs = ${JSON.stringify(stubs)}; export const resolve = (name, ctx, next) => stubs[name] ? { url: stubs[name], shortCircuit: true } : next(name, ctx);`));
const require = createRequire(import.meta.url), Module = require('node:module'), load = Module._load;
Module._load = (name, ...rest) => name === '@supabase/supabase-js' ? { createClient } : load(name, ...rest);

const F = new URL('../../netlify/functions/', import.meta.url);
export async function invoke(name, body) {
  if (name === 'auth-refresh') { const r = await require(new URL('auth-refresh.js', F).pathname).handler({ httpMethod: 'POST', body: JSON.stringify(body) }); return { status: r.statusCode, data: JSON.parse(r.body) }; }
  const r = await (await import(new URL(`${name}.mjs`, F))).default(new Request('http://x/', { method: 'POST', body: JSON.stringify(body) }));
  return { status: r.status, data: await r.json() };
}
