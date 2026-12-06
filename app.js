'use strict';
/* =====================================================================
   WhoDrives v2
   - Every group is a set of small documents (settings, members, routes,
     rides, payments, today's availability). Each document syncs on its
     own (last write wins), so two people editing different things never
     overwrite each other.
   - Without a backend configured in config.js the app is local-only.
   ===================================================================== */

const CONF = window.WHODRIVES_CONFIG || {};
const SYNC_ON = !!(CONF.supabaseUrl && CONF.supabaseKey);
const MAPY_ON = !!CONF.mapyKey;
const STORE_KEY = 'whodrives-plus.v3';
const BONUS = { night: 1.2, sober: 1.5 };
const DEFAULT_RATES = { fuel: 2.6, amort: 1.4 };
const PALETTE = ['#1D5FA8', '#C4332C', '#2F7D4E', '#D97706', '#6B4FA0', '#BE185D', '#047857', '#7C3AED', '#0E7490', '#9A3412', '#4D7C0F', '#475569'];
const KINDS = ['Sportovní tým', 'Denní dojíždění', 'Parta přátel', 'Rodina', 'Jiné'];

/* =====================================================================
   Small helpers
   ===================================================================== */
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const num = (x, d = 1) => (+x).toLocaleString('cs-CZ', { minimumFractionDigits: d, maximumFractionDigits: d });
const plural = (n, one, few, many) => n === 1 ? one : (n >= 2 && n <= 4 ? few : many);
const pad = (n, l = 2) => String(n).padStart(l, '0');
const ymd = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

function rid(len = 10) {
  const a = 'abcdefghijkmnopqrstuvwxyz23456789';
  const b = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(b, x => a[x % a.length]).join('');
}
function newSecret() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  return btoa(String.fromCharCode(...b)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const SECRET_RE = /^[A-Za-z0-9_-]{32}$/;

const icons = {
  moon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1111.2 3a7 7 0 009.8 9.8z"/></svg>',
  sun: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12v7a1 1 0 001 1h14a1 1 0 001-1v-7M16 6l-4-4-4 4M12 2v13"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>',
  chev: '<svg class="chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 6l6 6-6 6"/></svg>'
};

/* =====================================================================
   Bank accounts: Czech "123-456789/0800" or IBAN → validated IBAN
   ===================================================================== */
function mod97(digits) {
  let r = 0;
  for (let i = 0; i < digits.length; i += 7) r = +(String(r) + digits.slice(i, i + 7)) % 97;
  return r;
}
const ibanDigits = s => s.replace(/[A-Z]/g, c => String(c.charCodeAt(0) - 55));
function ibanValid(iban) {
  if (!/^[A-Z]{2}\d{2}[A-Z0-9]{10,30}$/.test(iban)) return false;
  if (iban.startsWith('CZ') && iban.length !== 24) return false;
  return mod97(ibanDigits(iban.slice(4) + iban.slice(0, 4))) === 1;
}
function czWeights(s, w) { let t = 0; for (let i = 0; i < s.length; i++) t += +s[i] * w[i]; return t % 11 === 0; }
/** Returns { iban } on success, { error } on failure, {} for empty input. */
function parseAccount(input) {
  const s = String(input || '').replace(/\s+/g, '').toUpperCase();
  if (!s) return {};
  if (/^[A-Z]{2}/.test(s)) return ibanValid(s) ? { iban: s } : { error: 'IBAN nesedí – zkontroluj ho, prosím.' };
  const m = s.match(/^(?:(\d{1,6})-)?(\d{2,10})\/(\d{4})$/);
  if (!m) return { error: 'Zadej číslo účtu ve tvaru 123456789/0800 nebo IBAN.' };
  const prefix = (m[1] || '').padStart(6, '0'), number = m[2].padStart(10, '0'), bank = m[3];
  if (!czWeights(prefix, [10, 5, 8, 4, 2, 1]) || !czWeights(number, [6, 3, 7, 9, 10, 5, 8, 4, 2, 1])) return { error: 'Číslo účtu neprošlo kontrolou – asi je v něm překlep.' };
  const bban = bank + prefix + number;
  const check = 98 - mod97(bban + '123500');
  return { iban: `CZ${pad(check)}${bban}` };
}
function ibanToLocal(iban) {
  if (!iban || !iban.startsWith('CZ') || iban.length !== 24) return iban || '';
  const bank = iban.slice(4, 8), prefix = iban.slice(8, 14).replace(/^0+/, ''), number = iban.slice(14).replace(/^0+/, '');
  return `${prefix ? prefix + '-' : ''}${number}/${bank}`;
}

/* =====================================================================
   Validation of documents (data from other devices is untrusted)
   ===================================================================== */
const ID_RE = /^[a-z0-9]{1,24}$/;
const str = (v, max) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max);
const n = (v, a, b, d) => { const x = +v; return Number.isFinite(x) ? clamp(x, a, b) : d; };
const ts = v => n(v, 0, 4102444800000, Date.now());
function cleanPlace(p) {
  if (!p || typeof p !== 'object') return null;
  const lat = +p.lat, lon = +p.lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
  return { label: str(p.label, 120) || 'Místo', lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 };
}
const withPlace = (o, p) => { const pl = cleanPlace(p); if (pl) o.place = pl; return o; };
// contact details of a member (only kept in end-to-end encrypted or local groups, see addrAllowed)
const PHONE_RE = /^\+[1-9]\d{7,14}$/, EMAIL_RE = /^[^\s@]{1,64}@[^\s@]+\.[^\s@]{2,}$/;
function parsePhone(input) {
  let v = String(input || '').replace(/[\s\-().\/]/g, '');
  if (!v) return { phone: '' };
  if (v.startsWith('00')) v = '+' + v.slice(2);
  if (/^\d{9}$/.test(v)) v = '+420' + v; // Czech number without the prefix
  return PHONE_RE.test(v) ? { phone: v } : { error: 'Tohle nevypadá jako telefonní číslo – zkus třeba 777 123 456.' };
}
const phoneLocal = p => (/^\+420\d{9}$/.test(p || '') ? p.slice(4).replace(/(\d{3})(\d{3})(\d{3})/, '$1 $2 $3') : (p || ''));
const withContact = (o, d) => {
  const phone = str(d.phone, 16), email = str(d.email, 80);
  if (PHONE_RE.test(phone)) o.phone = phone;
  if (EMAIL_RE.test(email)) o.email = email;
  // this person's phones that get notifications (random ids; the server doesn't know whose they are)
  const push = Array.isArray(d.push) ? [...new Set(d.push.filter(x => /^[a-z0-9]{8,24}$/.test(x)))].slice(-4) : [];
  if (push.length) o.push = push;
  return o;
};
const REACTS = ['👏', '🙏', '🔥', '😂'];
const cleanRiders = (list, driver) => {
  const riders = Array.isArray(list) ? [...new Set(list.filter(x => ID_RE.test(x)))].slice(0, 30) : [];
  if (!riders.includes(driver)) riders.unshift(driver);
  return riders;
};
const NAVS = ['mapy', 'google', 'apple', 'waze', 'none']; // none: no navigation app, the driver knows the way
/* A profile photo travels inside the member card (encrypted like the rest), so it has to be tiny:
   a ~64 px picture, and the whole card must still fit the server's 4 KB limit after encryption. */
const PHOTO_RE = /^data:image\/(webp|jpeg);base64,[A-Za-z0-9+/]+=*$/, PHOTO_MAX = 2000, MEMBER_MAX = 2850;
const withPhoto = (o, photo) => {
  if (typeof photo === 'string' && photo.length <= PHOTO_MAX && PHOTO_RE.test(photo)) {
    o.photo = photo;
    if (JSON.stringify(o).length > MEMBER_MAX) delete o.photo; // never let a picture break the sync of the whole group
  }
  return o;
};

function cleanDoc(key, d) {
  if (!d || typeof d !== 'object') return null;
  const [kind] = key.split(':');
  switch (kind) {
    case 'settings': {
      const r = d.rates || {};
      const o = { title: str(d.title, 60) || 'Skupina', kind: str(d.kind, 40), rates: { fuel: n(r.fuel, 0, 50, DEFAULT_RATES.fuel), amort: n(r.amort, 0, 50, DEFAULT_RATES.amort) } };
      // WhoDrives Tým: a club or a company (team.js); a company pays its drivers `comp` Kč per km, months up to `paid` are settled
      if (d.org === 'club' || d.org === 'firm') o.org = d.org;
      if (o.org === 'firm') { o.comp = n(d.comp, 0, 100, 5); if (/^\d{4}-\d{2}$/.test(d.paid || '')) o.paid = d.paid; }
      return o;
    }
    case 'm': {
      const name = str(d.name, 30);
      if (!name) return null;
      const iban = str(d.iban, 34).toUpperCase();
      const o = { name, color: /^#[0-9a-fA-F]{6}$/.test(d.color) ? d.color : '#475569', car: !!d.car, iban: ibanValid(iban) ? iban : '', order: n(d.order, 0, 1e13, 0), seats: Math.round(n(d.seats, 2, 9, 5)) };
      if (d.adm) o.adm = true; // "správce" label only; what an admin may do is decided by the admin key (see Roles)
      return withPhoto(withContact(withPlace(o, d.place), d), d.photo);
    }
    case 'pr': {
      const label = str(d.label, 40);
      if (!label) return null;
      const o = withPlace({ label, km: Math.round(n(d.km, 1, 5000, 10)), order: n(d.order, 0, 1e13, 0) }, d.place);
      const rt = d.route; // a saved whole trip: who drives and whom they pick up, in this order (back = reversed)
      if (rt && typeof rt === 'object' && ID_RE.test(rt.driver)) {
        const stops = Array.isArray(rt.stops) ? [...new Set(rt.stops.filter(x => ID_RE.test(x) && x !== rt.driver))].slice(0, 12) : [];
        o.route = { driver: rt.driver, stops, day: Number.isInteger(rt.day) && rt.day >= 0 && rt.day <= 6 ? rt.day : -1, time: /^([01]\d|2[0-3]):[0-5]\d$/.test(rt.time || '') ? rt.time : '' };
      }
      return o;
    }
    case 'r': {
      if (!ID_RE.test(d.driver)) return null;
      const r = { driver: d.driver, riders: cleanRiders(d.riders, d.driver), km: Math.round(n(d.km, 1, 5000, 1)), label: str(d.label, 40) || 'Jízda', night: !!d.night, sober: !!d.sober, ts: ts(d.ts) };
      if (d.auto) r.auto = true;
      if (d.re && typeof d.re === 'object') { // reactions: member id → emoji
        const re = Object.fromEntries(Object.entries(d.re).filter(([k, v]) => ID_RE.test(k) && REACTS.includes(v)).slice(0, 30));
        if (Object.keys(re).length) r.re = re;
      }
      return r;
    }
    case 't': { // a ride in progress (planned route, navigation running)
      if (!ID_RE.test(d.driver)) return null;
      const end = cleanPlace(d.end);
      if (!end) return null;
      const stops = (Array.isArray(d.stops) ? d.stops : []).slice(0, 12)
        .map(s => (s && ID_RE.test(s.id) && cleanPlace(s)) ? { id: s.id, ...cleanPlace(s), eta: Math.round(n(s.eta, 0, 6000, 0) * 10) / 10 } : null).filter(Boolean);
      const t0 = ts(d.ts);
      const o = {
        dep: n(d.dep, 0, 4102444800000, t0), planned: !!d.planned, ret: !!d.ret, log: d.log !== false,
        driver: d.driver, riders: cleanRiders(d.riders, d.driver), start: cleanPlace(d.start), stops, end,
        km: Math.round(n(d.km, 0, 5000, 0) * 10) / 10, mins: Math.round(n(d.mins, 0, 6000, 0) * 10) / 10, back: !!d.back,
        label: str(d.label, 40) || 'Jízda', night: !!d.night, sober: !!d.sober,
        nav: NAVS.includes(d.nav) ? d.nav : 'mapy', legs: !!d.legs, leg: Math.round(n(d.leg, 0, 20, 0)),
        legAt: Math.round(n(d.legAt, 0, 4102444800000, 0)), ts: ts(d.ts)
      };
      // "I'm here": the driver waits at this stop (the person's phone rings when WhoDrives is open)
      if (d.here && typeof d.here === 'object' && stops.some(s => s.id === d.here.id)) o.here = { id: d.here.id, at: ts(d.here.at) };
      return o;
    }
    case 'p': {
      if (!ID_RE.test(d.from) || !ID_RE.test(d.to) || d.from === d.to) return null;
      return { from: d.from, to: d.to, km: n(d.km, 0, 100000, 0), kc: Math.round(n(d.kc, 0, 1e7, 0)), ts: ts(d.ts) };
    }
    case 'off': case 'c': return { on: !!d.on };
    case 'e': { // an event of a club / company: where and when everybody has to be; trips = the cars planned for it
      const title = str(d.title, 40), place = cleanPlace(d.place);
      if (!title || !place) return null;
      const ids = l => (Array.isArray(l) ? [...new Set(l.filter(x => ID_RE.test(x)))].slice(0, 12) : []);
      return { title, place, at: ts(d.at), back: d.back !== false, trips: ids(d.trips), left: ids(d.left), ts: ts(d.ts) };
    }
    case 'a': return { s: d.s === 'y' || d.s === 'n' ? d.s : '', car: d.car !== false }; // attendance: key = event id + member id
    case 'loc': { // driver's position during a trip (key = trip id); only shared in encrypted groups
      const p = cleanPlace({ ...d, label: 'Řidič' });
      if (!p || !ID_RE.test(d.by)) return null;
      const arr = {};
      if (d.arr && typeof d.arr === 'object') {
        for (const [k, v] of Object.entries(d.arr).slice(0, 16)) if ((ID_RE.test(k) || k === 'end') && Number.isFinite(+v)) arr[k] = ts(v);
      }
      const done = Array.isArray(d.done) ? [...new Set(d.done.filter(x => ID_RE.test(x)))].slice(0, 15) : [];
      return { lat: p.lat, lon: p.lon, acc: Math.round(n(d.acc, 0, 10000, 0)), at: ts(d.at), by: d.by, done, arr, etaAt: n(d.etaAt, 0, 4102444800000, 0) };
    }
    default: return null;
  }
}
const validKey = k => typeof k === 'string' && k.length <= 64 && /^(settings|(m|pr|r|p|c|t|loc|e|a):[a-z0-9]{1,24}|off:\d{4}-\d{2}-\d{2}:[a-z0-9]{1,24})$/.test(k);

/* =====================================================================
   Storage
   ===================================================================== */
// store = { current, groups: { [gid]: { id, secret, created, demo, rev, syncedAt, docs: { [key]: { d, del, dirty } } } } }
function loadStore() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && s.groups && typeof s.groups === 'object') return s;
  } catch (e) {}
  return { current: null, groups: {} };
}
let store = loadStore();
let saveFailed = false;
function persist() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(store)); saveFailed = false; }
  catch (e) { if (!saveFailed) toast('⚠️ Nepodařilo se uložit data do prohlížeče.'); saveFailed = true; }
}

const grp = () => store.groups[store.current] || null;
function docsOf(g, prefix) {
  const out = [];
  for (const [k, v] of Object.entries(g.docs)) if (!v.del && v.d && k.startsWith(prefix)) out.push({ k, id: k.slice(prefix.length), ...v.d });
  return out;
}
function put(key, data, g = grp()) {
  const d = cleanDoc(key, data);
  if (!d) return;
  g.docs[key] = { d, del: false, dirty: true };
  persist(); scheduleSync();
}
function del(key, g = grp()) {
  g.docs[key] = { d: null, del: true, dirty: true };
  persist(); scheduleSync();
}

/* ---------- Derived group data ---------- */
const settings = () => grp().docs.settings?.d || { title: 'Skupina', kind: '', rates: { ...DEFAULT_RATES } };
const rates = () => { const r = settings().rates; return { ...r, total: r.fuel + r.amort }; };
const members = () => docsOf(grp(), 'm:').sort((a, b) => a.order - b.order);
const presets = () => docsOf(grp(), 'pr:').sort((a, b) => a.order - b.order);
const rides = () => docsOf(grp(), 'r:');
const payments = () => docsOf(grp(), 'p:');
const GHOST = { id: '?', name: 'Neznámý', color: '#94A3B8', car: false };
const M = id => members().find(m => m.id === id) || { ...GHOST, id };
const offToday = () => new Set(docsOf(grp(), `off:${ymd()}:`).filter(x => x.on).map(x => x.id));
const committed = () => new Set(docsOf(grp(), 'c:').filter(x => x.on).map(x => x.id));

/* ---------- Who is holding this phone (stored only on this device) ---------- */
const ME_KEY = 'whodrives-plus.me', ME_SKIP = 'whodrives-plus.meSkip';
const readMap = k => { try { return JSON.parse(localStorage.getItem(k)) || {}; } catch (e) { return {}; } };
const writeMap = (k, m) => { try { localStorage.setItem(k, JSON.stringify(m)); } catch (e) {} };
function meId(g = grp()) {
  const id = g && readMap(ME_KEY)[g.id];
  return id && g.docs['m:' + id]?.d && !g.docs['m:' + id].del ? id : null;
}
function setMe(id, g = grp()) {
  const m = readMap(ME_KEY);
  if (id) m[g.id] = id; else delete m[g.id];
  writeMap(ME_KEY, m);
}
const meSkipped = (g = grp()) => !!readMap(ME_SKIP)[g.id];
/* The person's own details, remembered on this phone only, so joining the next group is one tap. */
const PROFILE_KEY = 'whodrives-plus.profile';
const readProfile = () => readMap(PROFILE_KEY);
const saveProfile = p => writeMap(PROFILE_KEY, p);
/** In a shared group and haven't said which member you are yet → welcome sheet first (before the wheel). */
const needsWelcome = (g = grp()) => !!g && !!g.secret && !g.demo && !g.joining && !meId(g) && members().length > 0;
/** Your own details are complete: name, phone, e-mail and (with maps) the address. The account is optional. */
const profileOk = (p = readProfile()) =>
  !!(p.name && PHONE_RE.test(p.phone || '') && EMAIL_RE.test(p.email || '') && (!MAPY_ON || p.place?.lat != null));
/** Copies what this phone knows about you into your member card in a group, where the group doesn't have it yet. */
function fillMeFromProfile(g, pf = readProfile()) {
  const id = meId(g), m = id && g.docs['m:' + id]?.d;
  if (!m || !addrAllowed(g)) return;
  const add = {};
  for (const k of ['phone', 'email', 'iban', 'photo']) if (!m[k] && pf[k]) add[k] = pf[k];
  if (!m.place && pf.place && MAPY_ON) add.place = pf.place;
  if (Object.keys(add).length) put('m:' + id, { ...m, ...add }, g);
}
const youTag = id => (id && id === meId() ? ' <span class="tag you">ty</span>' : '');

/* ---------- Roles: admin vs member ----------
   A group can have an admin key (g.admin on the phones of admins; the server keeps its hash, supabase/roles.sql).
   With it the server refuses changes to the group's settings and events from anybody else; the rest
   (other people's cards and attendance) is guarded by the app only – the server can't tell members apart.
   Groups without an admin key (g.roles falsy: local, demo, older ones) work as before: everyone may do everything. */
const hasRoles = (g = grp()) => !!g && !!g.secret && !g.demo && (!!g.roles || !!g.admin);
const isAdmin = (g = grp()) => !!g && (!hasRoles(g) || !!g.admin);
const adminTag = m => (m.adm && hasRoles() ? ' <span class="tag adm">správce</span>' : '');
const adminUrl = g => `${inviteUrl(g)}&a=${g.admin}`;
const ADMIN_ACTS = new Set(['edit-settings', 'save-settings', 'edit-rates', 'save-rates', 'add-member', 'delete-member',
  'add-preset', 'edit-preset', 'save-preset', 'delete-preset', 'convert-enc',
  'ev-new', 'ev-edit', 'ev-save', 'ev-delete', 'ev-plan', 'ev-cars', 'ev-confirm', 'firm-rate', 'firm-rate-save', 'firm-paid']);
const OWN_ACTS = new Set(['edit-member', 'ev-att', 'ev-car']); // fine for your own card / answer, admin-only for others
/** May the person holding this phone run this action? */
function allowed(act, t) {
  if (isAdmin()) return true;
  if (ADMIN_ACTS.has(act)) return false;
  if (OWN_ACTS.has(act)) return t.dataset.id === meId();
  if (act === 'save-member') return !!t.dataset.me || t.dataset.id === meId();
  return true;
}

/* =====================================================================
   Domain logic
   ===================================================================== */
const value = r => r.km * (r.night ? BONUS.night : 1) * (r.sober ? BONUS.sober : 1);
const kcVal = v => Math.round(Math.abs(v) * rates().total);
const kc = v => `${kcVal(v).toLocaleString('cs-CZ')} Kč`;
const kcFmt = x => `${Math.round(x).toLocaleString('cs-CZ')} Kč`;
function kmFmt(v, sign = true) {
  const r = Math.round(Math.abs(v));
  const prefix = sign && r > 0 ? (v > 0 ? '+' : '−') : '';
  return `${prefix}${r}\u00a0km`; // no line break between the number and "km"
}

function balances() {
  const b = {};
  members().forEach(m => (b[m.id] = 0));
  rides().forEach(r => {
    const v = value(r);
    if (r.riders.length < 2) return;
    b[r.driver] = (b[r.driver] || 0) + v;
    r.riders.forEach(id => (b[id] = (b[id] || 0) - v / r.riders.length));
  });
  payments().forEach(p => { b[p.from] = (b[p.from] || 0) + p.km; b[p.to] = (b[p.to] || 0) - p.km; });
  return b;
}

/* ---------- Tie in km → wheel of fortune ----------
   Balances that look the same (whole km, as shown) are settled by a draw. Every phone in
   the group computes it the same way from the group secret, today's date and who is tied,
   so all of them agree without another server round-trip, and switching people off and
   back on can't re-roll it (the same set of people gives the same result all day). */
const kmShown = v => Math.sign(v) * Math.round(Math.abs(v));
function hash53(str) { // cyrb53 – small, well-mixed, synchronous
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}
function pickDriver() {
  const b = balances(), off = offToday(), g = grp();
  const cands = members().filter(m => m.car && !off.has(m.id)).sort((x, y) => b[x.id] - b[y.id] || x.order - y.order);
  if (!cands.length) return { driver: null, tied: [] };
  const low = kmShown(b[cands[0].id]);
  const tied = cands.filter(m => kmShown(b[m.id]) === low).sort((x, y) => x.order - y.order);
  if (tied.length < 2) return { driver: cands[0], tied: [] };
  const ids = tied.map(m => m.id).sort(), day = ymd();
  const h = hash53(`${g.secret || g.id}|${day}|${ids.join(',')}`);
  const driver = tied.find(m => m.id === ids[h % ids.length]);
  return { driver, tied, km: low, h, sig: `${day}|${ids.join(',')}` };
}
const nextDriver = () => pickDriver().driver;
const joinNames = a => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} a ${a[a.length - 1]}`);

function reason(m, p = pickDriver()) {
  const b = balances();
  const parts = [p.tied.length
    ? `${joinNames(p.tied.map(x => x.name))} mají stejnou bilanci (${kmFmt(p.km)}), takže rozhodlo kolo štěstí.`
    : `Má nejnižší bilanci ze všech, kdo dnes můžou (${kmFmt(b[m.id])}).`];
  const out = members().filter(x => offToday().has(x.id)).map(x => x.name);
  if (out.length) parts.push(`${out.join(' a ')} dnes ${out.length > 1 ? 'nemůžou' : 'nemůže'}.`);
  return parts.join(' ');
}

function ecoStats() {
  const rs = rides().filter(r => r.riders.length >= 2), ms = members();
  const totalKm = rs.reduce((a, r) => a + r.km, 0);
  let savedTrips = 0, savedKm = 0;
  rs.forEach(r => {
    const extra = Math.max(0, r.riders.filter(id => ms.find(m => m.id === id)?.car).length - 1);
    savedTrips += extra; savedKm += extra * r.km;
  });
  return { totalKm, savedTrips, savedCo2: Math.round(savedKm * 0.14) };
}

function plan() {
  const b = balances(), ms = members();
  const deb = ms.filter(m => b[m.id] < -0.5).map(m => ({ id: m.id, v: -b[m.id] })).sort((x, y) => y.v - x.v);
  const cre = ms.filter(m => b[m.id] > 0.5).map(m => ({ id: m.id, v: b[m.id] })).sort((x, y) => y.v - x.v);
  const out = [];
  let i = 0, j = 0;
  while (i < deb.length && j < cre.length) {
    const v = Math.min(deb[i].v, cre[j].v);
    if (v >= 0.5) out.push({ from: deb[i].id, to: cre[j].id, v });
    deb[i].v -= v; cre[j].v -= v;
    if (deb[i].v < 0.5) i++;
    if (cre[j].v < 0.5) j++;
  }
  return out;
}

function dateLabel(t) {
  const d = new Date(t), now = new Date();
  const time = d.toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
  const showTime = !(d.getHours() === 12 && d.getMinutes() === 0);
  if (ymd(d) === ymd(now)) return showTime ? `Dnes ${time}` : 'Dnes';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (ymd(d) === ymd(y)) return showTime ? `Včera ${time}` : 'Včera';
  return d.toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}

/* =====================================================================
   Groups: create, demo, leave
   ===================================================================== */
function newGroup({ demo = false } = {}) {
  const id = 'g' + rid(8);
  const shared = SYNC_ON && !demo;
  const g = { id, secret: shared ? newSecret() : null, enc: shared, created: !shared, demo, rev: 0, syncedAt: 0, docs: {} };
  store.groups[id] = g;
  return g;
}

function createGroup({ title, kind, org = '', myName, myCar, profile = {} }) {
  const g = newGroup();
  const ord = Date.now();
  g.docs.settings = { d: cleanDoc('settings', { title, kind, org, rates: DEFAULT_RATES }), dirty: true };
  const myId = rid();
  const { phone, email, iban, place, seats, photo } = profile; // remembered on this phone; new shared groups are encrypted
  g.docs['m:' + myId] = { d: cleanDoc('m:x', { name: myName, color: PALETTE[0], car: myCar, order: ord, phone, email, iban, place, seats, photo }), dirty: true };
  if (org && g.secret) { g.admin = newSecret(); g.docs['m:' + myId].d.adm = true; } // whoever founds a club / company runs it
  store.current = g.id;
  setMe(myId, g);
  persist(); scheduleSync();
  return g;
}

function createDemo() {
  const day = 864e5, now = Date.now();
  const noon = dAgo => { const d = new Date(now - dAgo * day); d.setHours(dAgo ? 12 : d.getHours(), 0, 0, 0); return d.getTime(); };
  const make = (title, kind, ms, prs, rs, off) => {
    const g = newGroup({ demo: true });
    const docs = g.docs, ids = {};
    docs.settings = { d: cleanDoc('settings', { title, kind, rates: DEFAULT_RATES }) };
    ms.forEach(([key, name, color, car, place], i) => { ids[key] = rid(); docs['m:' + ids[key]] = { d: cleanDoc('m:x', { name, color, car, order: i, iban: car ? 'CZ6508000000192000145399' : '', place }) }; });
    prs.forEach(([label, km, place, rt], i) => {
      const route = rt && { driver: ids[rt[0]], stops: rt[1].map(k => ids[k]), day: rt[2], time: rt[3] };
      docs['pr:' + rid()] = { d: cleanDoc('pr:x', { label, km, order: i, place, route }) };
    });
    rs.forEach(([ago, label, km, drv, riders, night, sober]) => {
      docs['r:' + rid()] = { d: cleanDoc('r:x', { label, km, driver: ids[drv], riders: riders.map(x => ids[x]), night, sober, ts: noon(ago) }) };
    });
    off.forEach(k => { docs[`off:${ymd()}:${ids[k]}`] = { d: { on: true } }; });
    setMe(ids.dom, g);
    return g;
  };
  const a = make('Florbal – Trénink čtvrtek', 'Sportovní tým',
    [['dom', 'Adam', '#1D5FA8', true, { label: 'Náměstí Míru, Praha', lat: 50.07548, lon: 14.43754 }],
     ['dav', 'Tomáš', '#C4332C', true, { label: 'Anděl, Praha', lat: 50.07106, lon: 14.40363 }],
     ['mic', 'Michal', '#2F7D4E', true, { label: 'Dejvická, Praha', lat: 50.10027, lon: 14.39303 }],
     ['ste', 'Ondra', '#D97706', true, { label: 'Palmovka, Praha', lat: 50.10431, lon: 14.47474 }],
     ['jan', 'Jakub', '#6B4FA0', false, { label: 'Florenc, Praha', lat: 50.09051, lon: 14.43853 }]],
    [['Trénink hala', 24, { label: 'Sportovní hala, Strahov', lat: 50.08063, lon: 14.38757 }, ['dav', ['ste', 'dom', 'jan'], 4, '17:30']], ['Venkovní zápas', 68], ['Soustředění', 145], ['Týmová večeře', 18]],
    [[0, 'Trénink hala', 24, 'dom', ['dom', 'dav', 'mic', 'jan']], [3, 'Venkovní zápas', 68, 'dom', ['dom', 'dav', 'ste', 'jan']],
     [7, 'Týmová oslava', 28, 'dom', ['dom', 'mic', 'ste', 'jan'], true, true], [14, 'Trénink hala', 24, 'ste', ['ste', 'dav', 'mic', 'jan']],
     [21, 'Trénink hala', 24, 'dav', ['dav', 'dom', 'mic', 'ste', 'jan']]],
    ['dav']);
  make('Dojíždění do školy a práce', 'Denní dojíždění',
    [['dom', 'Adam', '#1D5FA8', true], ['kl', 'Klára', '#BE185D', true], ['ma', 'Matěj', '#047857', true], ['lu', 'Lukáš', '#7C3AED', false]],
    [['Domů → škola', 22], ['Návrat večer', 25], ['Knihovna', 30]],
    [[1, 'Domů → škola', 22, 'kl', ['kl', 'dom', 'ma', 'lu']], [2, 'Domů → škola', 22, 'kl', ['kl', 'dom', 'lu']], [4, 'Návrat večer', 25, 'dom', ['dom', 'kl', 'ma'], true]],
    []);
  teamDemo(); // a club and a company (WhoDrives Tým)
  store.current = a.id;
  persist();
}

function leaveGroup(id) {
  delete store.groups[id];
  if (store.current === id) store.current = Object.keys(store.groups)[0] || null;
  persist();
}

/* =====================================================================
   Sync (Supabase RPC over plain fetch – no third-party JS)
   ===================================================================== */
const sync = { state: 'idle', timer: null, running: false, again: false };

/* ---------- End-to-end encryption ----------
   The invite secret itself never reaches the server. From it we derive
   (HKDF-SHA256) a login token for the server and an AES-GCM key for the
   documents, so the database only ever stores ciphertext.
   Groups created before this (g.enc falsy) keep working unencrypted. */
const te = new TextEncoder(), td = new TextDecoder();
const b64u = buf => { let s = ''; new Uint8Array(buf).forEach(b => (s += String.fromCharCode(b))); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64u = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
const keyCache = new Map();
async function groupKeys(g) {
  if (!g.enc) return { auth: g.secret, key: null };
  if (keyCache.has(g.secret)) return keyCache.get(g.secret);
  const base = await crypto.subtle.importKey('raw', te.encode(g.secret), 'HKDF', false, ['deriveBits', 'deriveKey']);
  const salt = te.encode('whodrives/v2');
  const auth = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('auth') }, base, 192);
  const key = await crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: te.encode('data') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const out = { auth: b64u(auth), key };
  keyCache.set(g.secret, out);
  return out;
}
async function seal(keys, k, d) {
  if (!keys.key || d == null) return d;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  // the document key is bound as associated data, so ciphertexts can't be swapped between documents
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(k) }, keys.key, te.encode(JSON.stringify(d))));
  const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
  return { e: b64u(out) };
}
async function unseal(keys, k, d) {
  if (!keys.key) return d;
  if (!d || typeof d.e !== 'string' || d.e.length > 8000) return null;
  try {
    const raw = unb64u(d.e);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: te.encode(k) }, keys.key, raw.slice(12));
    return JSON.parse(td.decode(pt));
  } catch (e) { return null; } // tampered or foreign data – ignore
}

async function rpc(fn, args) {
  const headers = { 'Content-Type': 'application/json', apikey: CONF.supabaseKey };
  if (CONF.supabaseKey.startsWith('eyJ')) headers.Authorization = `Bearer ${CONF.supabaseKey}`;
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 15000);
  try {
    const res = await fetch(`${CONF.supabaseUrl.replace(/\/$/, '')}/rest/v1/rpc/${fn}`, { method: 'POST', headers, body: JSON.stringify(args), signal: ctl.signal, cache: 'no-store', referrerPolicy: 'no-referrer' });
    const body = await res.json().catch(() => null);
    if (!res.ok) { const e = new Error(body?.message || res.statusText); e.status = res.status; e.code = body?.code; throw e; }
    return body;
  } finally { clearTimeout(to); }
}

function scheduleSync(delay = 500) {
  if (!SYNC_ON) return;
  clearTimeout(sync.timer);
  sync.timer = setTimeout(runSync, delay);
}

async function runSync() {
  if (!SYNC_ON) return;
  if (sync.running) { sync.again = true; return; }
  const g = grp();
  if (!g || !g.secret) return;
  sync.running = true;
  setSyncState('busy');
  let changed = false;
  const wasPlus = isPlus(g), knewPlan = 'planUntil' in g;
  try {
    const keys = await groupKeys(g);
    if (!g.created) {
      await rpc('wd_create_group', { p_secret: keys.auth });
      g.created = true; persist();
    }
    // admin key on this phone: register it (new group / "become the admin") or check it (joined by an admin link)
    if (g.admin && !g.adminOk) {
      if (await rpc('wd_set_admin', { p_secret: keys.auth, p_admin: g.admin })) { g.adminOk = true; g.roles = true; }
      else { delete g.admin; toast('Tahle skupina už správce má – požádej ho o odkaz pro správce.'); }
      const me = meId(g), m = me && g.docs['m:' + me]?.d;
      if (m && !!m.adm !== !!g.admin) put('m:' + me, { ...m, adm: !!g.admin }, g);
      persist(); changed = true;
    }
    // push local changes
    const dirty = Object.entries(g.docs).filter(([, v]) => v.dirty);
    for (let i = 0; i < dirty.length; i += 100) {
      const chunk = dirty.slice(i, i + 100);
      const docs = await Promise.all(chunk.map(async ([k, v]) => ({ k, d: v.del ? null : await seal(keys, k, v.d), del: !!v.del })));
      const out = await rpc('wd_push', { p_secret: keys.auth, p_docs: docs, ...(g.admin ? { p_admin: g.admin } : {}) });
      // admin-only documents the server refused: drop our version and load the group's again
      const denied = new Set(Array.isArray(out?.denied) ? out.denied : []);
      chunk.forEach(([k, v]) => {
        if (g.docs[k] !== v) return;
        if (denied.has(k)) { delete g.docs[k]; g.rev = 0; changed = true; } else v.dirty = false;
      });
      if (denied.size) toast('🔒 Tohle může měnit jen správce skupiny – změna se neuložila.');
      persist();
    }
    // pull everything newer than what we have
    for (let page = 0; page < 50; page++) {
      const res = await rpc('wd_pull', { p_secret: keys.auth, p_since: g.rev || 0 });
      if ('plan_until' in res) { // WhoDrives Plus: until when the group has it (null = never had it)
        const pu = res.plan_until ? Date.parse(res.plan_until) || 0 : 0;
        if (pu !== (g.planUntil || 0) || !knewPlan) { g.planUntil = pu; changed = true; }
      }
      if ('has_admin' in res && !!res.has_admin !== !!g.roles) { g.roles = !!res.has_admin; changed = true; }
      for (const row of res.docs || []) {
        if (!validKey(row.k)) continue;
        const local = g.docs[row.k];
        if (local && local.dirty) continue; // our newer edit wins, it is pushed next round
        if (row.del) { if (local && !local.del) changed = true; g.docs[row.k] = { d: null, del: true }; continue; }
        const d = cleanDoc(row.k, await unseal(keys, row.k, row.d));
        if (!d) continue;
        if (!local || JSON.stringify(local.d) !== JSON.stringify(d)) changed = true;
        g.docs[row.k] = { d, del: false };
      }
      g.rev = Math.max(g.rev || 0, +res.rev || 0);
      if (!res.more) break;
    }
    g.syncedAt = Date.now();
    if (g.joining) { delete g.joining; changed = true; }
    persist();
    setSyncState('ok');
    // someone else just switched Plus on/off for the group
    if (PLUS_ON && knewPlan && !plusWaiting && wasPlus !== isPlus(g)) toast(isPlus(g) ? '✦ Skupina má teď WhoDrives Plus!' : 'Předplatné Plus skončilo.');
  } catch (e) {
    if (e.status === 404 || e.code === 'P0002') {
      if (g.joining) { leaveGroup(g.id); toast('Odkaz na skupinu je neplatný nebo skupina neexistuje.'); changed = true; }
      setSyncState('err', 'Skupina na serveru neexistuje');
    } else setSyncState('err', navigator.onLine ? 'Synchronizace selhala, zkusím to znovu' : 'Offline – změny se odešlou později');
    console.warn('sync', e);
  } finally {
    sync.running = false;
    if (changed) render();
    wheelCheck(); // the app was just opened/resumed: decide on the wheel with fresh data
    if (sync.again) { sync.again = false; scheduleSync(300); }
  }
}

function setSyncState(s, msg = '') {
  sync.state = s; sync.msg = msg;
  const el = document.getElementById('syncLine');
  if (el) el.outerHTML = syncLineHtml();
  renderHeader();
}
function syncLineHtml() {
  const g = grp();
  if (!g || !g.secret) return '';
  const dirty = Object.values(g.docs).some(v => v.dirty);
  let cls = 'ok', txt = g.syncedAt ? `Synchronizováno ${new Date(g.syncedAt).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' })}` : 'Zatím nesynchronizováno';
  if (sync.state === 'busy') { cls = 'busy'; txt = 'Synchronizuji…'; }
  else if (sync.state === 'err') { cls = 'err'; txt = sync.msg; }
  else if (dirty) { cls = 'busy'; txt = 'Čeká na odeslání'; }
  return `<div class="sync-line" id="syncLine"><span class="dot ${cls}"></span>${esc(txt)}</div>`;
}

if (SYNC_ON) {
  setInterval(() => { if (document.visibilityState === 'visible') runSync(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleSync(50); });
  addEventListener('online', () => scheduleSync(50));
}

/* =====================================================================
   Sharing helpers
   ===================================================================== */
const inviteUrl = g => `${location.origin}${location.pathname}#${g.enc ? 'g' : 'join'}=${g.secret}`;
/** Addresses are only stored where they stay private: local/demo groups or end-to-end encrypted ones. */
const addrAllowed = (g = grp()) => !!g && (!g.secret || !!g.enc);
const mapsReady = (g = grp()) => MAPY_ON && addrAllowed(g);
const canShareLinks = () => SYNC_ON && /^https?:$/.test(location.protocol);

async function shareText({ title, text, url }) {
  const full = url ? `${text}\n${url}` : text;
  if (navigator.share) {
    try { await navigator.share({ title, text, url }); return true; }
    catch (e) { if (e.name === 'AbortError') return false; }
  }
  openShareSheet(title, full);
  return false;
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast('📋 Zkopírováno'); }
  catch (e) { toast('Kopírování se nepovedlo – označ text a zkopíruj ručně.'); }
}

async function qrPng(svgText, caption) {
  const img = new Image();
  img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svgText);
  await img.decode();
  const c = document.createElement('canvas');
  c.width = 720; c.height = 840;
  const x = c.getContext('2d');
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.imageSmoothingEnabled = false;
  x.drawImage(img, 60, 50, 600, 600);
  x.fillStyle = '#1A1D21'; x.textAlign = 'center';
  x.font = '800 40px system-ui, sans-serif';
  x.fillText(caption[0], 360, 720);
  x.font = '500 28px system-ui, sans-serif'; x.fillStyle = '#5E6672';
  x.fillText(caption[1], 360, 770);
  return new Promise(r => c.toBlob(r, 'image/png'));
}

/* =====================================================================
   Views
   ===================================================================== */
let tab = 'home';
const av = (m, cls = '') => m.photo
  ? `<span class="av ph ${cls}" style="background:${esc(m.color)}" aria-hidden="true"><img src="${esc(m.photo)}" alt=""></span>`
  : `<span class="av ${cls}" style="background:${esc(m.color)}" aria-hidden="true">${esc((m.name || '?')[0])}</span>`;

function renderHeader() {
  const g = grp();
  const list = Object.values(store.groups);
  $('#grpList').innerHTML = list.map(x => {
    const s = x.docs.settings?.d || { title: x.joining ? 'Načítám skupinu…' : 'Skupina', kind: '' };
    return `<button class="grp-opt" data-act="switch-grp" data-key="${esc(x.id)}" type="button" aria-current="${x.id === store.current}">
      <span>${esc(s.title)}</span><small>${x.demo ? 'ukázka' : esc(s.kind)}</small>
    </button>`;
  }).join('') + `<button class="grp-opt new" data-act="new-group" type="button">＋ Nová skupina</button>`;
  const dark = document.documentElement.dataset.theme === 'dark';
  $('#themeBtn').innerHTML = dark ? icons.sun : icons.moon;
  $('#themeBtn').setAttribute('aria-label', dark ? 'Přepnout na světlý režim' : 'Přepnout na tmavý režim');
  const cnt = $('#settleCount');
  if (!g || g.joining) {
    $('#grpTitle').textContent = g ? 'Načítám skupinu…' : 'WhoDrives';
    $('#grpSub').textContent = g ? 'Chvilku strpení' : 'Kdo dnes řídí';
    cnt.hidden = true;
    return;
  }
  const s = settings(), nm = members().length;
  $('#grpTitle').textContent = s.title;
  const extra = g.demo ? 'ukázka' : (g.secret && sync.state === 'err' ? 'offline' : s.kind);
  $('#grpSub').innerHTML = `${PLUS_ON && isPlus(g) ? '<span class="plus-pill">PLUS</span> ' : ''}${esc(`${nm} ${plural(nm, 'člen', 'členové', 'členů')}${extra ? ' • ' + extra : ''}`)}`;
  const pc = orgOf(g) === 'firm' ? 0 : plan().length; // in a company nobody owes a colleague anything
  cnt.hidden = !pc; cnt.textContent = pc;
}

function renderOnboard() {
  return `<div class="onboard">
    <div class="logo" aria-hidden="true"><svg class="wd-icon" viewBox="68 -724 476 476" aria-hidden="true"><g transform="scale(1 -1)"><path d="M174.9141 724L437.0859 724C496.133 724 544 676.133 544 617.0859L544 354.9141C544 295.867 496.133 248 437.0859 248L174.9141 248C115.867 248 68 295.867 68 354.9141L68 617.0859C68 676.133 115.867 724 174.9141 724Z" fill="#FF6B00"/><path d="M129.3594 557.5859L167.4394 557.5859L187.6694 464.7659L213.8494 557.5859L253.1194 557.5859L279.2994 464.7659L299.5294 557.5859L337.6094 557.5859L297.1494 414.7859L256.6894 414.7859L233.4844 504.0359L210.2794 414.7859L169.8194 414.7859Z" fill="#111111"/><path d="M345.9394 557.5859L411.3894 557.5859C450.8226 557.5859 482.7894 525.619 482.7894 486.1859C482.7894 446.7528 450.8226 414.7859 411.3894 414.7859L305.4794 414.7859ZM374.4994 524.2659L410.1994 524.2659C431.2304 524.2659 448.2794 507.217 448.2794 486.1859C448.2794 465.155 431.2304 448.1059 410.1994 448.1059L353.0794 448.1059Z" fill="#111111" fill-rule="evenodd"/></g></svg></div>
    <h2>Kdo dnes řídí?</h2>
    <p>Appka hlídá, kdo kolik odřídil, a férově vybere dalšího řidiče. Kdo nemá auto, dorovná to QR platbou.</p>
    <button class="btn primary" data-act="new-group" type="button">Založit skupinu</button>
    <button class="btn outline block" data-act="demo" type="button">Vyzkoušet na ukázkových datech</button>
    ${SYNC_ON ? '<span class="hint" style="margin-top:14px">Pozvali tě do party? Otevři odkaz z pozvánky – přidáš se jedním klepnutím.</span>' : ''}
    ${readProfile().name ? `<button class="link-btn center" data-act="profile-edit" type="button">👤 ${esc(readProfile().name)} – moje údaje</button>` : ''}
    ${SYNC_ON ? '' : '<span class="hint" style="margin-top:16px">Data se zatím ukládají jen v tomhle prohlížeči.</span>'}
  </div>`;
}

function renderHome() {
  const ms = members();
  if (ms.length < 2 || !ms.some(m => m.car)) {
    return `<div class="empty"><span class="big">👋</span><b>Skupina je skoro připravená</b>
      ${ms.length < 2 ? 'Přidej ostatní členy party' : 'Aspoň jeden člen musí mít auto'} – pak appka začne vybírat řidiče.
      <div style="margin-top:16px"><button class="btn primary" data-act="add-member" type="button">＋ Přidat člena</button></div>
      ${grp().secret && canShareLinks() ? `<div class="two" style="margin-top:8px"><button class="btn outline" data-act="invite" type="button">Poslat odkaz</button><button class="btn outline" data-act="invite-qr" type="button">▦ Ukázat QR kód</button></div>` : ''}
    </div>`;
  }
  const b = balances();
  const pick = pickDriver(), nd = pick.driver;
  const tie = pick.tied.length > 0, spun = tie && wheelSeen(pick);
  const off = offToday();
  const max = Math.max(...Object.values(b).map(Math.abs), 1);
  const sorted = [...ms].sort((x, y) => b[y.id] - b[x.id]);
  const eco = ecoStats();

  const me = meId(), g = grp(), org = orgOf(g);
  const whoCard = !me && !g.demo && !meSkipped() ? `
  <section class="card me-card">
    <div class="me-head"><h4>👋 Kdo z vás jsi?</h4><button class="close-x" data-act="me-skip" type="button" aria-label="Teď ne">${icons.x}</button></div>
    <p>Appka ti pak ukáže tvoji bilanci a v kolik tě kdo vyzvedne. Uloží se jen v tomhle telefonu.</p>
    <div class="chips" style="margin-top:10px">${ms.map(m => `<button class="chip" data-act="set-me" data-id="${m.id}" type="button">${av(m)}<span class="nm">${esc(m.name)}</span></button>`).join('')}
      <button class="chip" data-act="me-new" type="button">＋ <span class="nm">Nejsem tu</span></button></div>
  </section>` : '';
  const tieAvs = pick.tied.slice(0, 4).map(m => av(m)).join('') + (pick.tied.length > 4 ? `<span class="av more">+${pick.tied.length - 4}</span>` : '');
  const sub = nd && (tie
    ? (nd.id === me ? `${esc(nd.name)}, kolo štěstí vybralo tebe` : 'Vybralo kolo štěstí 🎡')
    : (nd.id === me ? `${esc(nd.name)}, jsi na řadě – férově podle ujetých km` : 'Férová volba podle ujetých km'));
  const hero = tie && !spun ? `
  <section class="today tie" aria-label="Dnešní řidič">
    <div class="lbl-row"><span class="lbl">🎡 Remíza v kilometrech</span></div>
    <div class="who">
      <div class="tie-avs">${tieAvs}</div>
      <div><span class="big">Kolo štěstí</span><small>${esc(joinNames(pick.tied.map(m => m.name)))} – stejně ${kmFmt(pick.km)}</small></div>
    </div>
    <p class="why">Kdo dnes řídí, rozhodne kolo. Na telefonech celé party vyjde stejně.</p>
    <div class="acts"><button class="btn dark" data-act="wheel" type="button">🎡 Roztočit kolo</button></div>
  </section>` : nd ? `
  <section class="today" aria-label="Dnešní řidič">
    <div class="lbl-row">
      <span class="lbl">${tie ? '🎡 Dnes bere auto' : '🎯 Dnes bere auto'}</span>
      <button class="nudge-btn" data-act="nudge" data-id="${nd.id}" type="button">${icons.share} Poslat partě</button>
    </div>
    <div class="who">
      ${av(nd)}
      <div><span class="big">${nd.id === me ? 'Ty 🙂' : esc(nd.name)}</span><small>${sub}</small></div>
    </div>
    <p class="why">${esc(reason(nd, pick))}${tie ? ` <button class="replay" data-act="wheel" type="button">🎡 Přehrát kolo</button>` : ''}</p>
    <div class="acts">
      ${mapsReady()
        ? `<button class="btn dark" data-act="trip" type="button">🧭 Vyrazit</button>
           <button class="btn ghost" data-act="log" type="button">Zapsat</button>`
        : `<button class="btn dark" data-act="log" type="button">＋ Zapsat dnešní jízdu</button>`}
      <button class="btn ghost" data-act="cant" data-id="${nd.id}" type="button">Nemůže</button>
    </div>
  </section>` : `
  <section class="today" aria-label="Dnešní řidič">
    <div class="lbl-row"><span class="lbl">⚠️ Dnes nikdo</span></div>
    <p class="why" style="margin:12px 0 0">Nikdo s autem není dostupný. Klepni níže na toho, kdo nakonec auto vzít může.</p>
  </section>`;

  return `
  ${whoCard}
  ${returnCardHtml()}
  ${goingCardHtml()}
  ${pushCardHtml()}
  ${installCardHtml()}
  ${org ? teamHomeHtml() : hero}
  <div class="eco-bar" title="Společný přínos skupiny díky tomu, že nejezdíte víc auty naráz">
    <div class="eco-item"><b>${eco.totalKm.toLocaleString('cs-CZ')} km</b><small>ujeto společně</small></div>
    <div class="eco-item"><b>${eco.savedTrips}×</b><small>auto zůstalo doma</small></div>
    <div class="eco-item"><b>−${eco.savedCo2} kg</b><small>CO₂ ušetřeno</small></div>
  </div>
  ${monthCardHtml()}
  ${routesHtml()}

  ${org ? '' : `<div class="sec"><span>Kdo dnes může řídit</span><small>Klepni pro změnu</small></div>
  <div class="chips">${ms.map(m => m.car
    ? `<button class="chip strike ${off.has(m.id) ? 'off' : 'on'}" data-act="avail" data-id="${m.id}" type="button" aria-pressed="${!off.has(m.id)}">${av(m)}<span class="nm">${esc(m.name)}</span></button>`
    : `<span class="chip nocar">${av(m)}<span class="nm">${esc(m.name)}</span><span class="badge">bez auta</span></span>`).join('')}
  </div>`}

  <div class="sec"><span>Bilance kilometrů</span><small>${org ? 'Podle ní appka vybírá řidiče' : 'Bez peněz a hádek'}</small></div>
  <div class="list">${sorted.map(m => {
    const v = b[m.id];
    const w = Math.abs(v) / max * 50;
    let status = 'Vyrovnané kilometry';
    if (v > 5) status = 'Odřízeno víc, než bylo nutné';
    else if (v < -5 && m.car) status = 'Má co dohánět za volantem';
    else if (v < -5) status = org === 'firm' ? 'Vozí se – náklady řidičům platí firma' : 'Bez auta → vyrovná přes QR';
    return `<div class="row${m.id === me ? ' me' : ''}">
      ${av(m)}
      <div class="main">
        <b>${esc(m.name)}${youTag(m.id)}${!m.car ? ' <span class="tag nocar">bez auta</span>' : ''}</b>
        <small>${status}</small>
        <div class="bar" aria-hidden="true"><i style="background:${v >= 0 ? 'var(--pos)' : 'var(--neg)'};${v >= 0 ? 'left' : 'right'}:50%;width:${w}%"></i></div>
      </div>
      <div class="val ${v > 0.5 ? 'pos' : v < -0.5 ? 'neg' : ''}">
        ${kmFmt(v)}
        <small>${v > 0.5 ? 'odřízeno navíc' : v < -0.5 ? (m.car ? 'má odřídit' : org === 'firm' ? 'svezeno' : 'k vyrovnání') : 'na nule'}</small>
      </div>
    </div>`;
  }).join('')}</div>
  ${wrappedCardHtml()}`;
}

function renderRides() {
  const items = [
    ...rides().map(r => ({ t: 'r', ...r })),
    ...payments().map(p => ({ t: 'p', ...p }))
  ].sort((a, b) => b.ts - a.ts);
  if (!items.length) return `<div class="empty"><span class="big">🚗</span><b>Zatím žádné jízdy</b>Zapiš první jízdu tlačítkem dole.</div>`;
  return `
  <div class="sec"><span>Historie</span><small>Klepnutím upravíš</small></div>
  <div class="list">${items.map(r => {
    if (r.t === 'r') {
      const d = M(r.driver);
      const wKm = Math.round(value(r));
      const bonus = r.night || r.sober;
      const passengers = r.riders.filter(i => i !== r.driver);
      return `<div class="ride-item"><button class="row row-btn" data-act="edit-ride" data-k="${esc(r.k)}" type="button">
        ${av(d)}
        <span class="main">
          <b>${esc(r.label)}${r.night ? ' <span class="tag">🌙 noc ×1,2</span>' : ''}${r.sober ? ' <span class="tag sober">🥤 nepil ×1,5</span>' : ''}</b>
          <small>${esc(dateLabel(r.ts))} • řidič ${esc(d.name)}${r.auto ? ' • 📍 zapsáno samo' : ''}</small>
        </span>
        <span class="val">
          <span class="stack" title="${esc(passengers.map(i => M(i).name).join(', '))}">${passengers.map(i => av(M(i))).join('')}</span>
          <small>${r.km} km${bonus ? ` → ${wKm} km` : ''}</small>
        </span>
      </button>${reactBarHtml(r)}</div>`;
    }
    const f = M(r.from), to = M(r.to);
    return `<button class="row row-btn" data-act="edit-pay" data-k="${esc(r.k)}" type="button">
      ${av(f)}
      <span class="main">
        <b>Vyrovnáno přes QR <span class="tag ok">✓ zaplaceno</span></b>
        <small>${esc(dateLabel(r.ts))} • ${esc(f.name)} → ${esc(to.name)} (${kcFmt(r.kc)})</small>
      </span>
      <span class="val pos">${kmFmt(r.km)}</span>
    </button>`;
  }).join('')}</div>`;
}

function renderSettle() {
  if (orgOf() === 'firm') return firmSettleHtml();
  const p = plan();
  const report = rides().length ? `<div class="sec"><span>Přehled</span></div><div class="list">${monthRowHtml()}${badgesRowHtml()}${wrappedRowHtml()}${reportCardHtml()}</div>` : '';
  if (!p.length) return `<div class="empty"><span class="big">🎉</span><b>Všechno je vyrovnané</b>Nikdo nikomu nedluží ani kilometr.</div>${report}`;
  const com = committed();
  return `
  <div class="sec"><span>Jak srovnat kilometry</span><small>Řidiči odřídí, ostatní QR</small></div>
  ${p.map((s, idx) => {
    const f = M(s.from), to = M(s.to);
    return `<div class="settle">
      <div class="line">
        ${av(f)}<span class="nm">${esc(f.name)}</span>
        <span class="arrow">dluží <b>${kmFmt(s.v, false)}</b> →</span>
        <span class="nm">${esc(to.name)}</span>${av(to)}
      </div>
      ${f.car ? `
        <div class="sub-info">🚗 <b>${esc(f.name)} má auto</b> – dluh prostě odřídí při dalších jízdách.</div>
        <div class="opts">
          ${com.has(s.from)
            ? `<button class="done" type="button" disabled><b>✓ Domluveno</b>odřídí příště</button>`
            : `<button class="primary-opt" data-act="drive" data-i="${idx}" type="button"><b>🚗 Odřídí příště</b>${kmFmt(s.v, false)} za volantem</button>`}
          <button data-act="qr" data-i="${idx}" type="button" title="Jen pokud teď auto nemá (servis, prodej…)"><b>📱 Zaplatit QR</b>${kc(s.v)} • nouzově</button>
        </div>` : `
        <div class="sub-info">🎒 <b>${esc(f.name)} nemá auto</b> – kilometry vrátit nemůže, takže uhradí náklady.</div>
        <div class="opts">
          <button class="qr-opt" data-act="qr" data-i="${idx}" type="button"><b>📱 QR platba ${kc(s.v)}</b>palivo + amortizace za ${kmFmt(s.v, false)}</button>
        </div>`}
    </div>`;
  }).join('')}
  ${report}`;
}

function renderGroup() {
  const g = grp(), s = settings(), ms = members(), prs = presets(), r = rates();
  let share = '';
  if (g.demo) share = `<div class="card"><h4>🧪 Ukázková skupina</h4><p>Slouží jen k vyzkoušení a nesdílí se. Pro svou partu založ novou skupinu.</p>
      <div class="acts"><button class="btn primary" data-act="new-group" type="button">Založit vlastní skupinu</button></div></div>`;
  else if (canShareLinks() && g.secret) share = `<div class="card invite"><h4>🔗 Pozvat do skupiny</h4>
      <p>Pošli odkaz partě do WhatsAppu. Kdo ho otevře, uvidí stejná data a může zapisovat jízdy. Odkaz posílej jen lidem z party.</p>
      <div class="acts"><button class="btn primary" data-act="invite" type="button">${icons.share.replace('<svg', '<svg width="16" height="16" style="vertical-align:-3px;margin-right:6px"')}Sdílet odkaz</button>
        <button class="btn outline qr-btn" data-act="invite-qr" type="button">▦ QR kód</button></div>
      ${syncLineHtml()}</div>`;
  else share = `<div class="card"><h4>📱 Jen v tomhle zařízení</h4><p>${SYNC_ON ? 'Sdílení odkazem funguje, až bude appka nahraná na webu (https).' : 'Sdílení mezi telefony zatím není zapnuté. Data jsou uložená jen v tomhle prohlížeči.'}</p></div>`;
  if (g.secret && !g.enc) share += `<div class="card" style="margin-top:10px"><h4>🔒 Starší skupina bez šifrování</h4>
      <p>Adresy a plánování tras fungují jen v šifrovaných skupinách. Převodem vznikne kopie se šifrováním a novým odkazem, který pak pošleš partě.</p>
      <div class="acts"><button class="btn primary" data-act="convert-enc" type="button">Převést na šifrovanou</button></div></div>`;
  const showAddr = mapsReady(g) || ms.some(m => m.place);

  return `
  ${share}
  ${teamCardHtml()}
  ${roleCardHtml()}
  ${plusCardHtml()}

  <div class="sec"><span>Skupina</span></div>
  <div class="list">
    <button class="row row-btn" data-act="edit-settings" type="button">
      <span class="main"><b>${esc(s.title)}</b><small>${esc(s.kind || 'Bez typu')}</small></span>${icons.chev}
    </button>
  </div>

  <div class="sec"><span>Členové party</span><small>${ms.length} ${plural(ms.length, 'člověk', 'lidé', 'lidí')}</small></div>
  <div class="list">${ms.map(m => `
    <button class="row row-btn" data-act="edit-member" data-id="${m.id}" type="button">
      ${av(m)}
      <span class="main">
        <b>${esc(m.name)}${youTag(m.id)}${adminTag(m)}</b>
        <small>${m.car ? '🚗 Má auto' : '🎒 Bez auta'}${m.car ? (m.iban ? ' • účet vyplněný' : ' • <span class="neg">chybí účet pro QR</span>') : ''}${showAddr ? (m.place ? ' • 📍 adresa' : ' • bez adresy') : ''}${addrAllowed(g) && m.phone ? ' • 📞 telefon' : ''}</small>
      </span>${icons.chev}
    </button>`).join('')}
    ${isAdmin() ? '<button class="row row-btn add" data-act="add-member" type="button">＋ Přidat člena</button>' : ''}
  </div>

  <div class="sec"><span>Oblíbené trasy</span><small>Rychlý výběr při zápisu</small></div>
  <div class="list">${prs.map(p => `
    <button class="row row-btn" data-act="edit-preset" data-id="${p.id}" type="button">
      <span class="main"><b>${p.route ? '⭐ ' : ''}${esc(p.label)}</b>${p.route ? `<small>${esc(routeLine(p))}${routeWhen(p.route) ? ' · ' + esc(routeWhen(p.route)) : ''}</small>` : showAddr ? `<small>${p.place ? '📍 ' + esc(p.place.label) : 'bez adresy cíle'}</small>` : ''}</span><span class="val">${p.km} km</span>${icons.chev}
    </button>`).join('')}
    ${isAdmin() ? '<button class="row row-btn add" data-act="add-preset" type="button">＋ Přidat trasu</button>' : ''}
  </div>

  <div class="sec"><span>Pravidla férového počítání</span><small>Proti hádkám</small></div>
  <div class="list">
    <div class="row">
      <div class="main"><b>📏 Hlavní měna</b><small>Mezi řidiči se počítají čistě ujeté kilometry</small></div>
      <div class="val">km</div>
    </div>
    <div class="row">
      <div class="main"><b>⚖️ Bonus za únavu a oběť</b><small>Noční jízda ×1,2 • řidič na akci nepil ×1,5</small></div>
      <div class="val"><span class="tag ok">aktivní</span></div>
    </div>
    <button class="row row-btn" data-act="edit-rates" type="button">
      <span class="main"><b>🎒 Sazba pro členy bez auta</b><small>Palivo ${num(r.fuel, 2)} Kč + amortizace ${num(r.amort, 2)} Kč</small></span>
      <span class="val">${num(r.total, 2)} Kč/km</span>${icons.chev}
    </button>
  </div>

  <div class="sec"><span>Tohle zařízení</span></div>
  <div class="list">
    <button class="row row-btn" data-act="geo-help" type="button">
      <span class="main"><b>📍 Poloha</b><small>${geoPerm === 'granted' ? 'Jízdy se v cíli ukončí samy a parta vidí, kde jsi' : geoDenied() ? 'Zakázaná – klepni a uvidíš, jak ji zapnout' : 'Klepni a povol – jízdy se pak v cíli ukončí samy'}</small></span>
      <span class="val">${geoPerm === 'granted' ? '<span class="tag ok">zapnutá</span>' : geoDenied() ? '<span class="tag nocar">zakázaná</span>' : ''}</span>${icons.chev}
    </button>
    ${pushRowHtml()}
    <button class="row row-btn" data-act="sound-toggle" type="button" aria-pressed="${soundOn()}">
      <span class="main"><b>🔊 Zvuky a efekty</b><small>Cinknutí po dojeté jízdě, 🔥 po zápisu, zvonek, když na tebe řidič čeká</small></span>
      <span class="val">${soundOn() ? '<span class="tag ok">zapnuté</span>' : '<span class="tag nocar">vypnuté</span>'}</span>
    </button>
    <button class="row row-btn" data-act="pick-me" type="button">
      <span class="main"><b>${meId() ? `Moje údaje – ${esc(M(meId()).name)}` : 'Kdo jsem?'}</b><small>${meId() ? 'Telefon, adresa a účet. Tenhle telefon si je pamatuje i pro další skupiny.' : 'Podle toho appka ukazuje tvoje časy a bilanci. Ukládá se jen tady.'}</small></span>${icons.chev}
    </button>
    <div class="row">
      <div class="main"><b>${g.demo ? 'Smazat ukázku' : 'Odebrat skupinu z telefonu'}</b><small>${g.secret && !g.demo ? 'Ostatním zůstane. Vrátíš se přes pozvánku.' : 'Data jsou jen tady, smažou se natrvalo.'}</small></div>
      <button class="btn danger sm" data-act="leave" type="button">${g.demo ? 'Smazat' : 'Odebrat'}</button>
    </div>
  </div>`;
}

const views = { home: renderHome, rides: renderRides, settle: renderSettle, group: renderGroup };

function render({ animate = false } = {}) {
  renderHeader();
  const g = grp();
  const view = $('#view');
  const ready = g && !g.joining;
  $('#tabs').hidden = !ready;
  if (!g) view.innerHTML = renderOnboard();
  else if (g.joining) view.innerHTML = `<div class="loading">⏳ Načítám skupinu…</div>`;
  else view.innerHTML = tripBarsHtml() + views[tab]();
  if (animate) { view.classList.remove('view-enter'); void view.offsetWidth; view.classList.add('view-enter'); }
  document.querySelectorAll('#tabs button').forEach(b => {
    if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
  });
  $('#fab').classList.toggle('hide', !ready || tab === 'group' || members().length < 2 || !members().some(m => m.car));
  updateLocShare(); // start/stop sending the driver's position
  if (sheetKind === 'loc') renderLocSheet();
  if (sheetKind === 'event' && !tm?.busy) drawEvent(); // somebody else answered while the event is open
  hereCheck(); // the driver is waiting for me → ring
  afterRender(); // new badges, notifications for a group joined later
}

/* =====================================================================
   Sheets
   ===================================================================== */
let draft = null, qrCtx = null, lastFocus = null, sheetKind = null;
const BG = ['#top', '#view', '#tabs', '#fab'];
const sheetHead = (title, closable = true) => `${closable ? '<div class="grab" aria-hidden="true"></div>' : ''}
  <div class="sheet-head"><h3 id="sheetTitle" tabindex="-1">${esc(title)}</h3>
  ${closable ? `<button class="close-x" data-act="close-modal" type="button" aria-label="Zavřít">${icons.x}</button>` : ''}</div>`;
// a sheet that has to be finished (saying who you are): a whole page with no close button; scrim and Escape do nothing
let sheetLock = false;
function lockSheet(on) { sheetLock = on; $('#sheet').classList.toggle('full', on); }

function openSheetShell(html, kind = 'generic') {
  lockSheet(false);
  lastFocus = document.activeElement;
  $('#toast').classList.remove('show'); toastAction = null;
  sheetKind = kind;
  $('#sheet').innerHTML = html;
  $('#sheet').scrollTop = 0;
  $('#app').classList.add('open');
  BG.forEach(s => $(s).setAttribute('inert', ''));
  setGroupPicker(false);
  requestAnimationFrame(() => (document.querySelector('#sheet [autofocus]') || $('#sheetTitle'))?.focus({ preventScroll: true }));
}
function closeSheet() {
  if (sheetLock || !$('#app').classList.contains('open')) return;
  $('#app').classList.remove('open');
  BG.forEach(s => $(s).removeAttribute('inert'));
  draft = null; qrCtx = null; sheetKind = null; tp = null;
  if (lastFocus && document.contains(lastFocus)) lastFocus.focus({ preventScroll: true });
  if (wheelArmed) setTimeout(wheelCheck, 350); // a pending wheel waited for this sheet
}

/* ---------- Wheel of fortune (tie in km) ----------
   Shown once per phone for each new tie (day + who is tied) when the app is opened,
   brought back to the foreground or the group is switched. The hero can replay it. */
const WHEEL_KEY = 'whodrives-plus.wheel';
const wheelSeen = (p, g = grp()) => !!p.sig && readMap(WHEEL_KEY)[g.id] === p.sig;
function markWheelSeen(p, g = grp()) { const m = readMap(WHEEL_KEY); m[g.id] = p.sig; writeMap(WHEEL_KEY, m); }
let wheel = null, wheelArmed = false;

function wheelOnOpen() {
  wheelArmed = true;
  // shared groups decide after the sync that follows (fresh data); local ones right away
  if (!SYNC_ON || !grp()?.secret) setTimeout(wheelCheck, 350);
}
function wheelCheck() {
  if (!wheelArmed || document.visibilityState === 'hidden') return;
  const g = grp();
  if (g?.joining) return; // still loading – stay armed
  if (wheel || $('#app').classList.contains('open')) return; // a sheet is open – stay armed, try again when it closes
  if (identityGate(g)) return; // first say who you are, the wheel comes after
  wheelArmed = false;
  if (!g || members().length < 2) return;
  const p = pickDriver();
  if (p.tied.length && !wheelSeen(p) && !orgOf(g)) openWheel(p); // a club / company picks drivers per event, no daily draw
  else monthCheck(); // a month just ended: its summary, once per phone
}

/**
 * Nobody uses the app anonymously. On the first open (invite link or not) the person fills in their details
 * once per phone; in a shared group they also say which member they are. These sheets can't be closed.
 * Returns true when it opened one.
 */
function identityGate(g = grp()) {
  if (needsWelcome(g)) { openWelcome({ gate: true }); return true; }
  if (profileOk()) { if (g) fillMeFromProfile(g); return false; }
  if (g && !g.demo && meId(g)) { openMemberSheet(meId(g), { me: true, gate: true }); return true; }
  openProfileSheet({ gate: true });
  return true;
}

function wheelSvg(segs) {
  const n = segs.length, step = 360 / n, r = 100;
  const pt = (deg, rad) => { const a = deg * Math.PI / 180; return `${(rad * Math.sin(a)).toFixed(2)} ${(-rad * Math.cos(a)).toFixed(2)}`; };
  const fs = n <= 3 ? 16 : n <= 5 ? 13 : 11, max = n <= 4 ? 10 : 7;
  const slices = segs.map((m, i) => {
    const a0 = i * step, mid = a0 + step / 2;
    const nm = m.name.length > max ? m.name.slice(0, max - 1) + '…' : m.name;
    return `<path d="M0 0L${pt(a0, r)}A${r} ${r} 0 0 1 ${pt(a0 + step, r)}Z" fill="${esc(m.color)}"/>
      <text transform="rotate(${mid.toFixed(2)})" y="${n <= 3 ? -54 : -62}" font-size="${fs}">${esc(nm)}</text>`;
  }).join('');
  return `<svg class="wheel-disc" viewBox="-104 -104 208 208" aria-hidden="true"><circle class="rim" r="104"/>${slices}</svg>`;
}

function openWheel(p) {
  closeWheel(true);
  const segs = p.tied, n = segs.length, step = 360 / n;
  const wi = segs.findIndex(m => m.id === p.driver.id);
  // land inside the winner's slice, a little off-centre, the same way on every phone
  const jitter = ((Math.floor(p.h / 7) % 1000) / 1000 - 0.5) * 0.7 * step;
  const target = 360 * 6 + (360 - (wi + 0.5) * step) + jitter;
  const el = document.createElement('div');
  el.className = 'wheel-ov'; el.id = 'wheel';
  el.setAttribute('role', 'dialog'); el.setAttribute('aria-modal', 'true'); el.setAttribute('aria-labelledby', 'wheelTitle');
  el.innerHTML = `<div class="wheel-card">
    <span class="wheel-lbl">🎡 Remíza v kilometrech</span>
    <h3 id="wheelTitle" tabindex="-1">Kdo dnes řídí?</h3>
    <p class="wheel-sub">${esc(joinNames(segs.map(m => m.name)))} mají stejnou bilanci (${kmFmt(p.km)}). Rozhodne kolo – na telefonech celé party vyjde stejně.</p>
    <div class="wheel-wrap">${wheelSvg(segs)}<svg class="wheel-hub" viewBox="-24 -24 48 48" aria-hidden="true"><circle r="21"/><text y="5">WD</text></svg><svg class="wheel-pin" viewBox="0 0 30 34" aria-hidden="true"><path d="M3 3h24L15 31z"/></svg></div>
    <div class="wheel-res" aria-live="polite"></div>
    <div class="wheel-acts"><button class="btn outline" data-act="wheel-skip" type="button">Přeskočit</button></div>
  </div>`;
  $('#app').appendChild(el);
  BG.forEach(s => $(s).setAttribute('inert', ''));
  markWheelSeen(p);
  const dur = matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 4800;
  wheel = { el, p, target, done: false, timer: setTimeout(wheelReveal, dur + 200) };
  const disc = el.querySelector('.wheel-disc');
  void disc.getBoundingClientRect(); // start from 0° so the transition runs
  el.classList.add('show');
  disc.style.transition = `transform ${dur}ms cubic-bezier(.12,.7,.15,1)`;
  disc.style.transform = `rotate(${target}deg)`;
  el.querySelector('#wheelTitle').focus({ preventScroll: true });
}

function wheelReveal() {
  if (!wheel || wheel.done) return;
  clearTimeout(wheel.timer);
  wheel.done = true;
  const { el, p, target } = wheel, d = p.driver, mine = d.id === meId();
  const disc = el.querySelector('.wheel-disc');
  disc.style.transition = 'none'; disc.style.transform = `rotate(${target}deg)`;
  el.classList.add('done');
  el.querySelector('.wheel-res').innerHTML = `${av(d)}<div><b>🎉 Dnes řídí ${esc(d.name)}</b><small>${mine ? 'To jsi ty 🙂 ' : ''}Celé partě vyšlo totéž.</small></div>`;
  el.querySelector('.wheel-acts').innerHTML = `<button class="btn outline" data-act="wheel-nudge" data-id="${d.id}" type="button">📣 Poslat partě</button>
    <button class="btn primary" data-act="wheel-close" type="button">Super 👍</button>`;
  el.querySelector('[data-act="wheel-close"]').focus({ preventScroll: true });
  render();
}

function closeWheel(silent) {
  if (!wheel) return;
  clearTimeout(wheel.timer);
  wheel.el.remove();
  wheel = null;
  if (!$('#app').classList.contains('open')) BG.forEach(s => $(s).removeAttribute('inert'));
  if (!silent) render();
}

/* =====================================================================
   WhoDrives Plus – one subscription for the whole group
   The server only learns until when a group has Plus (wd_pull → plan_until).
   Payment runs on Stripe's own pages; the app never sees card details and
   nothing from the group's (encrypted) content goes to Stripe.
   ===================================================================== */
const PLUS = CONF.plus || null;
const PLUS_ON = SYNC_ON && !!PLUS;
const MANAGE_KEY = 'whodrives-plus.manage'; // per phone: proves "I paid", so only the payer opens the payer's portal
const isPlus = (g = grp()) => !!g && (g.planUntil || 0) > Date.now();
const canManage = (g = grp()) => !!readMap(MANAGE_KEY)[g.id];
const trialOk = (g = grp()) => PLUS.trialDays > 0 && !g.planUntil;
const dmy = t => new Date(t).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric' }).replace(/ /g, '\u00a0');
const PLUS_FEATURES = [
  { icon: '📊', title: 'Vyúčtování sezóny', text: 'Kdo kolik odřídil a kolik to dělá v korunách. Za měsíc, sezónu i rok, s exportem do tabulky.', ready: true },
  { icon: '🔔', title: 'Upozornění na mobil', text: '„David je tu!“, „Vyrážím, u tebe v 7:32“, potlesk za jízdu.', ready: true },
  { icon: '🔁', title: 'Pravidelné jízdy', text: 'Trénink každý čtvrtek v 18:00 se naplánuje sám.' },
  { icon: '💛', title: 'Bez reklam, data dál šifrovaná', text: 'Předplatné platí vývoj, ne vaše data.', ready: true },
];
let plusPick = 'year', plusWaiting = false;

function plusPrices() {
  const y = PLUS.yearly, m = PLUS.monthly;
  return { y, m, perMonth: Math.round(y / 12), save: Math.round((1 - y / (m * 12)) * 100) };
}

async function billing(fn, body) {
  const headers = { 'Content-Type': 'application/json', apikey: CONF.supabaseKey };
  if (CONF.supabaseKey.startsWith('eyJ')) headers.Authorization = `Bearer ${CONF.supabaseKey}`;
  const res = await fetch(`${CONF.supabaseUrl.replace(/\/$/, '')}/functions/v1/${fn}`, { method: 'POST', headers, body: JSON.stringify(body), cache: 'no-store', referrerPolicy: 'no-referrer' });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) { const e = new Error(data.error || res.statusText); e.code = data.error; e.status = res.status; throw e; }
  return data;
}
const returnUrl = () => location.origin + location.pathname;
function plusError(e) {
  console.warn('billing', e);
  if (e.code === 'already_plus') { toast('Skupina už Plus má – načítám stav.'); return scheduleSync(50); }
  if (e.code === 'not_payer') return toast('Předplatné může spravovat jen telefon, ze kterého se platilo.');
  toast(navigator.onLine ? 'Platby teď nejdou otevřít. Zkus to prosím za chvíli.' : 'Jsi offline – připoj se a zkus to znovu.');
}

const plusChip = (txt = '✦ PLUS') => `<span class="plus-chip">${txt}</span>`;
const plusFeatsHtml = (list = PLUS_FEATURES) => `<ul class="plus-feats">${list.map(f => `
  <li><span class="pf-ic" aria-hidden="true">${f.icon}</span><div><b>${esc(f.title)}${f.ready ? '' : ' <span class="tag soon">brzy</span>'}</b><small>${esc(f.text)}</small></div></li>`).join('')}</ul>`;
const plusHero = (title, text, cls = '') => `<div class="plus-hero ${cls}">
  <div class="grab" aria-hidden="true"></div>
  <button class="close-x" data-act="close-modal" type="button" aria-label="Zavřít">${icons.x}</button>
  ${plusChip()}<h3 id="sheetTitle" tabindex="-1">${title}</h3><p>${text}</p></div>`;

function plusSheetHtml() {
  const g = grp(), pr = plusPrices(), shared = !!g.secret && !g.demo;
  let cta;
  if (isPlus(g)) {
    cta = `<div class="plus-on"><b>✦ Plus je aktivní</b><small>do ${dmy(g.planUntil)} pro celou skupinu</small></div>
      ${canManage(g) ? `<button class="btn outline block" data-act="plus-manage" type="button">Spravovat předplatné</button>`
        : `<p class="fine">Předplatné spravuje ten, kdo ho zaplatil – ze svého telefonu.</p>`}
      ${PLUS.portalLogin ? `<a class="link-btn block-link" href="${esc(PLUS.portalLogin)}" target="_blank" rel="noopener noreferrer">Platil(a) jsi z jiného telefonu? Přihlas se e-mailem</a>` : ''}`;
  } else if (!shared) {
    cta = `<button class="btn primary" type="button" disabled>${g.demo ? 'V ukázce Plus zapnout nejde' : 'Plus jde jen ve sdílené skupině'}</button>
      <p class="fine">${g.demo ? 'Založ si vlastní skupinu a pozvi partu – pak můžeš Plus zapnout pro všechny.' : 'Předplatné patří skupině na serveru, proto potřebuje skupinu sdílenou odkazem.'}</p>`;
  } else {
    const plans = [['year', 'Ročně', pr.y, `${pr.perMonth} Kč měsíčně`, pr.save > 0 ? `−${pr.save} %` : ''], ['month', 'Měsíčně', pr.m, 'zrušíš kdykoli', '']];
    cta = `<div class="plan-pick" role="radiogroup" aria-label="Délka předplatného">${plans.map(([k, t, price, sub, badge]) => `
      <button class="plan${plusPick === k ? ' on' : ''}" data-act="plus-plan" data-plan="${k}" role="radio" aria-checked="${plusPick === k}" type="button">
        ${badge ? `<span class="save">${badge}</span>` : ''}<b>${t}</b><span class="price">${price} Kč</span><small>${sub}</small></button>`).join('')}</div>
      ${PLUS.checkout === false ? `<button class="btn primary" type="button" disabled>Předplatné spouštíme brzy</button>
      <p class="fine">Platby ještě nejsou zapnuté. Ceny výše platí od spuštění, zkušební měsíc bude zdarma.</p>` : `
      <button class="btn primary" data-act="plus-buy" type="button">${trialOk(g) ? `Vyzkoušet ${PLUS.trialDays} dní zdarma` : 'Pokračovat k platbě'}</button>
      <p class="fine">🔒 Platí se na zabezpečené stránce Stripe. Appka údaje o kartě nevidí a do Stripe nejde nic z obsahu skupiny.
        ${trialOk(g) ? `Po zkušební době ${plusPick === 'year' ? `${pr.y} Kč ročně` : `${pr.m} Kč měsíčně`}, zrušit` : 'Zrušit'} můžeš kdykoli.</p>`}`;
  }
  return `${plusHero('WhoDrives Plus', 'Pro celou partu. Platí jeden, výhody mají všichni ve skupině.')}
    ${plusFeatsHtml()}
    ${cta}`;
}
function openPlusSheet() { plusPick = 'year'; openSheetShell(plusSheetHtml(), 'plus'); }
function openPlusWelcome() {
  const g = grp();
  openSheetShell(`${plusHero('Vítej v Plus 🎉', `Platí pro celou skupinu „${esc(settings().title)}“ do ${dmy(g.planUntil)}. Ostatním se Plus zapne samo.`, 'welcome')}
    ${plusFeatsHtml(PLUS_FEATURES.filter(f => f.ready && f.icon !== '💛'))}
    <button class="btn primary" data-act="report" type="button">📊 Otevřít vyúčtování sezóny</button>
    <button class="btn outline block" style="margin-top:8px" data-act="close-modal" type="button">Hotovo</button>`, 'plus');
}

/** Back from Stripe Checkout: ?plus=ok / ?plus=cancel */
function handlePlusReturn() {
  const r = new URLSearchParams(location.search).get('plus');
  if (!r) return;
  history.replaceState(null, '', location.pathname);
  if (r === 'ok') awaitPlus();
  else setTimeout(() => toast('Platba zrušena, nic se nestrhlo.'), 400);
}
async function awaitPlus() {
  const g = grp();
  if (!g?.secret) return;
  plusWaiting = true;
  toast('⏳ Ověřuji platbu…');
  try {
    // the webhook usually lands within a second or two
    for (let i = 0; i < 20 && store.current === g.id; i++) {
      await runSync();
      if (isPlus(g)) { closeSheet(); return openPlusWelcome(); }
      await new Promise(r => setTimeout(r, 2000));
    }
    toast('Platba se ještě nepropsala. Stav uvidíš za chvíli ve Skupině.');
  } finally { plusWaiting = false; }
}

function plusCardHtml() {
  if (!PLUS_ON) return '';
  const g = grp();
  if (isPlus(g)) return `<div class="card plus-card">
    <div class="pc-head">${plusChip()}<b>Aktivní do ${dmy(g.planUntil)}</b></div>
    <p>Výhody mají všichni ve skupině.${canManage(g) ? ' Předplatné jsi zaplatil(a) ty.' : ' Předplatné spravuje ten, kdo ho zaplatil.'}</p>
    <div class="acts">${canManage(g) ? `<button class="btn outline" data-act="plus-manage" type="button">Spravovat</button>` : ''}
      <button class="btn outline" data-act="plus-open" type="button">Co Plus umí</button></div></div>`;
  const pr = plusPrices();
  return `<button class="plus-promo" data-act="plus-open" type="button">
    <span class="pp-main">${plusChip()}<b>Víc pohodlí pro celou partu</b><small>Vyúčtování sezóny, upozornění, pravidelné jízdy</small><small class="pp-price">od ${pr.perMonth} Kč měsíčně</small></span>${icons.chev}</button>`;
}

/* ---------- Plus feature: season report ---------- */
let rp = null;
const REPORT_PERIODS = [['month', 'Tento měsíc'], ['90', '3 měsíce'], ['year', 'Letos'], ['all', 'Vše']];
function reportRange(k) {
  const now = new Date();
  if (k === 'month') return { from: new Date(now.getFullYear(), now.getMonth(), 1).getTime(), label: now.toLocaleDateString('cs-CZ', { month: 'long', year: 'numeric' }) };
  if (k === '90') return { from: Date.now() - 90 * 864e5, label: 'posledních 90 dní' };
  if (k === 'year') return { from: new Date(now.getFullYear(), 0, 1).getTime(), label: `rok ${now.getFullYear()}` };
  return { from: 0, label: 'od začátku' };
}
function reportData(k) {
  const { from, label } = reportRange(k), ms = members(), per = {};
  ms.forEach(m => (per[m.id] = { m, drove: 0, droveN: 0, rode: 0, rodeN: 0, net: 0 }));
  const rs = rides().filter(r => r.ts >= from && r.riders.length >= 2).sort((a, b) => a.ts - b.ts);
  let km = 0, saved = 0;
  rs.forEach(r => {
    const v = value(r), share = v / r.riders.length;
    km += r.km;
    const d = per[r.driver];
    if (d) { d.drove += r.km; d.droveN++; d.net += v; }
    r.riders.forEach(id => { const p = per[id]; if (!p) return; p.net -= share; if (id !== r.driver) { p.rode += r.km; p.rodeN++; } });
    saved += Math.max(0, r.riders.filter(id => per[id]?.m.car).length - 1) * r.km;
  });
  const rows = Object.values(per).filter(p => p.droveN || p.rodeN).sort((a, b) => b.net - a.net);
  return { label, rides: rs, km, co2: Math.round(saved * 0.14), rows };
}
function reportHtml() {
  const d = reportData(rp.k), max = Math.max(1, ...d.rows.map(p => Math.abs(p.net)));
  const body = d.rides.length ? `
    <div class="rep-stats">
      <div><b>${d.rides.length}</b><small>${plural(d.rides.length, 'jízda', 'jízdy', 'jízd')}</small></div>
      <div><b>${Math.round(d.km).toLocaleString('cs-CZ')} km</b><small>ujeto spolu</small></div>
      <div><b>−${d.co2} kg</b><small>CO₂ ušetřeno</small></div>
    </div>
    <div class="list rep-list">${d.rows.map(p => `
      <div class="row">
        ${av(p.m)}
        <div class="main"><b>${esc(p.m.name)}${youTag(p.m.id)}</b>
          <small>${p.droveN ? `🚗 ${Math.round(p.drove)} km (${p.droveN}×)` : '🚗 neřídil(a)'} • 🎒 ${Math.round(p.rode)} km</small>
          <span class="rep-bar"><i class="${p.net >= 0 ? 'pos' : 'neg'}" style="width:${(Math.abs(p.net) / max * 100).toFixed(1)}%"></i></span></div>
        <div class="val"><b class="${p.net > 0.5 ? 'pos' : p.net < -0.5 ? 'neg' : ''}">${kmFmt(p.net)}</b><small>≈ ${kc(p.net)}</small></div>
      </div>`).join('')}</div>
    <p class="fine">Bilance za vybrané období (s bonusy za noc a nepití). Kč = ${num(rates().total, 2)} Kč/km, jen pro představu – vyrovnání řeší záložka Vyrovnání.</p>
    <button class="btn primary" data-act="report-csv" type="button">⬇️ Stáhnout tabulku (CSV)</button>
    <button class="btn outline block" style="margin-top:8px" data-act="report-share" type="button">📣 Poslat partě shrnutí</button>`
    : `<div class="empty" style="padding:28px 8px"><span class="big">🗓️</span><b>Za ${esc(d.label)} žádné jízdy</b>Zkus delší období.</div>`;
  return `${sheetHead('📊 Vyúčtování sezóny')}
    <p class="rep-period">${esc(settings().title)} • <b>${esc(d.label)}</b></p>
    <div class="seg" role="radiogroup" aria-label="Období">${REPORT_PERIODS.map(([k, l]) => `
      <button class="${rp.k === k ? 'on' : ''}" data-act="report-period" data-k="${k}" type="button" role="radio" aria-checked="${rp.k === k}">${l}</button>`).join('')}</div>
    ${body}`;
}
function openReport() {
  if (!isPlus()) return openPlusSheet();
  rp = { k: 'month' };
  openSheetShell(reportHtml(), 'report');
}
function reportCsv() {
  const d = reportData(rp.k), q = v => `"${String(v).replace(/"/g, '""')}"`, n1 = v => (Math.round(v * 10) / 10).toString().replace('.', ',');
  const lines = [[`Vyúčtování ${settings().title} – ${d.label}`], [], ['Člen', 'Odřízeno km', 'Jízd za volantem', 'Jako spolujezdec km', 'Bilance km', 'Bilance Kč']];
  d.rows.forEach(p => lines.push([p.m.name, n1(p.drove), p.droveN, n1(p.rode), n1(p.net), Math.round(p.net * rates().total)]));
  lines.push([], ['Datum', 'Řidič', 'Spolujezdci', 'Trasa', 'Km', 'Noc', 'Řidič nepil']);
  d.rides.forEach(r => lines.push([ymd(new Date(r.ts)), M(r.driver).name, r.riders.filter(id => id !== r.driver).map(id => M(id).name).join(', '), r.label || '', r.km, r.night ? 'ano' : '', r.sober ? 'ano' : '']));
  const csv = '﻿' + lines.map(l => l.map(q).join(';')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
  a.download = `whodrives-vyuctovani-${rp.k === 'month' ? ymd().slice(0, 7) : rp.k === 'year' ? ymd().slice(0, 4) : ymd()}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('⬇️ Tabulka se stahuje');
}
function reportShare() {
  const d = reportData(rp.k);
  const text = [`📊 Vyúčtování – ${settings().title} (${d.label})`, `🚗 ${d.rides.length} ${plural(d.rides.length, 'jízda', 'jízdy', 'jízd')} · ${Math.round(d.km)} km · CO₂ −${d.co2} kg`,
    ...d.rows.map(p => `${p.m.name}: odřídil(a) ${Math.round(p.drove)} km, bilance ${kmFmt(p.net)}`), '– WhoDrives'].join('\n');
  shareText({ title: 'Vyúčtování sezóny', text });
}
const reportCardHtml = () => PLUS_ON ? `
  <button class="row row-btn report-card" data-act="report" type="button">
    <span class="main"><b>📊 Vyúčtování sezóny ${isPlus() ? '' : plusChip('PLUS')}</b><small>Kdo kolik odřídil za měsíc, sezónu nebo rok • export do tabulky</small></span>${icons.chev}
  </button>` : '';

/* ---------- Ride sheet (new + edit) ---------- */
function openRideSheet(key) {
  const ms = members();
  if (key) {
    const doc = grp().docs[key]?.d;
    if (!doc) return;
    draft = { key, ...doc, riders: [...doc.riders], date: ymd(new Date(doc.ts)) };
  } else {
    const nd = nextDriver(), off = offToday();
    const driver = nd ? nd.id : ms.find(m => m.car).id;
    const p0 = presets()[0];
    draft = {
      key: null, driver,
      riders: ms.filter(m => !off.has(m.id) || m.id === driver).map(m => m.id),
      km: p0 ? p0.km : 20, label: p0 ? p0.label : '', night: false, sober: false, date: ymd()
    };
  }
  openSheetShell('', 'ride');
  renderRideSheet();
}

function ridePreview() {
  const d = draft, dm = M(d.driver);
  if (d.riders.length < 2) return { warn: true, html: 'Vyber aspoň jednoho spolujezdce – jízda samotného řidiče se do bilance nepočítá.' };
  if (!d.km || d.km < 1) return { warn: true, html: 'Zadej počet kilometrů.' };
  const v = value(d), share = v / d.riders.length;
  return { warn: false, html: `
    <b>${esc(dm.name)}</b> si připíše <b class="pos">${kmFmt(v - share)}</b>,
    ${d.riders.length - 1 === 1 ? 'spolujezdci' : `každému z ${d.riders.length - 1} spolujezdců`} se odečte <b>${kmFmt(share, false)}</b>.
    ${(d.night || d.sober) ? `<span class="note">Započteno ${Math.round(v)} km místo ${d.km} km díky bonusu.</span>` : `<span class="note">🤝 Žádné peníze na očích – kdo má auto, příště prostě odřídí.</span>`}` };
}
function updateRidePreview() {
  const p = ridePreview();
  const el = $('#sheetPreview');
  el.className = 'preview' + (p.warn ? ' warn' : '');
  el.innerHTML = p.html;
  $('#saveBtn').disabled = p.warn;
  document.querySelectorAll('.presets button').forEach(b => b.classList.toggle('on', b.dataset.l === draft.label && +b.dataset.k === draft.km));
  const known = presets().some(p => p.label === draft.label.trim() && p.km === draft.km);
  const sp = $('#savePreset');
  if (sp) sp.hidden = known || !draft.label.trim();
}

function renderRideSheet() {
  const d = draft;
  const sc = $('#sheet').scrollTop;
  const prs = presets();
  $('#sheet').innerHTML = `
  ${sheetHead(d.key ? 'Upravit jízdu' : 'Zapsat jízdu')}

  <div class="sec">Kam jste jeli?</div>
  ${prs.length ? `<div class="presets" role="group" aria-label="Oblíbené trasy">${prs.map(p => `
    <button class="${d.label === p.label && d.km === p.km ? 'on' : ''}" data-s="preset" data-l="${esc(p.label)}" data-k="${p.km}" type="button">
      ${esc(p.label)}<small>${p.km} km</small>
    </button>`).join('')}
  </div>` : ''}
  <div class="label-row">
    <input class="inp" id="labelIn" type="text" maxlength="40" placeholder="Název (např. Trénink hala)" value="${esc(d.label)}" aria-label="Název jízdy">
    <button class="btn soft sm" id="savePreset" data-s="save-preset" type="button" hidden>☆ Uložit trasu</button>
  </div>

  <div class="sec"><span>Kilometrů celkem</span><small>tam i zpět</small></div>
  <div class="km">
    <button data-s="km" data-d="-2" type="button" aria-label="O 2 km méně">−</button>
    <div class="field">
      <input id="kmIn" type="number" inputmode="numeric" min="1" max="5000" value="${d.km}" aria-label="Počet kilometrů">
      <span class="unit" aria-hidden="true">km</span>
    </div>
    <button data-s="km" data-d="2" type="button" aria-label="O 2 km více">+</button>
  </div>

  <label class="fld"><span>Datum</span><input class="inp" id="dateIn" type="date" max="${ymd()}" value="${d.date}"></label>

  <div class="sec">Kdo řídil?</div>
  <div class="chips" role="radiogroup" aria-label="Řidič">${members().filter(m => m.car || m.id === d.driver).map(m => `
    <button class="chip ${d.driver === m.id ? 'on' : 'off'}" data-s="driver" data-id="${m.id}" type="button" role="radio" aria-checked="${d.driver === m.id}">
      ${av(m)}<span class="nm">${esc(m.name)}</span>
    </button>`).join('')}
  </div>

  <div class="sec"><span>Kdo seděl v autě?</span><small>${d.riders.length} ${plural(d.riders.length, 'člověk', 'lidé', 'lidí')}</small></div>
  <div class="chips">${members().map(m => m.id === d.driver
    ? `<span class="chip locked">${av(m)}<span class="nm">${esc(m.name)}</span><span class="badge">řidič</span></span>`
    : `<button class="chip ${d.riders.includes(m.id) ? 'on' : 'off'}" data-s="rider" data-id="${m.id}" type="button" aria-pressed="${d.riders.includes(m.id)}">
        ${av(m)}<span class="nm">${esc(m.name)}</span>
      </button>`).join('')}
  </div>

  <div class="sec">Bonus pro řidiče</div>
  <div class="tog">
    <div id="lblNight"><b>🌙 Noční návrat / únava</b><small>Započítá se ×1,2 km</small></div>
    <button class="sw2" data-s="night" role="switch" aria-checked="${d.night}" aria-labelledby="lblNight" type="button"></button>
  </div>
  <div class="tog">
    <div id="lblSober"><b>🥤 Řidič na akci nepil</b><small>Vzdal se pití kvůli ostatním, ×1,5 km</small></div>
    <button class="sw2" data-s="sober" role="switch" aria-checked="${d.sober}" aria-labelledby="lblSober" type="button"></button>
  </div>

  <div class="preview" id="sheetPreview" aria-live="polite"></div>
  <button class="btn primary" id="saveBtn" data-s="save" type="button">✓ ${d.key ? 'Uložit změny' : 'Uložit jízdu'}</button>
  ${d.key ? `<button class="btn danger block" style="margin-top:8px" data-s="delete" type="button">Smazat jízdu</button>` : ''}`;
  $('#sheet').scrollTop = sc;
  updateRidePreview();
}

function saveRide() {
  const d = draft;
  if (d.riders.length < 2) return;
  const label = d.label.trim() || 'Jízda';
  const today = ymd();
  let t;
  if (d.key) {
    const old = grp().docs[d.key]?.d;
    t = old && ymd(new Date(old.ts)) === d.date ? old.ts : new Date(`${d.date}T12:00:00`).getTime();
  } else t = d.date === today ? Date.now() : new Date(`${d.date}T12:00:00`).getTime();
  const key = d.key || 'r:' + rid();
  const prev = d.key ? grp().docs[d.key]?.d : null;
  put(key, { driver: d.driver, riders: [...d.riders], km: d.km, label, night: d.night, sober: d.sober, ts: t });
  if (committed().has(d.driver)) put('c:' + d.driver, { on: false });
  closeSheet(); render();
  if (prev) return toast('✓ Jízda upravena.', { label: 'Vrátit', run: () => { put(key, prev); render(); } });
  // today's draw says nothing about next time (another day = another draw), so don't name anyone on a tie
  const p = pickDriver();
  const next = p.tied.length ? 'Příště je remíza – rozhodne kolo štěstí.' : `Příště řídí ${p.driver ? p.driver.name : 'někdo z dostupných'}.`;
  celebrate('km');
  toast(`✓ Uloženo ${d.km} km. ${next}`, { label: 'Vrátit', run: () => { del(key); render(); } });
}

/* ---------- Generic form sheets ---------- */
function openSettingsSheet(first = false) {
  const s = first ? { title: '', kind: KINDS[0], org: '' } : settings(), pf = first ? readProfile() : {};
  openSheetShell(`${sheetHead(first ? 'Nová skupina' : 'Upravit skupinu')}
    <label class="fld"><span>Název skupiny</span><input class="inp" id="fTitle" maxlength="60" placeholder="např. Florbal – čtvrtek" value="${esc(s.title)}" autofocus></label>
    ${orgPickHtml(s.org || '')}
    <label class="fld" id="fKindWrap"${s.org ? ' hidden' : ''}><span>Typ</span><select class="inp" id="fKind">${KINDS.map(k => `<option ${k === s.kind ? 'selected' : ''}>${esc(k)}</option>`).join('')}</select></label>
    ${first && !pf.name ? `
      <label class="fld"><span>Tvoje jméno</span><input class="inp" id="fMe" maxlength="30" autocomplete="given-name" placeholder="např. Adam" value=""></label>
      <div class="sw-row"><div id="lblMeCar"><b>🚗 Mám auto</b><small>Můžu vozit ostatní</small></div>
      <button class="sw2" id="fMeCar" data-s="toggle" role="switch" aria-checked="true" aria-labelledby="lblMeCar" type="button"></button></div>` : ''}
    ${first && pf.name ? `<p class="hint lead">Zakládáš jako <b>${esc(pf.name)}</b> ${pf.car !== false ? '· 🚗 s autem' : '· bez auta'}. Tvoje údaje se do skupiny doplní samy.</p>` : ''}
    ${first ? '<span class="hint">Ostatní přidáš v dalším kroku nebo je pozveš odkazem.</span>' : ''}
    <div class="sheet-acts">
      <button class="btn soft" data-act="close-modal" type="button">Zrušit</button>
      <button class="btn primary" data-act="${first ? 'create-group' : 'save-settings'}" type="button">${first ? 'Založit' : 'Uložit'}</button>
    </div>`, 'settings');
}

/** Name, phone, e-mail, address, car and account: the same fields for a member card and for your own details. */
function personFieldsHtml(v, { me, priv, maps }) {
  const ac = a => (me ? a : 'off');
  photoDraft = priv ? (v.photo || '') : undefined;
  return `
    ${priv ? `<div class="photo-fld" id="photoFld" data-color="${esc(v.color || PALETTE[0])}">
      <span id="photoPrev">${av({ name: v.name || '?', color: v.color || PALETTE[0], photo: v.photo }, 'xl')}</span>
      <div class="photo-txt"><b>Profilovka</b><small>${me ? 'Ať tě parta pozná na první pohled.' : 'Ať ho parta pozná na první pohled.'} Uvidí ji jen lidé ve skupině.</small>
        <div class="photo-acts"><label class="btn sm outline photo-pick">📷 ${v.photo ? 'Změnit' : 'Vybrat fotku'}<input type="file" id="fPhoto" accept="image/*"></label>
        <button class="link-btn muted" data-act="photo-clear" type="button" ${v.photo ? '' : 'hidden'}>Odebrat</button></div></div>
    </div>` : ''}
    <label class="fld"><span>${me ? 'Tvoje jméno' : 'Jméno'}</span><input class="inp" id="fName" maxlength="30" autocomplete="${ac('given-name')}" placeholder="např. Michal" value="${esc(v.name || '')}" ${v.name ? '' : 'autofocus'}></label>
    ${priv ? `<label class="fld"><span>Telefon</span>
      <input class="inp" id="fPhone" type="tel" inputmode="tel" autocomplete="${ac('tel')}" maxlength="20" placeholder="777 123 456" value="${esc(phoneLocal(v.phone))}">
      <span class="hint" id="phoneHint">${me ? 'Na tohle číslo ti řidič jedním klepnutím pošle, kdy tě nabere.' : 'Na tohle číslo mu pošleš časy jízdy jedním klepnutím.'}</span>
    </label>
    <label class="fld"><span>E-mail</span>
      <input class="inp" id="fEmail" type="email" inputmode="email" autocomplete="${ac('email')}" maxlength="80" placeholder="jmeno@email.cz" value="${esc(v.email || '')}">
    </label>` : ''}
    ${maps ? placeFieldHtml('member', v.place, {
      label: me ? 'Adresa – kde tě nabírají' : 'Kde nastupuje',
      hint: me ? 'Stačí roh ulice nebo zastávka. Podle ní appka naplánuje trasu.' : 'Stačí roh ulice nebo zastávka, kde ho můžou nabrat. Adresu vidí jen lidé ve skupině a je šifrovaná.',
      gps: true
    }) : ''}
    <div class="sw-row"><div id="lblCar"><b>🚗 ${me ? 'Mám auto' : 'Má auto'}</b><small>${me ? 'Můžu vozit ostatní' : 'Může být řidič a vyrovnává řízením'}</small></div>
    <button class="sw2" id="fCar" data-s="toggle" role="switch" aria-checked="${v.car}" aria-labelledby="lblCar" type="button"></button></div>
    <label class="fld"><span>Míst v autě (i s řidičem)</span>
      <select class="inp" id="fSeats">${[2, 3, 4, 5, 6, 7, 8, 9].map(k => `<option value="${k}" ${k === v.seats ? 'selected' : ''}>${k}${k === 5 ? ' – běžné auto' : k >= 7 ? ' – velké auto' : ''}</option>`).join('')}</select>
      <span class="hint">Podle toho appka pozná, kdy je potřeba druhé auto.</span>
    </label>
    <label class="fld"><span>${me ? 'Bankovní účet na vyrovnání (nepovinné)' : 'Číslo účtu pro QR platby'}</span>
      <input class="inp" id="fIban" inputmode="text" autocomplete="off" spellcheck="false" maxlength="42" placeholder="123456789/0800 nebo CZ…" value="${esc(ibanToLocal(v.iban))}">
      <span class="hint" id="ibanHint">${me ? 'Sem ti pošlou peníze ti, kdo s tebou jezdí a nemají auto.' : 'Na tenhle účet pošlou peníze ti, kdo nemají auto. Uvidí ho jen lidé ve skupině.'}</span>
    </label>`;
}

/**
 * Reads and checks the person fields. Your own details need name, phone, e-mail and address (the account is optional);
 * someone else's card only the name. Returns null after marking what is missing or wrong.
 */
async function readPersonForm(btn, { me, priv, maps, others = [] }) {
  const fail = (fid, msg, hint) => {
    const h = hint && document.getElementById(hint);
    if (h) { h.dataset.orig ??= h.textContent; h.className = 'hint err'; h.textContent = msg; }
    fieldError(fid, msg);
    return null;
  };
  document.querySelectorAll('#sheet .hint.err[data-orig]').forEach(h => { h.className = 'hint'; h.textContent = h.dataset.orig; }); // a fixed field drops its old error
  const lc = x => x.toLocaleLowerCase('cs');
  const name = val('fName').trim();
  if (!name) return fail('fName', me ? 'Zadej svoje jméno.' : 'Zadej jméno.');
  const ph = priv ? parsePhone(val('fPhone')) : { phone: '' };
  if (ph.error) return fail('fPhone', ph.error, 'phoneHint');
  if (me && priv && !ph.phone) return fail('fPhone', 'Zadej telefon – pošlou ti na něj, kdy tě naberou.', 'phoneHint');
  const email = priv ? val('fEmail').trim() : '';
  if (email && !EMAIL_RE.test(email)) return fail('fEmail', 'E-mail nevypadá správně.');
  if (me && priv && !email) return fail('fEmail', 'Zadej e-mail.');
  const acc = parseAccount(val('fIban'));
  if (acc.error) return fail('fIban', acc.error, 'ibanHint');
  if (others.some(n => lc(n) === lc(name))) return fail('fName', 'Takové jméno už ve skupině je – přidej třeba iniciálu.');
  let place = null, placeLater = false;
  if (maps) {
    const found = await withBusy(btn, () => resolvePlace('member'));
    if (!found && !(me && placeDown)) { toast('Adresu se nepodařilo najít – oprav ji, nebo vyber ze seznamu.'); return null; }
    place = placeState.member || null;
    if (me && !place) {
      if (!placeDown) { // nothing typed
        const el = document.querySelector('[data-place="member"]'), box = document.getElementById('sg-member');
        if (box) box.innerHTML = '<span class="hint err">Zadej adresu – stačí roh ulice nebo zastávka.</span>';
        if (el) { el.classList.add('bad'); el.focus(); }
        return null;
      }
      placeLater = true; // Mapy.com doesn't answer right now: don't lock anyone out, ask again next time
    }
  }
  return { name, phone: ph.phone, email, iban: acc.iban || '', car: checked('fCar'), seats: +val('fSeats') || 5, place, placeLater, photo: photoDraft };
}

/**
 * Member details. With `me`, it is the person's own profile: prefilled from what this phone remembers,
 * browser autofill allowed, and saving also remembers it here for the next group.
 * With `gate`, it is part of saying who you are and can't be closed.
 */
function openMemberSheet(id, { me = false, gate = false } = {}) {
  const m = id ? members().find(x => x.id === id) : null;
  if (id && !m) return;
  const pf = me ? readProfile() : {};
  const has = x => x != null && x !== '';
  const v = k => (has(m?.[k]) ? m[k] : pf[k]); // own data: what the group already has, else what this phone remembers
  const priv = addrAllowed();
  const title = me ? (m ? 'Tvoje údaje' : 'Přidej se do party') : (m ? 'Upravit člena' : 'Nový člen');
  openSheetShell(`${sheetHead(title, !gate)}
    ${me ? `<p class="hint lead">Vyplň jednou – tenhle telefon si údaje zapamatuje a v dalších skupinách je doplní sám. Uvidí je jen lidé ve skupině${priv ? ' a jsou šifrované' : ''}.</p>` : ''}
    ${personFieldsHtml({ name: m?.name || pf.name || '', phone: v('phone'), email: v('email'), place: v('place'), iban: v('iban'), photo: v('photo'),
      color: m?.color, car: m ? m.car : pf.car !== false, seats: m?.seats || pf.seats || 5 }, { me, priv, maps: mapsReady() })}
    <div class="sheet-acts">
      ${me ? (gate ? '' : '<button class="btn soft" data-act="close-modal" type="button">Zavřít</button>')
        : m ? `<button class="btn danger" data-act="delete-member" data-id="${m.id}" type="button">Odebrat</button>` : `<button class="btn soft" data-act="close-modal" type="button">Zrušit</button>`}
      <button class="btn primary" data-act="save-member" data-id="${m ? m.id : ''}" ${me ? 'data-me="1"' : ''} type="button">${me && !m ? 'Přidat se' : 'Uložit'}</button>
    </div>
    ${me && m ? `<button class="link-btn center" data-act="me-change" type="button">Nejsem ${esc(m.name)} – vybrat jinak</button>` : ''}
    ${me && !m && gate ? '<button class="link-btn center" data-act="me-change" type="button">← Zpět na seznam party</button>' : ''}
    ${me && !gate && Object.keys(pf).length ? `<button class="link-btn center muted" data-act="profile-forget" type="button">Zapomenout moje údaje v tomhle telefonu</button>` : ''}`, me ? 'me' : 'member');
  lockSheet(gate);
}

/* ---------- Profile photo: cropped to a square and shrunk on the phone, never uploaded anywhere else ---------- */
let photoDraft; // undefined = no photo field shown, '' = none, data URL = the picture
function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('img')); };
    img.src = url;
  });
}
async function shrinkPhoto(file) {
  const img = await loadImage(file);
  const w = img.naturalWidth, h = img.naturalHeight, s = Math.min(w, h);
  if (!s) throw new Error('img');
  const sx = (w - s) / 2, sy = (h - s) * 0.3; // portraits: faces sit in the upper part
  const c = document.createElement('canvas'), ctx = c.getContext('2d');
  for (const size of [88, 72, 64, 56, 48]) {
    c.width = c.height = size;
    ctx.imageSmoothingQuality = 'high';
    ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, size, size); // transparent PNGs get a white background in JPEG
    ctx.drawImage(img, sx, sy, s, s, 0, 0, size, size);
    for (const q of [0.72, 0.55, 0.4]) {
      let url = c.toDataURL('image/webp', q);
      if (!url.startsWith('data:image/webp')) url = c.toDataURL('image/jpeg', q); // Safari can't write WebP
      if (url.length <= PHOTO_MAX && PHOTO_RE.test(url)) return url;
    }
  }
  throw new Error('big');
}
function refreshPhotoPrev() {
  const box = document.getElementById('photoFld'), prev = document.getElementById('photoPrev');
  if (!box || !prev) return;
  prev.innerHTML = av({ name: val('fName').trim() || '?', color: box.dataset.color, photo: photoDraft }, 'xl');
  box.querySelector('.photo-pick').firstChild.textContent = photoDraft ? '📷 Změnit' : '📷 Vybrat fotku';
  box.querySelector('[data-act="photo-clear"]').hidden = !photoDraft;
}
async function photoPicked(input) {
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  if (!/^image\//.test(file.type || 'image/')) return toast('Tohle není obrázek.');
  try { photoDraft = await shrinkPhoto(file); refreshPhotoPrev(); }
  catch (e) { toast('Tenhle obrázek se nepodařilo načíst – zkus jinou fotku.'); }
}

/** Your own details without any group yet (first open of the app): kept on this phone, copied into each group you join. */
function openProfileSheet({ gate = false } = {}) {
  const pf = readProfile();
  openSheetShell(`${sheetHead(gate ? 'Kdo jsi? 👋' : 'Moje údaje', !gate)}
    <p class="hint lead">${gate ? 'Než začneš, představ se. ' : ''}Tenhle telefon si údaje zapamatuje a do každé party, kam se přidáš, je doplní sám. Uvidí je jen lidé ve skupině a jsou šifrované.</p>
    ${personFieldsHtml({ ...pf, car: pf.car !== false, seats: pf.seats || 5 }, { me: true, priv: true, maps: MAPY_ON })}
    <div class="sheet-acts">
      ${gate ? '' : '<button class="btn soft" data-act="close-modal" type="button">Zavřít</button>'}
      <button class="btn primary" data-act="save-profile" type="button">${gate ? 'Pokračovat' : 'Uložit'}</button>
    </div>`, 'me');
  lockSheet(gate);
}

/** Who are you in this group? Big buttons, no hunting around the app. With `gate`, there is no way around it. */
function openWelcome({ change = false, gate = false } = {}) {
  const ms = members(), pf = readProfile(), me = meId();
  const lc = s => String(s || '').toLocaleLowerCase('cs');
  const guess = !change && pf.name && ms.find(m => lc(m.name) === lc(pf.name));
  openSheetShell(`${sheetHead(change ? 'Kdo jsi?' : 'Vítej v partě 👋', !gate)}
    ${change ? '' : `<p class="welcome-sub"><b>${esc(settings().title)}</b> • ${ms.length} ${plural(ms.length, 'člen', 'členové', 'členů')}</p>`}
    ${guess ? `<button class="btn primary" style="margin-top:14px" data-act="set-me" data-id="${guess.id}" type="button">Jsem ${esc(guess.name)} – pokračovat</button>` : ''}
    <div class="sec">${guess ? 'Nebo vyber jiné jméno' : 'Kdo z nich jsi?'}</div>
    <div class="who-grid">${ms.map(m => `<button class="who-opt${m.id === me ? ' on' : ''}" data-act="set-me" data-id="${m.id}" type="button">${av(m)}<span>${esc(m.name)}</span></button>`).join('')}
      <button class="who-opt new" data-act="me-new" type="button">＋ Nejsem v seznamu – přidat se</button>
    </div>
    <span class="hint">${profileOk(pf) ? 'Tvoje údaje se doplní z tohohle telefonu, jen je potvrdíš.' : 'Pak vyplníš telefon, e-mail a adresu.'} Kdo jsi, si pamatuje jen tenhle telefon.</span>
    ${gate ? '' : '<div class="sheet-acts"><button class="btn soft" data-act="close-modal" type="button">Zavřít</button></div>'}`, 'welcome');
  lockSheet(gate);
}

function openPresetSheet(id) {
  const p = id ? presets().find(x => x.id === id) : null;
  openSheetShell(`${sheetHead(p ? 'Upravit trasu' : 'Nová trasa')}
    <label class="fld"><span>Název</span><input class="inp" id="fLabel" maxlength="40" placeholder="např. Trénink hala" value="${esc(p?.label || '')}" ${p ? '' : 'autofocus'}></label>
    <label class="fld"><span>Kilometrů tam i zpět</span><input class="inp" id="fKm" type="number" inputmode="numeric" min="1" max="5000" value="${p ? p.km : ''}"></label>
    ${mapsReady() ? placeFieldHtml('preset', p?.place, { label: 'Adresa cíle', hint: 'Podle ní appka naplánuje cestu přes všechny, koho vezeš.' }) : ''}
    ${p?.route ? routeEditHtml(p) : ''}
    <div class="sheet-acts">
      ${p ? `<button class="btn danger" data-act="delete-preset" data-id="${p.id}" type="button">Smazat</button>` : `<button class="btn soft" data-act="close-modal" type="button">Zrušit</button>`}
      <button class="btn primary" data-act="save-preset" data-id="${p ? p.id : ''}" type="button">Uložit</button>
    </div>`, 'preset');
}

function openRatesSheet() {
  const r = rates();
  openSheetShell(`${sheetHead('Sazba za kilometr')}
    <p class="hint" style="margin-top:4px">Kolik zaplatí člen bez auta za 1 km. Typicky spotřeba × cena paliva / 100 a k tomu něco na opotřebení auta.</p>
    <div class="two">
      <label class="fld"><span>Palivo Kč/km</span><input class="inp" id="fFuel" type="number" inputmode="decimal" step="0.1" min="0" max="50" value="${r.fuel}"></label>
      <label class="fld"><span>Amortizace Kč/km</span><input class="inp" id="fAmort" type="number" inputmode="decimal" step="0.1" min="0" max="50" value="${r.amort}"></label>
    </div>
    <span class="hint">Příklad: 6,5 l/100 km × 40 Kč = 2,60 Kč/km paliva.</span>
    <div class="sheet-acts">
      <button class="btn soft" data-act="close-modal" type="button">Zrušit</button>
      <button class="btn primary" data-act="save-rates" type="button">Uložit</button>
    </div>`, 'rates');
}

function openPaySheet(key) {
  const p = grp().docs[key]?.d;
  if (!p) return;
  const f = M(p.from), to = M(p.to);
  openSheetShell(`${sheetHead('Platba')}
    <div class="qr-details">
      <div><span>Kdo platil</span><b>${esc(f.name)}</b></div>
      <div><span>Komu</span><b>${esc(to.name)}</b></div>
      <div><span>Kdy</span><span>${esc(dateLabel(p.ts))}</span></div>
      <div class="total"><span>Částka</span><span class="pos">${kcFmt(p.kc)} (${kmFmt(p.km, false)})</span></div>
    </div>
    <span class="hint">Platbu smaž, jen pokud peníze ve skutečnosti neodešly. Dluh se pak znovu objeví ve Vyrovnání.</span>
    <div class="sheet-acts">
      <button class="btn danger" data-act="delete-pay" data-k="${esc(key)}" type="button">Smazat platbu</button>
      <button class="btn soft" data-act="close-modal" type="button">Zavřít</button>
    </div>`, 'pay');
}

function openShareSheet(title, text) {
  openSheetShell(`${sheetHead(title)}
    <div class="share-grid">
      <a class="btn primary" style="text-align:center;text-decoration:none" href="https://wa.me/?text=${encodeURIComponent(text)}" target="_blank" rel="noopener noreferrer">Poslat přes WhatsApp</a>
      <button class="btn soft" data-act="copy" data-text="${esc(text)}" type="button">📋 Zkopírovat text</button>
    </div>
    <textarea class="inp" style="margin-top:12px;min-height:90px;font-size:.85rem" readonly>${esc(text)}</textarea>`, 'share');
}

/* ---------- QR ---------- */
function spaydMsg(s) {
  // SPAYD: '*' is the field separator; keep it ASCII-safe and short
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^\x20-\x7E]/g, '').replace(/[*]/g, '').slice(0, 60);
}

function openQr(s) {
  const f = M(s.from), to = M(s.to), r = rates();
  const total = kcVal(s.v);
  const fuel = Math.round(s.v * r.fuel);
  const amort = total - fuel;
  qrCtx = { ...s, kc: total };
  if (!to.iban) {
    return openSheetShell(`${sheetHead(`QR platba ${total.toLocaleString('cs-CZ')} Kč`)}
      <div class="preview warn">${esc(to.name)} nemá vyplněné číslo účtu, takže QR kód nejde vytvořit.</div>
      <div class="sheet-acts">
        <button class="btn soft" data-act="confirm-qr" type="button">Zaplaceno jinak</button>
        <button class="btn primary" data-act="edit-member" data-id="${to.id}" type="button">Doplnit účet</button>
      </div>`, 'qr');
  }
  const spd = `SPD*1.0*ACC:${to.iban}*AM:${total}.00*CC:CZK*MSG:${spaydMsg(`WhoDrives ${Math.round(s.v)} km ${f.name}`)}`;
  let qr;
  try { qr = QR.svg(spd); qrCtx.svg = qr; } catch (e) { qr = '<p>QR kód se nepodařilo vytvořit.</p>'; }
  openSheetShell(`
    <div class="qr-box">
      ${sheetHead(`QR platba ${total.toLocaleString('cs-CZ')} Kč`)}
      <small class="qr-sub">${esc(f.name)} → ${esc(to.name)} za ${kmFmt(s.v, false)}</small>
      <div class="qr-frame">${qr}</div>
      <div class="qr-hint">Naskenuj v bankovní aplikaci (QR Platba)</div>
      <div class="qr-details">
        <div><span>Příjemce</span><b>${esc(to.name)}</b></div>
        <div><span>Účet</span><span>${esc(ibanToLocal(to.iban))}</span></div>
        <div><span>⛽ Palivo (${kmFmt(s.v, false)} × ${num(r.fuel, 2)} Kč)</span><span>${fuel} Kč</span></div>
        <div><span>🔧 Amortizace (pneu, brzdy, servis)</span><span>${amort} Kč</span></div>
        <div class="total"><span>Celkem</span><span class="pos">${total.toLocaleString('cs-CZ')} Kč</span></div>
      </div>
      <div class="qr-acts">
        <button class="btn soft" style="flex:1" data-act="share-qr" type="button">${icons.share.replace('<svg', '<svg width="15" height="15" style="vertical-align:-2px"')} Poslat</button>
        <button class="btn primary" style="flex:2" data-act="confirm-qr" type="button">✓ Zaplaceno</button>
      </div>
    </div>`, 'qr');
}

/* =====================================================================
   Toast
   ===================================================================== */
let toastAction = null;
function toast(text, action) {
  const e = $('#toast');
  $('#toastText').textContent = text;
  const b = $('#toastAct');
  toastAction = action ? action.run : null;
  b.hidden = !action;
  if (action) b.textContent = action.label;
  e.classList.add('show');
  clearTimeout(e._t);
  e._t = setTimeout(() => { e.classList.remove('show'); toastAction = null; }, action ? 6000 : 3200);
}

/* =====================================================================
   Events
   ===================================================================== */
function setGroupPicker(show) {
  $('#grpPicker').classList.toggle('show', show);
  $('#grpBtn').setAttribute('aria-expanded', show);
}
function setTheme(dark) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  try { localStorage.setItem('whodrives-plus.theme', dark ? 'dark' : 'light'); } catch (e) {}
  renderHeader();
}
function goTab(t) {
  if (t === tab) { $('#view').scrollTo({ top: 0, behavior: 'smooth' }); return; }
  tab = t;
  render({ animate: true });
  $('#view').scrollTop = 0;
}
function switchGroup(id) {
  if (!store.groups[id]) return;
  store.current = id; tab = 'home'; persist();
  render({ animate: true });
  scheduleSync(50);
  wheelOnOpen();
}
const val = id => document.getElementById(id)?.value ?? '';
const checked = id => document.getElementById(id)?.getAttribute('aria-checked') === 'true';
async function withBusy(btn, fn) {
  btn.disabled = true;
  try { return await fn(); } finally { btn.disabled = false; }
}
function fieldError(id, msg) {
  const el = document.getElementById(id);
  el.classList.add('bad'); el.focus();
  toast(msg);
}

const actions = {
  'close-modal': closeSheet,
  'switch-grp': t => { setGroupPicker(false); if (t.dataset.key !== store.current) switchGroup(t.dataset.key); },
  'new-group': () => { setGroupPicker(false); openSettingsSheet(true); },
  'demo': () => { createDemo(); tab = 'home'; render({ animate: true }); toast('Ukázková data – klidně cokoli zkoušej.'); },
  'create-group': () => {
    const pf = readProfile(), asked = !!document.getElementById('fMe'); // the name is asked only when this phone doesn't know it
    const title = val('fTitle').trim(), me = (asked ? val('fMe') : pf.name || '').trim();
    if (!title) return fieldError('fTitle', 'Zadej název skupiny.');
    if (!me) return fieldError('fMe', 'Zadej svoje jméno.');
    const myCar = asked ? checked('fMeCar') : pf.car !== false;
    const org = orgPicked();
    createGroup({ title, kind: org ? ORG[org].kind : val('fKind'), org, myName: me, myCar, profile: pf });
    saveProfile({ ...pf, name: me, car: myCar });
    closeSheet(); tab = 'group'; render({ animate: true });
    toast('✓ Skupina založena. Teď přidej ostatní.');
  },
  'edit-settings': () => openSettingsSheet(),
  'save-settings': () => {
    const title = val('fTitle').trim();
    if (!title) return fieldError('fTitle', 'Zadej název skupiny.');
    const org = orgPicked();
    put('settings', { ...settings(), title, kind: org ? ORG[org].kind : val('fKind'), org });
    closeSheet(); render(); toast('✓ Uloženo');
  },
  'add-member': () => openMemberSheet(null),
  'edit-member': t => openMemberSheet(t.dataset.id),
  'save-member': async t => {
    const id = t.dataset.id, me = !!t.dataset.me;
    const priv = addrAllowed(), maps = mapsReady(), ms = members();
    const f = await readPersonForm(t, { me, priv, maps, others: ms.filter(m => m.id !== id).map(m => m.name) });
    if (!f) return;
    const old = id ? ms.find(m => m.id === id) : null;
    const used = new Set(ms.map(m => m.color));
    const color = old?.color || PALETTE.find(c => !used.has(c)) || PALETTE[ms.length % PALETTE.length];
    const place = maps ? f.place : old?.place || null; // keep the stored address when the field wasn't shown
    const newId = id || rid();
    const doc = { name: f.name, car: f.car, iban: f.iban, color, order: old ? old.order : Date.now(), place, seats: f.seats, adm: old?.adm };
    if (priv) { if (f.phone) doc.phone = f.phone; if (f.email) doc.email = f.email; if (f.photo) doc.photo = f.photo; }
    else if (old?.photo) doc.photo = old.photo;
    put('m:' + newId, doc);
    if (priv && f.photo && !grp().docs['m:' + newId]?.d?.photo) toast('Fotka se do karty nevešla – zkus jinou.');
    const wasQr = qrCtx;
    if (me) {
      setMe(newId);
      // remember on this phone for the next group; keep what this group doesn't hold (e.g. address in an unencrypted group)
      const pf = readProfile();
      saveProfile({ ...pf, name: f.name, car: f.car, seats: f.seats, iban: f.iban, ...(priv ? { phone: f.phone, email: f.email, photo: f.photo || '' } : {}), ...(maps && !f.placeLater ? { place: f.place } : {}) });
    }
    sheetLock = false; closeSheet(); render();
    toast(me ? `👋 Ahoj, ${f.name}! ${f.placeLater ? 'Adresu teď Mapy.com neověří – doplníš ji příště.' : 'Údaje jsou uložené.'}` : old ? '✓ Uloženo' : `✓ ${f.name} je ve skupině.`);
    if (wasQr && old) { const p = plan().find(s => s.from === wasQr.from && s.to === wasQr.to); if (p) openQr(p); }
  },
  // your own details with no group around (first open): only this phone keeps them, groups get a copy when you join
  'save-profile': async t => {
    const f = await readPersonForm(t, { me: true, priv: true, maps: MAPY_ON });
    if (!f) return;
    const pf = readProfile();
    saveProfile({ ...pf, name: f.name, phone: f.phone, email: f.email, car: f.car, seats: f.seats, iban: f.iban, photo: f.photo || '', ...(f.placeLater ? {} : { place: f.place }) });
    sheetLock = false; closeSheet(); render();
    toast(`👋 Ahoj, ${f.name}! ${f.placeLater ? 'Adresu teď Mapy.com neověří – doplníš ji příště.' : 'Údaje jsou uložené.'}`);
  },
  'delete-member': t => {
    const id = t.dataset.id;
    const used = rides().some(r => r.driver === id || r.riders.includes(id)) || payments().some(p => p.from === id || p.to === id);
    if (used) return toast('Tenhle člen je v historii jízd, takže ho nejde odebrat – bilance by přestala sedět.');
    const m = members().find(x => x.id === id);
    if (!confirm(`Odebrat ${m.name} ze skupiny?`)) return;
    const prev = grp().docs['m:' + id].d;
    del('m:' + id); closeSheet(); render();
    toast(`${m.name} odebrán ze skupiny.`, { label: 'Vrátit', run: () => { put('m:' + id, prev); render(); } });
  },
  'add-preset': () => openPresetSheet(null),
  'edit-preset': t => openPresetSheet(t.dataset.id),
  'save-preset': async t => {
    const label = val('fLabel').trim(), km = Math.round(+val('fKm'));
    if (!label) return fieldError('fLabel', 'Zadej název trasy.');
    if (!(km >= 1 && km <= 5000)) return fieldError('fKm', 'Zadej kilometry (1–5000).');
    if (mapsReady() && !(await withBusy(t, () => resolvePlace('preset')))) return toast('Adresu cíle se nepodařilo najít – oprav ji, nebo ji smaž.');
    const old = t.dataset.id ? presets().find(p => p.id === t.dataset.id) : null;
    const route = old?.route ? { ...old.route, ...routeWhenForm() } : undefined;
    put('pr:' + (t.dataset.id || rid()), { label, km, order: old ? old.order : Date.now(), place: placeValue('preset', old?.place), route });
    closeSheet(); render(); toast('✓ Trasa uložena');
  },
  'delete-preset': t => { del('pr:' + t.dataset.id); closeSheet(); render(); toast('Trasa smazána.'); },
  'edit-rates': openRatesSheet,
  'save-rates': () => {
    const fuel = +String(val('fFuel')).replace(',', '.'), amort = +String(val('fAmort')).replace(',', '.');
    if (!(fuel >= 0 && fuel <= 50)) return fieldError('fFuel', 'Zadej číslo 0–50.');
    if (!(amort >= 0 && amort <= 50)) return fieldError('fAmort', 'Zadej číslo 0–50.');
    put('settings', { ...settings(), rates: { fuel, amort } });
    closeSheet(); render(); toast('✓ Sazba uložena');
  },
  'leave': () => {
    const g = grp(), title = settings().title;
    const msg = g.secret && !g.demo ? `Odebrat „${title}“ z tohohle telefonu? Ostatním skupina zůstane.` : `Smazat „${title}“? Data jsou jen v tomhle prohlížeči a smažou se natrvalo.`;
    if (!confirm(msg)) return;
    leaveGroup(g.id); tab = 'home'; render({ animate: true });
    toast(g.demo ? 'Ukázka smazána.' : 'Skupina odebrána z telefonu.');
  },
  'invite': () => {
    const g = grp();
    shareText({ title: 'Pozvánka do WhoDrives', text: `Přidej se do skupiny „${settings().title}“ ve WhoDrives – hlídá, kdo kdy řídí 🚗`, url: inviteUrl(g) });
  },
  'copy': t => copy(t.dataset.text),
  'nudge': t => {
    const m = M(t.dataset.id), p = pickDriver();
    const how = p.tied.length && p.driver?.id === m.id
      ? `Remíza v km (${joinNames(p.tied.map(x => x.name))}), rozhodlo kolo štěstí 🎡`
      : 'Férově podle ujetých km';
    shareText({ title: 'Kdo dnes řídí', text: `🚗 Dnes řídí ${m.name} (${settings().title}). ${how} – WhoDrives.` });
  },
  'wheel': () => { const p = pickDriver(); if (p.tied.length) openWheel(p); },
  'plus-open': () => openPlusSheet(),
  'plus-plan': t => {
    plusPick = t.dataset.plan;
    $('#sheet').innerHTML = plusSheetHtml();
    document.querySelector(`#sheet [data-plan="${plusPick}"]`)?.focus({ preventScroll: true });
  },
  'plus-buy': t => withBusy(t, async () => {
    const g = grp();
    try {
      const keys = await groupKeys(g);
      const manage = readMap(MANAGE_KEY)[g.id] || newSecret();
      const { url } = await billing('billing-checkout', { token: keys.auth, interval: plusPick, return_url: returnUrl(), manage });
      const mm = readMap(MANAGE_KEY); mm[g.id] = manage; writeMap(MANAGE_KEY, mm);
      location.href = url;
    } catch (e) { plusError(e); }
  }),
  'plus-manage': t => withBusy(t, async () => {
    const g = grp();
    try {
      const keys = await groupKeys(g);
      const { url } = await billing('billing-portal', { token: keys.auth, manage: readMap(MANAGE_KEY)[g.id], return_url: returnUrl() });
      location.href = url;
    } catch (e) { plusError(e); }
  }),
  'report': () => openReport(),
  'report-period': t => { rp.k = t.dataset.k; $('#sheet').innerHTML = reportHtml(); document.querySelector(`#sheet [data-k="${rp.k}"]`)?.focus({ preventScroll: true }); },
  'report-csv': () => reportCsv(),
  'report-share': () => reportShare(),
  'wheel-skip': () => wheelReveal(),
  'wheel-close': () => closeWheel(),
  'wheel-nudge': t => { closeWheel(); actions.nudge(t); },
  'log': () => openRideSheet(null),
  'edit-ride': t => openRideSheet(t.dataset.k),
  'edit-pay': t => openPaySheet(t.dataset.k),
  'delete-pay': t => {
    const key = t.dataset.k, prev = grp().docs[key]?.d;
    if (!prev || !confirm('Smazat tuhle platbu?')) return;
    del(key); closeSheet(); render();
    toast('Platba smazána.', { label: 'Vrátit', run: () => { put(key, prev); render(); } });
  },
  'cant': t => toggleAvail(t.dataset.id, true),
  'avail': t => toggleAvail(t.dataset.id, false),
  'drive': t => {
    const s = plan()[+t.dataset.i];
    if (!s) return;
    if (offToday().has(s.from)) put(`off:${ymd()}:${s.from}`, { on: false });
    put('c:' + s.from, { on: true });
    render();
    toast(`🚗 Domluveno – ${M(s.from).name} odřídí příští jízdy (${kmFmt(s.v, false)}).`);
  },
  'qr': t => { const s = plan()[+t.dataset.i]; if (s) openQr(s); },
  'share-qr': async () => {
    if (!qrCtx?.svg) return;
    const f = M(qrCtx.from), to = M(qrCtx.to);
    try {
      const blob = await qrPng(qrCtx.svg, [`${qrCtx.kc.toLocaleString('cs-CZ')} Kč → ${to.name}`, `${f.name} • ${kmFmt(qrCtx.v, false)} • WhoDrives`]);
      const file = new File([blob], `qr-platba-${qrCtx.kc}kc.png`, { type: 'image/png' });
      if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file], title: 'QR platba' }); return; }
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = file.name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      toast('QR kód uložen jako obrázek.');
    } catch (e) { if (e.name !== 'AbortError') toast('QR se nepodařilo poslat.'); }
  },
  'confirm-qr': () => {
    if (!qrCtx) return;
    const s = qrCtx, key = 'p:' + rid();
    put(key, { from: s.from, to: s.to, km: s.v, kc: s.kc, ts: Date.now() });
    if (committed().has(s.from)) put('c:' + s.from, { on: false });
    closeSheet(); render();
    toast(`✓ ${M(s.from).name} má vyrovnáno (${kcFmt(s.kc)}).`, { label: 'Vrátit', run: () => { del(key); render(); } });
  },
  // picked yourself → straight to your details (prefilled from this phone); identity is kept even if you skip them
  'set-me': t => { const gate = sheetLock; setMe(t.dataset.id); render(); openMemberSheet(t.dataset.id, { me: true, gate }); },
  'photo-clear': () => { photoDraft = ''; refreshPhotoPrev(); },
  'me-skip': () => { const m = readMap(ME_SKIP); m[grp().id] = 1; writeMap(ME_SKIP, m); closeSheet(); render(); },
  'me-new': () => openMemberSheet(null, { me: true, gate: sheetLock }),
  'me-change': () => openWelcome({ change: true, gate: sheetLock }),
  'profile-edit': () => openProfileSheet(),
  'pick-me': () => (meId() ? openMemberSheet(meId(), { me: true }) : openWelcome({ change: true })),
  'profile-forget': () => {
    if (!confirm('Zapomenout tvoje údaje v tomhle telefonu? Ve skupinách zůstanou, jen se už nebudou předvyplňovat.')) return;
    saveProfile({}); try { localStorage.removeItem(PROFILE_KEY); } catch (e) {}
    closeSheet(); toast('Údaje v tomhle telefonu jsou zapomenuté.');
  },
  'convert-enc': () => {
    const old = grp(), oldMe = meId();
    if (!confirm('Vytvořit šifrovanou kopii skupiny s novým odkazem? Starý odkaz pak už nebude dostávat novinky – pošli partě ten nový.')) return;
    const g = newGroup();
    for (const [k, v] of Object.entries(old.docs)) if (!v.del && v.d) g.docs[k] = { d: v.d, dirty: true };
    store.current = g.id;
    delete store.groups[old.id];
    if (oldMe) setMe(oldMe, g);
    persist(); scheduleSync(50); render();
    toast('🔒 Hotovo – skupina je šifrovaná. Pošli partě nový odkaz.');
  },
  ...mapActions,
  ...funActions,
  ...teamActions
};

function toggleAvail(id, fromHero) {
  const key = `off:${ymd()}:${id}`;
  const isOff = offToday().has(id);
  put(key, { on: !isOff });
  render();
  if (fromHero) {
    const p = pickDriver();
    const msg = p.tied.length && !wheelSeen(p) ? 'Teď je remíza v km – rozhodne kolo štěstí 🎡'
      : p.driver ? `Dobře, dnes to bere ${p.driver.name}.` : 'Nikdo další s autem dnes nemůže.';
    toast(msg, { label: 'Zpět', run: () => { put(key, { on: false }); render(); } });
  }
}

document.addEventListener('click', e => {
  const t = e.target.closest('button');
  if (!e.target.closest('#top')) setGroupPicker(false);
  if (!t || t.disabled) return;

  if (t.id === 'toastAct') { const fn = toastAction; $('#toast').classList.remove('show'); toastAction = null; fn && fn(); return; }
  if (t.id === 'themeBtn') return setTheme(document.documentElement.dataset.theme !== 'dark');
  if (t.id === 'grpBtn') return setGroupPicker(!$('#grpPicker').classList.contains('show'));
  if (t.dataset.tab) return goTab(t.dataset.tab);
  if (t.id === 'fab') return openRideSheet(null);

  const a = t.dataset.act;
  if (a && actions[a]) return allowed(a, t) ? actions[a](t) : toast('🔒 Tohle může jen správce skupiny.');

  if (t.dataset.tp) return tripClick(t);
  const s = t.dataset.s;
  if (s === 'toggle') { t.setAttribute('aria-checked', t.getAttribute('aria-checked') !== 'true'); return; }
  if (!s || !draft) return;
  if (s === 'preset') { draft.label = t.dataset.l; draft.km = +t.dataset.k; }
  if (s === 'km') { draft.km = clamp((draft.km || 0) + +t.dataset.d, 1, 5000); $('#kmIn').value = draft.km; return updateRidePreview(); }
  if (s === 'driver') { draft.driver = t.dataset.id; if (!draft.riders.includes(draft.driver)) draft.riders.push(draft.driver); }
  if (s === 'rider') { const id = t.dataset.id; draft.riders = draft.riders.includes(id) ? draft.riders.filter(x => x !== id) : [...draft.riders, id]; }
  if (s === 'night' || s === 'sober') { draft[s] = !draft[s]; t.setAttribute('aria-checked', draft[s]); return updateRidePreview(); }
  if (s === 'save') return saveRide();
  if (s === 'save-preset') {
    const label = draft.label.trim();
    if (!label || !draft.km) return;
    put('pr:' + rid(), { label, km: draft.km, order: Date.now() });
    toast(`☆ „${label}“ uložena mezi oblíbené.`);
  }
  if (s === 'delete') {
    const key = draft.key, prev = grp().docs[key]?.d;
    if (!prev || !confirm('Smazat tuhle jízdu? Bilance se přepočítá.')) return;
    del(key); closeSheet(); render();
    return toast('Jízda smazána.', { label: 'Vrátit', run: () => { put(key, prev); render(); } });
  }
  renderRideSheet();
});
// Links that also do something in the app (e.g. "start navigation"): run the action, let the link open.
document.addEventListener('click', e => {
  const a = e.target.closest('a[data-act]');
  if (a && actions[a.dataset.act]) actions[a.dataset.act](a);
});

document.addEventListener('input', e => {
  e.target.classList?.remove('bad');
  if (e.target.dataset?.place) return placeInput(e.target);
  if (!draft) return;
  if (e.target.id === 'kmIn') {
    const v = parseInt(e.target.value, 10);
    draft.km = isNaN(v) ? 0 : clamp(v, 1, 5000);
    updateRidePreview();
  }
  if (e.target.id === 'labelIn') { draft.label = e.target.value.slice(0, 40); updateRidePreview(); }
  if (e.target.id === 'dateIn' && /^\d{4}-\d{2}-\d{2}$/.test(e.target.value)) draft.date = e.target.value > ymd() ? ymd() : e.target.value;
});
// time pickers: react when the picker is closed (iOS fires "change" then), not on every spin
document.addEventListener('change', e => {
  if (e.target.id === 'tpTime') tripTimeInput(e.target);
  if (e.target.id === 'fPhoto') photoPicked(e.target);
});
document.addEventListener('focusout', e => { if (e.target.id === 'kmIn' && draft && draft.km) e.target.value = draft.km; });
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.dataset?.place) { e.preventDefault(); placeEnter(e.target); return; }
  if (e.key === 'Enter' && /^sp-/.test(e.target.id || '')) { e.preventDefault(); e.target.nextElementSibling?.click(); return; }
  if (e.key === 'Enter' && e.target.matches?.('#sheet input.inp:not(#labelIn):not([data-place])')) {
    const primary = document.querySelector('#sheet .sheet-acts .btn.primary');
    if (primary) { e.preventDefault(); primary.click(); }
  }
  if (e.key !== 'Escape') return;
  if (funOverlayClose()) return;
  if (wheel) { if (wheel.done) closeWheel(); else wheelReveal(); return; }
  if ($('#app').classList.contains('open')) closeSheet();
  else setGroupPicker(false);
});
$('#scrim').addEventListener('click', closeSheet);
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', ev => {
  try { if (localStorage.getItem('whodrives-plus.theme')) return; } catch (e) {}
  document.documentElement.dataset.theme = ev.matches ? 'dark' : 'light'; renderHeader();
});

/* =====================================================================
   Start
   ===================================================================== */
function handleJoinLink() {
  const m = location.hash.match(/^#(join|g)=([A-Za-z0-9_-]+)(?:&a=([A-Za-z0-9_-]{32}))?$/);
  if (!m) return;
  history.replaceState(null, '', location.pathname + location.search); // don't keep the secret in the address bar
  const secret = m[2], enc = m[1] === 'g';
  if (!SECRET_RE.test(secret)) return toast('Odkaz na skupinu je poškozený.');
  if (!SYNC_ON) return toast('Sdílení skupin tady není zapnuté.');
  const existing = Object.values(store.groups).find(g => g.secret === secret);
  if (existing) {
    if (m[3] && existing.admin !== m[3]) { existing.admin = m[3]; delete existing.adminOk; } // an admin link for a group already on this phone
    store.current = existing.id; persist(); return;
  }
  const g = newGroup();
  g.secret = secret; g.enc = enc; g.created = true; g.joining = true;
  if (m[3]) g.admin = m[3];
  store.current = g.id;
  persist();
  tab = 'home';
}

if (store.current && !store.groups[store.current]) store.current = Object.keys(store.groups)[0] || null;
handleJoinLink();
handlePlusReturn();
render();
scheduleSync(50);
wheelOnOpen();
startTripWatch();
addEventListener('hashchange', () => {
  if (!/^#(join|g)=/.test(location.hash)) return;
  sheetLock = false; closeSheet(); handleJoinLink(); render({ animate: true }); scheduleSync(50); wheelOnOpen();
});
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') wheelOnOpen(); });

if ('serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
  addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}
