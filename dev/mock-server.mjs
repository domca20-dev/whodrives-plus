// WhoDrives – local development backend (not deployed anywhere).
//
//   node dev/mock-server.mjs <siteDir> <port> <functionsDir>
//
// Serves the app from <siteDir> and emulates everything it talks to:
//  * Supabase RPCs (wd_create_group / wd_push / wd_pull + the billing ones) with an in-memory database,
//  * the REAL Edge Functions from <functionsDir> (supabase/functions), run under a tiny Deno shim,
//  * Stripe: Checkout and the customer portal as simple test pages, subscriptions, and signed webhooks.
// Point the app's config.js at http://127.0.0.1:<port> to use it. No money, no accounts, nothing leaves the machine.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [siteArg, portArg, fnDir] = process.argv.slice(2);
const siteDir = path.resolve(siteArg || '.');
const PORT = +portArg || 5181;
const BASE = `http://127.0.0.1:${PORT}`;
const ENV = {
  SUPABASE_URL: BASE,
  SUPABASE_SERVICE_ROLE_KEY: 'service-test',
  STRIPE_SECRET_KEY: 'sk_test_mock',
  STRIPE_WEBHOOK_SECRET: 'whsec_mock',
  STRIPE_PRICE_MONTHLY: 'price_month',
  STRIPE_PRICE_YEARLY: 'price_year',
  APP_ORIGINS: `http://localhost:${PORT},http://127.0.0.1:${PORT}`,
  TRIAL_DAYS: '30',
};
const PRICES = { price_month: { amount: 49, interval: 'month', label: 'měsíční' }, price_year: { amount: 349, interval: 'year', label: 'roční' } };

/* ---------------- in-memory database (mirrors supabase/schema.sql + plus.sql) ---------------- */
const db = { groups: new Map(), rev: 0 };
const KEY_RE = /^(settings|(m|pr|r|p|c|t|loc|e|a):[a-z0-9]{1,24}|off:[0-9]{4}-[0-9]{2}-[0-9]{2}:[a-z0-9]{1,24})$/;
const SECRET_RE = /^[A-Za-z0-9_-]{32}$/;
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
class DbError extends Error { constructor(code, message, status = 400) { super(message); this.code = code; this.status = status; } }
function groupOf(secret) {
  if (!SECRET_RE.test(secret || '')) throw new DbError('P0002', 'not_found', 404);
  const g = db.groups.get(sha(secret));
  if (!g) throw new DbError('P0002', 'not_found', 404);
  return g;
}
const rpcs = {
  wd_create_group({ p_secret }) {
    if (!SECRET_RE.test(p_secret || '')) throw new DbError('22023', 'bad_secret');
    const h = sha(p_secret);
    if (!db.groups.has(h)) db.groups.set(h, { id: crypto.randomUUID(), docs: new Map(), plan_until: null, stripe_customer: null, stripe_sub: null });
    return true;
  },
  wd_set_admin({ p_secret, p_admin }) {
    const g = groupOf(p_secret);
    if (!SECRET_RE.test(p_admin || '')) throw new DbError('22023', 'bad_admin');
    g.admin_hash ??= sha(p_admin);
    return g.admin_hash === sha(p_admin);
  },
  wd_push({ p_secret, p_docs, p_admin = null }) {
    const g = groupOf(p_secret);
    if (!Array.isArray(p_docs) || p_docs.length > 100) throw new DbError('22023', 'bad_payload');
    const isAdmin = !g.admin_hash || (SECRET_RE.test(p_admin || '') && g.admin_hash === sha(p_admin)), denied = [];
    for (const it of p_docs) {
      if (!KEY_RE.test(it.k || '')) throw new DbError('22023', 'bad_key');
      if (!isAdmin && /^(settings$|e:)/.test(it.k)) { denied.push(it.k); continue; } // admin-only documents (supabase/roles.sql)
      g.docs.set(it.k, { k: it.k, d: it.del ? null : it.d, del: !!it.del, rev: ++db.rev });
    }
    return { ok: true, denied };
  },
  wd_pull({ p_secret, p_since = 0 }) {
    const g = groupOf(p_secret);
    const rows = [...g.docs.values()].filter(d => d.rev > (p_since || 0)).sort((a, b) => a.rev - b.rev).slice(0, 1000);
    return { docs: rows, rev: rows.length ? rows[rows.length - 1].rev : (p_since || 0), more: rows.length === 1000, plan_until: g.plan_until, has_admin: !!g.admin_hash };
  },
  wd_billing_lookup({ p_secret }, service) {
    if (!service) throw new DbError('42501', 'permission denied', 401);
    const g = groupOf(p_secret);
    return { id: g.id, customer: g.stripe_customer, sub: g.stripe_sub, plan_until: g.plan_until };
  },
  wd_billing_set({ p_group, p_customer, p_sub, p_until }, service) {
    if (!service) throw new DbError('42501', 'permission denied', 401);
    const g = [...db.groups.values()].find(x => x.id === p_group);
    if (!g) return false;
    g.stripe_customer = p_customer ?? g.stripe_customer; g.stripe_sub = p_sub ?? g.stripe_sub; g.plan_until = p_until;
    console.log(`[db] group ${g.id.slice(0, 8)} Plus until ${p_until}`);
    return true;
  },
};

/* ---------------- fake Stripe ---------------- */
const stripeDb = { sessions: new Map(), subs: new Map(), customers: new Set() };
const rid = p => `${p}_${crypto.randomBytes(9).toString('hex')}`;
const params = body => Object.fromEntries(new URLSearchParams(body ?? ''));
function fakeStripe(method, url, body) {
  const p = new URL(url).pathname.replace(/^\/v1\//, '');
  const f = params(body);
  if (method === 'POST' && p === 'checkout/sessions') {
    const s = { id: rid('cs_test'), mode: f.mode, price: f['line_items[0][price]'], ref: f.client_reference_id, customer: f.customer,
      trial: +f['subscription_data[trial_period_days]'] || 0, meta: { group_id: f['subscription_data[metadata][group_id]'], manage_hash: f['subscription_data[metadata][manage_hash]'] },
      success: f.success_url, cancel: f.cancel_url };
    stripeDb.sessions.set(s.id, s);
    return [200, { id: s.id, url: `${BASE}/__stripe/checkout/${s.id}` }];
  }
  let m = p.match(/^subscriptions\/(.+)$/);
  if (method === 'GET' && m) { const s = stripeDb.subs.get(m[1]); return s ? [200, s] : [404, { error: { message: 'No such subscription' } }]; }
  if (method === 'POST' && p === 'billing_portal/sessions') {
    if (!stripeDb.customers.has(f.customer)) return [404, { error: { message: 'No such customer' } }];
    return [200, { url: `${BASE}/__stripe/portal/${f.customer}?return=${encodeURIComponent(f.return_url)}` }];
  }
  return [400, { error: { message: `mock: ${method} ${p} not implemented` } }];
}
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? input : input.url;
  if (url.startsWith('https://api.stripe.com/')) {
    if (init.headers?.Authorization !== `Bearer ${ENV.STRIPE_SECRET_KEY}`) return Response.json({ error: { message: 'bad key' } }, { status: 401 });
    const method = init.method || 'GET';
    const [status, data] = fakeStripe(method, url, method === 'GET' ? new URL(url).search.slice(1) : init.body?.toString());
    return Response.json(data, { status });
  }
  return realFetch(input, init);
};
async function sendWebhook(type, object) {
  const payload = JSON.stringify({ id: rid('evt'), type, data: { object } });
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', ENV.STRIPE_WEBHOOK_SECRET).update(`${t}.${payload}`).digest('hex');
  const r = await realFetch(`${BASE}/functions/v1/billing-webhook`, { method: 'POST', headers: { 'stripe-signature': `t=${t},v1=${v1}`, 'content-type': 'application/json' }, body: payload });
  console.log(`[stripe] webhook ${type} → ${r.status}`);
}

/* ---------------- the real Edge Functions under a Deno shim ---------------- */
const handlers = {};
let lastServe = null;
globalThis.Deno = { env: { get: k => ENV[k] }, serve: h => { lastServe = h; } };
if (fnDir) {
  for (const name of ['billing-checkout', 'billing-portal', 'billing-webhook']) {
    lastServe = null;
    await import(pathToFileURL(path.join(fnDir, name, 'index.ts')).href);
    handlers[name] = lastServe;
  }
}

/* ---------------- test pages for Checkout and the portal ---------------- */
const page = (title, body) => `<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
body{margin:0;font:15px/1.45 -apple-system,system-ui,sans-serif;background:#f6f9fc;color:#1a1f36;display:grid;place-items:center;min-height:100vh}
.c{background:#fff;border-radius:14px;box-shadow:0 8px 30px rgba(50,50,93,.12);padding:26px;width:min(380px,90vw)}
.test{display:inline-block;background:#ffde92;color:#5a3c00;font:700 11px system-ui;padding:3px 8px;border-radius:5px;letter-spacing:.04em}
h1{font-size:20px;margin:12px 0 2px} .price{font-size:30px;font-weight:800;margin:8px 0} small{color:#697386}
.f{border:1px solid #e3e8ee;border-radius:8px;padding:11px 12px;margin:14px 0 6px;color:#697386}
button{width:100%;background:#635bff;color:#fff;border:0;border-radius:8px;padding:13px;font:700 15px system-ui;margin-top:12px;cursor:pointer}
button.red{background:#df1b41} a{color:#635bff;display:block;text-align:center;margin-top:14px;text-decoration:none;font-weight:600}
</style><div class="c"><span class="test">TESTOVACÍ REŽIM · simulace Stripe</span>${body}</div></html>`;
function checkoutPage(s) {
  const pr = PRICES[s.price] || { amount: 0, label: '?' , interval: 'year' };
  return page('Platba – WhoDrives Plus', `<h1>WhoDrives Plus</h1><small>${pr.label} předplatné pro celou skupinu</small>
    <div class="price">${pr.amount} Kč <small>/ ${pr.interval === 'year' ? 'rok' : 'měsíc'}</small></div>
    ${s.trial ? `<small>Prvních ${s.trial} dní zdarma, pak ${pr.amount} Kč.</small>` : ''}
    <div class="f">Testovací karta 4242 4242 4242 4242</div>
    <form method="post" action="/__stripe/checkout/${s.id}/pay"><button>${s.trial ? 'Spustit zkušební dobu' : 'Zaplatit'}</button></form>
    <a href="${s.cancel}">← Zpět do WhoDrives</a>`);
}
function portalPage(cus, back) {
  const sub = [...stripeDb.subs.values()].find(x => x.customer === cus);
  const pr = sub && PRICES[sub.price];
  const end = sub && new Date(sub.items.data[0].current_period_end * 1000).toLocaleDateString('cs-CZ');
  return page('Zákaznický portál', `<h1>Tvoje předplatné</h1>
    ${sub ? `<div class="price">${pr.amount} Kč <small>/ ${pr.interval === 'year' ? 'rok' : 'měsíc'}</small></div>
      <small>Stav: <b>${sub.status}</b>${sub.status !== 'canceled' ? ` · další platba ${end}` : ''}</small>
      ${sub.status !== 'canceled' ? `<form method="post" action="/__stripe/portal/${cus}/cancel?return=${encodeURIComponent(back)}"><button class="red">Zrušit předplatné</button></form>` : ''}` : '<small>Žádné předplatné.</small>'}
    <a href="${back}">← Zpět do WhoDrives</a>`);
}
async function pay(s) {
  const pr = PRICES[s.price];
  const cus = s.customer || rid('cus');
  stripeDb.customers.add(cus);
  const now = Math.floor(Date.now() / 1000);
  const end = s.trial ? now + s.trial * 86400 : now + (pr.interval === 'year' ? 365 : 30) * 86400;
  const sub = { id: rid('sub'), object: 'subscription', status: s.trial ? 'trialing' : 'active', customer: cus, price: s.price,
    metadata: s.meta, trial_end: s.trial ? end : null, items: { data: [{ current_period_end: end }] } }; // new API shape: period end on the item
  stripeDb.subs.set(sub.id, sub);
  await sendWebhook('checkout.session.completed', { id: s.id, object: 'checkout.session', mode: 'subscription', subscription: sub.id, client_reference_id: s.ref, customer: cus, metadata: { group_id: s.ref } });
}

/* ---------------- HTTP ---------------- */
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'content-type, apikey, authorization, x-client-info' };
const readBody = req => new Promise(r => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c).toString())); });
function send(res, status, body, headers = {}) { res.writeHead(status, { 'Cache-Control': 'no-store', ...headers }); res.end(body); }

http.createServer(async (req, res) => {
  const u = new URL(req.url, BASE);
  try {
    if (u.pathname.startsWith('/rest/v1/rpc/')) {
      if (req.method === 'OPTIONS') return send(res, 204, '', CORS);
      const fn = rpcs[u.pathname.split('/').pop()];
      if (!fn) return send(res, 404, '{}', CORS);
      const service = req.headers.authorization === `Bearer ${ENV.SUPABASE_SERVICE_ROLE_KEY}`;
      try { return send(res, 200, JSON.stringify(fn(JSON.parse(await readBody(req) || '{}'), service)), { ...CORS, 'Content-Type': 'application/json' }); }
      catch (e) { if (!(e instanceof DbError)) throw e; return send(res, e.status, JSON.stringify({ code: e.code, message: e.message }), { ...CORS, 'Content-Type': 'application/json' }); }
    }
    if (u.pathname.startsWith('/functions/v1/')) {
      const h = handlers[u.pathname.split('/').pop()];
      if (!h) return send(res, 404, '{"error":"no_function"}', CORS);
      const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
      const r = await h(new Request(u.href, { method: req.method, headers: req.headers, body }));
      const hdrs = Object.fromEntries(r.headers);
      return send(res, r.status, Buffer.from(await r.arrayBuffer()), hdrs);
    }
    let m;
    if ((m = u.pathname.match(/^\/__stripe\/checkout\/([\w]+)$/))) { const s = stripeDb.sessions.get(m[1]); return s ? send(res, 200, checkoutPage(s), { 'Content-Type': TYPES['.html'] }) : send(res, 404, 'no session'); }
    if ((m = u.pathname.match(/^\/__stripe\/checkout\/([\w]+)\/pay$/)) && req.method === 'POST') {
      const s = stripeDb.sessions.get(m[1]); if (!s) return send(res, 404, 'no session');
      await pay(s); return send(res, 303, '', { Location: s.success });
    }
    if ((m = u.pathname.match(/^\/__stripe\/portal\/([\w]+)$/))) return send(res, 200, portalPage(m[1], u.searchParams.get('return')), { 'Content-Type': TYPES['.html'] });
    if ((m = u.pathname.match(/^\/__stripe\/portal\/([\w]+)\/cancel$/)) && req.method === 'POST') {
      const sub = [...stripeDb.subs.values()].find(x => x.customer === m[1]);
      if (sub) { sub.status = 'canceled'; await sendWebhook('customer.subscription.deleted', sub); }
      return send(res, 303, '', { Location: u.searchParams.get('return') });
    }
    if (u.pathname === '/__dump') return send(res, 200, JSON.stringify({ groups: [...db.groups.values()].map(g => ({ ...g, docs: g.docs.size })), subs: [...stripeDb.subs.values()] }, null, 2), { 'Content-Type': 'application/json' });

    // static files
    const rel = decodeURIComponent(u.pathname.endsWith('/') ? u.pathname + 'index.html' : u.pathname);
    const file = path.join(siteDir, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
    if (!file.startsWith(path.resolve(siteDir))) return send(res, 403, 'forbidden');
    fs.readFile(file, (err, data) => err ? send(res, 404, 'not found') : send(res, 200, data, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' }));
  } catch (e) {
    console.error(e);
    send(res, 500, 'mock error');
  }
}).listen(PORT, () => console.log(`WhoDrives dev backend on ${BASE} (site: ${siteDir}, functions: ${fnDir || '–'})`));
