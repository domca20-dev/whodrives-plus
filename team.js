'use strict';
/* =====================================================================
   WhoDrives Tým – clubs & companies (pilot; loaded after fun.js, before app.js)
   A group whose settings say org: 'club' | 'firm' gets a third interface on top of the same data:
   - events ("e:<id>": a match, a shift): where and when everybody has to be
   - attendance ("a:<event id><member id>"): who comes and who can take a car, one small doc per
     person, so fourteen people answering at once never overwrite each other
   - the split: as few cars as possible, drivers picked by the km balance (who drove least goes
     first), passengers put where the detour is smallest, pickup order and times from Mapy.com.
     The result is ordinary planned trips ("t:"), so navigation, notifications, live position
     and logging into the balance work as everywhere else.
   - companies: nobody pays anybody; the app adds up what the company owes each driver (km × rate)
   ===================================================================== */

const ORG = {
  club: { icon: '🏟', name: 'Klub', kind: 'Klub', ev: 'akce', evNew: 'Nová akce', evTitle: 'např. Zápas – SK Letňany', sec: 'Nejbližší akce', people: 'hráči' },
  firm: { icon: '🏢', name: 'Firma', kind: 'Firma', ev: 'svoz', evNew: 'Nový svoz', evTitle: 'např. Ranní svoz do kanceláře', sec: 'Nejbližší svozy', people: 'zaměstnanci' },
};
const EV_ID = 8;           // event ids are 8 chars, so "event id + member id" fits the 24-char key limit
const EV_BUFFER = 5;       // minutes to spare before the event starts
const EV_KEEP = 6 * 3600e3; // an event stays on the home screen this long after it started
const orgOf = (g = grp()) => { const o = g?.docs.settings?.d?.org; return ORG[o] ? o : ''; };
const orgInfo = () => ORG[orgOf()] || ORG.club;

/* ---------- Data ---------- */
const eventsAll = () => docsOf(grp(), 'e:').sort((a, b) => a.at - b.at);
const eventsUpcoming = () => eventsAll().filter(e => e.at > Date.now() - EV_KEEP);
const evById = id => eventsAll().find(e => e.id === id) || null;
/** member id → { s: 'y' | 'n' | '', car } */
function attOf(evId) {
  const out = {};
  for (const a of docsOf(grp(), 'a:' + evId)) out[a.id] = { s: a.s, car: a.car };
  return out;
}
function setAtt(evId, id, patch) {
  const cur = attOf(evId)[id] || { s: '', car: true };
  put('a:' + evId + id, { ...cur, ...patch });
  if (tm && tm.id === evId) { tm.plan = null; tm.err = ''; } // a draft split no longer matches who comes
}
/** The planned (or running) cars of an event. */
const evTrips = ev => activeTrips().filter(t => ev.trips.includes(t.id)).sort((a, b) => a.dep - b.dep);
function evCounts(ev) {
  const att = attOf(ev.id), ms = members();
  const yes = ms.filter(m => att[m.id]?.s === 'y'), no = ms.filter(m => att[m.id]?.s === 'n');
  const cars = yes.filter(m => m.car && att[m.id].car !== false);
  return { att, yes, no, wait: ms.length - yes.length - no.length, cars, seats: cars.reduce((s, m) => s + seatsOf(m.id), 0) };
}
/** Attendance changed after the cars were split: somebody is in no car, sits in one and isn't coming,
 *  or a driver no longer takes their car. */
function evStale(ev, trips = evTrips(ev)) {
  if (!trips.length) return false;
  const placed = new Set([...trips.flatMap(t => t.riders), ...ev.left]);
  const { yes, att } = evCounts(ev);
  return yes.some(m => !placed.has(m.id))
    || trips.some(t => t.planned && (att[t.driver]?.car === false || t.riders.some(id => !yes.some(m => m.id === id))));
}
const evWhen = ev => `${dayWord(ev.at) || 'dnes '}v ${hm(ev.at)}`;

/* ---------- The split: who drives, who rides with whom ----------
   1. Drivers: everybody coming with a car and an address, lowest km balance first, until the seats
      cover everyone; then cars that turned out not to be needed are dropped (highest balance first).
   2. Passengers: the one with the most to lose goes first (biggest difference between the best and
      the second best car), into the car where picking them up adds the least distance.
   3. Optionally more cars than the minimum (shorter rounds), again in balance order.
   4. A pass that moves single passengers between cars while the total gets shorter.
   Straight-line distances here; the real pickup order and times come from Mapy.com afterwards. */
function teamSplit(ev, extra = 0) {
  const att = attOf(ev.id), b = balances(), dest = ev.place;
  const going = members().filter(m => att[m.id]?.s === 'y');
  const pool = going.filter(m => m.car && att[m.id].car !== false && m.place)
    .sort((x, y) => (b[x.id] || 0) - (b[y.id] || 0) || x.order - y.order);
  const chosen = [];
  let cap = 0;
  for (const d of pool) { if (cap >= going.length) break; chosen.push(d); cap += seatsOf(d.id); }
  for (let i = chosen.length - 1; i > 0; i--) {
    const s = seatsOf(chosen[i].id);
    if (cap - s >= going.length) { cap -= s; chosen.splice(i, 1); }
  }
  // more cars than strictly needed = shorter pickup rounds (asked for in the event sheet)
  for (const d of pool) { if (extra <= 0) break; if (!chosen.includes(d)) { chosen.push(d); extra--; } }
  const cars = chosen.map(d => ({ driver: d.id, home: d.place, seats: seatsOf(d.id), stops: [], extra: [] }));
  const rest = going.filter(m => !chosen.includes(m));
  const free = c => c.seats - 1 - c.stops.length - c.extra.length;
  const pathLen = (c, stops) => { let p = c.home, t = 0; for (const s of stops) { t += haversine(p, s.place); p = s.place; } return t + haversine(p, dest); };
  const bestIns = (c, m) => {
    const base = pathLen(c, c.stops);
    let cost = Infinity, pos = 0;
    for (let i = 0; i <= c.stops.length; i++) {
      const s = [...c.stops]; s.splice(i, 0, m);
      const d = pathLen(c, s) - base;
      if (d < cost) { cost = d; pos = i; }
    }
    return { cost, pos };
  };
  const left = [];
  let todo = rest.filter(m => m.place);
  while (todo.length) {
    let pick = null;
    for (const m of todo) {
      const opts = cars.filter(c => free(c) > 0).map(c => ({ c, ...bestIns(c, m) })).sort((x, y) => x.cost - y.cost);
      if (!opts.length) continue;
      const regret = opts.length > 1 ? opts[1].cost - opts[0].cost : Infinity;
      if (!pick || regret > pick.regret) pick = { m, o: opts[0], regret };
    }
    if (!pick) { left.push(...todo.map(m => m.id)); break; }
    pick.o.c.stops.splice(pick.o.pos, 0, pick.m);
    todo = todo.filter(m => m !== pick.m);
  }
  // Improve: hand a run of 1–3 neighbouring pickups to another car, or swap two passengers between
  // cars. The score is the total distance plus the longest round, so one driver doesn't spend an hour
  // crossing town while another car goes empty: three pickups along one driver's way cost almost
  // nothing in total km, so moving them one at a time never looks worth it – moving them together does.
  const insAt = (c, stops, seg) => {
    let best = null;
    for (const g of seg.length > 1 ? [seg, [...seg].reverse()] : [seg]) for (let i = 0; i <= stops.length; i++) {
      const s = [...stops]; s.splice(i, 0, ...g);
      const l = pathLen(c, s);
      if (!best || l < best.l) best = { s, l };
    }
    return best.s;
  };
  const score = lens => lens.reduce((s, l) => s + l, 0) + Math.max(0, ...lens);
  for (let round = 0, better = true; better && round < 40; round++) {
    better = false;
    const lens = cars.map(c => pathLen(c, c.stops)), cur = score(lens);
    let best = null;
    const tryIt = (ai, as, ci, cs) => {
      const l = [...lens]; l[ai] = pathLen(cars[ai], as); l[ci] = pathLen(cars[ci], cs);
      const s = score(l);
      if (s < cur - 50 && (!best || s < best.s)) best = { s, ai, as, ci, cs };
    };
    cars.forEach((a, ai) => cars.forEach((c, ci) => {
      if (ci === ai) return;
      for (let i = 0; i < a.stops.length; i++) for (let n = 1; n <= 3 && i + n <= a.stops.length && n <= free(c); n++) {
        const seg = a.stops.slice(i, i + n);
        tryIt(ai, a.stops.filter(x => !seg.includes(x)), ci, insAt(c, c.stops, seg));
      }
      if (ai < ci) for (const m of a.stops) for (const n of c.stops) {
        tryIt(ai, insAt(a, a.stops.filter(x => x !== m), [n]), ci, insAt(c, c.stops.filter(x => x !== n), [m]));
      }
    }));
    if (best) { cars[best.ai].stops = best.as; cars[best.ci].stops = best.cs; better = true; }
  }
  // no address: can't be picked up at home, but still gets a seat (they agree where to get in)
  const noAddr = [];
  for (const m of rest.filter(x => !x.place)) {
    const c = cars.filter(x => free(x) > 0).sort((x, y) => free(y) - free(x))[0];
    if (c) { c.extra.push(m.id); noAddr.push(m.id); } else left.push(m.id);
  }
  // The pickup that makes its driver go furthest out of the way (straight line, at least 3 km).
  // We don't plan public transport: the app only points it out, the two of them agree on a spot.
  let far = null;
  for (const c of cars) for (const m of c.stops) {
    const km = (pathLen(c, c.stops) - pathLen(c, c.stops.filter(x => x !== m))) / 1000;
    if (km >= 3 && (!far || km > far.km)) far = { id: m.id, driver: c.driver, km };
  }
  return {
    cars: cars.map(c => ({ driver: c.driver, riders: [c.driver, ...c.stops.map(m => m.id), ...c.extra] })),
    left, noAddr, far,
    idle: pool.filter(m => !chosen.includes(m)).map(m => m.id), // offered a car, stays home this time
  };
}

let tm = null, tmSeq = 0; // the open event sheet: { id, busy, err, plan, extra: cars on top of the minimum }
async function teamCompute() {
  const ev = tm && evById(tm.id);
  if (!ev) return;
  const seq = ++tmSeq;
  tm.busy = true; tm.err = ''; tm.plan = null;
  drawEvent();
  let plan = null, err = '';
  try {
    const sp = teamSplit(ev, tm.extra);
    if (!sp.cars.length) throw new Error('no_cars');
    const cars = [];
    for (const c of sp.cars) {
      const res = await planRoute(M(c.driver).place, picksOf(c.driver, c.riders), ev.place, ev.at - 45 * 60e3);
      // leave so that the car is there a few minutes early; whole five minutes are easier to remember
      const dep = Math.floor((ev.at - res.mins * 60e3 - EV_BUFFER * 60e3) / 300000) * 300000;
      cars.push({ ...c, res, dep });
    }
    plan = { cars, left: sp.left, noAddr: sp.noAddr, idle: sp.idle, far: sp.far };
  } catch (e) {
    err = e.message === 'no_cars' ? 'Nikdo z těch, kdo jedou, nenabízí auto (nebo nemá uloženou adresu). Zapni 🚗 aspoň u jednoho člověka.' : mapyErr(e);
  }
  if (!tm || seq !== tmSeq || tm.id !== ev.id) return;
  tm.busy = false; tm.plan = plan; tm.err = err;
  drawEvent();
}
function teamTrip(ev, c, i) {
  let cum = 0;
  const stops = c.res.order.map((id, k) => { const m = M(id); cum += c.res.legs[k] || 0; return { id, label: m.name, lat: m.place.lat, lon: m.place.lon, eta: cum }; });
  const home = M(c.driver).place;
  return {
    driver: c.driver, riders: [...c.riders], start: { label: 'Domov', lat: home.lat, lon: home.lon }, stops,
    end: { label: shortLabel(ev.place.label), lat: ev.place.lat, lon: ev.place.lon },
    km: c.res.km, mins: c.res.mins, back: ev.back, label: ev.title, night: false, sober: false,
    nav: 'mapy', legs: false, leg: 0, ts: Date.now() + i, dep: c.dep, planned: true, ret: false, log: true
  };
}
function teamConfirm() {
  const ev = tm && evById(tm.id), plan = tm?.plan;
  if (!ev || !plan) return;
  // cars from an earlier split that haven't left yet are replaced; a car already on the road stays
  const g = grp(), keep = [];
  for (const id of ev.trips) {
    const d = g.docs['t:' + id];
    if (d && !d.del && d.d) { if (d.d.planned) del('t:' + id); else keep.push(id); }
  }
  const trips = plan.cars.map((c, i) => ({ id: rid(), doc: teamTrip(ev, c, i) }));
  trips.forEach(t => put('t:' + t.id, t.doc));
  const { id, k, ...evDoc } = ev;
  put('e:' + ev.id, { ...evDoc, trips: [...keep, ...trips.map(t => t.id)], left: plan.left });
  trips.forEach(t => {
    notifyTrip(t.doc, true);
    notify([t.doc.driver], { t: `🚗 Řídíš: ${ev.title}`, b: `Odjezd ${whenText(t.doc.dep)}, vezeš ${t.doc.riders.length - 1} ${plural(t.doc.riders.length - 1, 'člověka', 'lidi', 'lidí')}.`, tag: 'evd-' + ev.id });
  });
  tm.plan = null;
  drawEvent(); render();
  const docs = trips.map(t => t.doc);
  toast(`✓ Rozděleno do ${docs.length} ${plural(docs.length, 'auta', 'aut', 'aut')}. Všichni to vidí v appce.`, { label: 'Poslat časy', run: () => shareTrip(...docs) });
}

/* ---------- Home: upcoming events ---------- */
const MONTHS_SHORT = ['led', 'úno', 'bře', 'dub', 'kvě', 'čvn', 'čvc', 'srp', 'zář', 'říj', 'lis', 'pro'];
function evStatsHtml(c) {
  return `<div class="ev-stats"><span class="y">✅ ${c.yes.length} ${plural(c.yes.length, 'jede', 'jedou', 'jede')}</span><span class="n">❌ ${c.no.length}</span>${c.wait ? `<span>❓ ${c.wait}</span>` : ''}<span>🚗 ${c.cars.length} ${plural(c.cars.length, 'auto', 'auta', 'aut')} · ${c.seats} míst</span></div>`;
}
function evMineHtml(ev, trips, me) {
  const t = me && trips.find(x => x.riders.includes(me));
  if (!t) return me && ev.left.includes(me) && trips.length ? '<div class="preview warn">Zatím se na tebe nedostalo místo – chybí další auto.</div>' : '';
  if (t.driver === me) {
    const names = t.stops.map(s => M(s.id).name);
    return `<div class="preview ev-mine">🚗 <b>Řídíš ty</b> – odjezd ${esc(whenText(t.dep))}.${names.length ? ` Nabíráš: ${esc(joinNames(names))}.` : ''}</div>`;
  }
  const s = t.stops.find(x => x.id === me), d = M(t.driver).name;
  return s ? `<div class="preview ev-mine">🕔 <b>${esc(d)} tě vyzvedne ${esc(whenText(t.dep + s.eta * 60e3))}</b> u tebe doma.</div>`
    : `<div class="preview ev-mine">🚗 Jedeš s <b>${esc(d)}</b> (odjezd ${esc(whenText(t.dep))}) – domluvte se, kde nastoupíš.</div>`;
}
function evCardHtml(ev) {
  const c = evCounts(ev), me = meId(), trips = evTrips(ev), d = new Date(ev.at);
  const mine = me ? c.att[me]?.s || '' : '', myCar = me && M(me).car;
  const need = c.yes.length - c.seats;
  return `<section class="card ev-card">
    <button class="ev-head" data-act="ev-open" data-id="${ev.id}" type="button">
      <span class="ev-date" aria-hidden="true"><b>${d.getDate()}</b><small>${MONTHS_SHORT[d.getMonth()]}</small></span>
      <span class="main"><b>${esc(ev.title)}</b><small>${esc(evWhen(ev))} · 📍 ${esc(shortLabel(ev.place.label))}</small></span>${icons.chev}
    </button>
    ${evStatsHtml(c)}
    ${evMineHtml(ev, trips, me)}
    ${evStale(ev, trips) ? '<div class="preview warn">Docházka se od rozdělení změnila – auta je potřeba přepočítat.</div>' : ''}
    ${!trips.length && need > 0 && c.yes.length ? `<div class="preview warn">Chybí ${need} ${plural(need, 'místo', 'místa', 'míst')} – ozve se ještě někdo s autem?</div>` : ''}
    ${me ? `<div class="acts ev-rsvp">
      <button class="btn ${mine === 'y' ? 'primary' : 'soft'}" data-act="ev-rsvp" data-ev="${ev.id}" data-v="y" aria-pressed="${mine === 'y'}" type="button">✅ Jedu</button>
      <button class="btn ${mine === 'n' ? 'dark' : 'soft'}" data-act="ev-rsvp" data-ev="${ev.id}" data-v="n" aria-pressed="${mine === 'n'}" type="button">❌ Nejedu</button>
    </div>` : ''}
    ${mine === 'y' && myCar ? `<div class="sw-row"><div id="evc-${ev.id}"><b>🚗 Můžu vzít auto</b><small>${seatsOf(me)} míst i s tebou. Řídit budeš, jen když to vyjde na tebe.</small></div>
      <button class="sw2" data-act="ev-car" data-ev="${ev.id}" data-id="${me}" role="switch" aria-checked="${c.att[me].car !== false}" aria-labelledby="evc-${ev.id}" type="button"></button></div>` : ''}
    ${trips.length ? '' : `<button class="link-btn center" data-act="ev-open" data-id="${ev.id}" type="button">Docházka a rozdělení do aut ›</button>`}
  </section>`;
}
function teamHomeHtml() {
  const o = orgInfo(), list = eventsUpcoming();
  const need = !mapsReady() ? `<div class="preview warn">Rozdělení do aut potřebuje adresy – ty fungují jen v šifrované skupině.</div>` : '';
  return `<div class="sec"><span>${o.sec}</span><small>${orgOf() === 'firm' ? 'Kdo koho sveze' : 'Kdo jede a čím'}</small></div>
    ${need}
    ${list.length ? list.slice(0, 4).map(evCardHtml).join('') : `<div class="card ev-empty"><h4>${o.icon} Zatím nic v plánu</h4>
      <p>${orgOf() === 'firm'
        ? (isAdmin() ? 'Založ svoz: kam a v kolik mají lidi být. Každý potvrdí, jestli jede a jestli může vzít auto – appka pak vybere řidiče podle bilance a seřadí vyzvednutí.'
          : 'Až správce založí svoz, potvrdíš tady, jestli jedeš a jestli můžeš vzít auto.')
        : (isAdmin() ? 'Založ zápas nebo trénink: kde a v kolik je sraz. Hráči potvrdí účast a kdo může vzít auto – appka pak vybere řidiče podle bilance a rozdělí všechny do aut.'
          : 'Až správce založí zápas nebo trénink, potvrdíš tady, jestli jedeš a jestli můžeš vzít auto.')}</p></div>`}
    ${isAdmin() ? `<button class="btn outline block ev-add" data-act="ev-new" type="button">＋ ${o.evNew}</button>` : ''}`;
}

/* ---------- Event sheet: attendance, cars, the split ---------- */
function evCarHtml(ev, c) {
  const d = M(c.driver);
  const rows = c.stops.map(s => {
    const m = M(s.id);
    return `<li>${av(m)}<span><b>${esc(m.name)}${youTag(m.id)}</b><small>${esc(shortLabel(m.place?.label))}</small></span><em>${hm(c.dep + s.eta * 60e3)}</em></li>`;
  }).join('');
  const extra = c.riders.filter(id => id !== c.driver && !c.stops.some(s => s.id === id)).map(id => M(id).name);
  return `<div class="car-title">🚗 ${esc(d.name)}${youTag(d.id)} · ${c.riders.length}/${seatsOf(c.driver)} míst · ${Math.round(c.km)} km${c.live ? ' · <span class="tag ok">na cestě</span>' : ''}</div>
    <ol class="stops">
      <li><span class="stop-ico">🏠</span><span><b>Odjezd</b><small>${esc(shortLabel(d.place?.label) || 'od řidiče')}</small></span><em>${esc(dayWord(c.dep))}${hm(c.dep)}</em></li>
      ${rows}
      <li><span class="stop-ico">🏁</span><span><b>${esc(shortLabel(ev.place.label))}</b><small>cíl</small></span><em>${hm(c.dep + c.mins * 60e3)}</em></li>
    </ol>
    ${extra.length ? `<span class="hint">🙋 ${esc(joinNames(extra))} – bez adresy, nastoupí po domluvě s řidičem.</span>` : ''}`;
}
function evPlanHtml(ev) {
  if (tm.busy) return '<div class="preview">⏳ Vybírám řidiče a hledám nejrychlejší pořadí vyzvednutí…</div>';
  if (tm.err) return `<div class="preview warn">${esc(tm.err)}</div>`;
  const b = balances();
  if (tm.plan) {
    const p = tm.plan, km = p.cars.reduce((s, c) => s + c.res.km, 0);
    const cars = p.cars.map(c => {
      let cum = 0;
      return evCarHtml(ev, { driver: c.driver, riders: c.riders, dep: c.dep, mins: c.res.mins, km: c.res.km, stops: c.res.order.map((id, i) => ({ id, eta: (cum += c.res.legs[i] || 0) })) });
    }).join('');
    const why = p.cars.map(c => `${M(c.driver).name} (${kmFmt(b[c.driver] || 0)})`);
    const longest = Math.round(Math.max(...p.cars.map(c => c.res.mins)));
    return `<div class="sec"><span>Návrh rozdělení</span><small>${p.cars.length} ${plural(p.cars.length, 'auto', 'auta', 'aut')}</small></div>
      ${cars}
      ${p.far ? (() => {
        const m = M(p.far.id), d = M(p.far.driver).name, km = Math.round(p.far.km * 1.3); // road ≈ 1.3 × straight line
        return `<div class="preview">🚇 Nejvíc objížďky: <b>${esc(m.name)}</b> (${esc(shortLabel(m.place?.label))}) – ${esc(d)} kvůli tomu najede zhruba ${km} km navíc. Pokud to oběma vyhovuje, může ${esc(m.name)} popojet MHD někam na trasu auta.
          <span class="note">MHD appka nepočítá, místo si domluvte spolu. ${esc(m.name)} si ho pak nastaví jako adresu vyzvednutí ve svém profilu a auta přepočítej.</span></div>`;
      })() : ''}
      ${p.left.length ? `<div class="preview warn">Nevejde se: ${esc(joinNames(p.left.map(id => M(id).name)))}. Chybí další auto.</div>` : ''}
      <div class="preview">⚖️ Řídí ti s nejnižší bilancí: <b>${esc(joinNames(why))}</b>.${p.idle.length ? ` Auto tentokrát nechá doma: ${esc(joinNames(p.idle.map(id => M(id).name)))}.` : ''}
        <span class="note">Nejdelší svoz trvá ${longest} min. Dohromady ${num(km, 1)} km${ev.back ? ', do bilance se započítá i cesta zpět (×2)' : ''}. Všichni budou na místě ${EV_BUFFER}–10 minut předem.</span></div>
      <div class="two ev-more">
        <button class="btn outline" data-act="ev-cars" data-d="-1" type="button"${tm.extra ? '' : ' disabled'}>− Méně aut</button>
        <button class="btn outline" data-act="ev-cars" data-d="1" type="button"${p.idle.length ? '' : ' disabled'}>＋ Další auto</button>
      </div>
      <span class="hint">Víc aut = kratší objíždění, méně aut = míň kilometrů.</span>
      <button class="btn primary block" data-act="ev-confirm" type="button">✓ Potvrdit a dát všem vědět</button>`;
  }
  const trips = evTrips(ev);
  if (!trips.length) return '';
  return `<div class="sec"><span>Rozdělení do aut</span><small>potvrzeno</small></div>
    ${evStale(ev, trips) ? `<div class="preview warn">Docházka se od rozdělení změnila. ${isAdmin() ? 'Klepni dole na „Přepočítat auta“.' : 'Správce auta přepočítá.'}</div>` : ''}
    ${trips.map(t => evCarHtml(ev, { driver: t.driver, riders: t.riders, dep: t.dep, mins: t.mins, km: t.km, stops: t.stops, live: !t.planned })).join('')}
    ${ev.left.length ? `<div class="preview warn">Bez místa: ${esc(joinNames(ev.left.map(id => M(id).name)))}.</div>` : ''}
    <button class="btn outline block" data-act="ev-send" type="button">📣 Poslat všem časy (SMS / WhatsApp)</button>`;
}
function eventSheetHtml() {
  const ev = evById(tm.id);
  if (!ev) return `${sheetHead('Akce')}<p class="hint">Tahle akce už neexistuje.</p>`;
  const c = evCounts(ev), ms = members(), trips = evTrips(ev), adm = isAdmin(), me = meId();
  const rank = m => ({ y: 0, '': 1, n: 2 }[c.att[m.id]?.s || '']);
  const rows = [...ms].sort((x, y) => rank(x) - rank(y) || x.order - y.order).map(m => {
    const a = c.att[m.id] || { s: '', car: true };
    const lock = adm || m.id === me ? '' : ' disabled'; // a member answers only for themselves
    const car = m.car ? `<button class="att-b car${a.s === 'y' && a.car !== false ? ' on' : ''}" data-act="ev-car" data-ev="${ev.id}" data-id="${m.id}" aria-pressed="${a.car !== false}" aria-label="${esc(m.name)} může vzít auto" title="Může vzít auto" type="button"${a.s === 'y' && !lock ? '' : ' disabled'}>🚗</button>` : '<span class="att-b ghost" aria-hidden="true"></span>';
    const sub = a.s === 'n' ? 'nejede' : `${m.car ? `auto · ${seatsOf(m.id)} míst` : 'bez auta'}${m.place ? '' : ' · <span class="neg">chybí adresa</span>'}`;
    return `<div class="row att-row${a.s === 'n' ? ' out' : ''}">${av(m)}
      <div class="main"><b>${esc(m.name)}${youTag(m.id)}${adminTag(m)}</b><small>${sub}</small></div>
      <div class="att-acts">${car}
        <button class="att-b y${a.s === 'y' ? ' on' : ''}" data-act="ev-att" data-ev="${ev.id}" data-id="${m.id}" data-v="y" aria-pressed="${a.s === 'y'}" aria-label="${esc(m.name)} jede" type="button"${lock}>✓</button>
        <button class="att-b n${a.s === 'n' ? ' on' : ''}" data-act="ev-att" data-ev="${ev.id}" data-id="${m.id}" data-v="n" aria-pressed="${a.s === 'n'}" aria-label="${esc(m.name)} nejede" type="button"${lock}>✕</button>
      </div></div>`;
  }).join('');
  const can = c.yes.length >= 1 && mapsReady();
  return `${sheetHead(ev.title)}
    <p class="hint lead">📅 ${esc(evWhen(ev))} · 📍 ${esc(ev.place.label)} ${adm ? `<button class="link-btn" data-act="ev-edit" data-id="${ev.id}" type="button">Upravit</button>` : ''}</p>
    ${evStatsHtml(c)}
    <div id="evPlan">${evPlanHtml(ev)}</div>
    <div class="sec"><span>Docházka</span><small>✓ jede · ✕ nejede · 🚗 může vzít auto</small></div>
    ${adm ? '' : `<span class="hint">🔒 Odpovídáš za sebe. Ostatní a rozdělení do aut řeší správce${trips.length ? '' : ' – jakmile auta rozdělí, uvidíš tady, s kým jedeš'}.</span>`}
    <div class="list">${rows}</div>
    <div class="sheet-acts">
      <button class="btn soft" data-act="close-modal" type="button">Zavřít</button>
      ${adm ? `<button class="btn primary" data-act="ev-plan" type="button"${can && !tm.busy ? '' : ' disabled'}>🚗 ${trips.length || tm.plan ? 'Přepočítat auta' : 'Rozdělit do aut'}</button>` : ''}
    </div>`;
}
function openEvent(id) {
  tm = { id, busy: false, err: '', plan: null, extra: 0 };
  openSheetShell(eventSheetHtml(), 'event');
}
function drawEvent() {
  if (sheetKind !== 'event' || !tm) return;
  const sh = $('#sheet'), top = sh.scrollTop;
  sh.innerHTML = eventSheetHtml();
  sh.scrollTop = top;
}

/* ---------- Event form ---------- */
function openEventForm(id) {
  const ev = id ? evById(id) : null, o = orgInfo();
  const d = new Date(ev ? ev.at : Date.now() + 864e5);
  const time = ev ? `${pad(d.getHours())}:${pad(d.getMinutes())}` : (orgOf() === 'firm' ? '08:30' : '17:30');
  const last = eventsAll().slice(-1)[0];
  const quick = [...new Map([...eventsAll().map(e => e.place), ...presets().filter(p => p.place).map(p => ({ ...p.place, label: p.label }))].map(p => [`${p.lat},${p.lon}`, p])).values()].slice(-4);
  evQuick = quick;
  openSheetShell(`${sheetHead(ev ? 'Upravit' : o.evNew)}
    <label class="fld"><span>Název</span><input class="inp" id="evTitle" maxlength="40" placeholder="${o.evTitle}" value="${esc(ev ? ev.title : '')}" ${ev ? '' : 'autofocus'}></label>
    ${placeFieldHtml('evp', ev ? ev.place : null, { label: 'Kam se jede', hint: '' })}
    ${!ev && quick.length ? `<div class="chips ev-quick">${quick.map((p, i) => `<button class="chip" data-act="ev-quick" data-i="${i}" type="button"><span class="nm">📍 ${esc(shortLabel(p.label))}</span></button>`).join('')}</div>` : ''}
    <div class="two">
      <label class="fld"><span>Den</span><input class="inp" id="evDate" type="date" min="${ymd()}" value="${ymd(d)}"></label>
      <label class="fld"><span>Být na místě v</span><input class="inp" id="evTime" type="time" value="${time}"></label>
    </div>
    <span class="hint">Odjezdy a časy vyzvednutí appka dopočítá pozpátku, aby tam všichni byli pár minut předem.</span>
    <div class="sw-row"><div id="lblEvBack"><b>↩︎ Počítat i cestu zpět</b><small>Řidičům se do bilance zapíše dvojnásobek kilometrů</small></div>
      <button class="sw2" id="evBack" data-s="toggle" role="switch" aria-checked="${ev ? ev.back : last ? last.back : true}" aria-labelledby="lblEvBack" type="button"></button></div>
    <div class="sheet-acts">
      ${ev ? `<button class="btn danger" data-act="ev-delete" data-id="${ev.id}" type="button">Smazat</button>` : '<button class="btn soft" data-act="close-modal" type="button">Zrušit</button>'}
      <button class="btn primary" data-act="ev-save" data-id="${ev ? ev.id : ''}" type="button">${ev ? 'Uložit' : 'Založit'}</button>
    </div>`, 'event-form');
}
let evQuick = [];

/* ---------- Companies: what the company owes its drivers ----------
   Every shared ride a person drove in the month × the company's rate per km. Colleagues pay nothing. */
let firmOff = 0; // months back from the current one
const firmRate = () => { const c = settings().comp; return Number.isFinite(c) ? c : 5; };
function firmMonth(off = firmOff) {
  const now = new Date(), from = new Date(now.getFullYear(), now.getMonth() - off, 1), to = new Date(now.getFullYear(), now.getMonth() - off + 1, 1);
  const key = `${from.getFullYear()}-${pad(from.getMonth() + 1)}`, rate = firmRate();
  const rs = rides().filter(r => r.ts >= from.getTime() && r.ts < to.getTime() && r.riders.length >= 2).sort((a, b) => a.ts - b.ts);
  const by = {};
  rs.forEach(r => { const p = (by[r.driver] ||= { id: r.driver, km: 0, n: 0, lifts: 0 }); p.km += r.km; p.n++; p.lifts += r.riders.length - 1; });
  const rows = Object.values(by).map(p => ({ ...p, m: M(p.id), kc: Math.round(p.km * rate) })).sort((a, b) => b.kc - a.kc);
  return {
    key, rate, rows, rides: rs, label: from.toLocaleDateString('cs-CZ', { month: 'long', year: 'numeric' }),
    km: rows.reduce((s, p) => s + p.km, 0), kc: rows.reduce((s, p) => s + p.kc, 0), lifts: rows.reduce((s, p) => s + p.lifts, 0),
    paid: (settings().paid || '') >= key
  };
}
function firmSettleHtml() {
  const f = firmMonth();
  return `<div class="sec"><span>Náhrady řidičům</span><small>platí firma, ne kolegové</small></div>
    <div class="card firm-card">
      <div class="fm-nav">
        <button class="fm-b" data-act="firm-month" data-d="1" type="button" aria-label="Předchozí měsíc">‹</button>
        <b>${esc(f.label)} ${f.paid ? '<span class="tag ok">✓ proplaceno</span>' : ''}</b>
        <button class="fm-b" data-act="firm-month" data-d="-1" type="button" aria-label="Další měsíc"${firmOff ? '' : ' disabled'}>›</button>
      </div>
      <div class="eco-bar">
        <div class="eco-item"><b>${kcFmt(f.kc)}</b><small>firma zaplatí</small></div>
        <div class="eco-item"><b>${Math.round(f.km).toLocaleString('cs-CZ')} km</b><small>${f.rides.length} ${plural(f.rides.length, 'jízda', 'jízdy', 'jízd')}</small></div>
        <div class="eco-item"><b>${f.lifts}×</b><small>svezený kolega</small></div>
      </div>
    </div>
    ${f.rows.length ? `<div class="list">${f.rows.map(p => `<div class="row">${av(p.m)}
      <div class="main"><b>${esc(p.m.name)}${youTag(p.id)}</b><small>${p.n} ${plural(p.n, 'jízda', 'jízdy', 'jízd')} · ${Math.round(p.km)} km</small><small class="nowrap">${p.m.iban ? `účet ${esc(ibanToLocal(p.m.iban))}` : '<span class="neg">chybí účet pro výplatu</span>'}</small></div>
      <div class="val pos">${kcFmt(p.kc)}<small>${num(f.rate, 2)} Kč/km</small></div></div>`).join('')}</div>`
      : `<div class="empty"><span class="big">🧾</span><b>V tomhle měsíci nic k proplacení</b>Náhrada vzniká z každé společné jízdy, kterou někdo odřídil.</div>`}
    ${f.rows.length && !f.paid && isAdmin() ? `<button class="btn primary block firm-pay" data-act="firm-paid" data-k="${f.key}" type="button">✓ Označit ${esc(f.label)} jako proplacený</button>` : ''}
    <div class="sec"><span>Nastavení náhrad</span></div>
    <div class="list">
      <button class="row row-btn" data-act="firm-rate" type="button"${isAdmin() ? '' : ' disabled'}>
        <span class="main"><b>💼 Sazba náhrady</b><small>${isAdmin() ? 'Kolik firma platí řidiči za každý kilometr' : 'Nastavuje správce'}</small></span>
        <span class="val">${num(f.rate, 2)} Kč/km</span>${isAdmin() ? icons.chev : ''}
      </button>
      <button class="row row-btn" data-act="firm-csv" type="button"${f.rows.length ? '' : ' disabled'}>
        <span class="main"><b>⬇️ Export pro účetní</b><small>Tabulka (CSV): lidé, kilometry, částky, účty a seznam jízd</small></span>${icons.chev}
      </button>
    </div>`;
}
function firmCsv() {
  const f = firmMonth(), q = v => `"${String(v).replace(/"/g, '""')}"`, n1 = v => (Math.round(v * 100) / 100).toString().replace('.', ',');
  const lines = [[`Náhrady za svoz – ${settings().title} – ${f.label}`], [], ['Řidič', 'Jízd', 'Km', 'Sazba Kč/km', 'Náhrada Kč', 'Účet']];
  f.rows.forEach(p => lines.push([p.m.name, p.n, Math.round(p.km), n1(f.rate), p.kc, p.m.iban ? ibanToLocal(p.m.iban) : '']));
  lines.push(['Celkem', f.rides.length, Math.round(f.km), '', f.kc, ''], [], ['Datum', 'Řidič', 'Spolujezdci', 'Trasa', 'Km', 'Náhrada Kč']);
  f.rides.forEach(r => lines.push([ymd(new Date(r.ts)), M(r.driver).name, r.riders.filter(id => id !== r.driver).map(id => M(id).name).join(', '), r.label || '', r.km, Math.round(r.km * f.rate)]));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + lines.map(l => l.map(q).join(';')).join('\r\n')], { type: 'text/csv;charset=utf-8' }));
  a.download = `whodrives-nahrady-${f.key}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('⬇️ Tabulka se stahuje');
}

/* ---------- Group tab: what this mode is ---------- */
function teamCardHtml() {
  const o = orgOf();
  if (!o) return '';
  return `<div class="card team-card"><h4>${ORG[o].icon} WhoDrives Tým – ${o === 'firm' ? 'firma' : 'klub'} <span class="tag soon">pilot</span></h4>
    <p>${o === 'firm'
      ? 'Svozy do práce: lidi potvrdí účast, appka vybere řidiče podle bilance a seřadí vyzvednutí. Kolegové si nic neplatí – ve Vyrovnání je přehled, kolik firma dluží řidičům.'
      : 'Zápasy a tréninky: hráči potvrdí účast a kdo může vzít auto, appka rozdělí celý tým do aut a každému řekne, v kolik ho kdo vyzvedne.'}</p></div>`;
}
/** Group tab: who runs the group. Only shared groups have roles; friends' groups get them only when somebody asks. */
function roleCardHtml() {
  const g = grp();
  if (!g.secret || g.demo) return '';
  const org = orgOf(g), names = members().filter(m => m.adm).map(m => m.name);
  if (g.admin) return `<div class="card role-card"><h4>👑 Jsi správce</h4>
    <p>Jen správci mění nastavení skupiny${org ? `, zakládají ${ORG[org].ev === 'svoz' ? 'svozy' : 'akce'}, rozdělují auta${org === 'firm' ? ' a označují náhrady jako proplacené' : ''}` : ' a členy'}. Ostatní potvrzují účast a upravují jen svoje údaje.</p>
    ${canShareLinks() ? '<div class="acts"><button class="btn outline" data-act="role-invite" type="button">👑 Pozvat dalšího správce</button></div>' : ''}</div>`;
  if (g.roles) return `<div class="card role-card"><h4>🔒 Skupinu řídí správce</h4>
    <p>${names.length ? `Správce: <b>${esc(joinNames(names))}</b>. ` : ''}Ty potvrzuješ účast a upravuješ svoje údaje. Chceš taky spravovat? Požádej správce o odkaz pro správce.</p></div>`;
  if (!org) return '';
  return `<div class="card role-card"><h4>👑 Skupina zatím nemá správce</h4>
    <p>Teď může kdokoli s pozvánkou měnit všechno. Správce si nastavení, ${org === 'firm' ? 'svozy a náhrady' : 'akce a rozdělení do aut'} zamkne pro sebe.</p>
    <div class="acts"><button class="btn primary" data-act="role-claim" type="button">👑 Stát se správcem</button></div></div>`;
}
/** "Who is this for" in the new-group / edit-group sheet. */
function orgPickHtml(cur) {
  const opts = [['', '👥', 'Parta'], ['club', ORG.club.icon, 'Klub'], ['firm', ORG.firm.icon, 'Firma']];
  return `<div class="fld"><span>Pro koho</span>
    <div class="seg seg3" id="fOrg" data-v="${cur}" role="radiogroup" aria-label="Pro koho">${opts.map(([k, i, l]) => `
      <button class="${cur === k ? 'on' : ''}" data-act="org-pick" data-v="${k}" role="radio" aria-checked="${cur === k}" type="button">${i} ${l}</button>`).join('')}</div>
    <span class="hint" id="fOrgHint">${orgHint(cur)}</span></div>`;
}
const orgHint = o => o === 'club' ? 'Zápasy a tréninky: docházka a rozdělení celého týmu do aut.'
  : o === 'firm' ? 'Svozy do práce jako benefit: náklady řidičům platí firma, appka je sečte.'
  : 'Pár lidí, co se střídá za volantem a rovná si kilometry mezi sebou.';
const orgPicked = () => { const v = document.getElementById('fOrg')?.dataset.v; return ORG[v] ? v : ''; };

/* ---------- Demo data ---------- */
function teamDemo() {
  const now = Date.now(), day = 864e5, at = (dAhead, h, m) => { const d = new Date(now + dAhead * day); d.setHours(h, m, 0, 0); return d.getTime(); };
  const make = (settingsDoc, people, pastRides, ev, answers) => {
    const g = newGroup({ demo: true }), ids = {};
    g.docs.settings = { d: cleanDoc('settings', { ...settingsDoc, rates: DEFAULT_RATES }) };
    people.forEach(([key, name, car, label, lat, lon, seats], i) => {
      ids[key] = rid();
      g.docs['m:' + ids[key]] = { d: cleanDoc('m:x', { name, color: PALETTE[i % PALETTE.length], car, order: i, seats: seats || 5, iban: car ? 'CZ6508000000192000145399' : '', place: { label, lat, lon } }) };
    });
    pastRides.forEach(([ago, label, km, drv, riders]) => {
      g.docs['r:' + rid()] = { d: cleanDoc('r:x', { label, km, driver: ids[drv], riders: riders.map(k => ids[k]), ts: now - ago * day }) };
    });
    const eid = rid(EV_ID);
    g.docs['e:' + eid] = { d: cleanDoc('e:x', { ...ev, ts: now }) };
    Object.entries(answers).forEach(([k, v]) => { g.docs['a:' + eid + ids[k]] = { d: cleanDoc('a:x', { s: v[0], car: v[1] !== '-' }) }; });
    setMe(ids[people[0][0]], g);
    return g;
  };
  make({ title: 'FK Ukázka – muži A', kind: 'Klub', org: 'club' }, [
    ['ad', 'Adam', true, 'Náměstí Míru, Praha 2', 50.07548, 14.43754], ['to', 'Tomáš', true, 'Anděl, Praha 5', 50.07106, 14.40363],
    ['mi', 'Michal', true, 'Dejvická, Praha 6', 50.10027, 14.39303], ['on', 'Ondra', true, 'Palmovka, Praha 8', 50.10431, 14.47474],
    ['ja', 'Jakub', false, 'Florenc, Praha 8', 50.09051, 14.43853], ['pe', 'Petr', true, 'Chodov, Praha 4', 50.03159, 14.49105, 7],
    ['lu', 'Lukáš', false, 'Pankrác, Praha 4', 50.05120, 14.43930], ['ma', 'Matěj', false, 'Vršovice, Praha 10', 50.06720, 14.46040],
    ['da', 'Daniel', true, 'Břevnov, Praha 6', 50.08420, 14.36210], ['fi', 'Filip', false, 'Holešovice, Praha 7', 50.10340, 14.44670],
    ['vo', 'Vojta', false, 'Žižkov, Praha 3', 50.08390, 14.45480], ['ma2', 'Marek', false, 'Smíchov, Praha 5', 50.06890, 14.39910],
    ['st', 'Štěpán', false, 'Karlín, Praha 8', 50.09280, 14.45190], ['ra', 'Radek', false, 'Stodůlky, Praha 13', 50.04660, 14.31630],
  ], [
    [6, 'Zápas – Zličín', 38, 'ad', ['ad', 'ja', 'lu', 'ma', 'vo']], [6, 'Zápas – Zličín', 30, 'da', ['da', 'to', 'ma2', 'ra']],
    [6, 'Zápas – Zličín', 44, 'on', ['on', 'fi', 'st', 'mi']], [13, 'Zápas – Chodov', 26, 'ad', ['ad', 'ja', 'vo', 'ma']],
    [13, 'Zápas – Chodov', 34, 'mi', ['mi', 'fi', 'st', 'on', 'da']], [20, 'Trénink Strahov', 22, 'on', ['on', 'ja', 'fi', 'st']],
  ], { title: 'Zápas – SK Letňany', place: { label: 'Stadion Letňany, Praha 18', lat: 50.12658, lon: 14.51441 }, at: at(2, 17, 30), back: true },
  { ad: 'y', to: 'y', mi: 'y', on: 'y-', ja: 'y', pe: 'y', lu: 'y', ma: 'y', da: 'n', fi: 'y', vo: 'y', ma2: 'y', st: 'n', ra: 'y' });
  const commute = (ago, drv, riders) => [ago, 'Svoz do kanceláře', 36, drv, riders];
  make({ title: 'Sklad Karlín – ranní směna', kind: 'Firma', org: 'firm', comp: 5 }, [
    ['ev', 'Eva', true, 'Chodov, Praha 4', 50.03159, 14.49105], ['ka', 'Karel', true, 'Letňany, Praha 18', 50.12658, 14.51441],
    ['iv', 'Ivana', false, 'Pankrác, Praha 4', 50.05120, 14.43930], ['mi', 'Milan', false, 'Vršovice, Praha 10', 50.06720, 14.46040],
    ['ja', 'Jana', true, 'Zličín, Praha 5', 50.05384, 14.29047], ['ro', 'Roman', false, 'Stodůlky, Praha 13', 50.04660, 14.31630],
    ['le', 'Lenka', false, 'Palmovka, Praha 8', 50.10431, 14.47474], ['pa', 'Pavel', false, 'Smíchov, Praha 5', 50.06890, 14.39910],
  ], [
    commute(1, 'ev', ['ev', 'iv', 'mi']), commute(1, 'ja', ['ja', 'ro', 'pa']), commute(2, 'ka', ['ka', 'le']), commute(2, 'ev', ['ev', 'iv', 'mi']),
    commute(3, 'ja', ['ja', 'ro', 'pa']), commute(3, 'ka', ['ka', 'le', 'mi']), commute(4, 'ev', ['ev', 'iv']), commute(4, 'ja', ['ja', 'ro', 'pa']),
  ], { title: 'Ranní svoz do skladu', place: { label: 'Florenc, Praha 8', lat: 50.09051, lon: 14.43853 }, at: at(1, 6, 0), back: true },
  { ev: 'y', ka: 'y', iv: 'y', mi: 'y', ja: 'y', ro: 'y', le: 'y', pa: 'n' });
}

/* ---------- Actions (merged into app.js actions) ---------- */
const teamActions = {
  'org-pick': t => {
    const box = document.getElementById('fOrg'), v = t.dataset.v;
    box.dataset.v = v;
    box.querySelectorAll('button').forEach(b => { const on = b.dataset.v === v; b.classList.toggle('on', on); b.setAttribute('aria-checked', on); });
    document.getElementById('fOrgHint').textContent = orgHint(v);
    const kind = document.getElementById('fKindWrap');
    if (kind) kind.hidden = !!v;
  },
  'ev-new': () => {
    if (!mapsReady()) return toast('Akce potřebují adresy – ty fungují jen v šifrované skupině.');
    openEventForm(null);
  },
  'ev-edit': t => openEventForm(t.dataset.id),
  'ev-open': t => openEvent(t.dataset.id),
  'ev-quick': t => { const p = evQuick[+t.dataset.i]; if (p) pickPlace('evp', p); },
  'ev-save': async t => {
    const title = val('evTitle').trim(), date = val('evDate'), time = val('evTime');
    if (!title) return fieldError('evTitle', 'Zadej název.');
    if (!(await withBusy(t, () => resolvePlace('evp'))) || !placeState.evp) return toast('Vyber, kam se jede – adresu nebo místo ze seznamu.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return fieldError('evDate', 'Vyber den.');
    if (!/^\d{2}:\d{2}$/.test(time)) return fieldError('evTime', 'Zadej, v kolik tam máte být.');
    const at = new Date(`${date}T${time}:00`).getTime();
    if (!(at > Date.now())) return fieldError('evTime', 'Tenhle čas už byl – vyber pozdější.');
    const old = t.dataset.id ? evById(t.dataset.id) : null, id = old ? old.id : rid(EV_ID);
    const moved = old && (old.at !== at || old.place.lat !== placeState.evp.lat || old.place.lon !== placeState.evp.lon);
    put('e:' + id, { title, place: placeState.evp, at, back: checked('evBack'), trips: old ? old.trips : [], left: old ? old.left : [], ts: old ? old.ts : Date.now() });
    if (!old) notify(members().map(m => m.id), { t: `📅 ${title}`, b: `${whenText(at)} · Jedeš? Dej vědět v appce.`, tag: 'ev-' + id });
    openEvent(id); render();
    toast(old ? (moved && evTrips(evById(id)).length ? '✓ Uloženo. Změnil se čas nebo místo – přepočítej auta.' : '✓ Uloženo') : '✓ Založeno. Teď ať každý potvrdí, jestli jede.');
  },
  'ev-delete': t => {
    const ev = evById(t.dataset.id);
    if (!ev || !confirm(`Smazat „${ev.title}“ i s docházkou a naplánovanými auty?`)) return;
    const g = grp();
    ev.trips.forEach(id => { const d = g.docs['t:' + id]; if (d && !d.del && d.d?.planned) del('t:' + id); });
    Object.keys(g.docs).filter(k => k.startsWith('a:' + ev.id)).forEach(k => del(k));
    del('e:' + ev.id);
    tm = null; closeSheet(); render(); toast('Smazáno.');
  },
  'ev-rsvp': t => {
    const me = meId(), v = t.dataset.v;
    if (!me) return;
    setAtt(t.dataset.ev, me, { s: attOf(t.dataset.ev)[me]?.s === v ? '' : v });
    render();
    if (v === 'y' && !M(me).place) toast('Jedeš 👍 Doplň si ještě adresu, ať tě má kdo vyzvednout.', { label: 'Doplnit', run: () => openMemberSheet(me, { me: true }) });
  },
  'ev-att': t => {
    const { ev, id, v } = t.dataset;
    setAtt(ev, id, { s: attOf(ev)[id]?.s === v ? '' : v });
    drawEvent(); render();
  },
  'ev-car': t => {
    const { ev, id } = t.dataset;
    setAtt(ev, id, { car: attOf(ev)[id]?.car === false });
    drawEvent(); render();
  },
  'ev-plan': () => teamCompute(),
  'ev-cars': t => { if (!tm) return; tm.extra = clamp(tm.extra + +t.dataset.d, 0, 8); teamCompute(); },
  'ev-confirm': () => teamConfirm(),
  'ev-send': () => { const ev = tm && evById(tm.id), trips = ev ? evTrips(ev) : []; if (trips.length) shareTrip(...trips); },
  'firm-month': t => { firmOff = clamp(firmOff + +t.dataset.d, 0, 24); render(); },
  'firm-rate': () => openSheetShell(`${sheetHead('Sazba náhrady')}
    <p class="hint" style="margin-top:4px">Kolik firma zaplatí řidiči za 1 km společné jízdy. Řidiči se z ní vrátí palivo i opotřebení auta.</p>
    <label class="fld"><span>Kč za km</span><input class="inp" id="fComp" type="number" inputmode="decimal" step="0.1" min="0" max="100" value="${firmRate()}" autofocus></label>
    <span class="hint">Sazba platí pro všechny měsíce v přehledu. Měsíc, který už je proplacený, si proto před změnou vyexportuj.</span>
    <div class="sheet-acts">
      <button class="btn soft" data-act="close-modal" type="button">Zrušit</button>
      <button class="btn primary" data-act="firm-rate-save" type="button">Uložit</button>
    </div>`, 'firm-rate'),
  'firm-rate-save': () => {
    const comp = +String(val('fComp')).replace(',', '.');
    if (!(comp >= 0 && comp <= 100)) return fieldError('fComp', 'Zadej číslo 0–100.');
    put('settings', { ...settings(), comp });
    closeSheet(); render(); toast('✓ Sazba uložena');
  },
  'firm-paid': t => {
    const key = t.dataset.k, prev = settings().paid || '';
    if (!confirm('Označit tenhle měsíc (a všechny starší) jako proplacený?')) return;
    put('settings', { ...settings(), paid: key });
    render();
    toast('✓ Označeno jako proplacené.', { label: 'Vrátit', run: () => { put('settings', { ...settings(), paid: prev }); render(); } });
  },
  'firm-csv': () => firmCsv(),
  'role-invite': () => {
    const g = grp();
    if (!g.admin) return;
    if (!confirm('Kdo tenhle odkaz otevře, bude správce stejně jako ty. Pošli ho jen tomu, komu věříš – ne do společného chatu.')) return;
    shareText({ title: 'Odkaz pro správce', text: `Odkaz pro správce skupiny „${settings().title}“ ve WhoDrives. Nepřeposílej ho dál.`, url: adminUrl(g) });
  },
  'role-claim': () => {
    const g = grp();
    if (g.admin || g.roles || !confirm('Stát se správcem? Ostatní pak už nezmění nastavení ani akce. Další správce přidáš odkazem pro správce.')) return;
    g.admin = newSecret(); persist(); scheduleSync(50); render();
    toast('👑 Nastavuji tě jako správce…');
  },
};
