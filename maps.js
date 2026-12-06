'use strict';
/* =====================================================================
   Maps & trips
   - Mapy.com REST API: address search, distance matrix, route length
   - Best pickup order: exact search over all orders (≤ 8 pickups)
   - Deep links into Mapy.com / Google Maps / Apple Maps / Waze
   - A trip in progress is a synced document "t:<id>"; when the phone that
     started it comes back to the app at the destination, the ride logs itself.
   Loaded before app.js; uses its helpers only at call time.
   ===================================================================== */

const MAPY_API = 'https://api.mapy.com/v1';
const NAV_NAMES = { mapy: 'Mapy.com', google: 'Google Maps', apple: 'Apple Mapy', waze: 'Waze', none: 'bez navigace' };
const NAV_APPS = ['mapy', 'google', 'apple', 'waze']; // maps.js loads before app.js (NAVS)
const CZ_BBOX = '12.09,48.55,18.86,51.06';
const MAX_PICKUPS = 8;

/* ---------- Mapy.com client ---------- */
async function mapy(path, params) {
  const key = (window.WHODRIVES_CONFIG || {}).mapyKey;
  if (!key) throw new Error('no_key');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v == null || v === '') continue;
    (Array.isArray(v) ? v : [v]).forEach(x => qs.append(k, x));
  }
  qs.set('apikey', key);
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 12000);
  try {
    // Mapy.com checks the key against our domain, so send the origin (never the path or #fragment).
    const res = await fetch(`${MAPY_API}${path}?${qs}`, { signal: ctl.signal, credentials: 'omit', referrerPolicy: 'strict-origin', cache: 'no-store' });
    const body = await res.json().catch(() => null);
    if (!res.ok) { const e = new Error('mapy_' + res.status); e.status = res.status; e.body = body; throw e; }
    return body;
  } finally { clearTimeout(to); }
}
function mapyErr(e) {
  if (e?.message === 'no_key') return 'Chybí klíč k Mapy.com – plánování tras zatím nejde.';
  if (e?.status === 401 || e?.status === 403) return 'Mapy.com odmítly klíč aplikace.';
  if (e?.status === 429) return 'Moc požadavků najednou – zkus to za chvilku.';
  if (e?.status === 404 || e?.status === 422) return 'Mezi těmi místy se nepodařilo najít cestu autem.';
  return navigator.onLine ? 'Mapy.com teď neodpovídají – zkus to za chvilku.' : 'Jsi offline – trasu teď spočítat nejde.';
}
const fix5 = x => (Math.round(+x * 1e5) / 1e5).toString();
const ll = p => `${fix5(p.lon)},${fix5(p.lat)}`;
const latlng = p => `${fix5(p.lat)},${fix5(p.lon)}`;

function placeFromItem(it) {
  const lat = +it?.position?.lat, lon = +it?.position?.lon;
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const name = String(it.name || '').slice(0, 80), sub = String(it.location || '').slice(0, 80);
  return { name, sub, label: [name, sub].filter(Boolean).join(', ').slice(0, 120), lat, lon };
}
const PLACE_TYPES = ['regional.address', 'regional.street', 'regional.municipality_part', 'regional.municipality', 'poi'];
async function suggestPlaces(q) {
  const r = await mapy('/suggest', { query: q.slice(0, 150), lang: 'cs', limit: 6, preferBBox: CZ_BBOX, type: PLACE_TYPES });
  return (r?.items || []).map(placeFromItem).filter(Boolean);
}
async function geocodePlace(q) {
  const r = await mapy('/geocode', { query: q.slice(0, 150), lang: 'cs', limit: 1, preferBBox: CZ_BBOX, type: PLACE_TYPES });
  return placeFromItem(r?.items?.[0]);
}
async function reverseGeocode(p) {
  const r = await mapy('/rgeocode', { lon: p.lon, lat: p.lat, lang: 'cs' });
  const it = placeFromItem(r?.items?.[0]);
  return it ? it.label : 'Moje poloha';
}
async function matrixM(starts, ends) {
  const r = await mapy('/routing/matrix-m', { starts: starts.map(ll).join(';'), ends: ends.map(ll).join(';'), routeType: 'car_fast_traffic' });
  if (!Array.isArray(r?.matrix)) throw new Error('bad_matrix');
  return r.matrix; // [start][end] → { length (m), duration (s) }
}
const isoLocal = t => { const d = new Date(t); return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
async function routeM(start, end, via, dep) {
  const r = await mapy('/routing/route', {
    start: ll(start), end: ll(end), waypoints: via.length ? via.map(ll).join(';') : null,
    routeType: 'car_fast_traffic', format: 'polyline', lang: 'cs',
    departure: dep && dep - Date.now() > 10 * 60e3 ? isoLocal(dep) : null
  });
  if (!Number.isFinite(+r?.length) || !Number.isFinite(+r?.duration)) throw new Error('bad_route');
  return r;
}

/* ---------- Geometry & best order ---------- */
function haversine(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}
/** cost(from, to): 0 = start, 1..n = pickups, n+1 = destination. Exact branch & bound, fine for n ≤ 8. */
function bestOrder(n, cost) {
  let best = Infinity, bestPath = null;
  const used = new Array(n + 1).fill(false), path = [];
  (function dfs(last, acc) {
    if (acc >= best) return;
    if (path.length === n) {
      const total = acc + cost(last, n + 1);
      if (total < best) { best = total; bestPath = [...path]; }
      return;
    }
    for (let i = 1; i <= n; i++) {
      if (used[i]) continue;
      used[i] = true; path.push(i);
      dfs(i, acc + cost(last, i));
      path.pop(); used[i] = false;
    }
  })(0, 0);
  return bestPath || Array.from({ length: n }, (_, i) => i + 1);
}
async function planRoute(start, picks, end, dep, fixed = null) {
  const n = picks.length;
  if (n > MAX_PICKUPS) throw new Error('too_many');
  let order = picks.map((_, i) => i + 1);
  if (fixed && fixed.length) { // a saved trip keeps its order; anyone added on top goes last
    const at = i => { const k = fixed.indexOf(picks[i - 1].id); return k < 0 ? 99 + i : k; };
    order.sort((a, b) => at(a) - at(b));
  } else if (n >= 2) {
    let cost;
    try {
      const m = await matrixM([start, ...picks], [...picks, end]);
      cost = (a, b) => { const c = m[a]?.[b - 1]; return c && c.duration >= 0 ? c.duration : Infinity; };
    } catch (e) {
      if (e.message === 'no_key' || e.status === 401 || e.status === 403) throw e;
      const pts = [start, ...picks, end]; // fallback: straight-line distances
      cost = (a, b) => haversine(pts[a], pts[b]);
    }
    order = bestOrder(n, cost);
  }
  const ordered = order.map(i => picks[i - 1]);
  const r = await routeM(start, end, ordered, dep);
  return {
    order: ordered.map(p => p.id),
    km: +r.length / 1000,
    mins: +r.duration / 60,
    legs: Array.isArray(r.parts) ? r.parts.map(p => (+p.duration || 0) / 60) : []
  };
}

/* ---------- Times & the message for the group ---------- */
const hm = t => new Date(t).toLocaleTimeString('cs-CZ', { hour: '2-digit', minute: '2-digit' });
function dayWord(t) {
  const d = new Date(t), today = new Date(), tm = new Date(); tm.setDate(today.getDate() + 1);
  if (ymd(d) === ymd(today)) return '';
  if (ymd(d) === ymd(tm)) return 'zítra ';
  return d.toLocaleDateString('cs-CZ', { weekday: 'long', day: 'numeric', month: 'numeric' }) + ' ';
}
const whenText = t => `${dayWord(t)}v ${hm(t)}`;
const isFuture = t => t - Date.now() > 10 * 60e3;

function tripShareText(t) {
  const mine = t.driver === meId(), d = M(t.driver);
  const when = isFuture(t.dep) || t.planned ? whenText(t.dep) : 'teď';
  const head = t.ret
    ? `🏠 ${mine ? 'Rozvážím' : `${d.name} rozváží`} domů ${when}${t.start?.label ? ` (${t.start.label})` : ''}`
    : `🚗 ${mine ? 'Vyrážím' : `${d.name} vyráží`} ${when} → ${t.label}`;
  const lines = t.stops.map(s => `📍 ${M(s.id).name} – ${hm(t.dep + s.eta * 60e3)}`);
  const onboard = t.riders.filter(id => id !== t.driver && !t.stops.some(s => s.id === id)).map(id => M(id).name);
  if (onboard.length) lines.push(`🙋 ${onboard.join(', ')} – ${t.ret ? 'vystoupí u řidiče' : 'nástup u řidiče'}`);
  if (!t.ret) lines.push(`🏁 ${t.label} – kolem ${hm(t.dep + t.mins * 60e3)}`);
  return `${head}\n${lines.join('\n')}`;
}
const shareFooter = ret => (ret ? '(WhoDrives)' : 'Kdo nemůže, napište. (WhoDrives)');

/* ---------- Sending the times: one tap per person, straight to their number ----------
   A web app can't send an SMS by itself; the link opens Messages/WhatsApp with the number
   and that person's own text filled in, so it's just "send". */
let sendTrips = null, sendSent = new Set();
const smsHref = (phone, text) => `sms:${phone}?&body=${encodeURIComponent(text)}`; // "?&body" works on iOS and Android
const waHref = (phone, text) => `https://wa.me/${phone.replace(/^\+/, '')}?text=${encodeURIComponent(text)}`;
const tripOf = (trips, id) => trips.find(t => t.driver === id || t.riders.includes(id)) || trips[0];

/** Everyone in the car(s) except whoever is holding this phone; driver first, then in pickup order. */
function sendPeople(trips) {
  const me = meId(), seen = new Set(), out = [];
  for (const t of trips) {
    for (const id of [t.driver, ...t.stops.map(s => s.id), ...t.riders]) {
      if (id === me || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, t, stop: t.stops.find(s => s.id === id) });
    }
  }
  return out;
}

/** The message for one person: their own time on top, then the whole plan. */
function personalText(trips, id) {
  const t = tripOf(trips, id), d = M(t.driver), byMe = t.driver === meId();
  const s = t.stops.find(x => x.id === id), at = s ? t.dep + s.eta * 60e3 : t.dep;
  const where = M(id).place?.label ? ` – ${shortLabel(M(id).place.label)}` : '';
  let first;
  if (id === t.driver) first = `🚗 Řídíš ty. Časy pro partu:`;
  else if (s && t.ret) first = `🏠 ${byMe ? 'Odvezu tě' : `${d.name} tě odveze`} domů, u tebe ${dayWord(at)}kolem ${hm(at)}.`;
  else if (s) first = `🕔 ${byMe ? 'Vyzvednu tě' : `${d.name} tě vyzvedne`} ${whenText(at)}${where}.`;
  else if (t.ret) first = `🏠 Rozvoz domů ${whenText(t.dep)}, vystoupíš u řidiče.`;
  else first = `🕔 Sraz ${byMe ? 'u mě' : 'u řidiče'} ${whenText(t.dep)}.`;
  return `${first}\n\n${tripShareText(t)}\n${shareFooter(t.ret)}`;
}

function sendPanelHtml(trips) {
  const people = sendPeople(trips), priv = addrAllowed();
  if (!people.length) return '<p class="hint">V autě nikdo další není.</p>';
  const rows = people.map(({ id, t, stop }) => {
    const m = M(id), text = personalText(trips, id);
    const sub = id === t.driver ? '🚗 řídí'
      : stop ? `${t.ret ? 'u sebe' : 'nástup'} ${hm(t.dep + stop.eta * 60e3)}${m.place?.label ? ` • ${esc(shortLabel(m.place.label))}` : ''}`
      : (t.ret ? 'vystoupí u řidiče' : 'nástup u řidiče');
    const acts = m.phone
      ? `<a class="btn sm primary" href="${esc(smsHref(m.phone, text))}" data-act="send-mark" data-id="${id}">SMS</a>
         <a class="btn sm soft" href="${esc(waHref(m.phone, text))}" target="_blank" rel="noopener noreferrer" data-act="send-mark" data-id="${id}">WhatsApp</a>`
      : priv ? `<button class="btn sm outline" data-act="send-addphone" data-id="${id}" type="button">＋ Číslo</button>` : '<small class="muted">bez čísla</small>';
    return `<div class="send-row${sendSent.has(id) ? ' sent' : ''}">${av(m)}
      <div class="main"><b>${esc(m.name)}</b><small>${sub}</small></div>
      <div class="send-acts" id="sa-${id}">${acts}</div></div>`;
  }).join('');
  const missing = people.filter(p => !M(p.id).phone).length;
  return `<div class="send-panel">
    <p class="hint">Klepni u člověka na <b>SMS</b> nebo <b>WhatsApp</b> – otevře se zpráva rovnou na jeho číslo i s jeho časem. Stačí odeslat.</p>
    <div class="send-list">${rows}</div>
    ${missing && priv ? `<span class="hint">Číslo, které doplníš, si appka zapamatuje pro celou partu.</span>` : ''}
    <button class="btn outline block" style="margin-top:10px" data-act="send-all" type="button">📣 Poslat všem najednou (skupinový chat)</button>
  </div>`;
}

const tpTrips = () => [{ ...buildTrip({ planned: isFuture(tpDep()) }), dep: tpDep() }, buildTrip2()].filter(Boolean);
function refreshSend() {
  if (sheetKind === 'trip' && tp) return renderTripSheet();
  const box = document.getElementById('sendBox');
  if (box && sendTrips) box.innerHTML = sendPanelHtml(sendTrips);
}

async function shareTrip(...trips) {
  trips = trips.filter(Boolean);
  if (!trips.length) return;
  if (sheetKind === 'trip' && tp) { tp.send = true; sendSent = new Set(); renderTripSheet(); return; } // keep the planner open
  sendTrips = trips; sendSent = new Set();
  openSheetShell(`${sheetHead('Poslat časy jízdy')}<div id="sendBox">${sendPanelHtml(trips)}</div>
    <div class="sheet-acts"><button class="btn soft" data-act="close-modal" type="button">Hotovo</button></div>`, 'send');
}

/** Everyone at once (group chat): the system share sheet, or copy where there is none. */
async function shareAll(trips) {
  if (!trips.length) return;
  const text = trips.map(tripShareText).join('\n\n') + '\n' + shareFooter(trips[0].ret);
  if (navigator.share) {
    try { await navigator.share({ title: 'Jízda', text }); return; }
    catch (e) { if (e.name === 'AbortError') return; }
  }
  copy(text);
}

/* ---------- Navigation app links ---------- */
function navTargets(trip) {
  const pts = [...trip.stops.map(s => ({ ...s, name: M(s.id).name })), { ...trip.end, name: trip.label }];
  return pts.slice(Math.min(trip.leg || 0, pts.length - 1));
}
function navUrl(trip) {
  const pts = navTargets(trip);
  const dest = trip.legs ? pts[0] : pts[pts.length - 1];
  const via = trip.legs ? [] : pts.slice(0, -1);
  switch (trip.nav) {
    case 'google': {
      const q = new URLSearchParams({ api: '1', destination: latlng(dest), travelmode: 'driving', dir_action: 'navigate' });
      if (via.length) q.set('waypoints', via.map(latlng).join('|'));
      return 'https://www.google.com/maps/dir/?' + q;
    }
    case 'apple':
      return `https://maps.apple.com/directions?destination=${latlng(dest)}${via.map(p => '&waypoint=' + latlng(p)).join('')}&mode=driving`;
    case 'waze':
      return `https://waze.com/ul?ll=${latlng(dest)}&navigate=yes`;
    default: {
      // same order and format as the examples in the Mapy.com docs; coordinates are plain numbers, no encoding needed
      const from = trip.leg ? trip.stops[trip.leg - 1] : trip.start;
      const parts = [];
      if (from) parts.push('start=' + ll(from));
      parts.push('end=' + ll(dest), 'routeType=car_fast_traffic');
      if (via.length) parts.push('waypoints=' + via.map(ll).join(';'));
      parts.push('navigate=true');
      return 'https://mapy.com/fnc/v1/route?' + parts.join('&');
    }
  }
}
/** Waze can't take stops at all and Google Maps only ~3 on phones → go stop by stop.
    Without a navigation app it is stop by stop too: the driver taps who got in, WhoDrives keeps the times. */
const needsLegs = (nav, stops) => nav === 'none' ? stops > 0 : nav === 'waze' || (nav === 'google' && stops > 3);
/** A button that moves the trip on: a link into the navigation app, or a plain button when driving without one. */
const legLink = (t, cls, act, label, leg = t.leg) => t.nav === 'none'
  ? `<button class="btn ${cls}" data-act="${act}" data-id="${t.id}" data-leg="${leg}" type="button">${label}</button>`
  : `<a class="btn ${cls}" href="${esc(navUrl(t))}" target="_blank" rel="noopener noreferrer" data-act="${act}" data-id="${t.id}" data-leg="${leg}">${label}</a>`;

/* ---------- Location ---------- */
let geoPerm = 'unknown';
try {
  navigator.permissions?.query({ name: 'geolocation' })
    .then(s => { geoPerm = s.state; s.onchange = () => { geoPerm = s.state; geoChanged(); }; })
    .catch(() => {});
} catch (e) {}
const geoOkBefore = () => { try { return localStorage.getItem('whodrives-plus.geo') === '1'; } catch (e) { return false; } };
function currentPos({ prompt = false } = {}) {
  return new Promise(resolve => {
    if (!navigator.geolocation) return resolve(null);
    const silentOk = geoPerm === 'granted' || (geoPerm === 'unknown' && geoOkBefore());
    if (!prompt && !silentOk) return resolve(null);
    navigator.geolocation.getCurrentPosition(p => {
      const was = geoPerm;
      geoPerm = 'granted';
      try { localStorage.setItem('whodrives-plus.geo', '1'); } catch (e) {}
      if (was === 'denied') geoChanged();
      resolve({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy });
    }, e => { geoFailed(e); resolve(null); }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
  });
}

/* ---------- Location turned off ----------
   Once someone taps "Don't allow", a web page can't bring the browser's question back – only the phone's
   settings can. So wherever location matters, a denied state shows the steps for this phone instead. */
const geoDenied = () => geoPerm === 'denied';
function geoFailed(e) {
  if (e?.code !== 1 || geoPerm === 'denied') return; // 1 = permission denied (or location off for the browser)
  geoPerm = 'denied';
  geoChanged();
}
function geoChanged() {
  document.querySelectorAll('[data-gps-slot]').forEach(el => { el.innerHTML = gpsSlotHtml(el.dataset.gpsSlot); });
  if (sheetKind === 'trip' && tp) renderTripSheet();
  if (sheetKind === 'geo') renderGeoSheet();
  render();
}
const isAndroid = () => /Android/.test(navigator.userAgent);
const isIOS = () => !isAndroid() && (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)); // iPads say Mac
const isStandalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
/** Steps to switch location back on, for the phone and browser this runs in. */
function geoStepsHtml() {
  const app = isStandalone();
  const steps = isIOS() ? [
    'Otevři <b>Nastavení → Soukromí a zabezpečení → Polohové služby</b>. Musí být zapnuté a u <b>Safari</b> (případně <b>Weby Safari</b>) nastav <b>Při používání aplikace</b>.',
    'V <b>Nastavení → Safari</b> (v novějším iOS <b>Nastavení → Aplikace → Safari</b>) sjeď dolů na <b>Poloha</b> a vyber <b>Zeptat se</b> nebo <b>Povolit</b>.',
    `${app ? 'Zavři WhoDrives (přejeď ho nahoru z přepínače aplikací) a otevři ho znovu' : 'Vrať se sem a stránku načti znovu'}, pak klepni na „Zkusit znovu“.`
  ] : isAndroid() ? [
    'Zapni polohu v telefonu: stáhni horní lištu a klepni na <b>Poloha</b>.',
    app ? 'Podrž prst na ikoně WhoDrives → <b>Informace o aplikaci → Oprávnění → Poloha</b> → <b>Povolit jen při používání aplikace</b>.'
      : 'V Chromu klepni na ikonu vlevo od adresy stránky → <b>Oprávnění</b> (nebo <b>Nastavení webu</b>) → <b>Poloha</b> → <b>Povolit</b>.',
    'Vrať se do WhoDrives a klepni na „Zkusit znovu“.'
  ] : [
    'Klikni na ikonu vlevo od adresy stránky → <b>Poloha</b> → <b>Povolit</b>.',
    'Stránku načti znovu, nebo klikni na „Zkusit znovu“.'
  ];
  return `<ol class="geo-steps">${steps.map(x => `<li>${x}</li>`).join('')}</ol>`;
}
/** Inline help where location is used: steps + a retry. With `fid`, a successful retry fills that address field. */
const geoHelpHtml = (fid = '') => `<details class="geo-help"><summary>📍 Poloha je zakázaná – jak ji zapnout?</summary>
  ${geoStepsHtml()}<button class="btn sm outline" data-act="geo-retry" ${fid ? `data-f="${fid}"` : ''} type="button">Zkusit znovu</button></details>`;
const gpsSlotHtml = fid => (geoDenied() ? geoHelpHtml(fid)
  : `<button class="link-btn" data-act="place-gps" data-f="${fid}" type="button">📍 Použít moji aktuální polohu</button>`);

/** Settings → Poloha: what location is good for, its state on this phone and how to change it. */
function openGeoSheet() {
  openSheetShell(`${sheetHead('📍 Poloha')}<div id="geoBox"></div>
    <div class="sheet-acts"><button class="btn soft" data-act="close-modal" type="button">Zavřít</button></div>`, 'geo');
  renderGeoSheet();
}
function renderGeoSheet() {
  const box = document.getElementById('geoBox');
  if (!box || sheetKind !== 'geo') return;
  const st = !navigator.geolocation ? 'none' : geoPerm === 'granted' ? 'on' : geoDenied() ? 'off' : 'ask';
  box.innerHTML = `
    <p class="hint lead">${{ on: '✓ Poloha je v tomhle telefonu povolená.', off: 'Poloha je v tomhle telefonu zakázaná.', ask: 'Poloha zatím není povolená.', none: 'Tenhle prohlížeč polohu neumí.' }[st]}</p>
    <div class="sec">K čemu ji appka používá</div>
    <ul class="geo-uses">
      <li>V cíli se jízda ukončí a zapíše sama.</li>
      <li>Při jízdě po zastávkách (Waze) se zastávka odškrtne sama.</li>
      <li>Parta vidí, kde jsi a kdy u nich budeš.</li>
      <li>Adresu nebo start trasy vybereš jedním klepnutím podle toho, kde stojíš.</li>
    </ul>
    <span class="hint">Bez polohy appka funguje taky, jen tyhle věci odklikáš ručně. Poloha se zjišťuje jen při otevřené appce.</span>
    ${st === 'ask' ? '<button class="btn primary block" style="margin-top:14px" data-act="geo-retry" type="button">📍 Povolit polohu</button>' : ''}
    ${st === 'off' ? `<div class="sec">Jak ji zapnout</div>${geoStepsHtml()}<button class="btn primary block" style="margin-top:6px" data-act="geo-retry" type="button">Zkusit znovu</button>` : ''}
    ${st === 'on' ? '<span class="hint" style="margin-top:10px">Vypnout ji jde kdykoli v nastavení telefonu nebo prohlížeče.</span>' : ''}`;
}

/* ---------- Address field with autocomplete ---------- */
const placeState = {}, placeOpts = {}, placeTimers = {}, placeResults = {}, placeQuery = {};
let placeDown = false; // the last address lookup failed because Mapy.com didn't answer (not because it didn't know the place)
function placeFieldHtml(fid, place, { label, hint = '', gps = false } = {}) {
  placeState[fid] = place ? { label: place.label, lat: place.lat, lon: place.lon } : null;
  placeOpts[fid] = { gps };
  return `<div class="fld"><span>${esc(label)}</span>
    <div id="pf-${fid}">${placeInnerHtml(fid)}</div>
    ${hint ? `<span class="hint">${esc(hint)}</span>` : ''}
  </div>`;
}
function placeInnerHtml(fid) {
  const p = placeState[fid];
  if (p) return `<div class="place-chosen"><span>📍 ${esc(p.label)}</span><button class="link-btn" data-act="place-clear" data-f="${fid}" type="button">Změnit</button></div>`;
  return `<input class="inp" data-place="${fid}" type="search" enterkeyhint="search" autocomplete="off" spellcheck="false" maxlength="150" placeholder="Začni psát adresu nebo místo…" aria-label="Hledat adresu">
    ${placeOpts[fid]?.gps ? `<span data-gps-slot="${fid}">${gpsSlotHtml(fid)}</span>` : ''}
    <div class="sugg" id="sg-${fid}" role="listbox"></div>`;
}
function placeInput(el) {
  const fid = el.dataset.place, q = el.value.trim();
  clearTimeout(placeTimers[fid]);
  const box = document.getElementById('sg-' + fid);
  if (q.length < 3) { if (box) box.innerHTML = ''; return; }
  placeTimers[fid] = setTimeout(async () => {
    try {
      const items = await suggestPlaces(q);
      if (el.value.trim() !== q) return; // user kept typing
      placeResults[fid] = items; placeQuery[fid] = q;
      const b = document.getElementById('sg-' + fid);
      if (!b) return;
      b.innerHTML = items.length
        ? items.map((it, i) => `<button class="sugg-item" data-act="place-pick" data-f="${fid}" data-i="${i}" type="button" role="option"><b>${esc(it.name)}</b><small>${esc(it.sub)}</small></button>`).join('')
        : '<span class="hint">Nic jsem nenašel – zkus to napsat jinak.</span>';
    } catch (e) {
      const b = document.getElementById('sg-' + fid);
      if (b) b.innerHTML = `<span class="hint err">${esc(mapyErr(e))}</span>`;
    }
  }, 300);
}
function pickPlace(fid, it) {
  placeState[fid] = { label: it.label, lat: it.lat, lon: it.lon };
  refreshPlace(fid);
}
/** Turns text typed into an address field (but not picked from the list) into a place. Returns false if it can't. */
async function resolvePlace(fid) {
  const el = document.querySelector(`[data-place="${fid}"]`);
  const q = el?.value.trim();
  placeDown = false;
  if (placeState[fid] || !q) return true;
  clearTimeout(placeTimers[fid]);
  let it = placeQuery[fid] === q ? placeResults[fid]?.[0] : null;
  const box = document.getElementById('sg-' + fid);
  try { if (!it) it = await geocodePlace(q); }
  catch (e) { placeDown = true; if (box) box.innerHTML = `<span class="hint err">${esc(mapyErr(e))}</span>`; return false; }
  if (!it) {
    if (box) box.innerHTML = '<span class="hint err">Tuhle adresu Mapy.com neznají – zkus ji napsat jinak, nebo vyber ze seznamu.</span>';
    el?.classList.add('bad');
    return false;
  }
  pickPlace(fid, it);
  return true;
}
async function placeEnter(el) {
  if (await resolvePlace(el.dataset.place)) toast('📍 Adresa vybrána – zkontroluj, že sedí.');
}
function refreshPlace(fid) {
  const el = document.getElementById('pf-' + fid);
  if (el) el.innerHTML = placeInnerHtml(fid);
  if (fid === 'dest' && tp) {
    tp.dest = placeState.dest ? { ...placeState.dest, preset: null } : null;
    planSoon();
  }
}
/** Value to save for an address field; keeps the stored one when the field wasn't shown. */
const placeValue = (fid, fallback) => (mapsReady() ? placeState[fid] || null : fallback || null);

/* ---------- Trip planner ("Vyrazit") ----------
   dir 'to':   driver's home / GPS → pickups → destination
   dir 'back': event place / GPS → drop-offs → driver's home ("rozvoz")
   Optional second car (tp.car2) when everybody doesn't fit into one. */
let tp = null, tpTimer = null, tpSeq = 0;
const navPref = () => { try { const v = localStorage.getItem('whodrives-plus.nav'); return NAVS.includes(v) ? v : 'mapy'; } catch (e) { return 'mapy'; } };
/** A planned trip as this phone's driver will drive it: their navigation app, stop by stop where that app needs it. */
const withMyNav = t => { const nav = navPref(); return { ...t, nav, legs: needsLegs(nav, t.stops.length) }; };
const navAppPref = () => { try { const v = localStorage.getItem('whodrives-plus.navApp'); return NAV_APPS.includes(v) ? v : 'mapy'; } catch (e) { return 'mapy'; } };
const shortLabel = s => String(s || '').split(',')[0];
const seatsOf = id => M(id).seats || 5;
/** Departure time chosen in the planner (ms). */
const tpDep = () => (!tp || tp.when === 'now' ? Date.now() : tp.at || Date.now());
function tripTimeInput(el) {
  if (!tp || !/^\d{2}:\d{2}$/.test(el.value)) return;
  const [h, m] = el.value.split(':').map(Number);
  const d = new Date(); d.setHours(h, m, 0, 0);
  if (d.getTime() < Date.now() - 5 * 60e3) d.setDate(d.getDate() + 1); // a time that already passed means tomorrow
  tp.at = d.getTime();
  const lbl = document.getElementById('tpDay');
  if (lbl) lbl.textContent = dayWord(tp.at) ? '→ ' + dayWord(tp.at).trim() : '→ dnes';
  planSoon(700);
}
/** Start and end of the route for one car. */
function legEnds(driver) {
  if (tp.dir === 'back') return { start: tp.from === 'gps' ? tp.gps : (tp.dest || null), end: M(driver).place || null };
  const start = driver === tp.driver ? (tp.from === 'home' ? M(driver).place || null : tp.gps) : (M(driver).place || null);
  return { start, end: tp.dest || null };
}
const picksOf = (driver, riders) => riders.filter(id => id !== driver).map(id => M(id)).filter(m => m.place)
  .map(m => ({ id: m.id, lat: m.place.lat, lon: m.place.lon }));
const cars = () => [{ driver: tp.driver, riders: tp.riders }, ...(tp.car2 ? [tp.car2] : [])];
const overCap = c => c.riders.length > seatsOf(c.driver);
const splitCandidates = () => {
  const b = balances();
  return tp.riders.filter(id => id !== tp.driver).map(id => M(id)).filter(m => m.car && m.place)
    .sort((x, y) => (b[x.id] || 0) - (b[y.id] || 0) || x.order - y.order);
};

function openTripSheet(opts = {}) {
  const ms = members(), off = offToday(), nd = nextDriver();
  const meM = ms.find(m => m.id === meId());
  const driver = opts.driver && ms.some(m => m.id === opts.driver && m.car) ? opts.driver
    : (meM && meM.car && !off.has(meM.id) ? meM : (nd || ms.find(m => m.car)))?.id;
  if (!driver) return toast('Nikdo s autem teď není k dispozici.');
  const pr = presets().find(p => p.place);
  const h = new Date().getHours();
  const dir = opts.dir === 'back' ? 'back' : 'to';
  tp = {
    id: rid(), dir, driver,
    riders: opts.riders ? [...new Set([driver, ...opts.riders.filter(id => ms.some(m => m.id === id))])]
      : ms.filter(m => !off.has(m.id) || m.id === driver).map(m => m.id),
    car2: null,
    from: dir === 'back' ? 'event' : (M(driver).place ? 'home' : 'gps'), gps: null,
    dest: opts.dest || (pr ? { ...pr.place, label: pr.label, preset: pr.id } : null),
    back: dir === 'to', log: false, night: h >= 21 || h < 4, sober: false, nav: navPref(),
    when: opts.at ? 'pick' : 'now', at: opts.at || null,
    fixed: Array.isArray(opts.fixed) && opts.fixed.length ? [...opts.fixed] : null, route: opts.route || null, saving: false,
    res: null, res2: null, busy: false, err: '', sig: ''
  };
  openSheetShell('', 'trip');
  renderTripSheet();
  if (tp.from === 'gps') locateStart(false);
  planSoon(0);
}

async function locateStart(prompt) {
  const p = await currentPos({ prompt });
  if (!tp) return;
  if (!p) { if (prompt) toast('Polohu se nepodařilo zjistit – povol ji v prohlížeči, nebo vyber místo ručně.'); return; }
  tp.gps = { label: 'Moje poloha', lat: p.lat, lon: p.lon };
  planSoon(0);
}

function planSoon(delay = 400) {
  if (!tp) return;
  clearTimeout(tpTimer);
  const A = legEnds(tp.driver);
  if (!A.start || !A.end) { tp.res = tp.res2 = null; tp.sig = ''; tp.busy = false; return renderTripSheet(); }
  const dep = tpDep();
  const parts = cars().map(c => { const e = legEnds(c.driver); return [c.driver, e.start && [e.start.lat, e.start.lon], e.end && [e.end.lat, e.end.lon], picksOf(c.driver, c.riders)]; });
  const sig = JSON.stringify([tp.dir, parts, isFuture(dep) ? Math.round(dep / 300000) : 'now', tp.fixed]);
  if (sig === tp.sig && (tp.res || tp.busy)) return renderTripSheet();
  tp.sig = sig; tp.res = tp.res2 = null; tp.err = ''; tp.busy = true;
  renderTripSheet();
  tpTimer = setTimeout(computePlan, delay);
}

async function computePlan() {
  if (!tp) return;
  const seq = ++tpSeq, sig = tp.sig, dep = tpDep();
  let res = null, res2 = null, err = '';
  try {
    const A = legEnds(tp.driver);
    res = await planRoute(A.start, picksOf(tp.driver, tp.riders), A.end, dep, tp.fixed);
    if (tp.car2) {
      const B = legEnds(tp.car2.driver);
      if (!B.start || !B.end) throw new Error('car2_addr');
      res2 = await planRoute(B.start, picksOf(tp.car2.driver, tp.car2.riders), B.end, dep);
    }
  } catch (e) {
    err = e.message === 'too_many' ? `Najednou zvládnu naplánovat nejvýš ${MAX_PICKUPS} zastávek.`
      : e.message === 'car2_addr' ? `${M(tp.car2.driver).name} nemá uloženou adresu – druhé auto nejde naplánovat.`
      : mapyErr(e);
  }
  if (!tp || seq !== tpSeq || tp.sig !== sig) return;
  tp.res = res; tp.res2 = res2; tp.err = err; tp.busy = false;
  renderTripSheet();
}

function buildTripFor(c, r, { planned = false } = {}) {
  const { start, end } = legEnds(c.driver), back = tp.dir === 'back';
  let cum = 0;
  const stops = r.order.map((id, i) => { const m = M(id); cum += r.legs[i] || 0; return { id, label: m.name, lat: m.place.lat, lon: m.place.lon, eta: cum }; });
  const destLabel = tp.dest.preset ? tp.dest.label : shortLabel(tp.dest.label);
  const startLabel = back ? (tp.from === 'gps' ? 'Moje poloha' : shortLabel(tp.dest.label)) : (c.driver === tp.driver && tp.from === 'gps' ? 'Start' : 'Domov');
  return {
    driver: c.driver, riders: [...c.riders],
    start: start ? { label: startLabel, lat: start.lat, lon: start.lon } : null,
    stops, end: { label: back ? 'Domov' : shortLabel(tp.dest.label), lat: end.lat, lon: end.lon },
    km: r.km, mins: r.mins, back: back ? false : tp.back,
    label: back ? `Zpět: ${destLabel}`.slice(0, 40) : destLabel,
    night: tp.night, sober: tp.sober, nav: tp.nav, legs: needsLegs(tp.nav, stops.length), leg: 0, ts: Date.now(),
    dep: planned ? tpDep() : Date.now(), planned, ret: back, log: back ? tp.log : true
  };
}
const buildTrip = (opts = {}) => buildTripFor({ driver: tp.driver, riders: tp.riders }, tp.res, opts);
const buildTrip2 = (opts = {}) => (tp.car2 && tp.res2 ? buildTripFor(tp.car2, tp.res2, { ...opts, planned: true }) : null);

function carListHtml(c, r, title) {
  const dep = tpDep(), back = tp.dir === 'back';
  let t = 0;
  const rows = r.order.map((id, i) => {
    t += r.legs[i] || 0;
    const m = M(id);
    return `<li>${av(m)}<span><b>${esc(m.name)}${youTag(m.id)}</b><small>${esc(shortLabel(m.place?.label))}</small></span><em>${hm(dep + t * 60e3)}</em></li>`;
  }).join('');
  const startLabel = back ? (tp.from === 'gps' ? 'Moje poloha' : shortLabel(tp.dest.label))
    : (c.driver === tp.driver && tp.from === 'gps' ? 'Moje poloha' : shortLabel(M(c.driver).place?.label));
  const endLabel = back ? `Domů – ${shortLabel(M(c.driver).place?.label)}` : shortLabel(tp.dest.label);
  return `${title ? `<div class="car-title">${title}</div>` : ''}<ol class="stops">
      <li><span class="stop-ico">${back ? '🏟️' : '🏠'}</span><span><b>Odjezd</b><small>${esc(startLabel)}</small></span><em>${esc(dayWord(dep))}${hm(dep)}</em></li>
      ${rows}
      <li><span class="stop-ico">🏁</span><span><b>${esc(endLabel)}</b><small>${back ? 'řidič doma' : 'cíl'}</small></span><em>${hm(dep + r.mins * 60e3)}</em></li>
    </ol>`;
}

function capacityHtml() {
  const over = cars().filter(overCap);
  if (!over.length) return '';
  const c = over[0], d = M(c.driver);
  const canSplit = !tp.car2 && splitCandidates().length > 0;
  const st = seatsOf(c.driver);
  return `<div class="preview warn">Auto, které řídí ${esc(d.name)}, má ${st} ${plural(st, 'místo', 'místa', 'míst')} – jede vás ${c.riders.length}.
      ${canSplit ? 'Rozdělte se do dvou aut.' : tp.car2 ? 'Nevejdete se ani do dvou aut – někoho odeber.' : 'Nikdo další s autem (a adresou) nejede – někoho odeber.'}</div>
    ${canSplit ? '<button class="btn outline block" data-act="tp-split" type="button">🚗🚗 Rozdělit do dvou aut</button>' : ''}`;
}

function tripResultHtml() {
  const back = tp.dir === 'back';
  if (tp.riders.length < 2 && !tp.car2) return '<div class="preview warn">Vyber aspoň jednoho spolujezdce.</div>';
  const A = legEnds(tp.driver);
  if (!A.start) {
    if (tp.from === 'gps') return geoDenied()
      ? `<div class="preview warn">📍 Poloha je v telefonu zakázaná – vyber start ručně, nebo ji zapni.</div>${geoHelpHtml()}`
      : '<div class="preview">📍 Zjišťuji tvoji polohu… (povol ji, nebo vyber místo ručně)</div>';
    return back ? '<div class="preview">Vyber, odkud jedete – místo akce.</div>' : '<div class="preview">Řidič nemá uloženou adresu – vyber „Moje poloha“.</div>';
  }
  if (!A.end) return back ? `<div class="preview warn">${esc(M(tp.driver).name)} nemá uloženou adresu domova – doplň ji ve Skupině.</div>` : '<div class="preview">Vyber, kam jedete – oblíbenou trasu nebo adresu.</div>';
  if (tp.when === 'pick' && !tp.at) return '<div class="preview">Zadej čas odjezdu – podle něj spočítám, kdy koho vyzvedneš.</div>';
  const cap = capacityHtml();
  if (tp.busy) return cap + `<div class="preview">⏳ Hledám nejrychlejší pořadí ${back ? 'rozvozu' : 'vyzvednutí'}…</div>`;
  if (tp.err) return cap + `<div class="preview warn">${esc(tp.err)}</div>`;
  if (!tp.res) return cap;
  const r = tp.res, r2 = tp.res2;
  const t1 = tp.car2 ? `🚗 Řídí ${esc(M(tp.driver).name)} · obsazeno ${tp.riders.length}/${seatsOf(tp.driver)}` : '';
  const t2 = tp.car2 && r2 ? `🚗 Řídí ${esc(M(tp.car2.driver).name)} · obsazeno ${tp.car2.riders.length}/${seatsOf(tp.car2.driver)}` : '';
  const km = r.km + (r2 ? r2.km : 0);
  const note = back
    ? (tp.log ? 'Rozvoz se zapíše do bilance.' : 'Do bilance se nezapisuje – cesta zpět je už započtená u cesty tam (×2).')
    : (tp.back ? `Do bilance se zapíše <b>${Math.round(r.km * 2)} km</b>${r2 ? ` a <b>${Math.round(r2.km * 2)} km</b>` : ''} (i cesta zpět).` : 'Objížďky kvůli vyzvedávání se řidiči započítají.');
  return `${cap}${carListHtml({ driver: tp.driver, riders: tp.riders }, r, t1)}${r2 ? carListHtml(tp.car2, r2, t2) : ''}
    <div class="preview">🚗 <b>${num(km, 1)} km</b>${r2 ? ' dohromady' : ''} · cca <b>${Math.round(Math.max(r.mins, r2 ? r2.mins : 0))} min</b>.
      <span class="note">${note}</span></div>`;
}

function renderTripSheet() {
  if (!tp || sheetKind !== 'trip') return;
  const sheet = $('#sheet'), sc = sheet.scrollTop;
  const active = document.activeElement;
  const typing = active?.dataset?.place === 'dest' ? active.value : null;
  const keep = ['rtName', 'rtDay', 'rtTime'].map(id => [id, document.getElementById(id)?.value]).filter(([, v]) => v != null); // the save-trip form survives a redraw
  const back = tp.dir === 'back';
  const ms = members(), drv = M(tp.driver), prs = presets().filter(p => p.place);
  const inCar2 = new Set(tp.car2 ? tp.car2.riders : []);
  const others = ms.filter(m => m.id !== tp.driver);
  const noAddr = tp.riders.filter(id => id !== tp.driver && !M(id).place).map(id => M(id).name);
  const needTime = tp.when === 'pick' && !tp.at;
  const over = cars().some(overCap);
  const ready = tp.res && !tp.busy && !tp.err && (tp.riders.length >= 2 || tp.car2) && !needTime && !over && (!tp.car2 || tp.res2);
  const n = tp.riders.length - 1 + (tp.car2 ? tp.car2.riders.length : 0);
  const canLoc = !!grp()?.secret && addrAllowed() && (!meId() || meId() === tp.driver);
  const sendBlock = `<button class="btn outline block" style="margin-top:8px" data-act="tp-share" type="button" aria-expanded="${!!tp.send}">📣 ${tp.send ? 'Skrýt posílání časů' : 'Poslat partě časy'}</button>
    ${tp.send && ready ? sendPanelHtml(tpTrips()) : ''}`;
  const placeBlock = `
    ${prs.length ? `<div class="presets" role="group" aria-label="Oblíbená místa">${prs.map(p => `
      <button class="${tp.dest?.preset === p.id ? 'on' : ''}" data-tp="dest" data-id="${p.id}" type="button">${esc(p.label)}<small>${esc(shortLabel(p.place.label))}</small></button>`).join('')}
    </div>` : ''}
    ${placeFieldHtml('dest', tp.dest && !tp.dest.preset ? tp.dest : null, { label: prs.length ? 'Nebo jiná adresa' : (back ? 'Adresa akce' : 'Adresa cíle') })}`;
  sheet.innerHTML = `${sheetHead(back ? 'Rozvoz domů' : 'Vyrazit')}
  <div class="seg seg2" role="radiogroup" aria-label="Směr">
    <button class="${!back ? 'on' : ''}" data-tp="dir" data-v="to" type="button" role="radio" aria-checked="${!back}">🚗 Tam</button>
    <button class="${back ? 'on' : ''}" data-tp="dir" data-v="back" type="button" role="radio" aria-checked="${back}">🏠 Zpět – rozvoz</button>
  </div>

  <div class="sec">Kdo řídí?</div>
  <div class="chips" role="radiogroup" aria-label="Řidič">${ms.filter(m => m.car).map(m => `
    <button class="chip ${tp.driver === m.id ? 'on' : 'off'}" data-tp="driver" data-id="${m.id}" type="button" role="radio" aria-checked="${tp.driver === m.id}">${av(m)}<span class="nm">${esc(m.name)}</span></button>`).join('')}
  </div>

  ${back ? `
  <div class="sec">Odkud jedete?</div>
  ${placeBlock}
  <div class="chips" style="margin-top:8px"><button class="chip ${tp.from === 'gps' ? 'on' : 'off'}" data-tp="from" data-v="${tp.from === 'gps' ? 'event' : 'gps'}" type="button" aria-pressed="${tp.from === 'gps'}">📍 <span class="nm">Jsme jinde – moje poloha</span></button></div>` : `
  <div class="sec">Odkud</div>
  <div class="chips" role="radiogroup" aria-label="Start">
    <button class="chip ${tp.from === 'home' ? 'on' : 'off'}" data-tp="from" data-v="home" type="button" role="radio" aria-checked="${tp.from === 'home'}" ${drv.place ? '' : 'disabled'}>🏠 <span class="nm">${drv.place ? esc(shortLabel(drv.place.label)) : 'Domov (bez adresy)'}</span></button>
    <button class="chip ${tp.from === 'gps' ? 'on' : 'off'}" data-tp="from" data-v="gps" type="button" role="radio" aria-checked="${tp.from === 'gps'}">📍 <span class="nm">Moje poloha</span></button>
  </div>`}

  <div class="sec"><span>${back ? 'Koho rozvezeš?' : 'Koho vyzvedneš?'}</span><small>${n} ${plural(n, 'člověk', 'lidé', 'lidí')} · v autě ${tp.riders.length}/${seatsOf(tp.driver)}</small></div>
  <div class="chips">${others.map(m => inCar2.has(m.id)
    ? `<span class="chip off car2">${av(m)}<span class="nm">${esc(m.name)}</span><span class="badge">${m.id === tp.car2.driver ? '2. auto – řídí' : '2. auto'}</span></span>`
    : `<button class="chip ${tp.riders.includes(m.id) ? 'on' : 'off'}" data-tp="rider" data-id="${m.id}" type="button" aria-pressed="${tp.riders.includes(m.id)}">${av(m)}<span class="nm">${esc(m.name)}</span>${m.place ? '' : '<span class="badge">bez adresy</span>'}</button>`).join('')}
  </div>
  ${tp.car2 ? `<div class="car2-card"><span>🚗🚗 <b>2. auto řídí ${esc(M(tp.car2.driver).name)}</b> a veze ${esc(tp.car2.riders.filter(id => id !== tp.car2.driver).map(id => M(id).name).join(', ') || 'nikoho')}.</span>
    <button class="link-btn" data-act="tp-unsplit" type="button">Jet jedním autem</button></div>` : ''}
  ${noAddr.length ? `<span class="hint">${esc(noAddr.join(', '))} ${noAddr.length > 1 ? 'nemají' : 'nemá'} adresu – počítám, že ${back ? 'vystoupí' : 'nastoupí'} rovnou u řidiče.</span>` : ''}

  ${back ? '' : `<div class="sec">Kam?</div>${placeBlock}`}

  <div class="sec">Kdy vyrážíte?</div>
  <div class="seg" role="radiogroup" aria-label="Odjezd">${[['now', 'Teď'], ['15', 'Za 15 min'], ['30', 'Za 30 min'], ['pick', 'Jindy']].map(([k, l]) => `
    <button class="${tp.when === k ? 'on' : ''}" data-tp="when" data-v="${k}" type="button" role="radio" aria-checked="${tp.when === k}">${l}</button>`).join('')}
  </div>
  ${tp.when === 'pick' ? `<div class="label-row"><input class="inp" id="tpTime" type="time" step="300" value="${tp.at ? hm(tp.at) : ''}" aria-label="Čas odjezdu"><span class="hint" id="tpDay">${tp.at ? (dayWord(tp.at) ? '→ ' + dayWord(tp.at).trim() : '→ dnes') : 'Zadej čas'}</span></div>` : ''}

  <div class="sec">Do bilance</div>
  ${back ? `<div class="tog"><div id="lblLog"><b>📒 Zapsat rozvoz do bilance</b><small>Zapni, jen když u cesty tam nebylo „i cesta zpět ×2“</small></div>
    <button class="sw2" data-tp="log" role="switch" aria-checked="${tp.log}" aria-labelledby="lblLog" type="button"></button></div>`
  : `<div class="tog"><div id="lblBack"><b>↩️ Počítat i cestu zpět</b><small>Kilometry ×2, jako u oblíbených tras</small></div>
    <button class="sw2" data-tp="back" role="switch" aria-checked="${tp.back}" aria-labelledby="lblBack" type="button"></button></div>`}
  ${!back || tp.log ? `<div class="tog"><div id="lblTNight"><b>🌙 Noční návrat / únava</b><small>×1,2 km</small></div>
    <button class="sw2" data-tp="night" role="switch" aria-checked="${tp.night}" aria-labelledby="lblTNight" type="button"></button></div>
  <div class="tog"><div id="lblTSober"><b>🥤 Řidič na akci nepije</b><small>×1,5 km</small></div>
    <button class="sw2" data-tp="sober" role="switch" aria-checked="${tp.sober}" aria-labelledby="lblTSober" type="button"></button></div>` : ''}

  <div class="sec">Trasa</div>
  ${tp.fixed ? `<div class="fixed-note">📌 Pořadí podle uložené cesty${tp.route ? ` „${esc(tp.route.label)}“` : ''}<button class="link-btn" data-act="tp-unfix" type="button">Seřadit nejrychleji</button></div>` : ''}
  ${tripResultHtml()}
  ${ready && !tp.car2 ? saveRouteHtml() : ''}

  <div class="sec">Navigace</div>
  <div class="tog"><div id="lblNoNav"><b>🧠 Bez navigace – znám cestu</b><small>Žádná mapová appka. Jedeš svojí naučenou nejrychlejší cestou, appka ji počítá na pozadí.</small></div>
    <button class="sw2" data-tp="nonav" role="switch" aria-checked="${tp.nav === 'none'}" aria-labelledby="lblNoNav" type="button"></button></div>
  ${tp.nav === 'none' ? `<span class="hint">${tp.res && tp.res.order.length
    ? `U každého jen klepni <b>✓ ${back ? 'Vysazen(a)' : 'Nastoupil(a)'}</b> – časy dalších zastávek se podle toho posunou a parta je vidí v appce. Kilometry se zapíšou podle nejrychlejší trasy.`
    : 'Kilometry se zapíšou podle nejrychlejší trasy. V cíli klepni na „Dojeli jsme“.'}${canLoc && locPref() ? ' WhoDrives zůstane na obrazovce, takže parta uvidí i tvoji polohu živě.' : ''}</span>` : `
  <div class="seg" role="radiogroup" aria-label="Navigovat v">${NAV_APPS.map(k => `
    <button class="${tp.nav === k ? 'on' : ''}" data-tp="nav" data-v="${k}" type="button" role="radio" aria-checked="${tp.nav === k}">${NAV_NAMES[k]}</button>`).join('')}
  </div>`}
  ${tp.nav !== 'none' && tp.res && tp.res.order.length && needsLegs(tp.nav, tp.res.order.length) ? `<span class="hint">${tp.nav === 'waze'
    ? 'Waze si zastávky z odkazu nevezme (a v appce jde přidat jen jedna). Povedu tě proto po zastávkách'
    : 'Google Maps v mobilu zvládnou jen 3 zastávky. Povedu tě proto po zastávkách'}: po každé zastávce se přepni zpátky do WhoDrives a jedním klepnutím jedeš dál.${tp.nav === 'waze' ? ' Všechny zastávky v jedné navigaci zvládne Mapy.com.' : ''}</span>` : ''}
  ${canLoc ? `<div class="tog" style="margin-top:10px"><div id="lblLoc"><b>📍 Ukázat partě, kde jsem</b><small>Během jízdy uvidí tvoji polohu a kdy u nich budeš. Jen dokud máš WhoDrives otevřené.</small></div>
    <button class="sw2" data-tp="loc" role="switch" aria-checked="${locPref()}" aria-labelledby="lblLoc" type="button"></button></div>` : ''}

  ${ready
    ? (isFuture(tpDep())
      ? `<button class="btn primary" style="margin-top:16px" data-act="plan-trip" type="button">📌 Naplánovat na ${esc(dayWord(tpDep()))}${hm(tpDep())}</button>
         ${sendBlock}
         <span class="hint">Jízda se uloží celé partě. Až budete vyrážet, klepni v liště na „Vyrazit“.</span>`
      : `${tp.nav === 'none'
           ? `<button class="btn primary block" style="margin-top:16px" data-act="start-trip" type="button">▶ ${back ? 'Rozvézt' : 'Vyrazit'} · bez navigace</button>`
           : `<a class="btn primary block" style="margin-top:16px" data-act="start-trip" href="${esc(navUrl(buildTrip()))}" target="_blank" rel="noopener noreferrer">▶ ${back ? 'Rozvézt' : 'Vyrazit'} · ${NAV_NAMES[tp.nav]}</a>`}
         ${sendBlock}
         ${geoPerm === 'granted' ? `<span class="hint ok">📍 ${back ? 'Doma' : 'Po příjezdu'} stačí otevřít appku – jízda se ukončí sama.</span>`
           : geoDenied() ? geoHelpHtml()
           : '<button class="link-btn" data-act="geo-allow" type="button">📍 Povolit polohu, ať se jízda v cíli ukončí sama</button>'}`)
      + (tp.car2 ? `<span class="hint">🚗 Druhé auto se uloží jako naplánovaná jízda – ${esc(M(tp.car2.driver).name)} ji spustí v liště.</span>` : '')
    : `<button class="btn primary" style="margin-top:16px" type="button" disabled>${needTime ? 'Zadej čas odjezdu' : over ? 'Nevejdete se do auta' : back ? '▶ Rozvézt' : '▶ Vyrazit'}</button>`}
  <span class="hint attrib">Trasy a adresy: © Mapy.com</span>`;
  keep.forEach(([id, v]) => { const el = document.getElementById(id); if (el) el.value = v; });
  sheet.scrollTop = sc;
  if (typing != null) { const el = sheet.querySelector('[data-place="dest"]'); if (el) { el.value = typing; el.focus(); } }
}

function splitCars() {
  const seatsA = seatsOf(tp.driver), cands = splitCandidates();
  if (!cands.length) return toast('Nikdo další s autem a uloženou adresou nejede.');
  const B = cands[0], seatsB = seatsOf(B.id);
  const refA = tp.dir === 'back' ? M(tp.driver).place : legEnds(tp.driver).start;
  const refB = B.place;
  // < 0 → lives closer to car 1; people without an address stay with car 1
  const score = id => { const p = M(id).place; return p && refA && refB ? haversine(p, refA) - haversine(p, refB) : -1e9; };
  const rest = tp.riders.filter(id => id !== tp.driver && id !== B.id).sort((x, y) => score(x) - score(y));
  const inA = [], inB = [], left = [];
  for (const id of rest) {
    const aFree = inA.length + 1 < seatsA, bFree = inB.length + 1 < seatsB;
    const prefs = score(id) <= 0 ? [[aFree, inA], [bFree, inB]] : [[bFree, inB], [aFree, inA]];
    const slot = prefs.find(([free]) => free);
    (slot ? slot[1] : left).push(id);
  }
  tp.riders = [tp.driver, ...inA, ...left];
  tp.car2 = { driver: B.id, riders: [B.id, ...inB] };
  planSoon(0);
  toast(left.length ? `${left.map(id => M(id).name).join(', ')} se nevejde ani do dvou aut.` : `Rozděleno: ${B.name} veze ${inB.map(id => M(id).name).join(', ') || 'jen sebe'}.`);
}
function unsplitCars() {
  if (!tp.car2) return;
  tp.riders = [...new Set([...tp.riders, ...tp.car2.riders])];
  tp.car2 = null; tp.res2 = null;
  planSoon(0);
}

function tripClick(t) {
  if (!tp) return;
  const k = t.dataset.tp, id = t.dataset.id;
  if (k === 'dir') {
    if (tp.dir === t.dataset.v) return;
    unsplitCars();
    tp.dir = t.dataset.v;
    if (tp.fixed) tp.fixed.reverse(); // back home: the last one picked up gets off first
    tp.from = tp.dir === 'back' ? 'event' : (M(tp.driver).place ? 'home' : 'gps');
    tp.back = tp.dir === 'to';
    if (tp.from === 'gps' && !tp.gps) locateStart(false);
  }
  if (k === 'driver') {
    unsplitCars();
    tp.driver = id;
    if (!tp.riders.includes(id)) tp.riders.push(id);
    if (tp.dir === 'to') {
      if (tp.from === 'home' && !M(id).place) { tp.from = 'gps'; if (!tp.gps) locateStart(true); }
      else if (M(id).place) tp.from = 'home';
    }
  }
  if (k === 'from') { tp.from = t.dataset.v; if (tp.from === 'gps' && !tp.gps) locateStart(true); }
  if (k === 'rider') tp.riders = tp.riders.includes(id) ? tp.riders.filter(x => x !== id) : [...tp.riders, id];
  if (k === 'dest') { const p = presets().find(x => x.id === id); if (p?.place) { tp.dest = { ...p.place, label: p.label, preset: p.id }; if (tp.dir === 'back') tp.from = 'event'; } }
  if (k === 'back' || k === 'night' || k === 'sober' || k === 'log') { tp[k] = !tp[k]; return renderTripSheet(); }
  if (k === 'loc') { setLocPref(!locPref()); return renderTripSheet(); }
  if (k === 'when') {
    tp.when = t.dataset.v;
    if (tp.when === '15' || tp.when === '30') tp.at = Math.ceil((Date.now() + +tp.when * 60e3) / 300000) * 300000;
    if (tp.when === 'pick' && !tp.at) tp.at = null;
    renderTripSheet();
    if (tp.when === 'pick') { document.getElementById('tpTime')?.focus(); if (!tp.at) return; }
    return planSoon(0);
  }
  if (k === 'nav' || k === 'nonav') {
    tp.nav = k === 'nav' ? t.dataset.v : tp.nav === 'none' ? navAppPref() : 'none';
    try {
      localStorage.setItem('whodrives-plus.nav', tp.nav);
      if (tp.nav !== 'none') localStorage.setItem('whodrives-plus.navApp', tp.nav);
    } catch (e) {}
    return renderTripSheet();
  }
  planSoon();
}

/* ---------- Saved trips: the same way every week ----------
   A saved trip is a favourite route (pr:) that also remembers who drives and whom they pick up, in this
   order. "Tam" plans it as saved, "Zpět" drops everybody off in the reverse order. Optional day + time. */
const DAYS = ['neděle', 'pondělí', 'úterý', 'středa', 'čtvrtek', 'pátek', 'sobota'];
const DAYS_SHORT = ['ne', 'po', 'út', 'st', 'čt', 'pá', 'so'];
const routeWhen = r => (r.day >= 0 ? `${r.day === new Date().getDay() ? 'dnes' : DAYS_SHORT[r.day]}${r.time ? ' ' + r.time : ''}` : r.time ? `v ${r.time}` : '');
const routeLine = p => [M(p.route.driver).name, ...p.route.stops.filter(id => members().some(m => m.id === id)).map(id => M(id).name)].join(' → ') + ' → ' + p.label;
function routeWhenHtml(r = {}, pre = 'f') {
  return `<div class="two">
    <label class="fld"><span>Pravidelně</span><select class="inp" id="${pre}Day"><option value="-1">Kdykoli</option>${[1, 2, 3, 4, 5, 6, 0].map(d => `<option value="${d}" ${r.day === d ? 'selected' : ''}>${DAYS[d]}</option>`).join('')}</select></label>
    <label class="fld"><span>Odjezd</span><input class="inp" id="${pre}Time" type="time" step="300" value="${esc(r.time || '')}"></label>
  </div>`;
}
const routeWhenForm = (pre = 'f') => ({ day: +(document.getElementById(pre + 'Day')?.value ?? -1), time: document.getElementById(pre + 'Time')?.value || '' });
function routeEditHtml(p) {
  const r = p.route, d = M(r.driver);
  return `<div class="sec">Uložená cesta</div>
    <div class="route-edit">${av(d)}<span>${esc(routeLine(p))}</span></div>
    ${routeWhenHtml(r)}
    <span class="hint">Zastávky změníš tak, že cestu naplánuješ znovu (Vyrazit) a uložíš. <button class="link-btn" data-act="route-forget" data-id="${p.id}" type="button">Zapomenout zastávky</button></span>`;
}
function saveRouteHtml() {
  if (!tp.saving) return `<button class="btn outline block" style="margin-top:8px" data-act="tp-saveroute" type="button">⭐ ${tp.route ? 'Uložit znovu (třeba s jiným pořadím)' : 'Uložit celou cestu na příště'}</button>`;
  const old = tp.dest?.preset ? presets().find(p => p.id === tp.dest.preset) : null;
  const h = new Date(tpDep());
  const name = (old && (!old.route || old.route.driver === tp.driver) ? old.label : tp.dest.preset ? `${tp.dest.label} – ${M(tp.driver).name}` : shortLabel(tp.dest.label)).slice(0, 40);
  return `<div class="save-route">
    <b>⭐ Uložit cestu</b>
    <small>${esc(M(tp.driver).name)} řídí a nabere ${esc((tp.dir === 'back' ? [...tp.res.order].reverse() : tp.res.order).map(id => M(id).name).join(' → ') || 'nikoho')}. Příště stačí jedno klepnutí – tam i zpět (rozvoz v opačném pořadí).</small>
    <label class="fld"><span>Název</span><input class="inp" id="rtName" maxlength="40" value="${esc(name)}" placeholder="např. Trénink čtvrtek"></label>
    ${routeWhenHtml({ day: tp.when === 'now' ? h.getDay() : new Date(tpDep()).getDay(), time: tp.when === 'now' ? '' : hm(tpDep()) }, 'rt')}
    <div class="sheet-acts"><button class="btn soft" data-act="tp-saveroute" type="button">Zrušit</button><button class="btn primary" data-act="route-save" type="button">Uložit cestu</button></div>
  </div>`;
}
/** Home: saved trips, today's first. */
function routesHtml() {
  if (!mapsReady()) return '';
  const today = new Date().getDay();
  const list = presets().filter(p => p.route && p.place).sort((a, b) => (b.route.day === today) - (a.route.day === today));
  if (!list.length) return '';
  return `<div class="sec"><span>Uložené cesty</span><small>Jedním klepnutím</small></div>
  <div class="routes">${list.map(p => {
    const r = p.route, isToday = r.day === today, ms = members();
    const people = [r.driver, ...r.stops].filter(id => ms.some(m => m.id === id)).map(id => M(id));
    return `<div class="route-card${isToday ? ' today-route' : ''}">
      <div class="rc-top"><b>${esc(p.label)}</b>${routeWhen(r) ? `<span class="tag${isToday ? ' you' : ''}">${esc(routeWhen(r))}</span>` : ''}</div>
      <div class="rc-path">${people.map((m, i) => `${i ? '<i aria-hidden="true">→</i>' : ''}${av(m)}`).join('')}<i aria-hidden="true">→</i><span class="rc-end" aria-hidden="true">🏁</span></div>
      <small>${esc(people.map(m => m.name).join(' → '))} → ${esc(shortLabel(p.place.label))}</small>
      <div class="rc-acts"><button class="btn sm accent" data-act="route-go" data-id="${p.id}" data-dir="to" type="button">🚗 Tam</button>
        <button class="btn sm soft" data-act="route-go" data-id="${p.id}" data-dir="back" type="button">🏠 Zpět – rozvoz</button></div>
    </div>`;
  }).join('')}</div>`;
}

/* ---------- "Drive everybody home?" card after a trip ---------- */
const RET_KEY = 'whodrives-plus.ret';
function rememberReturn(doc) {
  if (doc.ret) return;
  try { localStorage.setItem(RET_KEY, JSON.stringify({ g: grp().id, driver: doc.driver, riders: doc.riders, dest: { label: doc.label, lat: doc.end.lat, lon: doc.end.lon }, ts: Date.now() })); } catch (e) {}
}
function pendingReturn() {
  try {
    const r = JSON.parse(localStorage.getItem(RET_KEY));
    if (!r || r.g !== grp()?.id || Date.now() - r.ts > 10 * 3600e3) return null;
    if (activeTrips().some(t => t.ret)) return null;
    return r;
  } catch (e) { return null; }
}
function returnCardHtml() {
  const r = pendingReturn();
  if (!r || !mapsReady()) return '';
  return `<section class="card me-card">
    <div class="me-head"><h4>🏠 Rozvézt partu domů?</h4><button class="close-x" data-act="ret-skip" type="button" aria-label="Teď ne">${icons.x}</button></div>
    <p>Až budete odjíždět z „${esc(r.dest.label)}“, appka seřadí, koho vysadíš první, a nastaví navigaci.</p>
    <div class="acts"><button class="btn primary" data-act="ret-plan" type="button">🏠 Naplánovat rozvoz</button></div>
  </section>`;
}

/* ---------- Trips in progress ---------- */
const MY_TRIPS = 'whodrives-plus.mytrips';
const myTrips = () => { try { return new Set(JSON.parse(localStorage.getItem(MY_TRIPS)) || []); } catch (e) { return new Set(); } };
function rememberTrip(id, on) {
  const s = myTrips();
  on ? s.add(id) : s.delete(id);
  try { localStorage.setItem(MY_TRIPS, JSON.stringify([...s].slice(-20))); } catch (e) {}
}
function activeTrips() {
  const g = grp();
  return g && !g.joining ? docsOf(g, 't:').sort((a, b) => b.ts - a.ts) : [];
}

function tripBarsHtml() {
  const me = meId(), org = orgOf();
  // a club / company plans many cars per event: on top only the car I'm in (the event card lists them all)
  return activeTrips().filter(t => !(org && me && t.planned && !t.riders.includes(me))).map(t => {
    const d = M(t.driver), pts = navTargets(t), next = pts[0];
    const pickLeft = t.leg < t.stops.length;
    const total = Math.round(t.km * (t.back ? 2 : 1));
    const nStops = t.stops.length;
    const myStop = t.stops.find(s => s.id === me && me !== t.driver);
    const mine = myStop ? ` · <b>${t.ret ? 'vystoupíš' : 'u tebe'} ${hm(t.dep + myStop.eta * 60e3)}</b>` : '';
    const summary = `${nStops ? `${nStops} ${plural(nStops, 'zastávka', 'zastávky', 'zastávek')} · ` : ''}${total} km`;
    const share = `<button class="btn sm glass" data-act="trip-share" data-id="${t.id}" type="button" aria-label="Poslat partě časy">📣</button>`;
    const cancel = `<button class="btn sm glass" data-act="trip-cancel" data-id="${t.id}" type="button" aria-label="Zrušit jízdu">✕</button>`;
    const navLink = (cls, label, act, tr = t) => `<a class="btn sm ${cls}" href="${esc(navUrl(tr))}" target="_blank" rel="noopener noreferrer" data-act="${act}" data-id="${t.id}">${label}</a>`;
    const noNav = t.nav === 'none';
    if (t.planned) {
      const late = Date.now() - t.dep > 12 * 3600e3;
      // somebody else may have planned it (a club's admin): the driver leaves with their own navigation app
      const mineToDrive = !!me && t.driver === me, go = mineToDrive ? withMyNav(t) : t;
      const pick = mineToDrive ? `<button class="btn sm glass" data-act="nav-choose" type="button" aria-label="Navigace: ${esc(NAV_NAMES[go.nav])}. Změnit">🧭</button>` : '';
      return `<section class="trip-bar planned" aria-label="Naplánovaná jízda">
        <div class="tb-top"><span class="tb-lbl">${late ? '⏰ Jízda se nekonala?' : t.ret ? '🗓 Naplánovaný rozvoz' : '🗓 Naplánovaná jízda'}</span><small>odjezd ${esc(whenText(t.dep))}</small></div>
        <b class="tb-title">${esc(d.name)}${youTag(t.driver)} → ${esc(t.label)}</b>
        <small class="tb-sub">${summary} · ${t.ret ? 'řidič doma' : 'příjezd'} kolem ${hm(t.dep + t.mins * 60e3)}${mine}${mineToDrive ? ` · 🧭 ${esc(NAV_NAMES[go.nav])}` : ''}</small>
        <div class="tb-acts">${go.nav === 'none' ? `<button class="btn sm accent" data-act="trip-go" data-id="${t.id}" type="button">▶ Vyrazit</button>` : navLink('accent', '▶ Vyrazit', 'trip-go', go)}${pick}${share}${cancel}</div>
      </section>`;
    }
    const old = Date.now() - t.ts > 12 * 3600e3;
    const loc = locOf(t.id), driving = myDriveTrip()?.id === t.id;
    const drives = myTrips().has(t.id) || (!!me && t.driver === me);
    const live = driving ? locOwnLine() : loc ? `<div class="tb-loc">${locLine(t, loc)}</div>` : '';
    const where = !driving && loc ? `<button class="btn sm accent" data-act="loc-view" data-id="${t.id}" type="button">🗺 Kde je?</button>` : '';
    const showNext = pickLeft && (t.legs || drives || t.leg > 0);
    const waitsForMe = !!me && t.here?.id === me && Date.now() - t.here.at < HERE_FRESH;
    const sub = waitsForMe ? `🚗 <b>${esc(d.name)} na tebe čeká!</b>`
      : showNext ? `Další zastávka: <b>${esc(next.name)}</b>${mine}`
      : `${summary} · ${t.ret ? 'doma' : 'v cíli'} kolem ${hm(t.dep + t.mins * 60e3)}${mine}`;
    // stop by stop: on the phone that drives, "I'm here" rings the person; one tap marks the stop and moves on to the next one
    const done = t.ret ? 'Vysazeno' : 'Vyzvednuto';
    const cur = pickLeft ? t.stops[t.leg] : null;
    const pinged = cur && t.here?.id === cur.id;
    const hereBtn = drives && cur && !t.ret && !pinged
      ? `<button class="btn sm accent" data-act="here" data-id="${t.id}" data-stop="${cur.id}" type="button">📣 Jsem tu – ${esc(next.name)}</button>` : '';
    const hereLine = drives && pinged ? `<div class="tb-loc">📣 ${esc(next.name)} ví, že čekáš (${agoText(Date.now() - t.here.at)}). Až nastoupí, klepni na ✓.</div>` : '';
    const nextBtn = !pickLeft ? ''
      : drives
        ? (noNav
          ? `<button class="btn sm accent" data-act="trip-next" data-id="${t.id}" data-leg="${t.leg}" type="button">✓ ${t.ret ? 'Vysazen(a)' : 'Nastoupil(a)'}: ${esc(next.name)}</button>`
          : t.legs
          ? `<a class="btn sm ${pinged || t.ret ? 'accent' : 'glass'}" href="${esc(navUrl({ ...t, leg: t.leg + 1 }))}" target="_blank" rel="noopener noreferrer" data-act="trip-next" data-id="${t.id}" data-leg="${t.leg}">✓ ${done} – jet dál</a>`
          : `<button class="btn sm ${pinged || t.ret ? 'accent' : 'glass'}" data-act="trip-next" data-id="${t.id}" data-leg="${t.leg}" type="button">✓ ${t.ret ? 'Vysazen(a)' : 'Nastoupil(a)'}: ${esc(next.name)}</button>`)
        : t.legs ? `<button class="btn sm glass" data-act="trip-next" data-id="${t.id}" data-leg="${t.leg}" type="button">✓ ${done}: ${esc(next.name)}</button>` : '';
    const myIdx = myStop ? t.stops.indexOf(myStop) : -1;
    const etaAt = myStop && myIdx >= t.leg && !t.ret && !waitsForMe
      ? (loc && !loc.done.includes(me) && loc.arr[me] && Date.now() - loc.at < LOC_STALE ? loc.arr[me] : t.dep + myStop.eta * 60e3) : 0;
    const countdown = etaAt ? `<div class="tb-eta" data-eta="${Math.round(etaAt)}" data-live="${loc && loc.arr[me] ? 1 : 0}">${etaText(etaAt, !!(loc && loc.arr[me]))}</div>` : '';
    return `<section class="trip-bar${waitsForMe ? ' waiting' : ''}" aria-label="Probíhající jízda">
      <div class="tb-top"><span class="tb-lbl">${old ? '⏰ Jízda pořád běží' : t.ret ? '🏠 Rozvoz probíhá' : '🚗 Jízda probíhá'}</span><small>${esc(dateLabel(t.ts))}</small></div>
      <b class="tb-title">${esc(d.name)}${youTag(t.driver)} → ${esc(t.label)}</b>
      <small class="tb-sub">${sub}</small>
      ${countdown}
      ${hereLine}
      ${live}
      <div class="tb-acts">
        ${hereBtn}
        ${where || (noNav ? (drives ? navLink('glass', '🗺 Mapa', 'trip-nav') : '') : navLink(hereBtn ? 'glass' : 'accent', 'Navigovat', 'trip-nav'))}
        ${nextBtn}
        <button class="btn sm light" data-act="trip-done" data-id="${t.id}" type="button">🏁 ${t.ret ? 'Hotovo' : 'Dojeli jsme'}</button>
        ${share}${cancel}
      </div>
    </section>`;
  }).join('');
}

function finishTrip(id, auto) {
  const doc = grp()?.docs['t:' + id]?.d;
  if (!doc) return;
  if (locOf(id)) del('loc:' + id);
  if (doc.ret && !doc.log) {
    del('t:' + id); rememberTrip(id, false); render();
    celebrate('done', 'Rozvoz hotový');
    return toast(`🏠 ${auto ? 'Jsi doma – ' : ''}rozvoz hotový. Cesta zpět už je v bilanci.`, { label: 'Vrátit', run: () => { put('t:' + id, doc); rememberTrip(id, true); render(); } });
  }
  rememberReturn(doc);
  const km = Math.max(1, Math.round(doc.km * (doc.back ? 2 : 1)));
  put('r:' + id, { driver: doc.driver, riders: doc.riders, km, label: doc.label, night: doc.night, sober: doc.sober, ts: Date.now(), auto });
  del('t:' + id);
  rememberTrip(id, false);
  if (committed().has(doc.driver)) put('c:' + doc.driver, { on: false });
  render();
  celebrate('done', `${km} km zapsáno`);
  toast(`🏁 ${auto ? 'Jste v cíli – jízda zapsána' : 'Jízda zapsána'} (${km} km).`, {
    label: 'Vrátit', run: () => { del('r:' + id); put('t:' + id, doc); rememberTrip(id, true); render(); }
  });
}

/* ---------- Stop by stop (Waze, or Google Maps with more than 3 stops) ----------
   Waze takes no stops in a link, so its navigation ends at each pickup. When the driver
   switches back to WhoDrives, the next stop is one tap away: a sheet with a big button
   that opens the navigation to it (and marks the stop as done if GPS couldn't tell). */
const legSince = t => t.legAt || t.ts;
/** The driver waits at a stop: the trip says so (the person's open app rings) and their phone gets a notification. */
function sendHere(id, sid, base = null) {
  const doc = base || grp()?.docs['t:' + id]?.d;
  if (!doc || !doc.stops.some(s => s.id === sid)) return null;
  const next = { ...doc, here: { id: sid, at: Date.now() } };
  put('t:' + id, next);
  scheduleSync(0);
  notify([sid], { t: `🚗 ${M(doc.driver).name} je tu!`, b: 'Čeká na tebe. Můžeš jít ven.', tag: 'here-' + id, urgent: true });
  return next;
}
/** A trip has started or is planned: everyone picked up gets their own time. */
function notifyTrip(t, planned) {
  const d = M(t.driver).name;
  t.stops.forEach(s => {
    const at = t.dep + s.eta * 60e3;
    notify([s.id], planned
      ? { t: `📌 ${d} tě ${t.ret ? 'odveze domů' : 'vyzvedne'} ${whenText(at)}`, b: `${t.label} · ${settings().title}`, tag: 'trip-' + t.ts }
      : { t: t.ret ? `🏠 ${d} rozváží domů` : `🚗 ${d} vyráží`, b: `${t.ret ? 'U tebe' : 'U tebe'} kolem ${hm(at)} · ${t.label}`, tag: 'trip-' + t.ts, urgent: true });
  });
}
function advanceLeg(id, by = 1, from = null) {
  const doc = grp()?.docs['t:' + id]?.d;
  if (!doc || (from !== null && doc.leg !== from)) return null; // a stale button or a double tap: nothing to do
  const leg = Math.max(0, Math.min(doc.leg + by, doc.stops.length));
  if (leg === doc.leg) return null;
  const next = { ...doc, leg, legAt: Date.now() };
  if (by === 1 && !doc.planned) {
    // what the driver says is the truth: this stop is now, the next ones follow the fastest route from here
    const s = doc.stops[leg - 1];
    if (s) next.dep = Math.round(Date.now() - s.eta * 60e3);
  }
  put('t:' + id, next);
  return next;
}
function legTarget(t, i) {
  return i < t.stops.length
    ? { name: M(t.stops[i].id).name, at: t.dep + t.stops[i].eta * 60e3, stop: true }
    : { name: t.label, at: t.dep + t.mins * 60e3, stop: false };
}
function openNextStop(id, arrived) {
  const t = activeTrips().find(x => x.id === id);
  if (!t || !t.legs) return;
  render();
  const noNav = t.nav === 'none', app = noNav ? '' : ' · ' + NAV_NAMES[t.nav], done = t.ret ? 'Vysazeno' : 'Vyzvednuto';
  const nav = (trip, cls, act, label) => legLink(trip, cls + ' block', act, label, t.leg);
  const line = n => `<p class="hint lead">${n.stop ? 'Další zastávka' : t.ret ? 'Teď už jen domů' : 'Teď už jen do cíle'}: <b>${esc(n.name)}</b>${n.at > Date.now() ? ` · podle plánu ${hm(n.at)}` : ''}</p>`;
  if (arrived) { // GPS saw us at the stop and the leg has already moved on
    const ps = t.stops[t.leg - 1], prev = M(ps.id).name;
    openSheetShell(`${sheetHead(`✓ ${done}: ${prev}`)}
      ${!t.ret && t.here?.id === ps.id ? `<p class="hint ok">📣 ${esc(prev)} dostal(a) zprávu, že jsi na místě.</p>` : ''}
      ${line(legTarget(t, t.leg))}
      <div class="next-acts">
        ${nav(t, 'primary', 'next-go', noNav ? '👍 Jedu dál' : `▶ Navigovat dál${app}`)}
        <button class="link-btn center muted" data-act="leg-undo" data-id="${t.id}" type="button">Ještě ne – vrátit zpět</button>
      </div>`, 'next');
    return;
  }
  const cs = t.stops[t.leg], cur = M(cs.id).name;
  openSheetShell(`${sheetHead(t.ret ? `Je ${cur} doma?` : `Je ${cur} v autě?`)}
    ${line(legTarget(t, t.leg + 1))}
    <div class="next-acts">
      ${nav({ ...t, leg: t.leg + 1 }, 'primary', 'trip-next', noNav ? '✓ Ano – jedu dál' : `✓ Ano – navigovat dál${app}`)}
      ${!t.ret && t.here?.id !== cs.id ? `<button class="btn outline block" data-act="here" data-id="${t.id}" data-stop="${cs.id}" type="button">📣 Ještě ne – dát vědět, že jsem tu</button>` : ''}
      ${nav(t, 'outline', 'next-go', noNav ? 'Ještě ne' : 'Ještě ne – zpátky do navigace')}
    </div>`, 'next');
}

let arrivalBusy = false;
const AWAY_KEY = 'whodrives-plus.away';
async function checkArrival(away = 0) {
  if (arrivalBusy || document.visibilityState !== 'visible') return;
  const mine = myTrips();
  if (!activeTrips().some(t => mine.has(t.id) && !t.planned)) return; // only the phone that started the trip decides
  arrivalBusy = true;
  try {
    const pos = await currentPos();
    for (const t of activeTrips()) {
      if (!mine.has(t.id) || t.planned) continue;
      const other = $('#app').classList.contains('open') && sheetKind !== 'next'; // don't take over a sheet in use
      if (t.legs && t.leg < t.stops.length) {
        const s = t.stops[t.leg];
        if (pos && Date.now() - legSince(t) >= 60e3 && haversine(pos, s) <= 250) {
          const moved = advanceLeg(t.id);
          if (moved && !t.ret && t.here?.id !== s.id) sendHere(t.id, s.id, moved);
          if ((away || sheetKind === 'next') && !other) return openNextStop(t.id, true);
          render();
          toast(`✓ ${t.ret ? 'Vysazeno' : 'Vyzvednuto'}: ${M(s.id).name}. Navigace na další zastávku je připravená.`);
          return;
        }
        // back from the navigation app (its route ended at the stop) and GPS can't confirm: ask, one tap either way
        if (away >= 90e3 && away < 3 * 3600e3 && !other) return openNextStop(t.id, false);
        continue;
      }
      if (pos && Date.now() - t.ts >= 3 * 60e3 && haversine(pos, t.end) <= 400) finishTrip(t.id, true);
    }
  } finally { arrivalBusy = false; }
}
function startTripWatch() {
  // how long WhoDrives was out of sight, also across a reload (phones may restart a web app left in the background)
  const markAway = () => { try { localStorage.setItem(AWAY_KEY, String(Date.now())); } catch (e) {} };
  const awayFor = () => { // read once: the next return counts from the next time we leave
    try { const v = +localStorage.getItem(AWAY_KEY); localStorage.removeItem(AWAY_KEY); return v ? Date.now() - v : 0; } catch (e) { return 0; }
  };
  document.addEventListener('visibilitychange', () => {
    updateLocShare();
    if (document.visibilityState === 'hidden') return markAway();
    const away = awayFor();
    setTimeout(() => checkArrival(away), 800);
  });
  window.addEventListener('pagehide', markAway);
  setInterval(() => checkArrival(), 45000);
  setInterval(updateLocShare, 15000);
  const away = document.visibilityState === 'visible' ? awayFor() : 0;
  setTimeout(() => checkArrival(away), 1500);
}

/* ---------- Live position of the driver during a trip ----------
   The driver's phone sends its position (end-to-end encrypted like everything else) as doc loc:<trip id>
   while WhoDrives is open on its screen, and keeps the screen on. A web app gets no GPS in the background,
   so when the driver switches to a navigation app the others see the last position and how old it is.
   Each update also carries arrival times worked out by Mapy.com (one route call per ~90 s for everybody). */
const LOC_PREF = 'whodrives-plus.shareLoc';
const LOC_EVERY = 20e3, LOC_ROUTE_EVERY = 90e3, LOC_STALE = 3 * 60e3;
const locPref = () => { try { return localStorage.getItem(LOC_PREF) !== '0'; } catch (e) { return true; } };
function setLocPref(on) { try { localStorage.setItem(LOC_PREF, on ? '1' : '0'); } catch (e) {} }
let locWatch = null, locBusy = false, locSent = null, wakeLock = null, locSheetTrip = null, locPoll = null;

const locOf = id => { const v = grp()?.docs['loc:' + id]; return v && !v.del && v.d ? v.d : null; };

/** The running trip this phone drives (or started, if it hasn't said who it is). Only shared, encrypted groups. */
function myDriveTrip() {
  const g = grp();
  if (!g?.secret || g.joining || !addrAllowed(g)) return null;
  const me = meId(), mine = myTrips();
  return activeTrips().find(t => !t.planned && (me ? t.driver === me : mine.has(t.id))) || null;
}

async function keepScreenOn(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { const w = wakeLock; wakeLock = null; await w.release(); }
  } catch (e) { wakeLock = null; }
}

/** Start/stop sending; called after every render, on visibility changes and periodically. */
function updateLocShare() {
  const t = myDriveTrip();
  const on = !!t && locPref() && document.visibilityState === 'visible' && 'geolocation' in navigator;
  if (on && locWatch == null) {
    locWatch = navigator.geolocation.watchPosition(p => { onLocFix(p).catch(() => {}); }, geoFailed, { enableHighAccuracy: true, maximumAge: 10000, timeout: 60000 });
    keepScreenOn(true);
  } else if (!on && locWatch != null) {
    navigator.geolocation.clearWatch(locWatch);
    locWatch = null; locSent = null;
    keepScreenOn(false);
  }
  tidyLocs();
}

/** Positions of trips that have ended are removed by whichever phone notices first. */
function tidyLocs() {
  const g = grp();
  if (!g || g.joining) return;
  const live = new Set(activeTrips().filter(t => !t.planned).map(t => t.id));
  for (const l of docsOf(g, 'loc:')) if (!live.has(l.id) && Date.now() - l.at > 10 * 60e3) del('loc:' + l.id);
}

async function onLocFix(p) {
  const t = myDriveTrip();
  if (!t || !locPref() || locBusy) return;
  const pos = { lat: p.coords.latitude, lon: p.coords.longitude }, now = Date.now();
  const moved = locSent ? haversine(locSent.pos, pos) : Infinity;
  if (locSent && now - locSent.at < LOC_EVERY && moved < 300) return; // every 20 s, sooner after a bigger move
  locBusy = true;
  try {
    const prev = locOf(t.id);
    // pickups already behind us: finished legs, or we came within 200 m (and so everything before it)
    const done = new Set(prev?.by === t.driver ? prev.done : []);
    t.stops.forEach((s, i) => { if (i < (t.leg || 0) || haversine(pos, s) <= 200) done.add(s.id); });
    const last = t.stops.reduce((k, s, i) => (done.has(s.id) ? i : k), -1);
    t.stops.forEach((s, i) => { if (i < last) done.add(s.id); });
    const left = t.stops.filter(s => !done.has(s.id));
    const reached = !t.ret && t.stops.find(s => haversine(pos, s) <= 150 && !(prev?.done || []).includes(s.id) && t.here?.id !== s.id);
    if (reached) sendHere(t.id, reached.id);
    let arr = prev?.arr || {}, etaAt = prev?.etaAt || 0;
    if (now - etaAt > LOC_ROUTE_EVERY || moved > 2000 || left.length !== t.stops.length - (prev?.done || []).length) {
      try {
        const r = await routeM(pos, t.end, left);
        const parts = Array.isArray(r.parts) ? r.parts : [];
        let cum = 0;
        arr = {};
        left.forEach((s, i) => { cum += +parts[i]?.duration || 0; arr[s.id] = now + cum * 1000; });
        arr.end = now + (+r.duration) * 1000;
        etaAt = now;
      } catch (e) { /* keep the last estimate */ }
    }
    if (!myDriveTrip() || !locPref()) return; // trip ended or sharing switched off meanwhile
    put('loc:' + t.id, { lat: pos.lat, lon: pos.lon, acc: p.coords.accuracy, at: now, by: t.driver, done: [...done], arr, etaAt });
    locSent = { pos, at: now };
  } finally { locBusy = false; }
}

const agoText = ms => (ms < 60e3 ? 'teď' : ms < 3600e3 ? `před ${Math.round(ms / 60e3)} min` : 'před víc než hodinou');
const minsTo = t => Math.max(0, Math.round((t - Date.now()) / 60e3));
const kmText = m => (m < 950 ? `${Math.max(50, Math.round(m / 50) * 50)} m` : `${num(m / 1000, m < 9500 ? 1 : 0)} km`);

/** What the waiting person wants to know: how far, when, how fresh. */
function locInfo(t, loc) {
  const me = meId(), age = Date.now() - loc.at;
  const myStop = me && me !== t.driver ? t.stops.find(s => s.id === me) : null;
  const waiting = !!myStop && !loc.done.includes(me);
  const target = waiting ? myStop : t.end;
  return { d: M(t.driver), age, stale: age > LOC_STALE, waiting, myStop, target, dist: haversine(loc, target), at: waiting ? loc.arr[me] : loc.arr.end };
}
function locLine(t, loc) {
  const i = locInfo(t, loc), name = esc(i.d.name);
  if (i.stale) return `📍 Poslední poloha ${agoText(i.age)} – ${name} má asi otevřenou navigaci.`;
  const when = i.at ? (i.at > Date.now() ? `asi v <b>${hm(i.at)}</b> (za ${minsTo(i.at)} min)` : '<b>každou chvíli</b>') : '';
  return i.waiting
    ? `📍 ${name} je ${kmText(i.dist)} od tebe${when ? ` • u tebe ${when}` : ''}`
    : `📍 ${t.ret ? 'Domů' : 'V cíli'} ${when || `– zbývá ${kmText(i.dist)}`}`;
}
/** The driver's own line in the trip bar. */
function locOwnLine() {
  if (locPref() && geoDenied()) return `<div class="tb-loc">📍 Poloha je v telefonu zakázaná, takže tě parta nevidí. <button class="link-btn" data-act="geo-help" type="button">Jak ji zapnout</button></div>`;
  return locPref()
    ? `<div class="tb-loc">📍 Parta vidí, kde jsi, dokud máš WhoDrives otevřené. <button class="link-btn" data-act="loc-off" type="button">Vypnout</button></div>`
    : `<div class="tb-loc">📍 Polohu partě neukazuješ. <button class="link-btn" data-act="loc-on" type="button">Ukázat</button></div>`;
}

const asciiInitial = s => String(s || '').normalize('NFD').replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || 'R';
function locMapUrl(t, loc, i) {
  const key = (window.WHODRIVES_CONFIG || {}).mapyKey;
  const mk = (color, label, p) => 'markers=' + encodeURIComponent(`color:${color};size:normal;label:${label};${p.lon},${p.lat}`);
  const q = ['width=340', 'height=210', 'scale=2', 'padding=36', 'mapset=basic', 'lang=cs', 'format=webp', // ~90 kB instead of ~280 kB png; logo and © are in the image
    mk('#FF6B00', asciiInitial(i.d.name), loc), mk(i.waiting ? '#1E824C' : '#111111', i.waiting ? 'Ty' : 'C', i.target)];
  if (i.dist < 300) q.push('zoom=16'); // don't zoom to the street corner when they're almost there
  return `${MAPY_API}/static/map?${q.join('&')}&apikey=${encodeURIComponent(key)}`;
}

function openLocSheet(id) {
  locSheetTrip = id;
  openSheetShell(`${sheetHead('Kde je řidič?')}<div id="locBox"></div>
    <div class="sheet-acts"><button class="btn soft" data-act="close-modal" type="button">Zavřít</button></div>`, 'loc');
  renderLocSheet();
  clearInterval(locPoll);
  locPoll = setInterval(() => {
    if (sheetKind !== 'loc') { clearInterval(locPoll); locPoll = null; return; }
    if (document.visibilityState === 'visible') scheduleSync(0); // fresher than the usual 20 s while watching
    renderLocSheet();
  }, 10000);
}
function renderLocSheet() {
  const box = document.getElementById('locBox');
  if (!box || sheetKind !== 'loc') return;
  const t = activeTrips().find(x => x.id === locSheetTrip), loc = t && locOf(t.id);
  if (!t || !loc) { box.innerHTML = '<p class="hint lead">Jízda už skončila, nebo řidič polohu teď nesdílí.</p>'; return; }
  const i = locInfo(t, loc), name = esc(i.d.name);
  const h = document.getElementById('sheetTitle');
  if (h) h.textContent = `Kde je ${i.d.name}?`;
  const src = locMapUrl(t, loc, i), img = box.querySelector('img.loc-map');
  const facts = `
    <div><b>${kmText(i.dist)}</b><small>${i.waiting ? 'od tebe' : t.ret ? 'od domova' : 'do cíle'} vzdušnou čarou</small></div>
    <div><b>${i.at ? (i.at > Date.now() ? hm(i.at) : 'teď') : '–'}</b><small>${i.waiting ? 'u tebe' : t.ret ? 'doma' : 'v cíli'}${i.at && i.at > Date.now() ? ` • za ${minsTo(i.at)} min` : ''}</small></div>
    <div class="${i.stale ? 'neg' : ''}"><b>${agoText(i.age)}</b><small>poslední poloha</small></div>`;
  const note = i.stale
    ? `<p class="hint">${name} má nejspíš otevřenou navigaci. Poloha se obnoví, až se vrátí do WhoDrives.</p>`
    : '<p class="hint">Obnovuje se samo, dokud má řidič WhoDrives otevřené.</p>';
  if (img && img.getAttribute('src') === src) { // same spot: only refresh the numbers, keep the image
    box.querySelector('.loc-facts').innerHTML = facts;
    box.querySelector('.loc-note').innerHTML = note;
    return;
  }
  box.innerHTML = `
    <div class="loc-mapbox"><img class="loc-map" src="${esc(src)}" width="340" height="210" alt="Mapa: kde je ${name}" referrerpolicy="strict-origin">
      <span class="loc-noimg">Mapu se teď nepodařilo načíst.</span></div>
    <div class="loc-facts">${facts}</div>
    <div class="loc-note">${note}</div>
    <div class="loc-acts">
      <a class="btn outline" href="https://mapy.com/fnc/v1/showmap?mapset=basic&center=${loc.lon},${loc.lat}&zoom=16&marker=true" target="_blank" rel="noopener noreferrer">🗺 Otevřít v Mapy.com</a>
      ${i.d.phone ? `<a class="btn outline" href="tel:${esc(i.d.phone)}">📞 Zavolat řidiči</a>` : ''}
    </div>`;
}
// a map that doesn't load (offline, credits used up) gets a plain note instead of a broken image
document.addEventListener('error', e => {
  if (e.target?.classList?.contains('loc-map')) e.target.closest('.loc-mapbox')?.classList.add('noimg');
}, true);

const goodTrip = t => t.nav === 'none'
  ? `🚗 Šťastnou cestu! ${t.stops.length ? `U každého klepni ✓, až ${t.ret ? 'vystoupí' : 'nastoupí'} – časy ostatním se posunou samy.` : 'V cíli klepni na „Dojeli jsme“.'}`
  : t.legs && t.stops.length
  ? '🚗 Šťastnou cestu! Po každé zastávce se přepni do WhoDrives – další spustíš jedním klepnutím.'
  : '🚗 Šťastnou cestu! V cíli otevři appku a jízda se zapíše sama.';

/* ---------- Actions (merged into app.js actions) ---------- */
const mapActions = {
  'trip': () => openTripSheet(),
  'place-pick': t => {
    const fid = t.dataset.f, it = placeResults[fid]?.[+t.dataset.i];
    if (it) pickPlace(fid, it);
  },
  'place-clear': t => {
    const fid = t.dataset.f;
    placeState[fid] = null;
    refreshPlace(fid);
    document.querySelector(`[data-place="${fid}"]`)?.focus();
  },
  'place-gps': async t => {
    const fid = t.dataset.f;
    t.disabled = true; t.textContent = '📍 Zjišťuji polohu…';
    const p = await currentPos({ prompt: true });
    if (!p) {
      if (geoDenied()) return toast('Poloha je zakázaná – návod, jak ji zapnout, je pod adresou.');
      t.disabled = false; t.textContent = '📍 Použít moji aktuální polohu';
      return toast('Polohu se teď nepodařilo zjistit – napiš adresu, nebo to zkus venku.');
    }
    let label = 'Moje poloha';
    try { label = await reverseGeocode(p); } catch (e) {}
    placeState[fid] = { label, lat: p.lat, lon: p.lon };
    refreshPlace(fid);
  },
  'geo-allow': async () => {
    const p = await currentPos({ prompt: true });
    toast(p ? '📍 Díky! V cíli stačí otevřít appku.' : geoDenied() ? 'Poloha je zakázaná – návod je přímo pod tlačítkem.' : 'Poloha není povolená – v cíli pak klepni na „Dojeli jsme“.');
    renderTripSheet();
  },
  'geo-help': () => openGeoSheet(),
  // after the phone's settings were changed (or the browser asks again): try once more
  'geo-retry': async t => {
    const fid = t.dataset.f;
    t.disabled = true;
    const p = await currentPos({ prompt: true });
    t.disabled = false;
    if (!p) return toast(geoDenied() ? 'Poloha je pořád zakázaná – projdi kroky výše a zkus to znovu.' : 'Polohu se teď nepodařilo zjistit – zkus to venku.');
    if (geoPerm !== 'granted') geoPerm = 'granted';
    geoChanged();
    if (fid && document.getElementById('pf-' + fid)) {
      let label = 'Moje poloha';
      try { label = await reverseGeocode(p); } catch (e) {}
      placeState[fid] = { label, lat: p.lat, lon: p.lon };
      refreshPlace(fid);
    }
    toast('📍 Poloha je povolená. Díky!');
  },
  'start-trip': () => {
    if (!tp?.res) return;
    const id = tp.id, trip = buildTrip(), trip2 = buildTrip2();
    put('t:' + id, trip);
    if (trip2) put('t:' + rid(), trip2);
    notifyTrip(trip, false); if (trip2) notifyTrip(trip2, true);
    if (tp.dir === 'back') try { localStorage.removeItem(RET_KEY); } catch (e) {}
    rememberTrip(id, true);
    // let the browser follow the link first, then tidy up the UI
    setTimeout(() => { closeSheet(); tab = 'home'; render(); toast(goodTrip(trip)); }, 80);
  },
  'trip-nav': () => {},
  'tp-share': () => {
    if (!tp?.res) return;
    tp.send = !tp.send; sendSent = new Set();
    renderTripSheet();
    if (tp.send) requestAnimationFrame(() => document.querySelector('#sheet .send-panel')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  },
  'send-mark': t => { sendSent.add(t.dataset.id); t.closest('.send-row')?.classList.add('sent'); }, // the link itself opens the message
  'send-addphone': t => {
    const box = document.getElementById('sa-' + t.dataset.id);
    if (!box) return;
    box.innerHTML = `<input class="inp sm" id="sp-${t.dataset.id}" type="tel" inputmode="tel" autocomplete="off" maxlength="20" placeholder="777 123 456" aria-label="Telefon pro ${esc(M(t.dataset.id).name)}">
      <button class="btn sm primary" data-act="send-savephone" data-id="${t.dataset.id}" type="button">Uložit</button>`;
    document.getElementById('sp-' + t.dataset.id).focus();
  },
  'send-savephone': t => {
    const id = t.dataset.id, el = document.getElementById('sp-' + id), doc = grp().docs['m:' + id]?.d;
    if (!el || !doc || !addrAllowed()) return;
    const ph = parsePhone(el.value);
    if (ph.error || !ph.phone) { el.classList.add('bad'); el.focus(); return toast(ph.error || 'Zadej číslo.'); }
    put('m:' + id, { ...doc, phone: ph.phone });
    refreshSend();
    toast(`📞 Uloženo: ${doc.name} – ${phoneLocal(ph.phone)}`);
  },
  'send-all': () => shareAll(sheetKind === 'trip' && tp ? tpTrips() : sendTrips || []),
  'tp-split': () => tp && splitCars(),
  'tp-unsplit': () => tp && unsplitCars(),
  'ret-plan': () => { const r = pendingReturn(); if (r) openTripSheet({ dir: 'back', driver: r.driver, riders: r.riders, dest: { ...r.dest, preset: null } }); },
  'ret-skip': () => { try { localStorage.removeItem(RET_KEY); } catch (e) {} render(); },
  'trip-share': t => { const doc = grp().docs['t:' + t.dataset.id]?.d; if (doc) shareTrip(doc); },
  'plan-trip': () => {
    if (!tp?.res) return;
    const trip = buildTrip({ planned: true }), trip2 = buildTrip2();
    put('t:' + tp.id, trip);
    if (trip2) put('t:' + rid(), trip2);
    notifyTrip(trip, true); if (trip2) notifyTrip(trip2, true);
    if (tp.dir === 'back') try { localStorage.removeItem(RET_KEY); } catch (e) {}
    closeSheet(); tab = 'home'; render();
    toast(`📌 Naplánováno na ${dayWord(trip.dep)}${hm(trip.dep)}${trip2 ? ' (2 auta)' : ''}. Pošli partě časy.`, { label: 'Poslat', run: () => shareTrip(trip, trip2) });
  },
  'trip-go': t => {
    const id = t.dataset.id, raw = grp().docs['t:' + id]?.d;
    if (!raw) return;
    const doc = raw.driver === meId() ? withMyNav(raw) : raw;
    put('t:' + id, { ...doc, planned: false, ts: Date.now(), dep: Date.now() });
    notifyTrip({ ...doc, dep: Date.now() }, false);
    rememberTrip(id, true);
    setTimeout(() => { render(); toast(goodTrip(doc)); }, 80);
  },
  'nav-choose': () => openSheetShell(`${sheetHead('Čím navigovat')}
    <p class="hint lead">Platí pro tvoje jízdy na tomhle telefonu, i ty, které ti naplánoval někdo jiný.</p>
    <div class="list">${[...NAV_APPS, 'none'].map(k => `<button class="row row-btn" data-act="nav-pick" data-v="${k}" type="button">
      <span class="main"><b>${k === 'none' ? '🚫 Bez navigace' : '🧭 ' + NAV_NAMES[k]}</b>${k === 'waze' ? '<small>Waze neumí víc zastávek najednou – povede tě po jedné</small>' : k === 'none' ? '<small>Cestu znáš, appka jen hlídá časy vyzvednutí</small>' : ''}</span>
      ${navPref() === k ? '<span class="tag ok">✓</span>' : ''}</button>`).join('')}</div>`, 'nav'),
  'nav-pick': t => {
    const v = t.dataset.v;
    try { localStorage.setItem('whodrives-plus.nav', v); if (v !== 'none') localStorage.setItem('whodrives-plus.navApp', v); } catch (e) {}
    closeSheet(); render();
    toast(`🧭 Navigace: ${NAV_NAMES[v]}`);
  },
  // also a link (opens the navigation to the next stop): let the browser follow it first, then redraw
  'trip-next': t => {
    if (!advanceLeg(t.dataset.id, 1, t.dataset.leg === undefined ? null : +t.dataset.leg)) return;
    setTimeout(() => { if (sheetKind === 'next') closeSheet(); render(); }, 80);
  },
  'next-go': () => setTimeout(() => { if (sheetKind === 'next') closeSheet(); }, 80),
  'leg-undo': t => {
    if (!advanceLeg(t.dataset.id, -1)) return;
    closeSheet(); render();
    toast('↩︎ Vráceno – zastávka pořád čeká.');
  },
  'trip-done': t => finishTrip(t.dataset.id, false),
  'here': t => {
    const id = t.dataset.id, doc = grp().docs['t:' + id]?.d, sid = t.dataset.stop;
    if (!sendHere(id, sid)) return;
    if (sheetKind === 'next') closeSheet();
    render(); sfx.pop(); buzz(25);
    const m = M(sid), dn = M(doc.driver).name;
    toast(m.push?.length ? `📣 ${m.name} dostal(a) upozornění na mobil.` : `📣 ${m.name} to uvidí v appce – upozornění na mobil zapnuté nemá.`, m.phone ? {
      label: 'Poslat i SMS', run: () => { location.href = smsHref(m.phone, `🚗 Jsem před domem, můžeš jít ven. (${dn}, WhoDrives)`); }
    } : undefined);
  },
  'route-forget': t => {
    const p = presets().find(x => x.id === t.dataset.id);
    if (!p?.route || !confirm(`Zapomenout zastávky u „${p.label}“? Trasa zůstane mezi oblíbenými.`)) return;
    const { route, id, k, ...rest } = p;
    put('pr:' + p.id, rest); closeSheet(); render(); toast('Zastávky zapomenuté.');
  },
  'tp-unfix': () => { if (!tp) return; tp.fixed = null; tp.route = null; planSoon(0); },
  'tp-saveroute': () => {
    if (!tp) return;
    tp.saving = !tp.saving; renderTripSheet();
    if (tp.saving) requestAnimationFrame(() => { const el = document.getElementById('rtName'); el?.scrollIntoView({ block: 'center', behavior: 'smooth' }); });
  },
  'route-save': () => {
    if (!tp?.res || tp.car2) return;
    const label = (document.getElementById('rtName')?.value || '').trim().slice(0, 40);
    if (!label) return fieldError('rtName', 'Pojmenuj cestu, třeba „Trénink čtvrtek“.');
    const back = tp.dir === 'back';
    const picked = back ? [...tp.res.order].reverse() : tp.res.order; // saved as the way there
    const stops = [...picked, ...tp.riders.filter(id => id !== tp.driver && !picked.includes(id))];
    const when = routeWhenForm('rt');
    const dest = tp.dest; // the event place (there: the destination, back: where we leave from)
    const old = tp.dest?.preset ? presets().find(p => p.id === tp.dest.preset) : null;
    const reuse = old && (!old.route || old.route.driver === tp.driver); // same place, same driver: update it instead of a twin
    const key = reuse ? 'pr:' + old.id : 'pr:' + rid();
    put(key, { label, km: reuse ? old.km : Math.max(1, Math.round(tp.res.km * 2)), order: reuse ? old.order : Date.now(),
      place: { label: dest.preset ? (old?.place?.label || dest.label) : dest.label, lat: dest.lat, lon: dest.lon }, route: { driver: tp.driver, stops, ...when } });
    tp.saving = false; tp.fixed = back ? [...stops].reverse() : stops; tp.route = { label };
    renderTripSheet(); sfx.pop();
    toast(`⭐ Cesta „${label}“ je uložená – najdeš ji na Přehledu, tam i zpět.`);
  },
  'route-go': t => {
    const p = presets().find(x => x.id === t.dataset.id);
    if (!p?.route || !p.place) return;
    const r = p.route, ms = members(), ok = id => ms.some(m => m.id === id);
    const stops = r.stops.filter(ok), dir = t.dataset.dir === 'back' ? 'back' : 'to';
    let at = null;
    if (r.time && dir === 'to' && r.day === new Date().getDay()) {
      const [h, mi] = r.time.split(':').map(Number), d = new Date(); d.setHours(h, mi, 0, 0);
      if (isFuture(d.getTime())) at = d.getTime();
    }
    openTripSheet({ dir, driver: ok(r.driver) ? r.driver : undefined, riders: stops, dest: { ...p.place, label: p.label, preset: p.id },
      fixed: dir === 'back' ? [...stops].reverse() : stops, route: { label: p.label }, at });
  },
  'loc-view': t => openLocSheet(t.dataset.id),
  'loc-off': () => {
    setLocPref(false);
    const t = myDriveTrip();
    if (t && locOf(t.id)) del('loc:' + t.id);
    updateLocShare(); render();
    toast('📍 Polohu už partě neukazuješ.');
  },
  'loc-on': () => { setLocPref(true); render(); toast('📍 Parta teď vidí, kde jsi. Nech WhoDrives otevřené.'); },
  'trip-cancel': t => {
    const id = t.dataset.id, doc = grp().docs['t:' + id]?.d;
    if (!doc || !confirm('Zrušit probíhající jízdu? Do bilance se nic nezapíše.')) return;
    del('t:' + id); if (locOf(id)) del('loc:' + id); rememberTrip(id, false); render();
    toast('Jízda zrušena.', { label: 'Vrátit', run: () => { put('t:' + id, doc); render(); } });
  }
};
