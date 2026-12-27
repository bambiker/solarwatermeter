// Family hot-water planner: tank simulation, shower log and per-person learning.
// Listens for 'hwm:weather' (raw Open-Meteo response) dispatched by index.html, and reads
// window.HWM.weather on start in case the first one fired before this file loaded.
(() => {
  const $ = (id) => document.getElementById(id);
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
  };
  const ltr = (x) => `<span dir="ltr">${x}</span>`;
  // "Dana, Avi and Noa" the way the page's language says it
  const andJoin = (arr) => { try { return new Intl.ListFormat(window.HWM_LOCALE || 'he', { type: 'conjunction' }).format(arr); } catch { return arr.join(', '); } };
  const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = (n, d = 0) => n.toLocaleString(window.HWM_LOCALE || 'he-IL', { minimumFractionDigits: d, maximumFractionDigits: d });
  const HOUR = 3600000, DAY = 24 * HOUR;
  const CP = 4.186; // kJ/(kg·°C)

  const DEFAULTS = {
    liters: 150,      // tank volume
    area: 2,          // collector area m²
    tilt: 45,         // collector tilt from horizontal, degrees
    azimuth: 0,       // collector facing: 0 = south, -90 = east, 90 = west
    eff: 0.7,         // collector optical efficiency × calibration (learned)
    ul: 5,            // collector heat loss, W/m²·°C (more when it's cold outside)
    tin: null,        // cold inlet water °C; null = follow the season (recent air temperature)
    tshower: null,    // comfortable shower temperature °C; null = by season (warmer in winter)
    tau: 40,          // tank cooling time constant, hours
    heaterKw: 2.5,    // electric element power
    heaterEff: 1,     // how much of the element's nominal heat reaches usable water (learned)
    heaterMax: 65,    // electric element thermostat °C (Israeli practice: 65; factory default often 70)
    tankMax: 80,      // highest the sun can take the tank (no solar limiter: ~80 on a hot idle day)
    perPerson: 40,    // default liters of shower-temperature water per shower
    morning: '07:00', // shower times set by hand – used until there are enough showers to learn them,
    evening: '19:00', // or always if autoTimes is off
    autoTimes: true,
    kwhPrice: (window.HWM_CURRENCY || {}).price ?? 0.6352, // per kWh incl. VAT, in `currency` – for the savings card (Israel: July 2026 tariff)
    currency: (window.HWM_CURRENCY || {}).code || 'ILS',
    heaterType: 'auto', // 'solar': a solar water heater; 'electric': only the electric element; 'auto': learned from the showers
    habitMin: null,   // electric only: minutes of heating for one person's shower before the site (null = not asked yet, 0 = doesn't know)
    accel: 'auto',    // a heating accelerator (the element heats only the top part): true / false / 'auto' = detect
    accelFound: null, // what detection found: true / false / null = not enough data yet
    accelEvidence: 0, // long boiler runs followed by 2+ showers seen at the last check
    accelCheckedAt: null,
    accFrac: 0.35,    // …that part, as a share of the tank (learned; nobody needs to know the tank's size)
    tauMonths: null,  // learned cooling time per past month (0 = the last 30 days), as of driftAt
    effMonths: null,  // learned sun / element factor per past month (0 = the last 30 days), as of driftAt
    heatMonths: null,
    driftAt: null,
    tapHot: 1,        // where on the handle's way (1 = all the way on hot) this home's tap is already all hot – learned
    bg: 0             // hot water nobody logs (showers that weren't logged, dishes, hands), liters a day – learned
  };
  // Settings migrations. 2: tilted-collector irradiance with temperature-dependent losses, so
  // calibration learned under the old horizontal model starts again. 3: seasonal shower temperature.
  // 4: new temperature limits (thermostat 65, sun 80), applied only where the old defaults were kept.
  // 5: the heating accelerator is detected by default (it was a yes/no checkbox for a day).
  const MODEL = 5;
  const migration = (from, cur) => Object.assign({},
    (from ?? 0) < 2 ? { eff: DEFAULTS.eff, tin: null } : {},
    (from ?? 0) < 3 ? { tshower: null } : {},
    (from ?? 0) < 4 && (cur.heaterMax == null || cur.heaterMax === 60) ? { heaterMax: DEFAULTS.heaterMax } : {},
    (from ?? 0) < 4 && (cur.tankMax == null || cur.tankMax === 70) ? { tankMax: DEFAULTS.tankMax } : {},
    (from ?? 0) < 5 && cur.accel !== true ? { accel: 'auto' } : {},
    { model: MODEL });
  const saved = store.get('hwm.tank', {});
  if (saved.model !== MODEL) Object.assign(saved, migration(saved.model, saved));
  const cfg = Object.assign({}, DEFAULTS, { model: MODEL });
  Object.keys(DEFAULTS).forEach(k => { if (saved[k] != null && saved[k] !== '') cfg[k] = saved[k]; });
  if (saved.kwhPrice != null && !saved.currency) cfg.currency = 'ILS'; // a price set before there were currencies was in shekels
  const fam = Object.assign({ members: [], logs: [], boilers: [] }, store.get('hwm.family', {}));
  // "someone at home" is stored in the language it was made in: shown in this page's
  fam.members.forEach(m => { if (m.id.startsWith('gen')) m.name = $t`מישהו מהבית`; });
  const saveLocal = () => { store.set('hwm.tank', cfg); store.set('hwm.family', fam); };
  if (saved.model !== cfg.model || store.get('hwm.tank', {}).model !== MODEL) store.set('hwm.tank', cfg); // keep the migration

  // Every change is an op: applied locally right away, then queued for the shared sheet.
  // apps-script/Code.gs implements the same applyOp on the server.
  function applyOp(o) {
    switch (o.op) {
      case 'member': {
        const i = fam.members.findIndex(m => m.id === o.m.id);
        if (i >= 0) fam.members[i] = Object.assign({}, fam.members[i], o.m);
        else fam.members.push(Object.assign({ liters: null, n: 0, skip: {} }, o.m));
        break;
      }
      case 'delMember':
        fam.members = fam.members.filter(m => m.id !== o.id);
        fam.logs = fam.logs.filter(l => l.member !== o.id);
        break;
      case 'log':
        if (!fam.logs.some(l => l.id === o.l.id)) fam.logs.push(Object.assign({}, o.l));
        break;
      case 'delLog':
        fam.logs = fam.logs.filter(l => l.id !== o.id);
        break;
      case 'boiler': {
        const i = fam.boilers.findIndex(b => b.id === o.b.id);
        if (i >= 0) fam.boilers[i] = Object.assign({}, fam.boilers[i], o.b);
        else fam.boilers.push(Object.assign({ min: null }, o.b));
        break;
      }
      case 'delBoiler':
        fam.boilers = fam.boilers.filter(b => b.id !== o.id);
        break;
      case 'cfg':
        Object.assign(cfg, o.cfg);
        break;
      case 'order':
        fam.members.sort((a, b) => o.ids.indexOf(a.id) - o.ids.indexOf(b.id));
        break;
      case 'replace':
        fam.members = o.members || [];
        fam.logs = o.logs || [];
        fam.boilers = o.boilers || [];
        Object.keys(cfg).forEach(k => delete cfg[k]);
        Object.assign(cfg, DEFAULTS, o.cfg || {});
        break;
    }
  }

  // ---------- Shared storage (Google Sheets via Apps Script) ----------
  // don't re-render under the user's fingers while they are filling a field
  const typing = () => !!document.querySelector('#family input:focus, #family select:focus, #family textarea:focus');
  const sync = { conf: store.get('hwm.sync', null), outbox: store.get('hwm.outbox', []), busy: false, last: null, err: null };

  const HOSTED_URL = (window.HWM_HOSTED_URL || '').trim();

  async function readJson(r) {
    let j;
    try { j = await r.json(); } catch { throw new Error($t`תשובה לא תקינה מהשרת (HTTP ` + r.status + ')'); }
    if (j.error) throw new Error(j.error === 'bad key' ? $t`מפתח שגוי` : j.error === 'too many new families today' ? $t`נוצרו היום יותר מדי יומנים – נסו מחר` : j.error);
    return j;
  }

  // conf: { u: web-app URL, k: key, f: family id (hosted mode only) }
  async function api(ops) {
    const { u, k, f } = sync.conf;
    const q = (f ? 'f=' + encodeURIComponent(f) + '&' : '') + 'key=' + encodeURIComponent(k);
    const r = ops
      ? await fetch(u, { method: 'POST', body: JSON.stringify({ f, key: k, ops }) }) // text/plain → no CORS preflight
      : await fetch(u + (u.includes('?') ? '&' : '?') + q + '&_=' + Date.now());
    return (await readJson(r)).state;
  }

  async function createFamily(name) {
    const r = await fetch(HOSTED_URL, { method: 'POST', body: JSON.stringify({ action: 'create', name }) });
    const j = await readJson(r);
    return connect(HOSTED_URL, j.key, j.f);
  }

  // Server state wins; ops not yet acknowledged are replayed on top of it
  function adopt(st) {
    // a server deployed before boiler logging returns no boilers – keep ours then
    const before = panelKey();
    applyOp({ op: 'replace', members: st.members, logs: st.logs, boilers: st.boilers ?? fam.boilers, cfg: st.cfg });
    sync.outbox.forEach(applyOp);
    saveLocal();
    if (cfg.model !== MODEL && !sync.outbox.some(o => o.op === 'cfg' && o.cfg.model === MODEL)) {
      const m = migration(cfg.model, cfg);
      sync.outbox.push({ op: 'cfg', cfg: m });
      applyOp({ op: 'cfg', cfg: m });
      store.set('hwm.outbox', sync.outbox);
      saveLocal();
    }
    if (panelKey() !== before && window.HWM) HWM.reload(); // irradiance is fetched for the collector's orientation
  }
  const panelKey = () => cfg.tilt + '/' + cfg.azimuth;

  async function syncNow() {
    if (!sync.conf || sync.busy) return;
    sync.busy = true;
    try {
      const sending = sync.outbox.slice();
      const st = await api(sending.length ? sending : null);
      sync.outbox = sync.outbox.slice(sending.length);
      store.set('hwm.outbox', sync.outbox);
      adopt(st);
      sync.last = Date.now();
      sync.err = null;
      homeFromFamily();
    } catch (e) {
      sync.err = e instanceof TypeError ? $t`אין חיבור לשרת – השינויים יישלחו כשיחזור` : e.message;
    } finally {
      sync.busy = false;
    }
    if (!typing()) render(); else renderSyncStatus();
    if (!sync.err && sync.outbox.length) syncNow();
  }

  // ---------- Home location: shared in a family, per device for a guest ----------
  const sameLoc = (a, b) => !!a && !!b && a.lat === b.lat && a.lon === b.lon;
  // "my location" means the family's home once it is shared
  const asHome = (l) => ({ name: l.geo ? $t`הבית` : l.name, lat: l.lat, lon: l.lon });
  function homeFromFamily() {
    if (!sync.conf || !window.HWM) return;
    if (cfg.loc) { if (!sameLoc(cfg.loc, HWM.loc)) HWM.setLoc(cfg.loc); }
    else if (HWM.loc) { commit([{ op: 'cfg', cfg: { loc: asHome(HWM.loc) } }]); HWM.setLoc(cfg.loc); } // the first device brings its location
    else HWM.askLoc();
  }
  document.addEventListener('hwm:loc', (e) => {
    if (sync.conf && !sameLoc(cfg.loc, e.detail)) commit([{ op: 'cfg', cfg: { loc: asHome(e.detail) } }]);
  });

  // The location card lives at the top for a guest, and inside the family settings in a family
  function placeHome() {
    const card = $('locCard');
    const slot = sync.conf && window.HWM && HWM.loc && $('locSlot');
    (slot || $('locHome')).appendChild(card);
    const fp = $('famPlace');
    fp.hidden = !(sync.conf && window.HWM && HWM.loc);
    if (!fp.hidden) fp.innerHTML = $t`📍 ${esc(HWM_PLACE(HWM.loc.name))} · <button type="button" id="editHome" class="linkish">שינוי מיקום הבית</button>`;
  }
  document.addEventListener('click', (e) => {
    if (e.target.id !== 'editHome') return;
    HWM.showTab('settings');
    $('cfgBox').open = true;
  });

  function commit(ops) {
    ops.forEach(applyOp);
    saveLocal();
    if (sync.conf) {
      sync.outbox.push(...ops);
      store.set('hwm.outbox', sync.outbox);
      syncNow();
    }
    render();
  }

  async function connect(u, k, f) {
    sync.conf = { u: u.trim(), k: k.trim() };
    if (f) sync.conf.f = f;
    sync.err = null;
    try {
      const st = await api(null);
      // First device to connect uploads what it already has
      if (!st.members.length && !st.logs.length && (fam.members.length || fam.logs.length || fam.boilers.length)) {
        sync.outbox = [{ op: 'replace', members: fam.members, logs: fam.logs, boilers: fam.boilers, cfg: Object.assign({}, cfg) }];
        store.set('hwm.outbox', sync.outbox);
      } else {
        sync.outbox = [];
        store.set('hwm.outbox', sync.outbox);
        adopt(st);
      }
      store.set('hwm.sync', sync.conf);
      await syncNow();
      return true;
    } catch (e) {
      sync.conf = null;
      sync.err = e.message;
      render();
      return false;
    }
  }

  const joinLink = () => location.origin + location.pathname + '#join=' +
    btoa(unescape(encodeURIComponent(JSON.stringify(sync.conf)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

  function readJoinLink() {
    const m = location.hash.match(/join=([A-Za-z0-9_-]+)/);
    if (!m) return null;
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const b = m[1].replace(/-/g, '+').replace(/_/g, '/');
      return JSON.parse(decodeURIComponent(escape(atob(b + '==='.slice((b.length + 3) % 4)))));
    } catch { return null; }
  }

  function syncStatusText() {
    if (!sync.conf) return '';
    if (sync.err) return $t`⚠️ בעיה בסנכרון: ${esc(sync.err)}${sync.outbox.length ? $t` · יש שינויים שממתינים לשליחה` : ''}`;
    if (sync.busy && !sync.last) return $t`⏳ מסנכרן…`;
    return $t`🔗 משותף עם המשפחה${sync.last ? $t` · עודכן ` + new Date(sync.last).toLocaleTimeString(window.HWM_LOCALE || 'he-IL', { hour: '2-digit', minute: '2-digit' }) : ''}${sync.outbox.length ? $t` · ממתין לשליחה` : ''}`;
  }
  function renderSyncStatus() {
    document.querySelectorAll('.sync-status').forEach(el => { el.innerHTML = syncStatusText(); });
  }

  let wx = null; // { off, hours: [{ start, end, ghi, ta }] }

  // ---------- Model ----------
  const member = (id) => fam.members.find(m => m.id === id);
  const need = (m) => (m && m.liters != null ? m.liters : cfg.perPerson);
  // °C the tank loses per liter of shower-temperature water (energy balance, fully mixed tank)
  const perLiter = () => Math.max(1, tsh() - tin()) / cfg.liters;
  // The season's air temperature: the average of the 14 days before the simulated hour while simulating
  // (so a shower last winter is judged with winter's tap and shower temperatures), and of the last 14 days otherwise
  let seasonAir = null;
  const airMean = () => seasonAir ?? (wx ? wx.airNow : 20);
  // Comfortable shower temperature follows the season too: ~41° when it's 13° out, ~37° at 28°
  // (air: the season's air temperature; the savings estimate passes an older date's)
  function tsh(air = airMean()) {
    return cfg.tshower ?? Math.round(Math.min(42, Math.max(36, 44 - 0.25 * air)));
  }
  // Mains water follows the season: by default the average air temperature of the last days
  function tin(air = airMean()) {
    if (cfg.tin != null) return cfg.tin;
    return Math.round(Math.min(26, Math.max(12, air)));
  }
  const drawOf = (m) => need(m) * perLiter();

  const STEP = HOUR / 4;
  // A run logged as "until I switch it off" counts up to now, and at most this long if nobody does
  const MAX_OPEN = 3 * HOUR;
  // A run left open past that most likely ended by the next logged shower (people switch it off to shower,
  // and forget to say so): counting 3 hours of element made the tank look far hotter than it was
  function runEnd(b, now) {
    if (b.min != null) return b.t + b.min * 60000;
    const end = Math.min(now, b.t + MAX_OPEN);
    if (now < b.t + MAX_OPEN) return end; // may still be on
    const next = fam.logs.reduce((t, l) => (l.t > b.t && l.t < t ? l.t : t), Infinity);
    return Math.min(end, next);
  }
  const spansOf = (now) => fam.boilers.map(b => [b.t, runEnd(b, now)]).filter(s => s[1] > s[0]);
  const overlap = (spans, a, b) => spans.reduce((sum, [x, y]) => sum + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);
  const activeRun = (now) => fam.boilers.find(b => b.t <= now && now < (b.min != null ? b.t + b.min * 60000 : b.t + MAX_OPEN));

  // ---------- The tank: one mixed volume, or – with a heating accelerator – two layers ----------
  // How many showers there are depends on the heat in the tank, so without an accelerator it's kept as one
  // mixed volume: S = { t, b } with t = b. An accelerator's element heats only the top part of the tank (a
  // share f of it, learned), so there the model keeps two layers: showers take from the top and cold comes in
  // at the bottom – hot to the end, then cold quite suddenly – the element heats only the top, the sun and the
  // cooling act on both. t is what comes out of the tap. With f = 1 every formula is the one-volume one.
  const accelOn = () => cfg.accel === true || (cfg.accel === 'auto' && cfg.accelFound === true);
  const accF = () => (accelOn() ? Math.min(0.9, Math.max(0.1, cfg.accFrac)) : 1);
  const tank = (T) => ({ t: T, b: T });
  const stat = () => Math.min(cfg.heaterMax, cfg.tankMax);
  const elecPerMin = (heff = cfg.heaterEff) => cfg.heaterKw * heff * 60 / (cfg.liters * CP); // °C a minute, whole tank

  // A shower of L liters at shower temperature: the tank after it, and the tap temperature at its start and end
  function drawS(S, L) {
    const f = accF(), ts = tsh(), ti = tin();
    if (f >= 1) { const end = S.t - L * Math.max(1, ts - ti) / cfg.liters; return { S: tank(Math.max(ti, end)), start: S.t, end }; }
    let t = S.t, b = S.b;
    const top = f * cfg.liters, bottom = (1 - f) * cfg.liters, n = 10;
    for (let k = 0; k < n; k++) { // in small parts: hot from the top, the bottom moves up, cold comes in below
      const hot = t > ts ? (L / n) * Math.max(1, ts - ti) / Math.max(1, t - ti) : L / n;
      const nt = t - Math.min(1, hot / top) * (t - b);
      b = Math.max(ti, b - Math.min(1, hot / bottom) * (b - ti));
      t = Math.max(ti, nt);
    }
    return { S: { t, b }, start: S.t, end: t };
  }
  // The element on for `min` minutes (the accelerator heats only the top, so the top warms faster)
  function heatS(S, min, heff = cfg.heaterEff) {
    const f = accF();
    if (min <= 0 || S.t >= stat()) return S;
    const t = Math.min(stat(), S.t + elecPerMin(heff) * min / f);
    return f >= 1 ? tank(t) : { t, b: S.b };
  }
  // Minutes until the element's thermostat stops it
  const minutesToStat = (S) => (S.t >= stat() ? 0 : Math.ceil((stat() - S.t) / (elecPerMin() / accF())));
  // ---------- The advice is a little cautious (the learning isn't) ----------
  // A shower counts as hot only if the tank would end it SAFE_END degrees above shower temperature – about
  // two more minutes of water – so a slightly longer or hotter shower than usual still stays hot. Until the
  // site has data on someone, they're taken to use a quarter more than the default: a first guess should
  // rather say too few showers than too many.
  const SAFE_END = 2, NEW_PERSON = 1.25;
  const planNeed = (m) => (m && m.liters != null ? m.liters : cfg.perPerson * NEW_PERSON);
  const planDraw = (m) => planNeed(m) * perLiter();
  const okEnd = () => tsh() + SAFE_END;

  // ---------- People who shower until the hot water runs out ----------
  // Some people simply use whatever hot water there is. Their answer is nearly always "ran out", so the
  // learning gives them huge showers and the advice would keep the boiler on for ages – while more boiler
  // only makes their shower longer. Their signs: most of their showers "run out", also when the tank held
  // half as much again as a normal shower needs, and so the learning gives them at least two normal showers
  // (tested: someone using it all came out at 111 L against 36–49 for the rest). The learning keeps them as they are (they do empty the tank for whoever comes next); the
  // advice heats for a normal shower for them, and suggests they shower last.
  let elasticIds = new Set(), elasticKey = '';
  function findElastic() {
    if (!wx) return elasticIds;
    const logs = learnableLogs();
    const key = [logs.length, logs.length ? logs[logs.length - 1].t : 0, cfg.eff, cfg.tau, cfg.driftAt, cfg.perPerson].join('|');
    if (key === elasticKey) return elasticIds;
    elasticKey = key;
    const byMember = {};
    logs.forEach((l, i) => { (byMember[l.member] ||= []).push(i); });
    // of the showers that had hot water at the start, most "ran out" (no hot water at all says nothing about them)
    const cand = Object.entries(byMember).filter(([id, idx]) => {
      const m = member(id), hot = idx.filter(i => logs[i].outcome !== 'none');
      if (!m || m.liters == null || m.liters < 2 * cfg.perPerson) return false;
      return hot.length >= 5 && hot.filter(i => logs[i].outcome === 'partial').length / hot.length >= 0.6;
    });
    const out = new Set();
    if (cand.length) {
      const before = tempsBeforeShowers(simPlan(logs)); // the tank as the model expected it, before each answer
      for (const [id, idx] of cand) {
        const ran = idx.filter(i => logs[i].outcome === 'partial');
        const rich = ran.filter(i => {
          seasonAir = before[i].air;
          try { return before[i].S.t >= tsh() + 1.5 * cfg.perPerson * perLiter(); } finally { seasonAir = null; }
        }).length;
        if (rich >= 3) out.add(id);
      }
    }
    elasticIds = out;
    return out;
  }
  const isElastic = (m) => !!m && elasticIds.has(m.id);
  // their own shower: a normal one for someone who'd use it all anyway
  const selfNeed = (m) => (isElastic(m) ? cfg.perPerson : planNeed(m));
  // one person's shower: is it hot for them (start/end), and the tank after it (they may use up the rest)
  function showerOf(S, m) {
    const D = drawS(S, selfNeed(m));
    return isElastic(m) ? { start: D.start, end: D.end, S: drawS(S, planNeed(m)).S } : D;
  }

  // Boiler minutes for one shower of L liters to be hot to the end (capped: not even at the thermostat).
  // With an accelerator there's a margin: the water goes cold suddenly there, so a shower planned to end
  // exactly at shower temperature ends cold at the smallest error in the estimate. (Tested on a stratified
  // tank: 30 of 36 promised showers hot instead of 25; in one mixed volume it gained 1 for 12% more boiler.)
  const HEAT_MARGIN = 3; // °C, accelerator only
  function minutesFor(S, L) {
    const endAfter = (m) => drawS(heatS(S, m), L).end;
    if (endAfter(0) >= okEnd() - 0.05) return { min: 0, capped: false }; // hot enough without the boiler
    const ok = (m) => endAfter(m) >= tsh() + Math.max(SAFE_END, accF() < 1 ? HEAT_MARGIN : 0) - 0.05;
    const max = minutesToStat(S);
    if (!ok(max)) return { min: Math.max(1, max), capped: endAfter(max) < tsh() - 0.05 };
    let lo = 0, hi = max;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ok(mid)) hi = mid; else lo = mid; }
    return { min: Math.max(1, hi), capped: false };
  }

  // Useful heat from the collector over `hrs` hours, in °C of tank temperature. Flat-plate model:
  // optical gain minus a loss that grows with (tank − air), so cold days deliver less for the same sun.
  function solarGain(T, h, hrs, eff = cfg.eff) {
    const q = cfg.area * (eff * (h.gti || 0) - cfg.ul * (T - (h.ta ?? tin()))); // W
    if (q <= 0 || T >= cfg.tankMax) return 0; // thermosiphon stops when it would lose heat, or at the limit
    return Math.min(q * 3600 * hrs / 1000 / (cfg.liters * CP), cfg.tankMax - T);
  }

  // One step of `hrs` hours inside weather hour h, the element on for onH of them: sun (the collector takes
  // the bottom water), element (top only with an accelerator, up to its thermostat), cooling; returns the
  // tank and the sun's share. k: the cooling factor, when the caller has it already.
  function stepS(S, h, hrs, onH, eff = cfg.eff, heff = cfg.heaterEff, k = Math.exp(-hrs / cfg.tau)) {
    const f = accF();
    let t = S.t, b = f >= 1 ? S.t : S.b;
    const sun = solarGain(b, h, hrs, eff);
    t += sun; b += sun;
    if (onH > 0 && t < stat()) t = Math.min(stat(), t + cfg.heaterKw * heff * 3600 * onH / (cfg.liters * CP) / f);
    const ta = h.ta ?? tin();
    t = Math.min(ta + (t - ta) * k, cfg.tankMax);
    if (f >= 1) return { S: tank(t), sun };
    b = Math.min(ta + (b - ta) * k, cfg.tankMax);
    if (b > t) t = b = f * t + (1 - f) * b; // warmer water below rises: the layers mix
    return { S: { t, b }, sun };
  }
  function step(S, h, a, b, spans) { return bgDraw(stepS(S, h, (b - a) / HOUR, overlap(spans, a, b) / HOUR).S, a, b); }

  // ---------- Hot water nobody logs ----------
  // Not every shower gets logged, and dishes and hands take hot water too. The site learns how much goes
  // like that (liters a day) and takes it out evenly in the evening, when people are home and most of it
  // goes – otherwise a tank that keeps losing more than the logged showers looks hotter than it is.
  // (Showers that weren't logged but came in the usual evening round don't show up here – the plan counts
  // everyone's shower anyway; tested: a family logging half its showers learned 0 L.)
  const BG_FROM = 17, BG_HOURS = 7; // 17:00–24:00
  // the share of a day's unlogged use between a and b
  function bgShare(a, b) {
    const d0 = dayStart(a);
    let sum = 0;
    for (let d = d0; d < b; d += DAY) {
      const x = d + BG_FROM * HOUR, y = x + BG_HOURS * HOUR;
      sum += Math.max(0, Math.min(b, y) - Math.max(a, x));
    }
    return sum / (BG_HOURS * HOUR);
  }
  function bgDraw(S, a, b, bg = cfg.bg) {
    if (!(bg > 0)) return S;
    const sh = bgShare(a, b);
    return sh > 0 ? drawS(S, bg * sh).S : S;
  }

  // A logged shower also corrects the simulated state: the answer says where the tank was (at the tap, at the
  // start and at the end of the shower), so the tank is first moved into that range – both layers alike – and
  // then the shower is taken out, as it was in the real tank.
  function applyLog(S, l) {
    if (l.boiler) S = accF() >= 1 ? tank(Math.max(S.t, cfg.heaterMax)) : { t: Math.max(S.t, cfg.heaterMax), b: S.b }; // logged before boiler runs had their own log
    const L = need(member(l.member)), ts = tsh();
    if (l.outcome !== 'planned') { // a what-if shower: nothing observed
      const [endLo, endHi, startLo, startHi] =
        l.outcome === 'plenty' ? [ts + (allHotAt(l) ? 0 : EDGE), Infinity, -Infinity, Infinity]
        : l.outcome === 'edge' ? [ts, ts + EDGE, -Infinity, Infinity]
        : l.outcome === 'full' ? [ts, Infinity, -Infinity, Infinity]
        : l.outcome === 'partial' ? [-Infinity, ts, ts, Infinity]
        : [-Infinity, Infinity, -Infinity, ts];
      for (let it = 0; it < 2; it++) { // the end moves about as much as the tank (exactly, in one volume)
        const D = drawS(S, L);
        const lo = Math.max(endLo - D.end, startLo - D.start), hi = Math.min(endHi - D.end, startHi - D.start);
        const sh = Math.min(hi, Math.max(lo, 0));
        if (!sh) break;
        S = accF() >= 1 ? tank(S.t + sh) : { t: S.t + sh, b: S.b + sh };
      }
    }
    return drawS(S, L).S;
  }

  // Simulates in 15-minute steps; returns the tank temperature just before stopAt, the trace,
  // and the solar heating per local date ({ total, soFar } in °C). `extra`: what-if showers
  // ({ t, member, outcome: 'planned' }) added on top of the logged ones.
  // The tank forgets within a few days, so it starts 10 days before (keeps planning fast with months of weather).
  function run(stopAt = Infinity, extra = []) {
    const H = wx.hours, now = Date.now();
    const from = Math.max(H[0].start, Math.min(stopAt, now) - 10 * DAY);
    const i0 = Math.max(0, H.findIndex(h => h.end > from));
    const spans = spansOf(now).filter(s => s[1] > H[i0].start);
    const logs = fam.logs.filter(l => l.t >= H[i0].start).concat(extra).sort((a, b) => a.t - b.t);
    let S = tank((H[i0].ta ?? tin()) + 5), li = 0;
    const pts = [], byDay = {}, obs = [];
    const gainsByDate = () => Object.fromEntries(Object.entries(byDay).map(([k, g]) => [new Date(k * DAY).toISOString().slice(0, 10), g]));
    try {
    for (let i = i0; i < H.length; i++) {
      const h = H[i];
      seasonAir = h.air;
      for (let a = h.start; a < h.end; a += STEP) {
        const b = a + STEP;
        pts.push({ t: a, T: S.t });
        while (li < logs.length && logs[li].t < b && logs[li].t < stopAt) {
          const l = logs[li++];
          if (l.outcome === 'planned') { S = applyLog(S, l); continue; }
          obs.push({ l, T: S.t });
          S = applyLog(S, l);
          pts.push({ t: l.t, T: S.t, log: l });
        }
        if (b > stopAt) {
          // the part of this step up to stopAt, so the tank moves minute by minute (a boiler switched on
          // 5 minutes ago shows already, not only once its 15-minute step is over)
          if (stopAt > a) S = step(S, h, a, stopAt, spans);
          return { T: S.t, S, pts, gains: gainsByDate(), obs };
        }
        const r = stepS(S, h, (b - a) / HOUR, overlap(spans, a, b) / HOUR);
        const g = byDay[Math.floor((a + wx.off) / DAY)] ||= { total: 0, soFar: 0 };
        g.total += r.sun;
        if (b <= now) g.soFar += r.sun;
        S = bgDraw(r.S, a, b);
      }
    }
    } finally { seasonAir = null; }
    pts.push({ t: H[H.length - 1].end, T: S.t });
    return { T: S.t, S, pts, gains: gainsByDate(), obs };
  }

  // ---------- Learning ----------
  // Nobody needs to know their tank: volume, collector area, angle and efficiency only matter as
  // ratios, so the model keeps fixed defaults for them and learns lumped factors instead:
  //   eff        – how fast this tank heats from the sun (per unit of radiation on the collector)
  //   tau        – how fast it cools down overnight
  //   heaterEff  – how fast the electric element heats it
  //   liters     – per person, how much of the tank's heat one shower takes (relative to the tank)
  // Every shower with weather data (last ~30 days) is a constraint on the tank temperature just
  // before it: "hot to the end" → T − draw ≥ shower temp; "ran out" → T > shower temp > T − draw;
  // "no hot water" → T ≤ shower temp. The fit finds the factors that best satisfy all of them,
  // pulled gently toward the defaults so a few showers don't swing it.
  // Each outcome is treated as uncertain around the threshold (σ ≈ 2.5°C): "hot to the end" when
  // the model says the tank was barely enough counts as weaker evidence than when it was very hot.
  const SIGMA = 2.5;
  const PRIOR_WEIGHT = 1.5; // per (ln of the ratio to the default)²
  const NO_SUN = 0.2;
  // Learned that the sun alone can't heat a shower here: a clear day of this season, with no heater and nobody
  // showering, still leaves the tank short of shower temperature. No solar heater, or collectors that don't heat –
  // the showers can't tell "a little sun" from none, and the answer is the same: the heater does the work.
  const noSolar = () => !!wx && learnableLogs().length >= 8 && clearDayPeak() < tsh();
  // Only the electric element heats: chosen by the family, or (if they didn't say) learned. No sun in the model or the words.
  // Only the family's own answer switches to electric mode: a weak winter sun on a real solar heater looks the same
  // as no sun at all, so when the showers suggest it the site asks (sunQuestion) instead of deciding.
  const electric = () => cfg.heaterType === 'electric';
  const sunDoubt = () => cfg.heaterType === 'auto' && noSolar();
  const NO_SUN_EFF = 0.002;
  function setHeaterType(kind) {
    const ops = { heaterType: kind };
    if (kind === 'electric') Object.assign(ops, { eff: NO_SUN_EFF, effMonths: null });
    else if (cfg.heaterType === 'electric') Object.assign(ops, { eff: DEFAULTS.eff, effMonths: null }); // learn the sun again
    store.set('hwm.heaterChosen', true);
    commit([{ op: 'cfg', cfg: ops }]);
    syncKind();
  }
  // the welcome card's question: the answer chosen, and what דּוּדוּשׁ does for that kind of heater
  function syncKind() {
    document.body.classList.toggle('electric', electric());
    const chosen = store.get('hwm.heaterChosen', false) ? cfg.heaterType : null;
    document.querySelectorAll('[data-heater]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.heater === chosen)));
    document.querySelectorAll('.kind-pitch').forEach(p => { p.hidden = p.dataset.for !== (chosen || 'solar'); });
  }
  function clearDayPeak() {
    let S = tank(tin()), peak = S.t;
    const ta = airMean();
    for (let h = 6; h < 19; h++) {
      const x = (h + 0.5 - 6.5) / 11;
      S = stepS(S, { gti: x > 0 && x < 1 ? 850 * Math.sin(x * Math.PI) : 0, ta }, 1, 0).S;
      peak = Math.max(peak, S.t);
    }
    return peak;
  }
  const sq = (x) => x * x;
  const cdf = (x) => 1 / (1 + Math.exp(-1.7 * x / SIGMA));
  // Outcomes, by what the tank had left at the end of the shower (x = end temperature − shower temp):
  //   plenty  – still mixing in cold at the end:            x > EDGE
  //   edge    – hot to the end, but on the hot tap only:    0 < x < EDGE   (almost a measurement)
  //   full    – hot to the end (logged before the question): x > 0
  //   partial – ran out during the shower;  none – no hot water from the start
  const EDGE = 3;
  // Where the handle stood isn't the share of hot water: on many taps the water is all hot long before the end of the
  // handle's way, so "a quarter from hot" may already be all the tank has. Each home's tap is learned (cfg.tapHot), and
  // a place is read as: handle ≈ tapHot × the share of hot water the shower needed from a tank that warm.
  // On simulated homes with such taps, reading every place short of all-hot as "heat to spare" left more cold showers.
  const TAP_ID = /~t(\d+)$/; // the place, in % of the way to hot, is at the end of the log's id
  const TAP_PLACES = [1, 0.85, 0.7, 0.5, 0.35], TAP_SIGMA = 0.12, TAP_SLIP = 0.15, TAP_LIMIT = 0.5; // slip: marked carelessly
  const TAP_USUAL = 0.8, TAP_LO = 0.35;
  const tapPlace = (l) => { const m = TAP_ID.exec(l.id); return m && (l.outcome === 'plenty' || l.outcome === 'edge') ? +m[1] / 100 : null; };
  // on this home's tap, was that place already all hot (or nearly)? Then it doesn't say there was heat to spare
  const allHotAt = (l) => { const p = tapPlace(l); return p != null && p >= cfg.tapHot - 0.1; };
  // chance of the logged answer; P: outcomeProbs at that shower
  function answerProb(P, l) {
    const place = tapPlace(l);
    if (place == null) return P[l.outcome];
    const at = (x) => { // x: how much warmer than the shower the tank was at the end
      const h = cfg.tapHot * P.gap / (P.gap + Math.max(0, x));
      let all = 1e-9, mine = 0;
      for (const q of TAP_PLACES) { const w = Math.exp(-sq((q - h) / TAP_SIGMA) / 2); all += w; if (Math.abs(q - place) < 0.01) mine = w; }
      // hotter than such a tank should need is only a hint: a tap with a heat limiter mixes in cold by itself
      if (h < place) mine = Math.max(mine, TAP_LIMIT * all);
      return (1 - TAP_SLIP) * mine / all + TAP_SLIP / TAP_PLACES.length;
    };
    return P.full * (0.25 * at(P.x - 3) + 0.5 * at(P.x) + 0.25 * at(P.x + 3)); // the model's own temperature isn't exact
  }
  // start, end: the tap temperature at the start and at the end of the shower
  function outcomeProbs(start, end) {
    const x = end - tsh();
    const full = cdf(x), plenty = cdf(x - EDGE), none = cdf(tsh() - start);
    return { x, gap: Math.max(1, tsh() - tin()), full, plenty, edge: Math.max(1e-6, full - plenty), none, partial: Math.max(1e-6, 1 - full - none) };
  }
  // For the accuracy score the three main answers are compared: hot to the end / ran out / none
  const coarse = (o) => (o === 'plenty' || o === 'edge' ? 'full' : o);

  // Lean re-simulation for learning: only the tank temperature just before each logged shower (and the
  // season then). Everything that doesn't depend on the learned factors – which weather hour each 15-minute
  // step is in, how long the boiler was on in it, which showers come before it – is laid out once (simPlan)
  // and reused by every trial of the fit. Weeks without showers are skipped: each stretch of showers starts
  // simulating 3 days before its first one, by which time the tank has forgotten where it started.
  function simPlan(logs) {
    const H = wx.hours, spans = spansOf(Date.now());
    const hi = [], on = [], reset = [], logEnd = [], blk = [], bgs = [], now = Date.now();
    let li = 0, i = 0;
    while (li < logs.length) {
      const segStart = Math.max(H[0].start, logs[li].t - 3 * DAY);
      while (i < H.length && H[i].end <= segStart) i++;
      let first = true;
      for (; i < H.length; i++) {
        const h = H[i];
        for (let a = Math.max(h.start, Math.floor(segStart / STEP) * STEP); a < h.end; a += STEP) {
          while (li < logs.length && logs[li].t < a + STEP) li++;
          hi.push(i); on.push(overlap(spans, a, a + STEP) / HOUR); reset.push(first ? 1 : 0); logEnd.push(li); bgs.push(bgShare(a, a + STEP));
          blk.push(Math.max(0, Math.floor((now - a) / BLOCK)));
          first = false;
        }
        // the stretch ends after its last shower, unless the next one is within a week
        if (li >= logs.length || (li > 0 && logs[li].t - logs[li - 1].t > 7 * DAY && h.end > logs[li - 1].t)) { i++; break; }
      }
      if (i >= H.length) break;
    }
    return { logs, n: hi.length, hi, on, reset, logEnd, blk, bgs, blocks: blk.length ? Math.max(...blk) + 1 : 1 };
  }

  // drift: per-month factors { eff: [], heat: [] } (index 0 = the last 30 days); without it, today's for all
  function tempsBeforeShowers(P, drift) {
    const H = wx.hours, logs = P.logs, out = [];
    const decays = drift && drift.tau ? drift.tau.map(t => Math.exp(-0.25 / t)) : null, decay = Math.exp(-0.25 / cfg.tau);
    let S = tank(20), li = 0;
    try {
      for (let s = 0; s < P.n; s++) {
        const h = H[P.hi[s]];
        seasonAir = h.air;
        if (P.reset[s]) S = tank((h.ta ?? tin()) + 5);
        while (li < P.logEnd[s]) { out.push({ S, air: h.air }); S = applyLog(S, logs[li]); li++; }
        const b = P.blk[s];
        S = stepS(S, h, 0.25, P.on[s], drift ? drift.eff[b] : cfg.eff, drift ? drift.heat[b] : cfg.heaterEff, decays ? decays[b] : decay).S;
        if (cfg.bg > 0 && P.bgs[s]) S = drawS(S, cfg.bg * P.bgs[s]).S;
      }
    } finally { seasonAir = null; }
    while (out.length < logs.length) out.push({ S, air: airMean() });
    return out;
  }

  // Up to a year of showers is learned from. Recent ones count more – collectors get dusty and are washed by
  // rain, an element scales up – while last season's still help when it comes round again.
  // How well the collectors and the element work may change from month to month (each month has its own
  // value, kept close to its neighbours); people's habits and the tank are taken as steady, recent showers
  // counting more.
  // the cooling moves between months only on clear evidence (freer, it soaked up other misfits)
  const TAU_DRIFT_WEIGHT = 60; // tested: 6 lost 3 of 36 hot showers on the accelerator check, 60 kept it, and still learned the cold
  const HISTORY = 365 * DAY, HALF_LIFE = 90 * DAY, MIN_WEIGHT = 0.25, BLOCK = 30 * DAY, DRIFT_WEIGHT = 6;
  // unlogged use: learned from this many showers on; a shower's worth a day costs as much as a factor 2.7 off its default
  const BG_MIN_LOGS = 12, BG_SHIFT = 10, BG_WEIGHT = 1;
  const weight = (l, now) => Math.max(MIN_WEIGHT, Math.pow(0.5, (now - l.t) / HALF_LIFE));

  function learnableLogs() {
    const start = Math.max(wx.hours[0].start, Date.now() - HISTORY), now = Date.now();
    return fam.logs.filter(l => l.t >= start && l.t <= now && !l.boiler).sort((a, b) => a.t - b.t);
  }

  // probability of each logged answer under the current factors (with the season at the time of the shower)
  function probsAt(o, m) {
    seasonAir = o.air;
    try { const D = drawS(o.S, need(m)); return outcomeProbs(D.start, D.end); } finally { seasonAir = null; }
  }

  function negLogLik(P, now, drift) {
    const Ts = tempsBeforeShowers(P, drift);
    let e = 0;
    P.logs.forEach((l, i) => { e -= weight(l, now) * Math.log(Math.max(1e-6, answerProb(probsAt(Ts[i], member(l.member)), l))); });
    return e;
  }

  // The model's answer for a shower: hot to the end / ran out / none
  const likeliest = (p) => ['full', 'partial', 'none'].reduce((a, b) => (p[a] >= p[b] ? a : b));
  // What it said before each shower was logged and learned from, kept on this phone (by the log's id without its place)
  const said = store.get('hwm.said', {});
  function keepSaid(l, answer) {
    said[l.id.replace(TAP_ID, '')] = answer;
    const ids = Object.keys(said);
    ids.slice(0, Math.max(0, ids.length - 100)).forEach(k => { delete said[k]; });
    store.set('hwm.said', said);
  }
  // Was it right, shower by shower? By what it said at the time, or (logged elsewhere, or before that was kept) by
  // what it would say now
  let judgedCache = { key: '', list: [] };
  function judged() {
    const logs = learnableLogs();
    const key = logs.map(l => l.id + l.outcome).join() + JSON.stringify([cfg.driftAt, cfg.eff, cfg.tau, cfg.heaterEff, cfg.bg, fam.boilers.length, wx.hours.length]);
    if (judgedCache.key === key) return judgedCache.list;
    const Ts = tempsBeforeShowers(simPlan(logs));
    // right after someone had no hot water, the next one won't either – too easy to count
    const list = logs.map((l, i) => ({ l, i })).filter(({ l, i }) => !(i && logs[i - 1].outcome === 'none' && l.t - logs[i - 1].t < 2 * HOUR))
      .map(({ l, i }) => ({ t: l.t, hit: (said[l.id.replace(TAP_ID, '')] || likeliest(probsAt(Ts[i], member(l.member)))) === coarse(l.outcome) }));
    judgedCache = { key, list };
    return list;
  }
  // How often that was right in the last month (shown to the family)
  function accuracy() {
    const fair = judged().filter(x => x.t >= Date.now() - 30 * DAY);
    return fair.length < 5 ? null : { pct: Math.round(fair.filter(x => x.hit).length / fair.length * 100), n: fair.length };
  }
  // How far to trust it now: the share it got right, the latest showers counting most (one miss takes off about a tenth)
  function trust() {
    let hits = 1, all = 1, w = 1;
    for (const x of judged().slice().reverse()) { all += w; if (x.hit) hits += w; w *= 0.9; }
    return hits / all;
  }

  function fit() {
    const logs = learnableLogs(), now = Date.now();
    if (!logs.length) return [];
    const P = simPlan(logs);
    // the sun and the element get a value per month (0 = the last 30 days), starting from the last fit's
    // (kept in the settings, shifted by the months since) or else from today's
    const since = cfg.driftAt ? Math.round((now - cfg.driftAt) / BLOCK) : 0;
    const start = (saved, today) => Array.from({ length: P.blocks }, (_, b) =>
      !b ? today : (saved && saved.length ? saved[Math.min(saved.length - 1, Math.max(0, b - since))] : today));
    const drift = { eff: start(cfg.effMonths, cfg.eff), heat: start(cfg.heatMonths, cfg.heaterEff), tau: start(cfg.tauMonths, cfg.tau) };
    const knob = (get, set, prior, lo, hi, group) => ({ get, set, prior, lo, hi, group });
    const monthly = (arr, prior, lo, hi, group) => arr.map((_, b) => knob(() => arr[b], v => { arr[b] = v; }, b ? null : prior, lo, hi, group));
    // the sun may come out at almost nothing: a home with no solar heater (or collectors that don't work)
    const sun = cfg.heaterType === 'electric' ? [] : monthly(drift.eff, DEFAULTS.eff, 0.002, 1.5, 'sun');
    // cooling per month too: a tank on a cold, windy roof loses heat faster in winter (tested on a summer →
    // autumn family: one value for the year learned 72 h where the truth was 23, and once promised a hot
    // shower that ran out; per month it learned 45 h and missed none)
    const cool = monthly(drift.tau, DEFAULTS.tau, 10, 150, 'cool');
    const knobs = [...sun, ...cool];
    const elec = fam.boilers.some(b => runEnd(b, now) > wx.hours[0].start) ? monthly(drift.heat, DEFAULTS.heaterEff, 0.3, 2, 'elec') : [];
    knobs.push(...elec);
    // with an accelerator: how much of the tank its element heats (shows after long runs: more minutes stop helping)
    const acc = accelOn() && elec.length ? [knob(() => cfg.accFrac, v => { cfg.accFrac = v; }, DEFAULTS.accFrac, 0.1, 0.9, 'acc')] : [];
    knobs.push(...acc);
    for (const id of new Set(logs.map(l => l.member))) {
      const m = member(id);
      if (m) knobs.push(knob(() => need(m), v => { m.liters = v; }, cfg.perPerson, 5, 250, 'use'));
    }
    // how early this home's tap is all hot, from the places marked on the line
    const tapOn = logs.some(l => tapPlace(l) != null);
    if (tapOn) knobs.push(knob(() => cfg.tapHot, v => { cfg.tapHot = v; }, TAP_USUAL, TAP_LO, 1, 'tap'));
    // hot water nobody logged, once there are enough showers to tell it from the rest (searched with an
    // offset, since the search multiplies and 0 is where it starts)
    const bgOn = logs.length >= BG_MIN_LOGS;
    if (!bgOn) cfg.bg = 0;
    else knobs.push(knob(() => cfg.bg + BG_SHIFT, v => { cfg.bg = Math.max(0, v - BG_SHIFT); }, null, BG_SHIFT, BG_SHIFT + 200, 'bg'));
    // Directions to search: each factor alone, plus factors that can stand in for each other moved
    // together (every month's sun; sun + boiler heating; everyone's usage), or the search stalls where one compensates
    const moves = knobs.map(k => [k]);
    for (const ks of [sun, elec, [...sun, ...elec], knobs.filter(k => k.group === 'use'), cool.length > 1 ? cool : []]) if (ks.length > 1) moves.push(ks);
    // less sun with a stronger element explains the same evenings: try trading one for the other too, or a home
    // without a solar heater stays stuck at "some sun, a weak element"
    const inverse = (k) => ({ get: () => 1 / k.get(), set: (v) => k.set(1 / v), lo: 1 / k.hi, hi: 1 / k.lo });
    if (elec.length) moves.push([...sun, ...elec.map(inverse)]);
    // a bigger heated part with a stronger element warms the top at the same pace: try them together too
    if (acc.length) moves.push([...acc, ...elec]);
    // the prior pulls today's values (and tau, and each person) toward the defaults; neighbouring months toward each other
    const smooth = (arr) => arr.reduce((s, v, b) => s + (b ? sq(Math.log(v / arr[b - 1])) : 0), 0);
    const cost = () => negLogLik(P, now, drift)
      // below a fifth of an average collector the pull stops: there only the showers decide (no solar heater)
      + PRIOR_WEIGHT * knobs.reduce((s, k) => s + (k.prior ? sq(Math.log(k.group === 'sun' ? Math.max(k.get() / k.prior, NO_SUN) : k.get() / k.prior)) : 0), 0)
      + DRIFT_WEIGHT * (smooth(drift.eff) + (elec.length ? smooth(drift.heat) : 0)) + TAU_DRIFT_WEIGHT * smooth(drift.tau)
      + BG_WEIGHT * sq(cfg.bg / cfg.perPerson);
    // Multiplicative coordinate search, coarse to fine
    let best = cost();
    for (const f of [1.6, 1.25, 1.08, 1.02]) {
      for (let pass = 0, moved = true; pass < 8 && moved; pass++) {
        moved = false;
        for (const ks of moves) {
          const v0 = ks.map(k => k.get());
          for (const g of [f, 1 / f]) {
            ks.forEach((k, i) => k.set(Math.min(k.hi, Math.max(k.lo, v0[i] * g))));
            const c = cost();
            if (c < best - 1e-6) { best = c; moved = true; break; }
            ks.forEach((k, i) => k.set(v0[i]));
          }
        }
      }
    }
    fitCost = best;
    cfg.eff = drift.eff[0];
    if (drift.tau) cfg.tau = drift.tau[0];
    if (elec.length) cfg.heaterEff = drift.heat[0];
    const r3 = (arr) => arr.map(v => +v.toFixed(3));
    Object.assign(cfg, { effMonths: r3(drift.eff), heatMonths: r3(drift.heat), driftAt: now });
    if (drift.tau) cfg.tauMonths = drift.tau.map(v => +v.toFixed(1));
    cfg.bg = Math.round(cfg.bg);
    const ops = [{ op: 'cfg', cfg: { eff: +cfg.eff.toFixed(3), tau: +cfg.tau.toFixed(1), heaterEff: +cfg.heaterEff.toFixed(3), effMonths: cfg.effMonths, heatMonths: cfg.heatMonths, driftAt: now, bg: cfg.bg } }];
    if (drift.tau) ops[0].cfg.tauMonths = cfg.tauMonths;
    if (tapOn) ops[0].cfg.tapHot = +cfg.tapHot.toFixed(2);
    if (acc.length) ops[0].cfg.accFrac = +cfg.accFrac.toFixed(2);
    for (const m of fam.members) {
      const n = logs.filter(l => l.member === m.id).length;
      if (n) ops.push({ op: 'member', m: { id: m.id, liters: Math.round(need(m)), n } });
    }
    return ops;
  }

  // Share of a hot (60°C) tank one shower takes, at this season's shower and mains temperatures
  const share = (m) => Math.round(need(m) * (tsh() - tin()) / Math.max(1, 60 - tin()) / cfg.liters * 100);

  // A person's shower in words: its size beside a usual one, and how many like it a hot (60°C) tank gives in a row
  const HOT_TANK = 60, MANY = 9;
  const showerSize = (m) => { const r = need(m) / cfg.perPerson; return r > 1.2 ? $t`מקלחת ארוכה` : r < 0.8 ? $t`מקלחת קצרה` : $t`מקלחת רגילה`; };
  function showersInHotTank(m) {
    let T = tank(HOT_TANK), n = 0;
    for (; n < MANY; n++) { const D = drawS(T, need(m)); if (D.end < tsh()) break; T = D.S; }
    return n;
  }
  function showerSays(m) {
    const n = showersInHotTank(m);
    return n >= MANY ? $t`דוד חם מספיק להרבה כאלה` : n > 1 ? $t`דוד חם מספיק ל-${ltr(n)} כאלה` : n ? $t`דוד חם מספיק לאחת כזו` : $t`גם דוד חם לא מספיק לה עד הסוף`;
  }

  // What a newly logged shower taught the model, in words
  // unsure: it isn't clear whose shower it was (see verdict), so nobody's is called long or short
  function lesson(before, l, unsure) {
    const m = member(l.member);
    const parts = [];
    if (m && !unsure && before.liters !== need(m)) {
      const r = need(m) / before.liters;
      if (r > 1.08) parts.push(isGeneric(m) ? $t`המקלחות בבית ארוכות ממה שחשבתי – כ-${share(m)}% ממני כשאני חם.` : $t`המקלחות של ${m.name} ארוכות ממה שחשבתי – כ-${share(m)}% ממני כשאני חם.`);
      else if (r < 0.93) parts.push(isGeneric(m) ? $t`המקלחות בבית קצרות ממה שחשבתי – כ-${share(m)}% ממני כשאני חם.` : $t`המקלחות של ${m.name} קצרות ממה שחשבתי – כ-${share(m)}% ממני כשאני חם.`);
    }
    const se = cfg.eff / before.eff;
    if (se > 1.08) parts.push($t`אני מתחמם מהשמש מהר יותר ממה שחשבתי.`);
    else if (se < 0.93) parts.push($t`אני מתחמם מהשמש לאט יותר ממה שחשבתי.`);
    const st = cfg.tau / before.tau;
    if (st > 1.1) parts.push($t`אני שומר חום בלילה טוב יותר ממה שחשבתי.`);
    else if (st < 0.9) parts.push($t`אני מתקרר בלילה מהר יותר ממה שחשבתי.`);
    const sh = cfg.heaterEff / before.heaterEff;
    if (sh > 1.08) parts.push($t`החימום החשמלי שלי מהיר ממה שחשבתי.`);
    else if (sh < 0.93) parts.push($t`החימום החשמלי שלי איטי ממה שחשבתי.`);
    if (cfg.bg - (before.bg || 0) >= 8) parts.push($t`כנראה הולכים ממני יותר מים חמים מחוץ למקלחות (כלים, ידיים, אורחים) ממה שחשבתי.`);
    else if ((before.bg || 0) - cfg.bg >= 8) parts.push($t`הולכים ממני פחות מים חמים מחוץ למקלחות ממה שחשבתי.`);
    return parts.length ? parts.join(' ') : SAME;
  }
  const SAME = $t`תואם את מה שכבר למדנו.`;
  // How the shower went beside what was expected before it was learned from: { h: title, p: words }, or null when hot
  // water was expected and there was
  function verdict(l, expected) {
    const got = coarse(l.outcome), bad = got !== 'full';
    const r = fam.boilers.filter(b => b.t <= l.t && l.t - b.t < 6 * HOUR).sort((a, b) => b.t - a.t)[0];
    const ran = r ? Math.round((l.t - r.t) / 60000) : 0;
    if (bad && r && r.min != null && ran < r.min - 2) return { h: $t`החימום עוד לא הסתיים`,
      p: $t`הדוד דלק רק ${ran} דק׳ מתוך ${r.min} כשהמקלחת התחילה. בפעם הבאה כדאי לחכות שכל הזמן יעבור.` };
    // Too little water may be the doing of whoever showered before, who took more than was thought. With no hot water
    // from the start it can't be this shower at all. Tested on simulated homes: with hot water floating on top, the
    // model tends to put it on the later one, so it's said as a doubt
    const first = [...new Set(fam.logs.filter(x => x.id !== l.id && x.member !== l.member && x.t <= l.t && l.t - x.t < 4 * HOUR && x.outcome !== 'none').map(x => x.member))]
      .map(id => member(id)).filter(Boolean).map(x => esc(x.name)).join(', ');
    const whose = !first ? '' : ' ' + (got === 'none' ? $t`ייתכן שמי שהתקלח קודם (${first}) השתמש ביותר מים חמים ממה שחשבתי.`
      : $t`אולי המקלחת הזאת הייתה ארוכה ממה שחשבתי, ואולי דווקא מי שהתקלח קודם (${first}) השתמש ביותר מים חמים. עוד כמה מקלחות יעזרו לי להבין.`);
    if (bad && expected === 'full') return { miss: true, unsure: !!first, h: $t`הפעם טעיתי, סליחה`,
      p: (got === 'none' ? $t`חשבתי שיהיו מים חמים, ולא היו.` : $t`חשבתי שהמים החמים יספיקו עד הסוף, והם נגמרו באמצע.`)
        + (r && got === 'none' ? ' ' + $t`כדאי גם לבדוק שהדוד באמת נדלק.` : '') + whose };
    if (bad) return { h: $t`זה מה שחששתי ממנו`, p: $t`לפי החישוב, לא היו אמורים להיות מספיק מים חמים.` };
    if (expected !== 'full') return { miss: true, h: $t`הופתעתי לטובה!`, p: $t`חשבתי שלא יהיו מספיק מים חמים, והיו.` };
    return null;
  }

  // ---------- Time helpers (location-local time) ----------
  const localStr = (t) => new Date(t + wx.off).toISOString();
  const hhmm = (t) => localStr(t).slice(11, 16);
  const dayStart = (t) => Date.parse(localStr(t).slice(0, 10) + 'T00:00:00Z') - wx.off;
  function nextAt(time, now) {
    const [h, m] = time.split(':').map(Number);
    let t = dayStart(now) + h * HOUR + m * 60000;
    if (t <= now) t += DAY;
    return t;
  }
  function dayWord(t, now) {
    const d = Math.round((dayStart(t) - dayStart(now)) / DAY);
    return d === 0 ? $t`היום` : d === 1 ? $t`מחר` : d === -1 ? $t`אתמול` : localStr(t).slice(5, 10);
  }

  // ---------- Planning ----------
  // extra: what-if showers earlier in the day; away: members who won't shower in this slot
  function plan(t, slot, extra = [], away = new Set()) {
    const S0 = run(t, extra).S, T0 = S0.t;
    let S = S0;
    const who = ordered(fam.members.filter(m => !isGeneric(m) && (!m.skip || !m.skip[slot]) && !away.has(m.id)));
    const rows = who.map(m => {
      const D = showerOf(S, m);
      const st = D.end >= okEnd() - 0.05 ? 'ok' : D.start > tsh() ? 'partial' : 'cold';
      S = D.S;
      return { m, st };
    });
    // boiler minutes before the first shower for everyone in a row, and how many that gives a full shower
    const inRow = (min) => { let s = heatS(S0, min), n = 0; for (const m of who) { const D = showerOf(s, m); if (D.end < okEnd() - 0.05) break; s = D.S; n++; } return n; };
    let minutes, withHeater;
    if (accF() >= 1 && !who.some(isElastic)) { // one volume: straight to the temperature everyone needs (or the thermostat)
      const needT = okEnd() + who.reduce((s, m) => s + planDraw(m), 0);
      const target = Math.min(needT, Math.max(stat(), T0));
      minutes = T0 >= needT ? 0 : Math.ceil((target - T0) / elecPerMin());
      let Th = target; withHeater = 0;
      for (const m of who) { if (Th - planDraw(m) < okEnd() - 0.05) break; Th -= planDraw(m); withHeater++; }
    } else { // accelerator (only the top heats), or someone who uses it all: search on the model
      const max = minutesToStat(S0);
      if (inRow(0) === who.length) { minutes = 0; withHeater = who.length; }
      else if (inRow(max) < who.length) { minutes = max; withHeater = inRow(max); }
      else {
        let lo = 0, hi = max;
        while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (inRow(mid) === who.length) hi = mid; else lo = mid; }
        minutes = hi; withHeater = who.length;
      }
    }
    return { T0, S0, rows, minutes, withHeater, total: who.length };
  }

  // Without names, showers are logged for one 'someone at home' – learned like a person, counted as "~N showers".
  // It's marked by its id (the shared sheet keeps only fixed member columns).
  const isGeneric = (m) => m.id.startsWith('gen');
  const generic = () => fam.members.find(isGeneric);
  function anonShowers(S) {
    if (accF() >= 1) return Math.floor(Math.max(0, (S.t - okEnd()) / perLiter()) / selfNeed(generic()));
    let n = 0;
    for (; n < 30; n++) { const D = drawS(S, selfNeed(generic())); if (D.end < okEnd()) break; S = D.S; }
    return n;
  }

  // ---------- Showers tonight (the family's own measure: their tank, their people, the season) ----------
  // Who won't shower this evening (away, showered at the pool, back very late): set by tapping a name,
  // kept on this device for that evening only
  // ---------- When this family showers: learned from the log ----------
  // The median time each day's first evening (or morning) shower started, over the last 30 days, once there are
  // 3 such days; times after midnight belong to the evening before. Until then – or if turned off – the set times.
  let timesCache = { key: '', v: {} };
  function learnedTime(slot) {
    if (!wx) return null;
    const now = Date.now(), key = fam.logs.length + '|' + Math.floor(now / HOUR);
    if (timesCache.key !== key) timesCache = { key, v: {} };
    if (slot in timesCache.v) return timesCache.v[slot];
    const first = {};
    fam.logs.forEach(l => {
      if (l.t > now || now - l.t > 30 * DAY || l.outcome === 'planned') return;
      const s = localStr(l.t);
      let min = +s.slice(11, 13) * 60 + +s.slice(14, 16), day = s.slice(0, 10);
      const evening = min >= 12 * 60 || min < 4 * 60;
      if ((slot === 'evening') !== evening) return;
      if (min < 4 * 60) { min += 24 * 60; day = localStr(l.t - DAY).slice(0, 10); }
      if (first[day] == null || min < first[day]) first[day] = min;
    });
    const mins = Object.values(first).sort((a, b) => a - b);
    let v = null;
    if (mins.length >= 3) {
      let m = Math.round(mins[Math.floor(mins.length / 2)] / 15) * 15;
      m = slot === 'evening' ? Math.min(m, 23 * 60 + 45) : Math.max(4 * 60, Math.min(m, 11 * 60 + 45));
      v = String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0');
    }
    return (timesCache.v[slot] = v);
  }
  const slotTime = (slot) => (cfg.autoTimes !== false && learnedTime(slot)) || cfg[slot];

  const tonightAt = (now) => nextAt(slotTime('evening'), now - 3 * HOUR); // "tonight" until 3 hours after the evening showers
  function awayTonight(now) {
    const a = store.get('hwm.away', null);
    return new Set(a && a.d === localStr(tonightAt(now)).slice(0, 10) ? a.ids : []);
  }
  // Today's shower order, when it isn't the usual one (set on the main card, kept on this device for that
  // day only – the usual order is the family's, in the "משפחה" tab)
  function todayOrder(now = Date.now()) {
    const o = store.get('hwm.order', null);
    return o && o.d === localStr(tonightAt(now)).slice(0, 10) ? o.ids : null;
  }
  function ordered(list) {
    const o = todayOrder();
    if (!o) return list;
    const pos = (m) => { const i = o.indexOf(m.id); return i < 0 ? o.length + fam.members.indexOf(m) : i; };
    return list.slice().sort((a, b) => pos(a) - pos(b));
  }
  let reorder = false;
  function moveInOrder(id, dir) {
    const ids = ordered(fam.members.filter(m => !isGeneric(m))).map(m => m.id), i = ids.indexOf(id), j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    store.set('hwm.order', { d: localStr(tonightAt(Date.now())).slice(0, 10), ids });
    tipCache.key = '';
    render();
  }
  function toggleAway(id) {
    const now = Date.now(), set = awayTonight(now);
    if (set.has(id)) set.delete(id); else set.add(id);
    store.set('hwm.away', { d: localStr(tonightAt(now)).slice(0, 10), ids: [...set] });
    tipCache.key = '';
    render();
  }
  // who already logged a shower this evening
  const showeredTonight = (now) => { const t = tonightAt(now); return new Set(fam.logs.filter(l => l.t >= t - 3 * HOUR && l.t <= now).map(l => l.member)); };
  const slotPeople = (slot) => fam.members.filter(m => !isGeneric(m) && !(m.skip && m.skip[slot]));
  const eveningPeople = () => slotPeople('evening');
  // who showered in the last few hours (won't shower again now)
  const showeredRecently = (now) => new Set(fam.logs.filter(l => l.t <= now && now - l.t < 6 * HOUR).map(l => l.member));

  // What the main card answers: right now – who showers now, is it enough for them – which is what people
  // usually ask. Before the evening showers a switch shows the evening instead (kept for that day only).
  const eveningAhead = (now) => { // the evening showers are still to come today
    const day0 = dayStart(now), at = (hm) => { const [h, m] = hm.split(':').map(Number); return day0 + h * HOUR + m * 60000; };
    return now < at(slotTime('evening')) && now >= at(slotTime('morning')) + 2 * HOUR ? at(slotTime('evening')) : null;
  };
  function heroView(now) {
    const v = store.get('hwm.heroView', null);
    return v && v.d === localStr(now).slice(0, 10) ? v.v : 'now';
  }
  function heroTarget(now) {
    const day0 = dayStart(now), eve = eveningAhead(now);
    if (eve && heroView(now) === 'evening') return { t: eve, now: false, slot: 'evening' };
    return { t: now, now: true, slot: now - day0 >= 12 * HOUR ? 'evening' : 'morning' };
  }

  // Heating for each person separately, right before their own shower: just enough for them, in the
  // shower order (the sun's share goes to the first ones). minutes: 0 = no boiler needed; capped: even the
  // thermostat's maximum won't last them to the end.
  function heatEach(t, away, slot = 'evening') {
    const p = plan(t, slot, [], away);
    let S = p.S0;
    const rows = p.rows.map(r => {
      if (accF() >= 1) { // one volume: heat to exactly what this person needs (or the thermostat)
        const d = selfNeed(r.m) * perLiter(), need0 = okEnd() + d;
        let T = S.t, min = 0, capped = false;
        if (T < need0 - 0.05) {
          const target = Math.min(need0, Math.max(stat(), T));
          min = Math.max(1, Math.ceil((target - T) / elecPerMin()));
          capped = target < tsh() + d - 0.05; // not even hot to the end at the thermostat
          T = target;
        }
        S = tank(Math.max(tin(), T - planDraw(r.m))); // someone who uses it all leaves it empty
        return Object.assign({}, r, { min, capped });
      }
      const { min, capped } = minutesFor(S, selfNeed(r.m));
      S = showerOf(heatS(S, min), r.m).S;
      return Object.assign({}, r, { min, capped });
    });
    return { p, rows, total: rows.reduce((s, r) => s + r.min, 0) };
  }

  // With the boiler already on: for each person in the shower order, how many more minutes of this run until
  // they get a hot shower right after the ones before them. The last one's number is how long to keep it on
  // for everyone – so the list and the advice always agree.
  function keepOn(p) {
    // own: this person's part only – the minutes beyond what the ones before them already need (they add up to the total)
    const own = (rows) => rows.map((r, i) => Object.assign(r, { own: Math.max(0, r.min - (i ? rows[i - 1].min : 0)), after: i > 0 && rows[i - 1].min > 0 }));
    return own(p.rows.map((r, i) => {
      const first = p.rows.slice(0, i + 1).map(x => x.m);
      const okAll = (min) => {
        let s = heatS(p.S0, min);
        for (const m of first) { const D = showerOf(s, m); if (D.end < okEnd() - 0.05) return false; s = D.S; }
        return true;
      };
      if (okAll(0)) return Object.assign({}, r, { min: 0, capped: false });
      const max = minutesToStat(p.S0);
      if (!okAll(max)) return Object.assign({}, r, { min: Math.max(1, max), capped: true });
      let lo = 0, hi = max;
      while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (okAll(mid)) hi = mid; else lo = mid; }
      return Object.assign({}, r, { min: Math.max(1, hi), capped: false });
    }));
  }
  // the clock time N minutes from now – "18 more minutes" is easier as "until 18:42"
  const untilAt = (min) => $t` (עד ${ltr(hhmm(Date.now() + min * 60000))})`;
  function keepOnAdvice(rows) {
    if (!rows.length) return '';
    const last = rows[rows.length - 1], hot = rows.filter(r => !r.capped).length;
    if (!last.min) return $t`<p class="advice ok">✅ אפשר לכבות את הדוד – יספיק לכולם</p>`;
    if (last.capped) return $t`<p class="advice warn">🔥 גם אם הדוד יישאר דלוק, ברצף יספיק רק ל-${ltr(hot)} מתוך ${ltr(rows.length)} – הטרמוסטט עוצר אותו. לשאר כדאי להדליק שוב אחרי.${why('heat-each-or-all')}</p>`;
    return $t`<p class="advice warn">🔥 להשאיר דלוק עוד כ-${ltr(last.min)} דקות${untilAt(last.min)} – ואז יספיק לכולם ברצף.${why('how-long')}</p>`;
  }

  // The other way: switch the boiler on once before the first shower and leave it on until the last one.
  // It keeps heating during each shower for the next ones, so the wait before is shorter – the electricity
  // is about the same. Showers back to back, each as long as its water at ~8 liters a minute.
  // Returns { lead: minutes before the first shower, total: minutes on }, or null if it can't make it.
  const FLOW = 8; // liters a minute of shower-temperature water
  function heatThrough(he) {
    const rows = he.rows;
    if (rows.filter(r => r.min).length < 2) return null; // worth it only when several need the boiler
    const showerMin = rows.reduce((s, r) => s + planNeed(r.m) / FLOW, 0);
    const ok = (lead) => {
      let S = heatS(he.p.S0, lead);
      for (const r of rows) {
        const D = showerOf(heatS(S, planNeed(r.m) / FLOW), r.m); // heating on during the shower, up to the thermostat
        if (D.end < okEnd() - 0.05) return false;
        S = D.S;
      }
      return true;
    };
    if (!ok(600)) return null;
    let lo = 0, hi = 600;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (ok(mid)) hi = mid; else lo = mid; }
    const lead = ok(0) ? 0 : hi;
    return { lead, total: Math.round(lead + showerMin) };
  }

  function showersTonight(now) {
    const { t, now: isNow, slot } = heroTarget(now);
    // who already showered (this evening, or in the last hours) won't again; plus who was marked away
    const done = isNow ? showeredRecently(now) : showeredTonight(now);
    const away = new Set([...awayTonight(now), ...done]);
    const at = (time, away) => {
      if (time < wx.hours[0].start || time > wx.hours[wx.hours.length - 1].end) return null;
      const p = plan(time, slot, [], away);
      if (p.total || (away && away.size && slotPeople(slot).length)) return { ok: p.rows.filter(r => r.st === 'ok').length, total: p.total };
      return { n: anonShowers(p.S0) }; // nobody listed: showers of the default (or learned 'someone') size
    };
    const tonight = at(t, away), yday = at(t - DAY), tmrw = at(t + DAY);
    const say = (x) => x.total != null ? $t`${ltr(x.ok)} מתוך ${ltr(x.total)}` : x.n ? $t`~${ltr(x.n)} מקלחות` : $t`אין מים חמים`;
    return { tonight, yday, tmrw, t, say, isNow, slot, away, done };
  }

  // ---------- When to shower: move someone to midday so the sun can make up for it ----------
  // A midday shower lets the sun reheat the tank before the evening (and a cooler tank takes up
  // solar heat better), so it costs the evening less than the same shower at night. When tonight
  // isn't enough for everyone, try moving one or two people to a midday hour and keep the move
  // that gives the most hot showers overall; for equal results prefer the latest (most convenient) hour.
  function timingTip(now) {
    if (electric()) return null; // moving a shower to midday only helps when the sun heats
    const tEve = nextAt(slotTime('evening'), now - 3 * HOUR);
    if (tEve - now > 12 * HOUR) return null;
    const away = awayTonight(now);
    const base = plan(tEve, 'evening', [], away);
    const ok = (p) => p.rows.filter(r => r.st === 'ok').length;
    if (!base.total || ok(base) === base.total) return null;
    const day0 = dayStart(now), hours = [];
    for (let h = 9; h <= 15; h++) {
      const t = day0 + h * HOUR;
      if (t > now + 15 * 60000 && t < tEve - 2 * HOUR) hours.push(t);
    }
    if (!hours.length) return null;
    const score = (moves) => {
      const extra = moves.map(mv => ({ t: mv.t, member: mv.m.id, outcome: 'planned' }));
      const p = plan(tEve, 'evening', extra, new Set([...away, ...moves.map(mv => mv.m.id)]));
      // each moved person needs a hot shower at their hour too
      const middayOk = moves.filter(mv => showerOf(run(mv.t, extra.filter(e => e.t < mv.t)).S, mv.m).end >= okEnd() - 0.05).length;
      return { hot: ok(p) + middayOk, middayOk, moves };
    };
    const candidates = base.rows.map(r => r.m);
    let best = { hot: ok(base), moves: [] };
    // more hot showers wins; then fewer people asked to move; then the later (more convenient) hour
    const key = (c) => [c.hot, -c.moves.length, Math.min(...c.moves.map(x => x.t))];
    const better = (a, b) => { const ka = key(a), kb = key(b); for (let i = 0; i < 3; i++) if (ka[i] !== kb[i]) return ka[i] > kb[i]; return false; };
    const consider = (moves) => {
      const c = score(moves);
      if (c.middayOk === moves.length && c.hot > ok(base) && (!best.moves.length || better(c, best))) best = c;
    };
    for (const m of candidates) for (const t of hours) consider([{ m, t }]);
    // one person often saves only a few degrees; two people at midday may free enough for the rest
    if (best.hot < base.total && candidates.length > 2) {
      const few = hours.length <= 3 ? hours : [hours[0], hours[Math.floor(hours.length / 2)], hours[hours.length - 1]];
      for (let i = 0; i < candidates.length; i++) for (let j = i + 1; j < candidates.length; j++)
        for (const t1 of few) for (const t2 of few) consider([{ m: candidates[i], t: t1 }, { m: candidates[j], t: t2 }]);
    }
    if (!best.moves.length) return null;
    return { moves: best.moves.sort((a, b) => a.t - b.t), hot: best.hot, total: base.total, before: ok(base) };
  }

  let tipCache = { key: '', tip: null };
  function timingTipHtml(now) {
    const key = JSON.stringify([Math.floor(now / (15 * 60000)), [...awayTonight(now)], fam.logs.length, fam.boilers, fam.members.map(m => [m.id, need(m), m.skip]),
      cfg.eff, cfg.tau, cfg.heaterEff, slotTime('evening'), wx.hours.length, wx.hours[0].start]);
    if (tipCache.key !== key) tipCache = { key, tip: timingTip(now) };
    const tip = tipCache.tip;
    if (!tip) return '';
    const byTime = {};
    tip.moves.forEach(mv => { (byTime[mv.t] ||= []).push(esc(mv.m.name)); });
    // names alone, each with its hour: no verb to agree with them, so it reads right in every language
    const who = andJoin(Object.entries(byTime).map(([t, names]) => $t`${andJoin(names)} (עד ${ltr(hhmm(+t))})`));
    return $t`<div class="tip-card"><span aria-hidden="true">💡</span><p><b>טיפ:</b> מקלחת במהלך היום במקום בערב – ${who}: ${tip.hot === tip.total ? $t`יספיק לכולם` : $t`יספיק ל-${ltr(tip.hot)} מתוך ${ltr(tip.total)}`} בלי להדליק דוד (במקום ${ltr(tip.before)}). השמש תספיק לחמם את הדוד מחדש עד הערב.${why('best-time')}</p></div>`.replace('tip-card', 'tip-card timing');
  }

  // ---------- How well we know this home (0–100%): grows with logged showers, and with each named person's ----------
  // ---------- Money: what the sun saved, against heating every logged shower with electricity ----------
  // Showers older than the weather data (a year at most) have no weather, so their season is estimated: air temperature
  // swings about ±7° over the year around today's (warmest mid-July in the north, mid-January in the south).
  function airAt(t) {
    const h = hourAt(t);
    if (h) return h.air; // real weather when we have it
    const season = (x) => { const d = new Date(x); return Math.cos(2 * Math.PI * ((x - Date.UTC(d.getUTCFullYear(), 0, 1)) / DAY - 200) / 365); };
    return airMean() + (wx.lat < 0 ? -7 : 7) * (season(t) - season(Date.now()));
  }
  // A shower with hot water to the end counts whole, one that ran out half, one with no hot water not at all.
  // Against it: the electricity the boiler actually used (logged runs × element power). Conservative – it
  // leaves out unlogged showers and the tank losses an electric-only boiler would also pay for.
  const SHOWER_SHARE = { plenty: 1, edge: 1, full: 1, partial: 0.5, none: 0 };
  // Savings are kept day by day, and a day's figure only grows: needed − used, but never below zero (heat kept
  // over for the next day isn't the sun's loss). Days that are over go into a ledger on this device and stay as
  // they were – later learning (someone turns out to use less) doesn't shrink savings already made – unless
  // that day's own log changes (a shower or a run added, removed or edited later). Today, the boiler counts only
  // up to the last shower logged: heat for showers still to come isn't held against them yet.
  const LEDGER = 'hwm.savedDays';
  const hash = (str) => { let h = 5381; for (let i = 0; i < str.length; i++) h = (h * 33 + str.charCodeAt(i)) >>> 0; return h.toString(36); };
  function dayLog(day, now) {
    const start = Date.parse(day + 'T00:00:00Z') - wx.off, end = start + DAY;
    const logs = fam.logs.filter(l => l.t >= start && l.t < end && l.t <= now && SHOWER_SHARE[l.outcome] != null);
    const runs = fam.boilers.filter(b => b.t < end && runEnd(b, now) > start);
    return { start, end, logs, runs, sig: hash(logs.map(l => l.id + l.outcome + l.member).join() + '|' + runs.map(b => b.id + b.t + ':' + b.min).join()) };
  }
  function dayKwh(d, upTo, now) {
    const needed = d.logs.reduce((s, l) => {
      const air = airAt(l.t);
      return s + SHOWER_SHARE[l.outcome] * need(member(l.member)) * Math.max(0, tsh(air) - tin(air)) * CP / 3600;
    }, 0);
    const until = Math.min(d.end, upTo);
    const used = d.runs.reduce((s, b) => s + Math.max(0, Math.min(runEnd(b, now), until) - Math.max(b.t, d.start)) / HOUR * cfg.heaterKw, 0);
    return { need: +needed.toFixed(3), used: +used.toFixed(3), n: d.logs.length };
  }
  function savingDays(now) {
    const today = localStr(now).slice(0, 10);
    const days = [...new Set(fam.logs.filter(l => l.t <= now && SHOWER_SHARE[l.outcome] != null).map(l => localStr(l.t).slice(0, 10)))].sort();
    const ledger = store.get(LEDGER, {});
    let changed = false;
    const out = days.map(day => {
      const d = dayLog(day, now);
      if (day === today) return Object.assign({ day }, dayKwh(d, Math.max(...d.logs.map(l => l.t)) + 1, now));
      const kept = ledger[day];
      if (kept && kept.sig === d.sig) return Object.assign({ day }, kept);
      ledger[day] = Object.assign({ sig: d.sig }, dayKwh(d, Infinity, now));
      changed = true;
      return Object.assign({ day }, ledger[day]);
    });
    if (changed) store.set(LEDGER, ledger);
    return out;
  }
  function savings(days) {
    const sum = (f) => days.reduce((s, d) => s + f(d), 0);
    return { showers: sum(d => d.n), needKwh: sum(d => d.need), usedKwh: sum(d => d.used), money: sum(d => Math.max(0, d.need - d.used)) * cfg.kwhPrice };
  }
  const curSym = () => (window.HWM_CURSYM ? HWM_CURSYM(cfg.currency) : '₪');
  const shekels = (x) => `${fmt(x, x < 10 ? 1 : 0)} ${curSym()}`;
  const GOALS = [10, 25, 50, 100, 200, 300, 500, 750, 1000, 1500, 2000, 3000, 5000, 10000];
  const nextGoal = (x) => GOALS.find(g => g > x) || Math.ceil((x + 1) / 5000) * 5000;
  const savedNow = (now) => { if (electric()) return 0; const days = savingDays(now); return days.length ? savings(days).money : 0; };
  // Electric only: there is no fair "what you would have spent" to compare with, so just what the heater
  // used in the last 30 days, from the runs that were logged
  function heaterUse(now) {
    const from = now - 30 * DAY;
    const runs = fam.boilers.filter(b => runEnd(b, now) > from && b.t <= now);
    const hours = runs.reduce((s, b) => s + (runEnd(b, now) - Math.max(b.t, from)) / HOUR, 0);
    return { runs: runs.length, hours, kwh: hours * cfg.heaterKw, money: hours * cfg.heaterKw * cfg.kwhPrice };
  }
  // What the old habit would have used for the same showers in those 30 days. Runs don't say who they were for, so
  // it goes by their length: a run pays for the showers after it on the same day, each at the minutes that person's
  // water takes, and a shower no run covers isn't counted (it used yesterday's heat, or a run nobody logged).
  // A day is until 4 in the morning, and is capped at heating a cold tank all the way.
  function habitUse(now) {
    const from = now - 30 * DAY, days = {}, dayOf = (t) => dayStart(t - 4 * HOUR);
    const add = (t, x) => { if (t > from && t <= now) { const d = dayOf(t); (days[d] = days[d] || []).push({ t, ...x }); } };
    fam.boilers.forEach(b => add(b.t, { min: (runEnd(b, now) - b.t) / 60000 }));
    fam.logs.forEach(l => { if (!l.boiler && l.outcome !== 'planned') add(l.t, { need: need(member(l.member)) * Math.max(1, tsh() - tin()) / cfg.liters / elecPerMin() }); });
    const cap = (stat() - tin()) / elecPerMin(1);
    let showers = 0, min = 0;
    for (const list of Object.values(days)) {
      let left = 0, first = false, n = 0;
      for (const x of list.sort((a, b) => a.t - b.t)) {
        if (x.min != null) { left += x.min; first = x.min > 0; continue; }
        if (first || left >= x.need / 2) n++; // a run is always for at least one shower
        first = false; left = Math.max(0, left - x.need);
      }
      showers += n; min += Math.min(cap, n * cfg.habitMin);
    }
    return { showers, money: min / 60 * cfg.heaterKw * cfg.kwhPrice };
  }
  function habitHtml(now, used) {
    if (cfg.habitMin == null) return `<div class="habit"><b>${$t`לפני דּוּדוּשׁ, כמה זמן הדלקת דוד למקלחת של אדם אחד?`}</b><div class="kind-opts">${[15, 30, 45, 60].map(m =>
      `<button type="button" data-habit="${m}">${$t`${ltr(m)} דק׳`}</button>`).join('')}<button type="button" data-habit="0">${$t`אין לי מושג`}</button></div></div>`;
    const change = `<button type="button" class="linkish" data-habit="">${$t`לשנות את התשובה`}</button>`;
    if (!cfg.habitMin) return `<p class="note">${change}</p>`;
    const h = habitUse(now), saved = h.money - used;
    if (!h.showers) return `<p class="note">${change}</p>`;
    const basis = $t`לעומת ${ltr(cfg.habitMin)} דק׳ לכל מקלחת, כמו לפני דּוּדוּשׁ. מקלחות עם הדלקה באותו היום: ${ltr(h.showers)}.`;
    return `<p class="habit"><b>${saved >= 1 ? $t`💰 חסכת בערך ${shekels(saved)}` : $t`עדיין אין חיסכון לעומת ההרגל הקודם`}</b></p><p class="note">${basis} ${change}</p>`;
  }
  function timerSavingsHtml(now) {
    const u = heaterUse(now);
    if (!u.runs) return '';
    return $t`<section class="card know money">
      <div class="know-h">🔌 הדוד ב-30 הימים האחרונים</div>
      <div class="money-row"><div><b>${ltr(fmt(u.hours, 1))} ש׳</b><span>${u.runs === 1 ? $t`הדלקה אחת` : $t`${ltr(u.runs)} הדלקות`}</span></div><div><b>${shekels(u.money)}</b><span>כ-${ltr(fmt(u.kwh, 0))} קוט״ש</span></div></div>
      <p class="note">לפי ההדלקות שנרשמו ב"הדלקתי דוד" – הדלקה שלא נרשמה לא נספרת.</p>
    </section>`.replace('</section>', habitHtml(now, u.money) + '</section>');
  }
  function savingsHtml(now) {
    const days = savingDays(now);
    if (electric()) return timerSavingsHtml(now);
    if (!days.length || fam.logs.length < 3) return '';
    const all = savings(days);
    const g = nextGoal(all.money), prev = GOALS.filter(x => x < g).pop() || 0;
    const goal = `<div class="goal"><div class="bar" role="img" aria-label="${Math.round(all.money)} / ${g}"><i style="width:${Math.max(3, Math.min(100, (all.money - prev) / (g - prev) * 100)).toFixed(0)}%"></i></div>
      <span class="note">${$t`עוד ${ltr(shekels(g - all.money))} ליעד הבא: ${ltr(shekels(g))}`}</span></div>`;
    const since = days[0].day.split('-').reverse().slice(0, 2).join('.');
    return $t`<section class="card know money">
      <div class="know-h">💰 השמש חסכה לכם</div>
      <div class="money-row">
        <div><b>${shekels(all.money)}</b><span>מאז שהתחלתם להשתמש (${ltr(since)})</span></div>
      </div>
      ${goal}
      <p class="note">לעומת דוד חשמלי בלבד: ${ltr(all.showers)} המקלחות שנרשמו צריכות כ-${ltr(fmt(all.needKwh, 0))} קוט״ש, ובפועל הדוד החשמלי עבד כ-${ltr(fmt(all.usedKwh, 0))} קוט״ש. לפי ${ltr(fmt(cfg.kwhPrice, 2))} ${curSym()} לקוט״ש. <a href="faq.html#savings">איך מחשבים?</a></p>
    </section>`;
  }

  const KNOW_PER_PERSON = 5;
  function knowledge() {
    const logs = learnableLogs();
    const named = fam.members.filter(m => !isGeneric(m));
    const nOf = (m) => logs.filter(l => l.member === m.id).length;
    const overall = 1 - Math.exp(-logs.length / 10);
    // without names everyone's showers look alike, so half of it can't be learned
    const people = named.length
      ? named.reduce((s, m) => s + Math.min(1, nOf(m) / KNOW_PER_PERSON), 0) / named.length
      : Math.min(1, logs.length / KNOW_PER_PERSON) * 0.5;
    // knowing isn't only how much was logged: a forecast that was wrong lately counts against it
    const pct = Math.min(99, Math.round(100 * (0.5 * overall + 0.5 * people) * trust()));
    const least = named.map(m => ({ m, n: nOf(m) })).filter(x => x.n < KNOW_PER_PERSON).sort((a, b) => a.n - b.n)[0];
    const hint = !named.length ? $t`הוסיפו את בני הבית (בלשונית "משפחה"), וכל אחד יילמד בנפרד`
      : least ? (least.n ? $t`עוד ${ltr(KNOW_PER_PERSON - least.n)} מקלחות של ${esc(least.m.name)}, ונכיר גם אותן` : $t`עוד לא נרשמה מקלחת של ${esc(least.m.name)}`)
      : $t`כל מקלחת שנרשמת עוד מדייקת את התחזית`;
    return { pct, hint, n: logs.length, named: named.length };
  }

  // ---------- Small drawings ----------
  const SHOWER = '<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 20V8a4 4 0 0 1 4-4h2a4 4 0 0 1 4 4"/><path d="M10 11h8"/><path d="M12 15v1M15 15v2M18 15v1M13.5 19v1M16.5 19v1"/></svg>';
  const CHECK = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" aria-hidden="true"><path d="M5 12l5 5 9-10"/></svg>';
  // A thermometer for each answer: how much hot water was left at the end
  const thermo = (color, level) => `<svg width="34" height="34" viewBox="0 0 34 34" aria-hidden="true"><circle cx="17" cy="17" r="16" style="fill:color-mix(in srgb, ${color} 16%, var(--surface))"/><rect x="14" y="6" width="6" height="17" rx="3" fill="none" stroke="${color}" stroke-width="2"/><circle cx="17" cy="25" r="4" fill="${color}"/>${level ? `<rect x="16" y="${23 - level}" width="2" height="${level}" fill="${color}"/>` : ''}</svg>`;
  // The tank, filled and coloured by its temperature
  // (S: with an accelerator, the two layers – the top coloured by its temperature, the bottom by its own)
  // The tank on the main card shows the time the card answers for: now, or this evening as the model expects it
  function heroTank(now, sh, cur, curS, mood) {
    if (sh.isNow || sh.t <= now) return tankSvg(cur, curS, mood);
    const ev = run(sh.t);
    return tankSvg(ev.T, ev.S, mood).replace(/aria-label="[^"]*"/, `aria-label="${esc($t`הדוד הערב (${hhmm(sh.t)}) בערך ${Math.round(ev.T)} מעלות`)}"`);
  }
  // דּוּדוּשׁ himself: the tank with a face that says how the water is. hot: smiling, with steam; warm: so-so;
  // cold: shivering; on: content, the element working; rest: nobody left to shower; happy: after a logged shower
  function faceSvg(mood, T) {
    const ink = 'fill="var(--ink)" stroke="var(--surface)" stroke-width="2" paint-order="stroke"';
    const line = 'fill="none" stroke="var(--ink)" stroke-width="3" stroke-linecap="round"';
    const halo = 'fill="none" stroke="var(--surface)" stroke-width="6" stroke-linecap="round"';
    const two = (d) => `<path d="${d}" ${halo}/><path d="${d}" ${line}/>`;
    const eyes = mood === 'rest' ? two('M20 62h7M37 62h7') : mood === 'happy' || mood === 'on' ? two('M20 63q3.5-5 7 0M37 63q3.5-5 7 0')
      : `<circle cx="24" cy="62" r="3.4" ${ink}/><circle cx="40" cy="62" r="3.4" ${ink}/>`;
    const mouth = { hot: 'M24 72q8 8 16 0', happy: 'M24 71q8 10 16 0', on: 'M25 72q7 6 14 0', warm: 'M25 74h14', cold: 'M24 76q4-4 8 0t8 0', rest: 'M27 74q5 3 10 0' }[mood] || 'M25 74h14';
    const steam = mood === 'hot' || mood === 'happy' || (mood === 'on' && T >= tsh() + 5)
      ? '<path d="M20 -2c-4-5 4-7 0-12M32 -1c-4-5 4-7 0-12M44 -2c-4-5 4-7 0-12" fill="none" stroke="var(--sun)" stroke-width="2.4" stroke-linecap="round" opacity=".8"/>' : '';
    const shiver = mood === 'cold' ? '<path d="M3 46l-3-2M3 56h-3M61 46l3-2M61 56h3" stroke="var(--accent)" stroke-width="2.4" stroke-linecap="round"/>' : '';
    return `<g class="face" aria-hidden="true">${steam}${shiver}${eyes}${two(mouth)}</g>`;
  }
  function tankSvg(T, S, mood = null) {
    const f = Math.max(0.08, Math.min(1, (T - tin()) / (Math.max(cfg.heaterMax, 65) - tin())));
    const colOf = (x) => x < tsh() ? 'var(--accent)' : x < tsh() + 10 ? 'var(--mid)' : 'var(--hot)';
    const col = colOf(T), af = accF();
    const fill = S && af < 1
      ? `<rect x="8" y="4" width="48" height="${(104 * af).toFixed(1)}" fill="${colOf(S.t)}" clip-path="url(#tankClip)"/>
         <rect x="8" y="${(4 + 104 * af).toFixed(1)}" width="48" height="${(104 * (1 - af)).toFixed(1)}" fill="${colOf(S.b)}" opacity=".55" clip-path="url(#tankClip)"/>
         <text x="32" y="${Math.min(100, 4 + 104 * af + 24).toFixed(0)}" text-anchor="middle" font-size="12" font-weight="700" fill="var(--ink)" stroke="var(--surface)" stroke-width="3" paint-order="stroke">${Math.round(S.b)}°</text>`
      : `<rect x="8" y="${(4 + 104 * (1 - f)).toFixed(1)}" width="48" height="${(104 * f).toFixed(1)}" fill="${col}" clip-path="url(#tankClip)"/>`;
    return $t`<svg class="tank" viewBox="0 -14 64 126" role="img" aria-label="הדוד עכשיו בערך ${Math.round(T)} מעלות${S && af < 1 ? $t`, בחלק התחתון ${Math.round(S.b)}` : ''}">
      <defs><clipPath id="tankClip"><rect x="8" y="4" width="48" height="104" rx="24"/></clipPath></defs>
      <rect x="8" y="4" width="48" height="104" rx="24" fill="var(--bg)"/>
      ${fill}
      <rect x="8" y="4" width="48" height="104" rx="24" fill="none" stroke="var(--line)" stroke-width="2"/>
      ${mood ? faceSvg(mood, T) : ''}
      <text x="32" y="38" text-anchor="middle" font-size="17" font-weight="800" fill="var(--ink)" stroke="var(--surface)" stroke-width="3" paint-order="stroke">${Math.round(T)}°</text>
    </svg>`;
  }

  // ---------- Rendering ----------
  const ICON = { ok: '✅', partial: '⚠️', cold: '❌' };
  // what each person's shower would be at that time, without switching on the boiler
  const SLOT_ST = { ok: () => $t`חם עד הסוף`, partial: () => $t`ייגמר באמצע`, cold: () => $t`בלי מים חמים` };
  // b: the button text; t: how it reads in the log. 'full' is kept for showers logged before the split.
  const OUT = {
    plenty: { t: $t`חם, ועוד עם קר בסוף`, i: '✅', c: 'var(--good)' },
    edge: { t: $t`הספיק בדיוק (בסוף רק חם)`, i: '🔥', c: 'var(--good)' },
    full: { t: $t`חם עד הסוף`, i: '✅', c: 'var(--good)' },
    partial: { b: $t`נגמר באמצע`, t: $t`נגמר באמצע`, i: '⚠️', c: 'var(--mid)' },
    none: { b: $t`לא היו מים חמים מההתחלה`, t: $t`לא היו מים חמים`, i: '❌', c: 'var(--bad)' }
  };

  // "why?" links from the advice to the matching answer in the Q&A page
  const why = (id) => $t` <a class="why" href="faq.html#${id}">למה?</a>`;

  // What to do about the boiler for a slot's plan (running: the boiler is on right now)
  function adviceHtml(p, running) {
    return !p.rows.length ? (anonShowers(p.S0) ? $t`<p class="note">בערך ${ltr(anonShowers(p.S0))} מקלחות חמות ברצף</p>` : $t`<p class="advice warn">🔌 אין מים חמים – צריך להדליק דוד</p>`)
      : p.minutes === 0 ? `<p class="advice ok">✅ ${running ? $t`אפשר לכבות את הדוד` : $t`אין צורך להדליק דוד`}</p>`
      : running && p.minutes >= 3 ? $t`<p class="advice warn">🔥 הדוד דלוק – צריך עוד כ-${ltr(p.minutes)} דקות${untilAt(p.minutes) + (p.withHeater < p.total ? $t` (יספיק ל-${ltr(p.withHeater)} מתוך ${ltr(p.total)} ברצף)${why('heat-each-or-all')}` : why('how-long'))}</p>`
      : p.minutes < 3 && p.withHeater < p.total ? $t`<p class="advice warn">⚠️ הדוד כבר חם, אבל יספיק רק ל-${ltr(p.withHeater)} מתוך ${ltr(p.total)} ברצף – כדאי לפזר את המקלחות${why('heat-each-or-all')}</p>`
      : $t`<p class="advice warn">🔌 להדליק דוד כ-${ltr(p.minutes)} דקות לפני המקלחת הראשונה${p.withHeater < p.total ? $t` – יספיק ל-${ltr(p.withHeater)} מתוך ${ltr(p.total)} ברצף${why('heat-each-or-all')}` : why('how-long')}</p>`;
  }

  function slotCard(title, t, slot, now) {
    const p = plan(t, slot);
    const status = !p.rows.length ? '' : p.rows.every(r => r.st === 'ok') ? 'ok' : p.rows.some(r => r.st === 'ok') ? 'partial' : 'cold';
    const advice = adviceHtml(p, slot === 'now' && activeRun(now));
    return `<div class="slot ${status}">
      <div class="slot-h"><b>${title}</b> <span class="note">${dayWord(t, now)} ${ltr(hhmm(t))}</span></div>
      <div class="slot-t">${ltr('~' + fmt(p.T0) + '°C')}</div>
      <ul class="who">${p.rows.map(r => `<li>${ICON[r.st]} ${esc(r.m.name)} <span class="note">${SLOT_ST[r.st]()}</span></li>`).join('')}</ul>
      ${advice}
    </div>`;
  }

  // ---------- First visit: say what we know, and offer to tailor it ----------
  // open: decided on the first render with a forecast; added: names entered in the card this visit
  const welcome = { open: null, added: [], done: null };
  function renderWelcome(now) {
    const box = $('welcome');
    if (!wx) { box.innerHTML = ''; return; }
    if (welcome.open === null) welcome.open = !store.get('hwm.welcomeDone', false) && !fam.members.length;
    // a family joined by link already has its people
    if (welcome.open && fam.members.length && !welcome.added.length) { welcome.open = false; store.set('hwm.welcomeDone', true); }
    if (welcome.done) {
      box.innerHTML = $t`<section class="card welcome"><p>${welcome.done}</p>
        <p class="note">אחרי כל מקלחת לוחצים על "התקלחתי" בתחתית המסך, ומסמנים איך היו המים. <button type="button" class="linkish" id="wGo">לנסות עכשיו</button></p></section>`;
      return;
    }
    if (!welcome.open) { box.innerHTML = ''; return; }
    box.innerHTML = $t`<section class="card welcome">
      <h2>רוצים תחזית שמדויקת לכם?</h2>
      <p>ספרו מי מתקלח בבית, ואחרי כל מקלחת סמנו איך היו המים. כל אחד מתקלח אחרת – ארוך או קצר, חם או פושר – והאתר ילמד כל אחד בנפרד.</p>
      ${welcome.added.length ? `<div class="chips">${welcome.added.map(n => `<span>${esc(n)}</span>`).join('')}</div>` : ''}
      <div class="add-row"><input id="wName" placeholder="שם (למשל: נועה)" aria-label="שם"><button type="button" id="wAdd">➕ הוספה</button></div>
      <div class="add-row">
        <button type="button" id="wDone" class="primary" ${welcome.added.length ? '' : 'disabled'}>סיימתי</button>
        <button type="button" id="wSkip">אני לבד / בלי שמות</button>
      </div>
      <p class="note">בלי שמות נניח שכל המקלחות הן של אדם אחד, ולא נלמד מי אוהב מקלחת ארוכה או חמה במיוחד. אפשר להוסיף שמות גם אחר כך, בלשונית "משפחה".</p>
    </section>`;
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !$('welcome').contains(b)) return;
    if (b.id === 'wAdd') {
      const name = $('wName').value.trim();
      if (!name) return;
      welcome.added.push(name);
      commit([{ op: 'member', m: { id: uid(), name, liters: null, n: 0, skip: {} } }]);
      $('wName').focus();
    } else if (b.id === 'wDone') {
      store.set('hwm.welcomeDone', true);
      welcome.open = false;
      welcome.done = $t`✅ מעולה, נוספו ${welcome.added.map(esc).join(', ')}.`;
      render();
    } else if (b.id === 'wSkip') {
      store.set('hwm.welcomeDone', true);
      welcome.open = false;
      welcome.done = $t`✅ בסדר – נרשום את כל המקלחות תחת "מישהו מהבית".`;
      if (!generic()) commit([{ op: 'member', m: { id: 'gen' + uid(), name: $t`מישהו מהבית`, liters: null, n: 0, skip: {} } }]);
      else render();
    } else if (b.id === 'wGo') {
      openSheet('log');
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'wName') $('wAdd').click();
  });

  // ---------- At a glance: the answer first, before the charts ----------
  // The tank now, and who tonight's showers are enough for – the one question people come with
  // what דּוּדוּשׁ says on the main card, in one short line
  // where the heat came from: a run of the heater in the last hours, else the sun today, else what's left over
  function heatCause(now, sunToday) {
    if (fam.boilers.some(b => b.t <= now && runEnd(b, now) - b.t >= 3 * 60000 && now - runEnd(b, now) < 6 * HOUR)) return 'heater';
    return sunToday && sunToday.soFar >= 4 && !electric() && !sunDoubt() ? 'sun' : 'kept';
  }
  function say(mood, sh, cause, anon) {
    const hotNow = cause === 'heater' ? $t`חם לי בבטן – תודה על ההדלקה!` : cause === 'sun' ? $t`חם לי בבטן – השמש עשתה את שלה!` : $t`חם לי בבטן!`;
    const t = { hot: sh.isNow ? hotNow : $t`עד הערב אהיה חם, אל תדאגו.`,
      warm: anon ? $t`יש לי מים חמים, אבל לא להרבה מקלחות.` : $t`יש לי מים חמים, אבל לא לכולם.`, cold: $t`ברררר, קר לי… תדליקו אותי?`,
      on: $t`מתחמם… עוד קצת סבלנות.`, rest: $t`כולם התקלחו – אני נח עכשיו.` }[mood];
    return t ? `<p class="say">${t}</p>` : '';
  }
  function renderHero(now, cur, sh, sunToday, curS) {
    const box = $('summary');
    if (!sh.tonight) { box.innerHTML = ''; return; }
    const when = sh.isNow ? $t`עכשיו` : $t`הערב`;
    const tn = sh.tonight;
    // with the boiler on, the count already includes its heat – "without the boiler" would be wrong
    const on = activeRun(now);
    const cond = !on ? $t`בלי להדליק דוד` : sh.isNow ? $t`עם מה שהדוד כבר חימם` : $t`עם הדוד שדלוק עכשיו`;
    let head, body = '', mood, go = '';
    if (tn.total != null) {
      const he = heatEach(sh.t, sh.away, sh.slot);
      const kept = on ? keepOn(he.p) : null; // with the boiler on: minutes more of this run, per person
      const all = tn.ok === tn.total;
      mood = on ? 'on' : !tn.total ? 'rest' : all ? 'hot' : tn.ok ? 'warm' : 'cold';
      // short of hot water and the heater is off: one tap starts it for everyone in a row, with the countdown
      if (!on && tn.total && he.total && he.p.minutes > 0 && sh.isNow)
        go = `<button type="button" class="hero-go" data-hero-boil="${he.p.minutes}" data-who2="${esc($t`כולם`)}">${$t`הדלקתי – תספור לי ${ltr(he.p.minutes)} דקות`}</button>`;
      if (!tn.total) {
        // nobody left to shower: say so, and what's still in the tank for anyone who wants one after all
        const n = anonShowers(he.p.S0), mins = minutesFor(he.p.S0, planNeed(null)).min;
        head = `<div class="k">${when} · ${ltr(hhmm(sh.t))}</div>
          <div class="big">${sh.done.size ? $t`כולם כבר התקלחו` : $t`אף אחד לא מתקלח`}</div>
          <p class="note">${n === 1 ? $t`בדוד נשאר מספיק לעוד מקלחת אחת בלי דוד` : n ? $t`בדוד נשאר מספיק לעוד ~${ltr(n)} מקלחות בלי דוד` : $t`למקלחת נוספת צריך להדליק דוד כ-${ltr(mins)} דקות`}</p>`;
      } else head = `<div class="k">${when} · ${ltr(hhmm(sh.t))} · ${cond}</div>
        <div class="big">${all ? (tn.total === 1 ? $t`יש מים חמים!` : $t`מים חמים לכולם!`) : tn.ok ? $t`מים חמים ל־${ltr(tn.ok)} מתוך ${ltr(tn.total)}` : $t`אין מים חמים`}</div>`;
      const row = new Map((kept || he.rows).map(r => [r.m.id, r]));
      const done = sh.done;
      const seen = new Set();
      const item = (m) => {
        const r = row.get(m.id);
        if (done.has(m.id)) return $t`<li class="ok"><button type="button" data-away="${m.id}" aria-pressed="false" disabled><span class="dot">${CHECK}</span>${esc(m.name)}<span class="st">אחרי מקלחת</span></button></li>`;
        if (!r) return `<li class="away"><button type="button" data-away="${m.id}" aria-pressed="true"><span class="dot"></span>${esc(m.name)}<span class="st">${sh.isNow ? $t`לא עכשיו` : $t`לא הערב`}</span></button></li>`;
        // with the boiler on, each name shows only its own part (the advice under the list gives the total)
        const st = !r.min ? (on ? $t`מספיק כבר` : $t`בלי דוד`)
          : on && r.after ? (r.own ? $t`+${ltr(r.own)} דק׳${r.capped ? $t` (גם אז לא עד הסוף)` : ''}` : r.capped ? $t`לא יספיק גם אם יישאר דלוק` : $t`בלי תוספת`)
          : $t`${on ? $t`עוד` : ''} ${ltr(on ? r.own : r.min)} דק׳${r.capped ? $t` (גם אז לא עד הסוף)` : ''}`;
        // the icon says how their water is (a check mark looked like "selected" – tapping a name is about who showers)
        const ic = r.min ? '🔌' : on || electric() ? '♨️' : '☀️';
        seen.add(ic);
        return `<li class="${r.min ? 'heat' : 'ok'}"><button type="button" data-away="${m.id}" aria-pressed="false"><span class="dot ic" aria-hidden="true">${ic}</span><span class="nm">${esc(m.name)}</span>${isElastic(m) ? $t` <span aria-label="מתקלח/ת עד שהמים החמים נגמרים">⏳</span>` : ''}<span class="st">${st}${on && r.min && r.own && !r.capped ? `<span class="at">${untilAt(r.min)}</span>` : ''}</span></button></li>`;
      };
      // someone who uses up the hot water, with others still to shower after them: they'd better go last
      const order = (kept || he.rows).map(r => r.m);
      const notLast = order.filter((m, i) => isElastic(m) && order.slice(i + 1).some(x => !isElastic(x)));
      const elasticNote = order.some(isElastic) ? $t`<p class="note">⏳ ${andJoin(order.filter(isElastic).map(m => esc(m.name)))} בדרך כלל ${order.filter(isElastic).length > 1 ? $t`מתקלחים` : $t`מתקלח/ת`} עד שהמים החמים נגמרים, אז הדקות ${order.filter(isElastic).length > 1 ? $t`שלהם` : $t`כאן`} מחושבות למקלחת רגילה – עוד דוד רק יאריך אותה.${notLast.length ? $t` <b>כדאי ש${andJoin(notLast.map(m => esc(m.name)))} ${notLast.length > 1 ? $t`יתקלחו אחרונים` : $t`יתקלח/תתקלח אחרון/ה`}</b>, כדי שיישארו מים חמים לאחרים.` : ''} <a class="why" href="faq.html#uses-it-all">למה?</a></p>` : '';
      const list = ordered(slotPeople(sh.slot));
      const moveRow = (m, i) => $t`<li class="mv"><span class="n">${ltr(i + 1)}.</span> ${esc(m.name)}
        <button type="button" data-move="${m.id}" data-dir="-1" aria-label="${esc(m.name)} – מוקדם יותר" ${i ? '' : 'disabled'}>▲</button>
        <button type="button" data-move="${m.id}" data-dir="1" aria-label="${esc(m.name)} – מאוחר יותר" ${i < list.length - 1 ? '' : 'disabled'}>▼</button></li>`;
      list.forEach(item); // which icons the list will show, for the legend under it
      const legend = !reorder && seen.size ? `<p class="note legend-ic">${[['☀️', $t`יספיק בלי להדליק דוד`], ['♨️', $t`כבר יספיק עם מה שהדוד חימם`],
        ['🔌', on ? $t`צריך שהדוד יישאר דלוק – הדקות ליד השם` : $t`צריך להדליק דוד לפני המקלחת – הדקות ליד השם`]]
        .filter(([ic]) => seen.has(ic)).map(([ic, t]) => `${ic} ${t}`).join(' · ')}</p>` : '';
      const orderCtl = legend + (list.length > 1 ? (reorder
        ? $t`<p class="order-ctl"><button type="button" class="linkish" data-reorder="done">✓ סיום</button>${todayOrder() ? $t` · <button type="button" class="linkish" data-reorder="reset">לסדר הרגיל</button>` : ''}</p>`
        : $t`<p class="order-ctl"><button type="button" class="linkish" data-reorder="on">↕ שינוי סדר המקלחות${todayOrder() ? $t` (היום בסדר אחר)` : $t` להיום`}</button></p>`) : '');
      body = $t`${reorder ? `<ul class="people order">${list.map(moveRow).join('')}</ul>` : `<ul class="people">${list.map(item).join('')}</ul>`}
        ${orderCtl}
        ${elasticNote}
        ${on ? (tn.total ? keepOnAdvice(kept) : '')
          : he.total ? $t`<p class="advice warn">🔌 כל אחד מדליק את הדוד לפני המקלחת שלו, לפי הדקות שליד השם – סה״כ כ-${ltr(he.total)} דקות.${why('heat-each-or-all')}</p>` : ''}
        ${on ? '' : (() => { const th = heatThrough(he); return th && he.total - th.lead >= 5 ? $t`<p class="note">אפשר גם להדליק כ-${ltr(th.lead)} דקות לפני המקלחת הראשונה ולהשאיר דלוק עד שכולם מתקלחים ברצף: הדוד ממשיך לחמם בזמן המקלחות, אז כולם מסיימים כ-${ltr(he.total - th.lead)} דקות מוקדם יותר. החשמל כמעט זהה (כ-${ltr(th.total)} דקות דוד) – אבל מים חמים "שלא נגמרים" נוטים להאריך מקלחות.</p>` : ''; })()}
        <p class="note">${sh.isNow ? $t`מישהו לא מתקלח עכשיו? לוחצים על השם (לא בבית, כבר התקלח בבריכה…) – והחשבון מתעדכן.` : $t`מישהו לא מתקלח הערב? לוחצים על השם (לא בבית, כבר התקלח בבריכה…) – והחשבון מתעדכן.`}</p>`;
    } else {
      const n = tn.n;
      mood = on ? 'on' : n >= 3 ? 'hot' : n ? 'warm' : 'cold';
      head = `<div class="k">${when} · ${ltr(hhmm(sh.t))} · ${cond}</div>
        <div class="big">${n === 0 ? $t`אין מים חמים` : n === 1 ? $t`מקלחת חמה אחת` : $t`~${ltr(n)} מקלחות חמות`}</div>
        <div class="icons">${Array(Math.min(n, 8)).fill(SHOWER).join('')}<span class="off">${SHOWER}</span></div>`;
    }
    const sunLeft = sunToday && !sh.isNow ? sunToday.total - sunToday.soFar : 0;
    const strip = [sh.yday && $t`אתמול${sh.isNow ? $t` באותה שעה` : ''}: ${sh.say(sh.yday)}`, sh.tmrw && $t`מחר${sh.isNow ? $t` באותה שעה` : ''}: ${sh.say(sh.tmrw)}`].filter(Boolean).join(' · ');
    const eve = eveningAhead(now);
    const seg = eve ? $t`<div class="seg" role="group" aria-label="מתי">
        <button type="button" data-hero-view="now" aria-pressed="${sh.isNow}">עכשיו</button>
        <button type="button" data-hero-view="evening" aria-pressed="${!sh.isNow}">הערב (${ltr(hhmm(eve))})</button></div>` : '';
    box.innerHTML = $t`<section class="card hero">
      ${seg}
      <div class="hero-top">
        ${heroTank(now, sh, cur, curS, mood)}
        <div>${say(mood, sh, heatCause(now, sunToday), tn.total == null)}${head}</div>
      </div>
      ${go}
      ${sunLeft >= 1 ? $t`<p class="note">☀️ הדוד עוד יתחמם מהשמש בכ-${ltr('+' + Math.round(sunLeft) + '°')} עד הערב</p>` : ''}
      ${(() => {
        const on = activeRun(now);
        if (!on) return '';
        const perHour = elecPerMin() * 60 / accF(); // with an accelerator: the top part
        const stat = Math.min(cfg.heaterMax, cfg.tankMax);
        return $t`<p class="advice warn">🔥 הדוד דלוק מאז ${ltr(hhmm(on.t))}${on.min != null ? $t` (עד ${ltr(hhmm(on.t + on.min * 60000))})` : ''} – מחמם ${accF() < 1 ? $t`את החלק העליון ` : ''}בכ-${ltr(fmt(perHour, 0) + '°')} לשעה${cur >= stat - 0.5 ? $t`, והגיע לטרמוסטט (${ltr(stat + '°')})` : ''}.</p>`;
      })()}
      ${body}
      ${learnableLogs().length < 3 ? electric() ? $t`<p class="note">הערכה כללית: אני עוד לא מכיר אתכם, אז אני מניח דוד ממוצע (כ-150 ליטר, גוף חימום של 2.5 קילוואט) ומקלחות קצת ארוכות. כמה מקלחות רשומות – ואדייק.</p>` : $t`<p class="note">הערכה כללית: אני עוד לא מכיר אתכם, אז אני מניח דוד ממוצע (כ-150 ליטר, קולטים רגילים) ומקלחות קצת ארוכות. כמה מקלחות רשומות – ואדייק.</p>` : ''}
      <div class="hero-strip"><span>${strip}</span><a href="#moreBox" data-more>פרטים וגרפים ‹</a></div>
    </section>`;
    // what to do stays in sight; the explanations and the small print wait under one line
    const hero = box.firstElementChild, title = document.createElement('span');
    title.textContent = veteran() ? $t`עוד פרטים` : $t`זו הערכה כללית – פרטים`;
    const small = [...hero.children].filter(x => x.matches('p.note, .hero-strip') || (x.matches('.order-ctl') && !reorder));
    hwmFold(hero, 'hero', title, '', small);
  }

  // A tip for today, and how well the site knows this home by now
  // ---------- Fault check: is the tank heating slower than it used to? ----------
  // Compares this month's learned factor (sun, and electric element) with the months before that had
  // enough data of their own. A drop of a fifth or more is worth a look: dusty or shaded collectors,
  // air or a leak in the loop, a pump; scale on the element or a failing element / thermostat.
  const FAULT_DROP = 0.8; // the monthly smoothing softens a real drop (40% shows as ~27%), so a fifth is enough
  function faults(now) {
    if (!cfg.effMonths || !cfg.driftAt) return [];
    const blockOf = (t) => Math.floor((cfg.driftAt - t) / BLOCK);
    const count = (items, b) => items.filter(t => t <= cfg.driftAt && blockOf(t) === b).length;
    const showers = fam.logs.filter(l => !l.boiler && l.outcome !== 'planned').map(l => l.t), runs = fam.boilers.map(r => r.t);
    const check = (kind, months, times, need) => {
      if (!months || months.length < 2 || count(times, 0) < need) return null;
      const before = months.map((v, b) => ({ v, b })).filter(x => x.b > 0 && count(times, x.b) >= need).slice(0, 3).map(x => x.v);
      if (before.length < 2) return null;
      const typical = before.slice().sort((a, b) => a - b)[Math.floor(before.length / 2)];
      const ratio = months[0] / typical;
      return ratio < FAULT_DROP ? { kind, drop: Math.round((1 - ratio) * 100) } : null;
    };
    return [electric() ? null : check('sun', cfg.effMonths, showers, 8), check('elec', cfg.heatMonths, runs, 3)].filter(Boolean)
      .filter(f => (store.get('hwm.faultSeen.' + f.kind, 0) || 0) < now - 14 * DAY);
  }
  function faultsHtml(now) {
    return faults(now).map(f => $t`<section class="card fault"><p>${f.kind === 'sun'
      ? $t`⚠️ <b>הדוד מתחמם מהשמש בכ-${ltr(f.drop + '%')} פחות מבחודשים הקודמים.</b> כדאי לבדוק: אבק או לכלוך על הקולטים, הצללה חדשה (עץ, בניין, דוד של שכן), אוויר או דליפה בצנרת, ובבניין – את המשאבה והבקר.`
      : $t`⚠️ <b>הדוד החשמלי מחמם בכ-${ltr(f.drop + '%')} לאט יותר מבחודשים הקודמים.</b> ייתכן שהצטברה אבנית על גוף החימום, שגוף החימום או הטרמוסטט התקלקלו בחלקם, או שמישהו שינה את הכיוון של הטרמוסטט – כדאי לבדוק עם טכנאי.`}
      <a class="why" href="faq.html#faults">עוד על זה</a></p>
      <p class="note">לפני שמזמינים טכנאי: ודאו שכל ההדלקות נרשמו (ושנלחץ "כיביתי"), ושלא השתנה משהו בבית – יותר אנשים, מקלחות ארוכות יותר.
      <button type="button" class="linkish" data-fault-ok="${f.kind}">הבנתי – להסתיר לשבועיים</button></p></section>`).join('');
  }
  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-accel-ok]')) { store.set('hwm.accelSeen', true); render(); }
  });
  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-fault-ok]');
    if (!b) return;
    store.set('hwm.faultSeen.' + b.dataset.faultOk, Date.now());
    render();
  });

  // someone who has logged showers already knows what the site does: the main card, the tip and the savings are
  // what they come for; the intro, the solar index and the charts wait under "details"
  const veteran = () => learnableLogs().length >= 3;
  function renderTips(now) {
    const k = knowledge();
    document.body.classList.toggle('vet', veteran());
    syncKind();
    const showKnow = !welcome.open && (k.n || k.named) && !(veteran() && k.pct >= 80);
    const accelTip = cfg.accel === 'auto' && cfg.accelFound === true && !store.get('hwm.accelSeen', false)
      ? $t`<div class="tip-card"><span aria-hidden="true">🔍</span><p><b>זיהינו שכנראה יש בדוד שלכם מאיץ חימום</b> – הדוד החשמלי מחמם רק את החלק העליון, ואחרי שהוא חם עוד דקות כבר לא מוסיפות מקלחות. מעכשיו ההמלצות מתחשבות בזה. <a class="why" href="faq.html#accelerator">מה זה?</a> <button type="button" class="linkish" data-accel-ok>הבנתי</button></p></div>` : '';
    const sunQ = sunDoubt() ? $t`<div class="tip-card ask"><span aria-hidden="true">🤔</span><p><b>השמש כמעט לא מחממת אצלכם את הדוד.</b> יש לכם דוד שמש?</p></div>`
      .replace('</p></div>', `</p><div class="kind-opts"><button type="button" data-heater="solar">${$t`☀️ כן`}</button><button type="button" data-heater="electric">${$t`🔌 רק דוד חשמלי`}</button></div></div>`) : '';
    $('tips').innerHTML = sunQ + accelTip + faultsHtml(now) + timingTipHtml(now) + savingsHtml(now) + (showKnow ? $t`<section class="card know">
      <div class="know-h">האתר מכיר אתכם<span>${ltr(k.pct + '%')}</span></div>
      <div class="bar" role="img" aria-label="${k.pct}%"><i style="width:${k.pct}%"></i></div>
      <p class="note">${k.hint}</p>
    </section>` : '');
    $('tips').querySelectorAll('.know').forEach(c => { // savings: the sum beside the title
      const sums = c.querySelectorAll('.money-row b');
      hwmFold(c, sums.length ? 'money' : 'know', c.querySelector('.know-h'), sums.length ? sums[sums.length - 1].textContent : '');
    });
    const tip = $('tips').querySelector('.tip-card.timing p');
    if (tip) { const h = document.createElement('b'); h.textContent = $t`טיפ: מקלחת ביום במקום בערב`; hwmFold(tip.parentNode, 'tip', h, '', [tip]); }
  }

  // The two things people do every day, always at hand
  function renderActions(now) {
    scheduleAlarms();
    const a = $('actions');
    a.hidden = !wx;
    $('tabs').hidden = !wx;
    document.body.classList.toggle('has-actions', !!wx);
    document.body.classList.toggle('has-tabs', !!wx);
    if (!wx) return;
    const on = activeRun(now);
    a.innerHTML = $t`<button type="button" class="act-shower" data-sheet="log">${SHOWER} התקלחתי</button>
      <button type="button" class="act-boil${on ? ' on' : ''}" data-sheet="boil">${on ? $t`🔥 כיביתי דוד` : $t`🔌 הדלקתי דוד`}</button>`;
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('[data-away]');
    if (b) toggleAway(b.dataset.away);
    const mv = e.target.closest('[data-move]');
    if (mv) moveInOrder(mv.dataset.move, +mv.dataset.dir);
    const ro = e.target.closest('[data-reorder]');
    if (ro) {
      if (ro.dataset.reorder === 'reset') store.set('hwm.order', null);
      reorder = ro.dataset.reorder === 'on' || (ro.dataset.reorder === 'reset' && reorder);
      tipCache.key = ''; render();
    }
    const ha = e.target.closest('[data-habit]');
    if (ha) { commit([{ op: 'cfg', cfg: { habitMin: ha.dataset.habit === '' ? null : +ha.dataset.habit } }]); return; }
    const hk = e.target.closest('[data-heater]');
    if (hk) { setHeaterType(hk.dataset.heater); return; }
    const hb = e.target.closest('[data-hero-boil]');
    if (hb) { unlockAudio(); startBoiler(+hb.dataset.heroBoil, hb.dataset.who2 || null); return; }
    const hv = e.target.closest('[data-hero-view]');
    if (hv) { store.set('hwm.heroView', { d: localStr(Date.now()).slice(0, 10), v: hv.dataset.heroView }); tipCache.key = ''; render(); }
  });

  document.addEventListener('click', (e) => {
    const a = e.target.closest('[data-more]');
    if (!a) return;
    e.preventDefault();
    $('moreBox').open = true;
    $('moreBox').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  // ---------- Quick sheets: "I showered" and "I turned the boiler on" ----------
  // who: the selected person ('gen' = someone at home, before anyone is listed); done: what the log taught us
  const sheet = { kind: null, who: null, usual: null, editTime: false, timeVal: '', adding: false, done: null, ask: null, tap: null };

  // Who usually showers around this time (at least twice in the last month), not counting who just did
  function usualNow(now) {
    const tod = (t) => ((t + wx.off) % DAY + DAY) % DAY;
    const t0 = tod(now);
    const recent = new Set(fam.logs.filter(l => l.t <= now && now - l.t < 4 * HOUR).map(l => l.member));
    const count = {};
    fam.logs.filter(l => l.t <= now && now - l.t < 30 * DAY && !l.boiler && l.outcome !== 'planned').forEach(l => {
      const d = Math.abs(tod(l.t) - t0);
      if (Math.min(d, DAY - d) <= 90 * 60000 && member(l.member) && !recent.has(l.member)) count[l.member] = (count[l.member] || 0) + 1;
    });
    const best = Object.entries(count).sort((a, b) => b[1] - a[1])[0];
    return best && best[1] >= 2 ? member(best[0]) : null;
  }

  function openSheet(kind) {
    if (!wx) return;
    Object.assign(sheet, { kind, editTime: false, timeVal: '', adding: false, done: null, ask: null, tap: null });
    if (kind === 'log') {
      const now = Date.now(), u = usualNow(now);
      const recent = new Set(fam.logs.filter(l => l.t <= now && now - l.t < 4 * HOUR).map(l => l.member));
      sheet.usual = u && u.id;
      sheet.who = u ? u.id : (fam.members.find(m => !recent.has(m.id)) || fam.members[0] || { id: 'gen' }).id;
    }
    renderSheet();
    $('sheet').querySelector('.sheet').focus();
  }
  function closeSheet() {
    if (sheet.ask) answerMissed(null);
    sheet.kind = null;
    renderSheet();
    $('actions').querySelector('.act-shower')?.focus();
  }

  function renderSheet() {
    const w = $('sheet');
    if (!sheet.kind || !wx) { w.hidden = true; w.innerHTML = ''; document.body.style.overflow = ''; return; }
    findElastic();
    const now = Date.now();
    let html;
    if (sheet.ask) html = askHtml();
    else if (sheet.done) html = doneHtml(now);
    else if (sheet.kind === 'log') {
      const people = fam.members.length ? fam.members : [{ id: 'gen', name: $t`מישהו מהבית` }];
      const u = sheet.usual && sheet.who === sheet.usual && member(sheet.usual);
      html = $t`<div class="sheet-row"><span class="k" id="whoLbl">מי התקלח?</span>
          ${sheet.editTime ? '' : $t`<button type="button" class="linkish" data-edit-time>עכשיו, ${ltr(hhmm(now))} · שינוי</button>`}</div>
        ${sheet.editTime ? $t`<label class="note">מתי התקלחת? <input id="sheetTime" type="datetime-local" value="${sheet.timeVal || localStr(now).slice(0, 16)}"></label>` : ''}
        <div class="who-chips" role="group" aria-labelledby="whoLbl">
          ${people.map(m => `<button type="button" data-who="${m.id}" aria-pressed="${m.id === sheet.who}">${esc(m.name)}</button>`).join('')}
          ${sheet.adding ? '' : $t`<button type="button" class="add" data-add-who>+ להוסיף שם</button>`}
        </div>
        ${sheet.adding ? $t`<div class="add-row"><input id="sheetName" placeholder="שם (למשל: נועה)" aria-label="שם"><button type="button" data-add-save>הוספה</button></div>` : ''}
        ${u ? $t`<p class="note">בדרך כלל ${esc(u.name)} מתקלח/ת בשעה הזו, אז כבר סימנו</p>` : ''}
        <h2>איפה עמדה ידית הברז בסוף המקלחת?</h2>
        ${tapHtml()}
        <p class="k">או שהמים החמים לא הספיקו:</p>
        <div class="outs two">${[['partial', 'var(--mid)', 3], ['none', 'var(--accent)', 0]]
          .map(([k, c, lv]) => `<button type="button" data-sheet-out="${k}">${thermo(c, lv)}${OUT[k].b}</button>`).join('')}</div>
        ${learnableLogs().length ? '' : $t`<p class="note">זה הכול. מהרישום הזה האתר מתחיל ללמוד כמה מים חמים יש אצלכם באמת.</p>`}`;
    } else {
      const on = activeRun(now);
      const mins = on ? Math.round((now - on.t) / 60000) : 0;
      // the same people and time as the main card (who's home, who already showered, now or this evening)
      const sh = showersTonight(now), he = heatEach(sh.t, sh.away, sh.slot);
      const eve = he.p, each = he.rows.filter(r => r.min), kept = on ? keepOn(eve) : [];
      html = on ? $t`<h2>🔥 הדוד דלוק מאז ${ltr(hhmm(on.t))}</h2>
          <p class="note">${on.min != null ? $t`ייכבה בערך ב-${ltr(hhmm(on.t + on.min * 60000))}` : $t`${ltr(mins)} דק׳ עד עכשיו`}</p>
          ${kept.some(r => r.min) ? `<ul class="who">${kept.map(r => `<li>${!r.min ? $t`✅ ${esc(r.m.name)} – מספיק כבר` : r.after && !r.own ? (r.capped ? $t`⏳ ${esc(r.m.name)} – לא יספיק גם אם יישאר דלוק` : $t`✅ ${esc(r.m.name)} – בלי תוספת`) : r.after ? $t`⏳ ${esc(r.m.name)} – עוד ${ltr(r.own)} דק׳ אחרי הקודמים${r.capped ? $t` (גם אז לא עד הסוף)` : ''}` : $t`⏳ ${esc(r.m.name)} – עוד ${ltr(r.own)} דק׳${r.capped ? $t` (גם אז לא עד הסוף)` : ''}`}${r.min && r.own && !r.capped ? untilAt(r.min) : ''}</li>`).join('')}</ul>` : ''}
          ${eve.rows.length ? keepOnAdvice(kept) : adviceHtml(eve, true)}
          <button type="button" class="big-btn primary" data-sheet-boil-off="0">כיביתי את הדוד</button>
          ${offEarlier(on, now)}`
        : $t`<h2>הדלקתם את הדוד? לכמה זמן?</h2>
          ${each.length ? $t`<p class="k">להדליק לפני המקלחת של:</p><div class="outs">${each.map(r => $t`<button type="button" data-sheet-boil="${r.min}" data-who2="${esc(r.m.name)}"><span>🔌 ${esc(r.m.name)} – ${ltr(r.min)} דק׳${r.capped ? $t` (גם אז לא עד הסוף)` : ''}</span></button>`).join('')}${
            // once for everyone, then all shower one after another (the thermostat may stop it short of everyone)
            eve.rows.length > 1 && eve.minutes > 0 ? $t`<button type="button" data-sheet-boil="${eve.minutes}" data-who2="כולם"><span>🔌 לכולם ברצף – ${ltr(eve.minutes)} דק׳${eve.withHeater < eve.total ? $t` (יספיק ל-${ltr(eve.withHeater)} מתוך ${ltr(eve.total)})` : ''}</span></button>` : ''}</div>
            <p class="k">או לבחור זמן:</p>`
            : eve.rows.length ? (sh.isNow ? $t`<p class="advice ok">✅ עכשיו יש מים חמים לכולם בלי דוד</p>` : $t`<p class="advice ok">✅ הערב יספיק לכולם בלי דוד</p>`) : ''}
          <div class="boil-grid">${[10, 20, 30, 45, 60, 90].map(m => $t`<button type="button" data-sheet-boil="${m}">${ltr(m)} דק׳</button>`).join('')}
            <button type="button" class="wide" data-sheet-boil="open">עד שאכבה</button></div>
          <p class="note">⏰ בזמן שהדוד דולק תופיע ספירה לאחור, והאתר ישאיר את המסך דלוק – ובסוף יצפצף (כל עוד האתר פתוח; במצב שקט – בלי צליל). הדלקה מלפני כמה שעות? אפשר לרשום אותה בדיעבד בלשונית "יומן".</p>`;
    }
    w.innerHTML = $t`<div class="sheet" role="dialog" aria-modal="true" aria-label="${sheet.kind === 'log' ? $t`רישום מקלחת` : $t`הדוד החשמלי`}" tabindex="-1">
      <div class="grab"></div><button type="button" class="sheet-close" data-sheet-close aria-label="סגירה">✕</button>${html}</div>`;
    w.hidden = false;
    document.body.style.overflow = 'hidden';
  }

  // ---------- The tap: people mark on a line where its handle stood when they finished ----------
  // From all the way to hot (left, as on real taps) to mostly cold. All the way to hot means the tank had just enough;
  // what a colder place means depends on the tap (see answerProb). The exact place is kept at the end of the log's id ("…~t70": the
  // share of the way), which shared journals pass on as is.
  const TAP = [[100, () => $t`עד הסוף על חם`], [85, () => $t`כמעט הכול חם, עם טיפה קר`], [70, () => $t`יותר חם מקר`], [50, () => $t`חצי חם, חצי קר`], [35, () => $t`יותר קר מחם`]];
  // A logged result as one of the seven answers: a place on the line (0–4), 'partial' or 'none'. Showers logged before
  // the line have no place: "just enough" is all the way to hot, and "with cold to spare" stays in its own words (null)
  const answerOf = (l) => {
    if (l.outcome === 'partial' || l.outcome === 'none') return l.outcome;
    if (l.outcome === 'edge') return 0;
    const m = TAP_ID.exec(l.id), i = m ? TAP.findIndex(x => x[0] === +m[1]) : -1;
    return i >= 0 ? i : null;
  };
  const sayLog = (l) => { const a = answerOf(l); return typeof a === 'number' ? TAP[a][1]() : OUT[l.outcome].t; };
  const logIcon = (l) => { const a = answerOf(l); return typeof a === 'number' ? `<i class="tap-dot" style="background:${tapMix(a)}"></i>` : OUT[l.outcome].i; };
  // the result in the journal, with the phone's own list over it to correct it
  function logPick(l) {
    const a = answerOf(l), opt = (v, t) => `<option value="${v}"${v === a ? ' selected' : ''}>${t}</option>`;
    return `<label class="log-pick">${sayLog(l)}<select data-log-out="${esc(l.id)}" aria-label="${$t`תיקון התוצאה`}">
      ${a === null ? `<option value="" selected>${OUT[l.outcome].t}</option>` : ''}${TAP.map((x, i) => opt(i, x[1]())).join('')}${['partial', 'none'].map(k => opt(k, OUT[k].b)).join('')}</select></label>`;
  }
  function correctLog(id, v) {
    const old = fam.logs.find(l => l.id === id);
    if (!old || v === '') return;
    const bad = v === 'partial' || v === 'none', share = bad ? null : TAP[+v][0];
    const l = Object.assign({}, old, { id: old.id.replace(TAP_ID, '') + (bad ? '' : '~t' + share), outcome: bad ? v : share === 100 ? 'edge' : 'plenty' });
    const swap = (from, to) => { // taken out and put back in, which every copy of the shared journal understands
      fam.logs = fam.logs.filter(x => x.id !== from.id).concat(to);
      commit([{ op: 'delLog', id: from.id }, { op: 'log', l: to }, ...fit()]);
    };
    swap(old, l);
    undoable($t`תוקן: ${esc(member(l.member)?.name ?? '?')} – ${sayLog(l)}`, () => swap(l, old));
  }
  const tapX = (i) => 24 + 63 * i; // the stops along the line, in its 300-wide drawing
  const tapMix = (i) => ['#e8622c', '#ec9460', '#c4ada8', '#86a5d3', '#3b78cf'][i];
  function tapHtml() {
    const i = sheet.tap ?? 2;
    return `<div class="tap${sheet.tap == null ? ' unset' : ''}" id="tap" role="slider" tabindex="0" aria-label="${$t`ידית הברז`}" aria-valuemin="0" aria-valuemax="4" aria-valuenow="${i}" aria-valuetext="${sheet.tap == null ? '' : TAP[i][1]()}">
      <svg viewBox="0 0 300 66" aria-hidden="true">
        <defs><linearGradient id="tapG">${TAP.map((_, k) => `<stop offset="${k / 4}" stop-color="${tapMix(k)}"/>`).join('')}</linearGradient></defs>
        <rect x="14" y="15" width="272" height="14" rx="7" fill="url(#tapG)"/>
        ${TAP.map((_, k) => `<circle cx="${tapX(k)}" cy="22" r="3" fill="#fff"/>`).join('')}
        <g class="lever" style="transform:translateX(${tapX(i)}px)"><circle class="mark" cy="22" r="16" style="stroke:${tapMix(i)}"/></g>
        <text x="24" y="62" text-anchor="middle" fill="var(--hot)">${$t`חם`}</text><text x="276" y="62" text-anchor="middle" fill="var(--accent)">${$t`קר`}</text>
      </svg></div>
      <p class="tap-say" id="tapSay" aria-live="polite">${sheet.tap == null ? $t`מזיזים את הידית למקום שבו סיימתם` : TAP[i][1]()}</p>
      <button type="button" class="big-btn primary" id="tapOk" data-sheet-out="tap" ${sheet.tap == null ? 'disabled' : ''}>${$t`זה המצב – לרשום`}</button>`;
  }
  function setTap(i) {
    i = Math.max(0, Math.min(TAP.length - 1, i));
    const el = $('tap');
    if (!el || (sheet.tap === i)) return;
    sheet.tap = i;
    el.classList.remove('unset');
    el.setAttribute('aria-valuenow', i); el.setAttribute('aria-valuetext', TAP[i][1]());
    el.querySelector('.lever').style.transform = `translateX(${tapX(i)}px)`;
    el.querySelector('.mark').style.stroke = tapMix(i);
    $('tapSay').textContent = TAP[i][1]();
    $('tapOk').disabled = false;
  }
  const tapFrom = (e) => { // the stop nearest to the finger
    const r = $('tap').querySelector('svg').getBoundingClientRect();
    setTap(Math.round(((e.clientX - r.left) * 300 / r.width - 24) / 63));
  };
  document.addEventListener('pointerdown', (e) => {
    const el = e.target.closest?.('#tap');
    if (!el) return;
    try { el.setPointerCapture(e.pointerId); } catch { /* the pointer is gone already */ }
    tapFrom(e);
  });
  document.addEventListener('pointermove', (e) => { if (e.buttons && e.target.closest?.('#tap')) tapFrom(e); });
  document.addEventListener('keydown', (e) => {
    if (e.target.id !== 'tap') return;
    const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 }[e.key];
    if (d) { e.preventDefault(); setTap(sheet.tap == null ? 2 : sheet.tap + d); }
  });

  const withDudush = (d, html) => {
    html = html.replace(/<div class="done-ic">[\s\S]*?<\/svg><\/div>/, `<div class="done-ic dudush">${tankSvg(d.T1 ?? d.T0, null, coarse(d.outcome) === 'full' ? 'happy' : 'cold')}</div>`);
    return d.generic ? html : html.replace(/<h2>[^<]*<\/h2>/, `<h2>${$t`תודה, ${esc(d.name)}!`}</h2>`);
  };
  // switched off a while ago and only logging it now: a few minutes back, or the time it went off
  function offEarlier(run, now) {
    const ran = (now - run.t) / 60000, ago = [5, 10, 15, 30].filter(m => m < ran - 1);
    return `<div class="off-earlier"><span class="note">${$t`כיביתי קודם:`}</span>
      ${ago.map(m => `<button type="button" class="chip" data-sheet-boil-off="${m}">${$t`לפני ${ltr(m)} דק׳`}</button>`).join('')}
      <label class="note">${$t`בשעה`} <input id="boilOffAt" type="time" value="${hhmm(now)}"></label>
      <button type="button" class="chip" data-sheet-boil-off-at>${$t`עדכון`}</button></div>`;
  }
  function doneHtml(now) {
    const d = sheet.done;
    const same = d.lesson === SAME;
    // what's left for those who haven't showered yet (only when the shower was just now)
    let left = (d.reached ? `<p class="goal-hit">${$t`🎉 השמש כבר חסכה לכם ${ltr(shekels(d.reached))}!`}</p>` : '')
      + (d.T1 != null && Math.abs(d.T1 - d.T0) >= 3 ? $t`<p class="note">אחרי המקלחת, לפי מה שסימנתם: בדוד כ-${ltr(Math.round(d.T1) + '°')}.</p>` : '');
    if (now - d.t < 3 * HOUR) {
      const at = now + 60000;
      const away = new Set(fam.logs.filter(l => l.t <= at && at - l.t < 4 * HOUR).map(l => l.member));
      const p = plan(at, 'evening', [], away);
      const ok = p.rows.filter(r => r.st === 'ok').length;
      left += p.total && !ok ? $t`<p>מה נשאר עכשיו: <b>אין מים חמים</b> למי שעוד לא התקלח – צריך להדליק דוד.</p>` : $t`<p>מה נשאר עכשיו: ${p.total ? $t`יספיק ל-<b>${ltr(ok)} מתוך ${ltr(p.total)}</b> שעוד לא התקלחו` : anonShowers(p.S0) ? $t`יספיק לעוד <b>~${ltr(anonShowers(p.S0))} מקלחות</b>` : $t`<b>אין עוד מים חמים</b> בלי להדליק דוד`}.</p>`;
    }
    return withDudush(d, $t`<div class="done-ic"><svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
      <div class="done-h"><h2>נרשם, תודה!</h2><p class="note">${esc(d.name)} · ${dayWord(d.t, now)} ${ltr(hhmm(d.t))} · ${sayLog(d.l)}</p></div>
      <div class="learned">
        <b>${d.verd ? d.verd.h : same ? '💡 ' + $t`זה תואם את מה שכבר למדנו` : '💡 ' + $t`למדתי משהו חדש`}</b>
        ${d.verd ? `<p>${d.verd.p}</p>` : ''}
        ${same ? (d.verd && d.verd.miss ? `<p>${$t`לקחתי את זה בחשבון. מקרה אחד משנה מעט, ואם זה יחזור – ההמלצות ישתנו יותר.`}</p>` : '') : `<p>${esc(d.lesson)}</p>`}
        <p class="note">לפי המודל היו בדוד כ-${ltr(Math.round(d.T0) + '°')} לפני המקלחת.</p>
        <div class="know-h">האתר מכיר אתכם<span>${d.k0 === d.k1 ? ltr(d.k1 + '%') : `${ltr(d.k0 + '%')} ${document.documentElement.dir === 'rtl' ? '←' : '→'} ${ltr(d.k1 + '%')}`}</span></div>
        <div class="bar" role="img" aria-label="${d.k1}%"><i style="width:${d.k1}%"></i></div>
      </div>
      ${left}
      <button type="button" class="big-btn dark" data-sheet-close>סגירה</button>`);
  }

  function logShower(outcome) {
    const tap = outcome === 'tap' ? TAP[sheet.tap][0] : null;
    if (tap) outcome = tap === 100 ? 'edge' : 'plenty';
    const v = sheet.editTime && $('sheetTime') && $('sheetTime').value;
    const t = v ? Date.parse(v + ':00Z') - wx.off : Date.now();
    const pre = [];
    let id = sheet.who;
    if (id === 'gen') { // the first shower without names: log it for "someone at home"
      id = 'gen' + uid();
      pre.push({ op: 'member', m: { id, name: $t`מישהו מהבית`, liters: null, n: 0, skip: {} } });
      pre.forEach(applyOp);
      store.set('hwm.welcomeDone', true);
      welcome.open = false;
    }
    const k0 = knowledge().pct, money0 = savedNow(Date.now());
    const l = { id: uid() + (tap ? '~t' + tap : ''), member: id, t, outcome };
    const ctx = { l, pre, k0, money0 };
    if (missedRun(l)) { // ask before learning from it; the shower itself is kept already, whatever happens to the question
      store.set('hwm.missedAsk', dayStart(Date.now()));
      sheet.ask = ctx;
      commit([...pre, { op: 'log', l }]);
      ctx.pre = [];
      renderSheet();
    } else learnShower(ctx);
  }
  // Hot water where the model is sure there wasn't enough, and no run logged that day: most likely the heater was on
  // and nobody logged it. Tested on simulated homes: at 10% it asked in vain about once in 500 days.
  const MISSED_P = 0.1, MISSED_MIN_LOGS = 5;
  function missedRun(l) {
    if (l.outcome !== 'plenty' && l.outcome !== 'edge') return false;
    if (learnableLogs().length < MISSED_MIN_LOGS || store.get('hwm.missedAsk', 0) === dayStart(Date.now())) return false;
    const day = dayStart(l.t - 4 * HOUR); // until 4 in the morning it's still the evening before
    if (fam.boilers.some(b => b.t <= l.t && dayStart(b.t - 4 * HOUR) === day)) return false;
    const h = hourAt(l.t);
    return !!h && probsAt({ S: run(l.t).S, air: h.air }, member(l.member)).full < MISSED_P;
  }
  function askHtml() {
    return `<h2>${$t`היו מים חמים? הפתעתם אותי!`}</h2>
      <p>${$t`לפי החישוב שלי, הדוד לא היה אמור להיות מספיק חם. הדלקתם אותו לפני המקלחת ושכחתם לרשום?`}</p>
      <p class="k">${$t`כן, הוא דלק:`}</p>
      <div class="boil-grid">${[15, 30, 45, 60, 90, 120].map(m => `<button type="button" data-missed="${m}">${$t`${ltr(m)} דק׳`}</button>`).join('')}
        <button type="button" class="wide" data-missed="0">${$t`לא הדלקנו`}</button></div>
      <p class="note">${$t`המקלחת כבר נרשמה. התשובה רק עוזרת לי ללמוד נכון.`}</p>`;
  }
  // min: how long the forgotten run was (0: there was none, null: closed without an answer)
  function answerMissed(min) {
    const ctx = sheet.ask;
    sheet.ask = null;
    if (min) commit([{ op: 'boiler', b: { id: uid(), t: ctx.l.t - (min + 1) * 60000, min } }]); // it ended as the shower began
    learnShower(ctx);
  }
  function learnShower({ l, pre, k0, money0 }) {
    const { t, outcome } = l, m = member(l.member);
    const S0 = run(l.t), T0 = S0.T;
    const expected = likeliest(probsAt({ S: S0.S, air: (hourAt(l.t) || {}).air ?? null }, m)), verd = verdict(l, expected);
    keepSaid(l, expected);
    const before = { liters: need(m), eff: cfg.eff, tau: cfg.tau, heaterEff: cfg.heaterEff, bg: cfg.bg };
    if (!fam.logs.some(x => x.id === l.id)) fam.logs.push(l);
    const ops = fit(); // adjusts cfg and members in place, and returns them as ops to share
    const text = lesson(before, l, verd && verd.unsure);
    commit([...pre, { op: 'log', l }, ...ops]);
    // the tank right after it, as corrected by the answer: "ran out" / "no hot water" / "hot tap only" put it at
    // about shower temperature however hot it was thought to be; only "added cold water" keeps the earlier heat
    const T1 = run(l.t + 60000).T;
    const money1 = savedNow(Date.now()), reached = GOALS.filter(g => money0 < g && money1 >= g).pop() || null;
    sheet.done = { l, name: m.name, generic: isGeneric(m), t, outcome, T0, T1, lesson: text, verd, k0, k1: knowledge().pct, reached };
    renderSheet();
  }

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && b.dataset.sheet) { openSheet(b.dataset.sheet); return; }
    const w = $('sheet');
    if (e.target === w) { closeSheet(); return; } // tap outside the sheet
    if (!b || !w.contains(b)) return;
    const d = b.dataset;
    if (d.sheetClose != null) closeSheet();
    else if (d.missed != null) {
      w.querySelectorAll('[data-missed]').forEach(x => { x.disabled = true; });
      setTimeout(() => { if (sheet.ask) answerMissed(+d.missed); }, 30);
    }
    else if (d.who) {
      sheet.who = d.who;
      w.querySelectorAll('[data-who]').forEach(x => x.setAttribute('aria-pressed', x.dataset.who === d.who));
    } else if (d.editTime != null) { sheet.editTime = true; renderSheet(); $('sheetTime').focus(); }
    else if (d.addWho != null) {
      if ($('sheetTime')) sheet.timeVal = $('sheetTime').value;
      sheet.adding = true; renderSheet(); $('sheetName').focus();
    } else if (d.addSave != null) {
      const name = $('sheetName').value.trim();
      if (!name) return;
      if ($('sheetTime')) sheet.timeVal = $('sheetTime').value;
      const id = uid();
      commit([{ op: 'member', m: { id, name, liters: null, n: 0, skip: {} } }]);
      Object.assign(sheet, { who: id, usual: null, adding: false });
      renderSheet();
    } else if (d.sheetOut) {
      // learning from a year of showers can take a moment on a phone: show it's working first
      w.querySelectorAll('[data-sheet-out]').forEach(x => { x.disabled = true; });
      b.lastChild.textContent = $t` שומר ולומד…`;
      setTimeout(() => logShower(d.sheetOut), 30);
    }
    else if (d.sheetBoil) {
      startBoiler(d.sheetBoil === 'open' ? null : +d.sheetBoil, d.who2 || null);
      closeSheet();
    } else if (d.sheetBoilOff != null || d.sheetBoilOffAt != null) {
      const now = Date.now(), r = activeRun(now);
      let end = now - (+d.sheetBoilOff || 0) * 60000;
      if (d.sheetBoilOffAt != null) { // a clock time today (or yesterday, if it's later than now)
        const v = $('boilOffAt') && $('boilOffAt').value;
        if (!v) return;
        end = dayStart(now) + (+v.slice(0, 2)) * HOUR + (+v.slice(3, 5)) * 60000;
        if (end > now) end -= DAY;
      }
      if (r && end > r.t) commit([{ op: 'boiler', b: { id: r.id, min: Math.floor((Math.min(end, now) - r.t) / 600) / 100 } }]); // rounded down so the run has ended by then
      closeSheet();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (!sheet.kind) return;
    if (e.key === 'Escape') closeSheet();
    else if (e.key === 'Enter' && e.target.id === 'sheetName') $('sheet').querySelector('[data-add-save]').click();
  });

  // A rendering bug should show up as a message, not as a silently missing section
  function render() {
    try {
      renderSection();
    } catch (err) {
      console.error(err);
      $('family').innerHTML = $t`<p class="card fam err">שגיאה בהצגת מצב הדוד: ${esc(err.message)}</p>`;
    }
  }

  // ---------- Telling friends ----------
  // The page in the language it's shown in, a line that says what it is, and the apps people share with
  const shareUrl = () => { const c = document.querySelector('link[rel="canonical"]'); return c ? c.href : location.origin + location.pathname.replace(/index\.html$/, ''); };
  const shareText = () => $t`דּוּדוּשׁ יודע כמה מים חמים יש לכם בדוד השמש – ומתי להדליק אותו. בחינם:`;
  function shareCard() {
    const u = encodeURIComponent(shareUrl()), t = encodeURIComponent(shareText()), both = encodeURIComponent(shareText() + ' ' + shareUrl());
    const apps = [['WhatsApp', `https://wa.me/?text=${both}`, '#128c4a'], ['Telegram', `https://t.me/share/url?url=${u}&text=${t}`, '#1c7fb5'],
      ['Facebook', `https://www.facebook.com/sharer/sharer.php?u=${u}`, '#1466d4'], ['X', `https://x.com/intent/post?text=${t}&url=${u}`, 'var(--ink)'],
      [$t`מייל`, `mailto:?subject=${encodeURIComponent($t`דּוּדוּשׁ`)}&body=${both}`, 'var(--ink-2)']];
    return `<div class="card share-card" id="shareCard" data-pane="settings">
      <b>${$t`📤 שתפו את דּוּדוּשׁ`}</b>
      <p class="note">${$t`יש לכם חברים עם דוד שמש? שלחו להם – זה בחינם.`}</p>
      <div class="share-row">
        ${navigator.share ? `<button type="button" class="share-btn native" data-share-native>${$t`שיתוף…`}</button>` : ''}
        ${apps.map(([n, href, c]) => `<a class="share-btn" style="--c:${c}" href="${href}" target="_blank" rel="noopener">${esc(n)}</a>`).join('')}
        <button type="button" class="share-btn" data-share-copy>${$t`העתקת קישור`}</button>
      </div>
    </div>`;
  }
  async function shareNative() {
    try { await navigator.share({ title: $t`דּוּדוּשׁ`, text: shareText(), url: shareUrl() }); return true; } catch (e) { return e && e.name === 'AbortError'; }
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-share-native], [data-share-copy], [data-share]');
    if (!b) return;
    e.preventDefault();
    if (b.hasAttribute('data-share-copy')) {
      try { await navigator.clipboard.writeText(shareUrl()); showToast($t`הקישור הועתק`, null, 2500); } catch { prompt($t`העתקת קישור`, shareUrl()); }
      return;
    }
    // the footer's "share": the phone's own share menu, else the card with the apps
    if (b.hasAttribute('data-share') && navigator.share && await shareNative()) return;
    if (b.hasAttribute('data-share-native')) { await shareNative(); return; }
    const tab = document.querySelector('#tabs [data-tab="settings"]');
    if (tab) tab.click();
    setTimeout(() => { const c = $('shareCard'); if (c) c.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 50);
  });

  function renderSection() {
    const root = $('family');
    $('locHome').appendChild($('locCard')); // take it out before the section is rebuilt
    renderWelcome(Date.now());
    renderActions(Date.now());
    if (!wx) { root.innerHTML = ''; ['summary', 'tips', 'tankSlot'].forEach(id => { $(id).innerHTML = ''; }); placeHome(); return; }
    findElastic();
    const now = Date.now();
    const nowRun = run(now), cur = nowRun.T, curS = nowRun.S;
    const morning = nextAt(slotTime('morning'), now);
    const evening = nextAt(slotTime('evening'), now);
    const slots = [[$t`עכשיו`, now, 'now'], [$t`בוקר`, morning, 'morning'], [$t`ערב`, evening, 'evening']]
      .filter(s => s[1] <= wx.hours[wx.hours.length - 1].end)
      .sort((a, b) => a[1] - b[1]);
    // one journal for showers and boiler runs, newest first (5 visible, the rest by scrolling)
    const journal = fam.logs.map(l => ({ t: l.t, l })).concat(fam.boilers.map(b => ({ t: b.t, b })))
      .sort((a, b) => b.t - a.t).slice(0, 200);
    const active = activeRun(now);
    const mins = (b) => Math.round((runEnd(b, now) - b.t) / 60000);
    const sh = showersTonight(now);
    const sunToday = run().gains[localStr(now).slice(0, 10)];
    renderHero(now, cur, sh, sunToday, curS);
    renderTips(now);

    // the tank over the day goes with the other charts, under "details"
    $('tankSlot').innerHTML = $t`<section class="card fam" id="tankCard">
      <h2>🚿 הדוד לאורך היום</h2>
      <div class="tank-now">
        <div><div class="k">טמפ׳ משוערת עכשיו</div><div class="big">${ltr('~' + fmt(cur) + '°C')}</div></div>
        <div class="note drop">כל מקלחת של ${ltr(cfg.perPerson)} ליטר מכניסה לדוד מים קרים ומורידה אותו בכ-${ltr(fmt(cfg.perPerson * perLiter(), 1) + '°')} · מקלחת ב-${ltr(tsh() + '°')}, מים מהברז ${ltr(tin() + '°')}</div>
      </div>
      ${sunToday && sunToday.total >= 0.5 ? $t`<p class="note">☀️ השמש מוסיפה לדוד היום כ-${ltr('+' + Math.round(sunToday.total) + '°')}</p>` : ''}
      <div class="chart" id="tankChart"></div>
      <div class="legend">
        <span><i style="background:var(--hot)"></i>טמפ׳ הדוד (תחזית בקו מקווקו)</span>
        <span><i style="background:none;border-top:2px dashed var(--clear);border-radius:0;height:0"></i>${tsh()}°C – מקלחת נעימה</span>
        <span>● מקלחת שנרשמה</span>
        <span><i style="background:var(--mid);opacity:.25"></i>דוד חשמלי דלוק</span>
      </div>
      ${fam.members.some(m => !isGeneric(m)) ? '' : $t`<p class="note">הוסיפו בני משפחה (בלשונית "משפחה") כדי לראות מי יכול להתקלח בכל זמן.</p>`}
      <div class="slots">${slots.map(s => slotCard(s[0], s[1], s[2], now)).join('')}</div>
      <p class="note">הסדר ברשימה הוא סדר המקלחות. ההערכה כוללת רק הדלקות דוד שנרשמו.</p>
    </section>`;

    root.innerHTML = $t`
    <section class="card fam" id="logCard" data-pane="log">
      <h2>📒 היומן – מקלחות והדלקות דוד${journal.length ? ` (${ltr(journal.length)})` : ''}</h2>
      ${sync.conf ? `<div class="note sync-status">${syncStatusText()}</div>` : $t`<button type="button" id="openShare" class="linkish">🔗 לשתף את היומן עם כל המשפחה</button>`}
      ${journal.length ? $t`<div class="log-scroll" id="journal"><table class="logs"><thead><tr><th>מתי</th><th>מי / מה</th><th>תוצאה</th><th></th></tr></thead><tbody>
        ${journal.map(({ t, l, b }) => `<tr class="${b ? 'boil-row' : ''}"><td>${dayWord(t, now)} ${ltr(hhmm(t))}</td>${l ? $t`
          <td>${esc(member(l.member)?.name ?? '?')}${l.boiler ? ' 🔌' : ''}</td>
          <td style="color:${typeof answerOf(l) === 'number' ? 'var(--ink)' : OUT[l.outcome].c}">${logIcon(l)} ${logPick(l)}</td>
          <td><button type="button" class="x" data-del-log="${l.id}" aria-label="מחיקה">✕</button></td>` : $t`
          <td>🔌 דוד חשמלי</td>
          <td>${ltr(mins(b))} דק׳${b.min == null ? (b === active ? $t` (דלוק)` : $t` (לא נרשם כיבוי)`) : b === active ? $t` (דלוק)` : ''}</td>
          <td><button type="button" class="x" data-del-boil="${b.id}" aria-label="מחיקה">✕</button></td>`}</tr>`).join('')}
      </tbody></table></div>${fam.logs.length ? `<p class="note">${$t`טעיתם בתוצאה? לוחצים עליה ביומן ובוחרים אחרת.`}</p>` : ''}` : $t`<p class="note">עוד לא נרשמו מקלחות. אחרי מקלחת לוחצים על "התקלחתי" בתחתית המסך.</p>`}
    </section>

    <section class="card fam" id="boilerCard" data-pane="log">
      <h2>🔌 הדוד החשמלי</h2>
      ${active ? $t`
        <p class="boiler-on">🔥 הדוד דלוק מאז ${ltr(hhmm(active.t))} ·
          ${active.min != null ? $t`ייכבה בערך ב-${ltr(hhmm(active.t + active.min * 60000))}` : $t`${ltr(mins(active))} דק׳ עד עכשיו`}</p>
        <button type="button" id="boilerOff" class="primary">כיביתי את הדוד</button>` : $t`
        <div class="note">הדלקתם את הדוד עכשיו? לכמה זמן:</div>
        <div class="out-btns">
          ${[10, 20, 30, 45, 60, 90].map(m => $t`<button type="button" data-boil="${m}">${ltr(m)} דק׳</button>`).join('')}
          <button type="button" data-boil="open">עד שאכבה</button>
        </div>`}
      <details class="adv">
        <summary>רישום הדלקה בדיעבד</summary>
        <div class="log-form">
          <label>מתי הודלק<input id="boilStart" type="datetime-local" value="${localStr(now - HOUR).slice(0, 16)}"></label>
          <label>כמה דקות<input id="boilMin" type="number" min="1" max="600" step="1" value="30"></label>
          <button type="button" id="boilAdd">רישום</button>
        </div>
      </details>
      <p class="note">מהמקלחות שאחרי הדלקה המודל לומד כמה מהר הדוד שלכם מחמם, וככה ההמלצה "כמה דקות להדליק" משתפרת.</p>
    </section>

    <details class="card fam" id="famBox" data-pane="family" ${fam.members.length ? '' : 'open'}>
      <summary>👨‍👩‍👧 בני המשפחה</summary>
      <p class="note">לא צריך לדעת כלום על הדוד. אחרי כל מקלחת רושמים אם היו מים חמים עד הסוף, והאתר לומד כמה כל אחד צורך ביחס לדוד שלכם – לפי מי התקלח לפניו ולפי השמש באותו יום. עד שיש מספיק מקלחות משתמשים בהערכה זהירה של ${Math.round(cfg.perPerson * NEW_PERSON)} ליטר.</p>
      ${(() => { const acc = accuracy(); return acc ? $t`<p class="acc">🎯 המודל צודק ב-${ltr(acc.pct + '%')} מ-${ltr(acc.n)} המקלחות של החודש האחרון</p>` : ''; })()}
      ${fam.members.length ? $t`<table class="members"><thead><tr><th>שם</th><th>בוקר</th><th>ערב</th><th></th><th></th></tr></thead><tbody>
        ${fam.members.map((m, i) => $t`<tr data-id="${m.id}">
          <td><input class="m-name" value="${esc(m.name)}" aria-label="שם"></td>
          <td>🚿 ${showerSize(m)}<div class="note">${showerSays(m)} · ${m.n > 1 ? $t`לפי ${ltr(m.n)} מקלחות` : m.n ? $t`לפי מקלחת אחת` : $t`עדיין הערכה`}${isElastic(m) ? $t`<br>⏳ מתקלח/ת עד שהמים החמים נגמרים – ההמלצות לפי מקלחת רגילה` : ''}</div></td>
          <td><input class="m-slot" data-slot="morning" type="checkbox" ${m.skip?.morning ? '' : 'checked'} aria-label="מתקלח בבוקר"></td>
          <td><input class="m-slot" data-slot="evening" type="checkbox" ${m.skip?.evening ? '' : 'checked'} aria-label="מתקלח בערב"></td>
          <td><button type="button" class="x" data-up="${i}" ${i ? '' : 'disabled'} aria-label="הזזה למעלה">▲</button></td>
          <td><button type="button" class="x" data-del-m="${m.id}" aria-label="מחיקה">✕</button></td>
        </tr>`).join('')}</tbody></table>` : ''}
      <div class="add-row"><input id="newName" placeholder="שם (למשל: נועה)"><button type="button" id="addMember">➕ הוספה</button></div>
    </details>

    <details class="card fam" id="shareBox" data-pane="family">
      <summary>🔗 שיתוף עם המשפחה</summary>
      ${sync.conf ? $t`
        <p class="sync-status">${syncStatusText()}</p>
        <p class="note">כל מי שפותח את קישור ההצטרפות בטלפון שלו רואה ורושם לאותו יומן משותף.</p>
        <div class="add-row">
          <button type="button" id="shareLink">📤 שליחת קישור הצטרפות</button>
          <button type="button" id="syncBtn">🔄 סנכרון עכשיו</button>
          <button type="button" id="disconnect">ניתוק המכשיר הזה</button>
        </div>
        <div id="shareMsg" class="note"></div>` : $t`
        <p class="note">כדי שכל בני המשפחה ירשמו לאותו יומן מהטלפונים שלהם.
          <b>קיבלתם קישור הצטרפות?</b> פשוט פתחו אותו – זה הכל.</p>
        ${HOSTED_URL ? $t`
        <p>אחד מבני המשפחה יוצר יומן, ושולח לשאר את קישור ההצטרפות:</p>
        <div class="add-row">
          <input id="famName" placeholder="שם המשפחה (לא חובה)">
          <button type="button" id="createFam" class="primary">✨ יצירת יומן משפחתי</button>
        </div>
        <p class="note">היומן נשמר בשרת של מפעיל האתר, וגישה אליו רק עם קישור ההצטרפות.</p>` : ''}
        ${sync.err ? `<p class="err">${esc(sync.err)}</p>` : ''}
        <details class="adv" ${HOSTED_URL ? '' : 'open'}>
          <summary>${HOSTED_URL ? $t`מתקדם: ` : ''}שרת משלכם (גיליון Google בבעלותכם)</summary>
          <p class="note">הקמה חד-פעמית של כ-5 דקות:
            <a href="https://github.com/bambiker/solarwatermeter/blob/main/apps-script/README.md" target="_blank" rel="noopener">הוראות הקמה</a>.</p>
          <div class="grid-inputs">
            <label>כתובת ה-Web App<input id="syncUrl" type="url" dir="ltr" placeholder="https://script.google.com/macros/s/…/exec"></label>
            <label>מפתח<input id="syncKey" dir="ltr" autocomplete="off"></label>
          </div>
          <button type="button" id="connectBtn">התחברות</button>
        </details>`}
    </details>

    <details class="card fam" id="cfgBox" data-pane="settings">
      <summary>${sync.conf ? $t`⚙️ הגדרות המשפחה והדוד` : $t`⚙️ הגדרות הדוד`}</summary>
      ${sync.conf ? $t`<div class="home-loc"><div class="k">📍 מיקום הבית – משותף לכל המשפחה</div><div id="locSlot"></div></div>` : ''}
      <div class="grid-inputs">
        <label class="chk"><input data-cfg="autoTimes" type="checkbox" ${cfg.autoTimes !== false ? 'checked' : ''}> ללמוד לבד מתי מתקלחים (לפי המקלחות שנרשמו)</label>
        ${['morning', 'evening'].map(slot => {
          const auto = cfg.autoTimes !== false, got = auto && learnedTime(slot);
          return $t`<label>שעת מקלחות ${slot === 'morning' ? $t`בוקר` : $t`ערב`}<input data-cfg="${slot}" type="time" value="${got || cfg[slot]}" ${got ? 'disabled' : ''}>
            <span class="note">${got ? $t`נלמד מהמקלחות שנרשמו` : auto ? $t`עוד אין מספיק מקלחות ללמוד – בינתיים לפי השעה כאן` : ''}</span></label>`;
        }).join('')}
        <label>מטבע<select data-cfg="currency">${(window.HWM_CURRENCIES || ['ILS']).map(c => `<option value="${c}"${c === cfg.currency ? ' selected' : ''}>${c} ${window.HWM_CURSYM ? HWM_CURSYM(c) : ''}</option>`).join('')}</select></label>
        <label>מחיר חשמל (${curSym()} לקוט״ש, כולל מע״מ)<input data-cfg="kwhPrice" type="number" min="0.01" max="100000" step="any" value="${cfg.kwhPrice}"></label>
        <label>מאיץ חימום (הדוד החשמלי מחמם רק את החלק העליון)<select data-cfg="accel">${[['auto', $t`לא יודע – האתר יזהה לבד`], ['yes', $t`יש`], ['no', $t`אין`]]
          .map(([v, t]) => `<option value="${v}" ${(cfg.accel === true ? 'yes' : cfg.accel === false ? 'no' : 'auto') === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
      </div>
      <details class="adv">
        <summary>איך בודקים אם יש בדוד מאיץ חימום?</summary>
        <ul class="note">
          <li><b>בניסוי פשוט:</b> כשהמים בדוד פושרים (למשל בבוקר לפני השמש, או בערב אחרי שכולם התקלחו), מדליקים את הדוד החשמלי ל-${ltr(20)} דקות ופותחים את הברז החם. אם המים כבר חמים – כנראה יש מאיץ: הוא מחמם רק את החלק העליון, ולכן מהר. בלי מאיץ, ${ltr(20)} דקות מחממות את כל הדוד רק בכמה מעלות, וכמעט לא מרגישים הבדל.</li>
          <li><b>במקלחות:</b> גם אחרי הדלקה של שעה, המים מספיקים רק לשניים-שלושה – ומתקררים פתאום, לא בהדרגה.</li>
          <li><b>במתג:</b> מתג נפרד לדוד, או מתג עם שני מצבים – "מאיץ", "טורבו" או "חימום מהיר".</li>
          <li><b>בדוד עצמו:</b> במדבקה או בהוראות כתוב "מאיץ חימום", או שיש לדוד שני גופי חימום או שני חיבורי חשמל. אפשר גם לשאול את המתקין.</li>
        </ul>
        <p class="note">לא בטוחים? השאירו "לא יודע" – האתר יבדוק לבד לפי המקלחות שאחרי הדלקות ארוכות. <a href="faq.html#accelerator">עוד על מאיץ חימום</a></p>
      </details>
      ${learnedHtml()}
      <details class="adv">
        <summary>מתקדם – לא חובה, האתר לומד את הדוד לבד</summary>
        <p class="note">אם אתם יודעים פרטים על הדוד – אפשר להזין, וזה יעזור ללמידה להתחיל קרוב יותר. ערכים שמסומנים "נלמד" מתעדכנים מהמקלחות שנרשמות.</p>
      <div class="grid-inputs">
        <label>נפח הדוד (ליטר)<input data-cfg="liters" type="number" min="30" step="10" value="${cfg.liters}"></label>
        <label>שטח קולטים (מ״ר)<input data-cfg="area" type="number" min="0.5" step="0.1" value="${cfg.area}"></label>
        <label>זווית הקולטים (מעלות מהאופק)<input data-cfg="tilt" type="number" min="0" max="90" step="5" value="${cfg.tilt}"></label>
        <label>כיוון הקולטים<select data-cfg="azimuth">${[[0, $t`דרום`], [-45, $t`דרום-מזרח`], [45, $t`דרום-מערב`], [-90, $t`מזרח`], [90, $t`מערב`]]
          .map(([v, t]) => `<option value="${v}" ${+cfg.azimuth === v ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
        <label>קצב חימום מהשמש (נלמד)<input data-cfg="eff" type="number" min="0.2" max="1" step="0.01" value="${cfg.eff}"></label>
        <label>הפסדי חום של הקולט (W/m²·°C)<input data-cfg="ul" type="number" min="0" max="20" step="0.5" value="${cfg.ul}"></label>
        <label>טמפ׳ מים קרים (°C)<input data-cfg="tin" type="number" step="1" value="${cfg.tin ?? ''}" placeholder="אוטומטי לפי העונה (~${tin()}°)"></label>
        <label>טמפ׳ מקלחת (°C)<input data-cfg="tshower" type="number" step="1" value="${cfg.tshower ?? ''}" placeholder="אוטומטי לפי העונה (~${tsh()}°)"></label>
        <label>שמירת חום בלילה – קבוע זמן בשעות (נלמד)<input data-cfg="tau" type="number" min="5" step="1" value="${cfg.tau}"></label>
        <label>הספק גוף חימום (kW)<input data-cfg="heaterKw" type="number" min="0.5" step="0.5" value="${cfg.heaterKw}"></label>
        <label>קצב חימום של הדוד החשמלי (נלמד)<input data-cfg="heaterEff" type="number" min="0.3" max="2" step="0.05" value="${cfg.heaterEff}"></label>
        <label>טרמוסטט הדוד החשמלי (°C)<input data-cfg="heaterMax" type="number" step="1" value="${cfg.heaterMax}"></label>
        <label>טמפ׳ מקסימלית של הדוד – ווסת (°C)<input data-cfg="tankMax" type="number" min="40" max="95" step="1" value="${cfg.tankMax}"></label>
        <label>הערכה התחלתית לאדם (ליטר מים במקלחת)<input data-cfg="perPerson" type="number" min="5" step="5" value="${cfg.perPerson}"></label>
      </div>
      </details>
      <div class="add-row">
        <button type="button" id="exportBtn">⬇️ ייצוא נתונים</button>
        <label class="file-btn">⬆️ ייבוא נתונים<input id="importFile" type="file" accept="application/json" hidden></label>
        <button type="button" id="resetLearn">↺ איפוס הלמידה</button>
      </div>
      <p class="note">${sync.conf ? $t`ההגדרות ומיקום הבית משותפים לכל המשפחה.` : $t`בלי שיתוף, הנתונים נשמרים רק בדפדפן הזה.`}</p>
    </details>
    <div class="card contact-card" data-pane="settings">
      <b>✉️ צרו קשר</b>
      <p class="note">שאלה, רעיון לשיפור, או משהו שלא עובד? נשמח לשמוע.</p>
      <a class="btn" href="contact.html">לשליחת הודעה</a> <a href="faq.html">או לשאלות ותשובות</a>
    </div>`;
    root.querySelector('.contact-card').insertAdjacentHTML('beforebegin', shareCard());
    const grid = root.querySelector('#cfgBox .grid-inputs');
    if (grid) grid.insertAdjacentHTML('afterbegin', `<label>${$t`סוג הדוד`}<select data-cfg="heaterType">${[['auto', $t`לגלות לבד`], ['solar', $t`דוד שמש`], ['electric', $t`רק דוד חשמלי`]]
      .map(([v, t]) => `<option value="${v}"${v === cfg.heaterType ? ' selected' : ''}>${t}</option>`).join('')}</select></label>`);

    const lb = root.querySelector('.learned-box');
    if (lb && lb.querySelector('h3')) hwmFold(lb, 'learned', lb.querySelector('h3'));
    drawTankChart($('tankChart'), now);
    placeHome();
    fitJournal();
    ['famBox', 'cfgBox', 'shareBox'].forEach(id => {
      const el = $(id), key = 'hwm.open2.' + id, v = store.get(key, null);
      if (v != null) el.open = v;
      el.addEventListener('toggle', () => store.set(key, el.open));
    });
    if (window.HWM && HWM.applyTab) HWM.applyTab();
  }

  function accelNote() {
    const share = $t`מחמם בערך את ה-${ltr(Math.round(accF() * 100) + '%')} העליונים של הדוד`;
    if (cfg.accel === true) return $t`🔥 מאיץ חימום: סימנתם שיש – ${share} (נלמד מהמקלחות שאחרי הדלקות ארוכות).`;
    if (cfg.accel === false) return $t`🔥 מאיץ חימום: סימנתם שאין.`;
    if (cfg.accelFound === true) return $t`🔍 האתר זיהה שכנראה יש בדוד <b>מאיץ חימום</b> – ${share}. <a href="faq.html#accelerator">מה זה?</a>`;
    if (cfg.accelFound === false) return $t`🔍 אין סימנים למאיץ חימום בדוד (נבדק לפי ${ltr(cfg.accelEvidence)} ערבים עם הדלקה ארוכה). <a href="faq.html#accelerator">מה זה?</a>`;
    return $t`🔍 האתר יבדוק לבד אם יש בדוד מאיץ חימום. לשם כך הוא צריך ${ltr(ACCEL_RUNS)} ערבים שבהם הדוד הודלק לפחות חצי שעה ואחר כך התקלחו שניים או יותר (עד עכשיו: ${ltr(Math.min(ACCEL_RUNS, accelEvidence(Date.now())))}). <a href="faq.html#accelerator">מה זה?</a>`;
  }

  function bgNote() {
    if (learnableLogs().length < BG_MIN_LOGS) return $t`🚰 מים חמים מחוץ למקלחות (כלים, ידיים, אורחים): האתר ילמד כמה הולך כך אחרי ${ltr(BG_MIN_LOGS)} מקלחות רשומות.`;
    if (cfg.bg < 5) return $t`🚰 מים חמים מחוץ למקלחות (כלים, ידיים, אורחים): כמעט אין. מקלחת שלא נרשמה לא מקלקלת – התחזית ממילא מניחה שכל בני הבית מתקלחים.`;
    return $t`🚰 מים חמים מחוץ למקלחות שנרשמו (כלים, ידיים, אורחים): כ-${ltr(cfg.bg + $t` ליטר`)} ביום, בערך ${ltr(Math.round(cfg.bg / Math.max(1, cfg.perPerson) * 10) / 10)} מקלחות. האתר מוריד אותם מהדוד בין <span dir="ltr">17:00</span> ל-<span dir="ltr">24:00</span>. `;
  }

  // What the learning found, month by month (100% = an average tank)
  function learnedHtml() {
    const at = cfg.driftAt || Date.now();
    const eff = cfg.effMonths && cfg.effMonths.length ? cfg.effMonths : [cfg.eff];
    const heat = cfg.heatMonths && cfg.heatMonths.length ? cfg.heatMonths : [cfg.heaterEff];
    const cool = cfg.tauMonths && cfg.tauMonths.length ? cfg.tauMonths : [cfg.tau];
    const elec = fam.boilers.length > 0;
    const hours = (tau) => ltr(Math.round(tau * Math.LN2) + $t` ש׳`);
    const day = (t) => localStr(t).slice(5, 10).split('-').reverse().join('.');
    const bar = (r) => `<span class="mbar"><i style="width:${Math.min(100, r * 50).toFixed(0)}%"></i></span> ${ltr(Math.round(r * 100) + '%')}`;
    const rows = eff.map((e, b) => `<tr><td>${b ? `${ltr(day(at - (b + 1) * BLOCK))}–${ltr(day(at - b * BLOCK))}` : $t`30 הימים האחרונים`}</td>
      <td>${bar(e / DEFAULTS.eff)}</td>${elec ? `<td>${bar((heat[b] ?? heat[heat.length - 1]) / DEFAULTS.heaterEff)}</td>` : ''}<td>${hours(cool[b] ?? cool[cool.length - 1])}</td></tr>`).join('');
    return $t`<div class="learned-box">
      <h3>🧠 מה האתר למד על הדוד</h3>
      <p class="note">כמה מהר הדוד שלכם מתחמם בכל חודש, ביחס לדוד ממוצע (<span dir="ltr">100%</span>). ירידה יכולה לרמז על קולטים מאובקים או אבנית בגוף החימום; עלייה – למשל אחרי גשם שניקה את הקולטים. כשבחודש האחרון החימום יורד בחמישית (20%) או יותר לעומת החודשים הקודמים, מופיעה התראה בלשונית "היום". <a href="faq.html#faults">איך זה עובד?</a></p>
      <table class="months"><thead><tr><th>תקופה</th><th>מהשמש</th>${elec ? $t`<th>מהדוד החשמלי</th>` : ''}<th>שומר חום</th></tr></thead><tbody>${rows}</tbody></table>
      <p class="note">${accelNote()}</p>
      <p class="note">${bgNote() + (cfg.heaterType === 'electric' ? `</p><p class="note">${$t`🔌 דוד חשמלי בלבד: אני לא מחפש שמש, רק לומד כמה מהר הדוד שלכם מתחמם ומתקרר.`}` : '') + (cfg.heaterType !== 'electric' && noSolar() ? `</p><p class="note">${$t`☀️ נראה שהשמש לבד לא מחממת אצלכם מספיק למקלחת – אולי אין דוד שמש, או שהקולטים לא מחממים. אני מחשב בעיקר לפי הדוד החשמלי.`}` : '')}</p>
      <p class="note">"שומר חום": אחרי כמה שעות נשאר בדוד חצי מהחום שמעל טמפ׳ האוויר – בחורף, על גג קר ובמקום עם רוח, זה פחות. כמה כל אחד צורך – בלשונית "משפחה".${cfg.effMonths ? '' : $t` (הפירוט לפי חודשים יופיע אחרי הלמידה הבאה.)`}</p>
    </div>`;
  }

  // Show exactly five journal rows; the rest scroll inside the box (rows wrap on narrow screens)
  document.addEventListener('hwm:tab', fitJournal); // rows have no size while their tab is hidden
  function fitJournal() {
    const box = $('journal');
    if (!box) return;
    const rows = box.querySelectorAll('tbody tr');
    if (rows.length <= 5) { box.style.maxHeight = ''; return; }
    const h = rows[5].getBoundingClientRect().top - box.getBoundingClientRect().top;
    box.style.maxHeight = h > 0 ? h + 'px' : '16rem'; // not laid out yet (e.g. a background tab)
  }

  function drawTankChart(host, now) {
    const from = dayStart(now) - DAY, to = Math.min(dayStart(now) + DAY + 12 * HOUR, wx.hours[wx.hours.length - 1].end);
    const pts = run().pts.filter(p => p.t >= from && p.t <= to);
    if (pts.length < 2) { host.innerHTML = ''; return; }
    const W = Math.round(Math.min(640, Math.max(300, host.clientWidth || 640))), H = W < 480 ? 200 : 220, padL = 34, padR = 8, padT = 10, padB = 24;
    const yMin = Math.floor(Math.min(tin(), ...pts.map(p => p.T)) / 10) * 10;
    const yMax = Math.ceil(Math.max(tsh() + 10, ...pts.map(p => p.T)) / 10) * 10;
    const x = t => padL + (W - padL - padR) * (t - from) / (to - from);
    const y = v => padT + (H - padT - padB) * (1 - (v - yMin) / (yMax - yMin));
    const path = arr => arr.map((p, i) => (i ? 'L' : 'M') + x(p.t).toFixed(1) + ',' + y(p.T).toFixed(1)).join('');
    const past = pts.filter(p => p.t <= now), fut = pts.filter(p => p.t >= now);
    const nowPt = { t: now, T: run(now).T };
    let s = $t`<svg viewBox="0 0 ${W} ${H}" direction="ltr" role="img" aria-label="טמפרטורת הדוד המשוערת">`;
    for (let v = yMin; v <= yMax; v += 10) {
      s += `<line x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}" stroke="var(--line)"/>`;
      s += `<text x="${padL - 4}" y="${y(v) + 4}" font-size="10" text-anchor="end" fill="var(--ink-3)">${v}°</text>`;
    }
    const spans = spansOf(now);
    spans.forEach(([a, b]) => {
      const x0 = x(Math.max(a, from)), x1 = x(Math.min(b, to));
      if (x1 > x0) s += `<rect x="${x0}" y="${padT}" width="${Math.max(1, x1 - x0)}" height="${H - padT - padB}" fill="var(--mid)" opacity=".18"/>`;
    });
    s += `<line x1="${padL}" x2="${W - padR}" y1="${y(tsh())}" y2="${y(tsh())}" stroke="var(--clear)" stroke-width="1.5" stroke-dasharray="4 3"/>`;
    for (let t = from; t <= to; t += 6 * HOUR) {
      const lbl = hhmm(t) === '00:00' ? dayWord(t, now) : hhmm(t).slice(0, 2);
      s += `<text x="${x(t)}" y="${H - 8}" font-size="10" text-anchor="middle" fill="var(--ink-3)">${lbl}</text>`;
      if (hhmm(t) === '00:00') s += `<line x1="${x(t)}" x2="${x(t)}" y1="${padT}" y2="${H - padB}" stroke="var(--line)"/>`;
    }
    s += `<line x1="${x(now)}" x2="${x(now)}" y1="${padT}" y2="${H - padB}" stroke="var(--ink-3)" stroke-width="1"/>`;
    s += $t`<text x="${x(now)}" y="${padT + 8}" font-size="10" text-anchor="middle" fill="var(--ink-2)">עכשיו</text>`;
    s += `<path d="${path([...past, nowPt])}" fill="none" stroke="var(--hot)" stroke-width="2" stroke-linejoin="round"/>`;
    s += `<path d="${path([nowPt, ...fut])}" fill="none" stroke="var(--hot)" stroke-width="2" stroke-dasharray="5 4" stroke-linejoin="round"/>`;
    pts.filter(p => p.log).forEach(p => {
      s += `<circle cx="${x(p.t)}" cy="${y(p.T)}" r="5" fill="${OUT[p.log.outcome].c}" stroke="var(--surface)" stroke-width="2"/>`;
    });
    s += `<line class="cross" y1="${padT}" y2="${H - padB}" stroke="var(--ink-3)" visibility="hidden"/>`;
    s += `<rect x="${padL}" y="0" width="${W - padL - padR}" height="${H}" fill="transparent"/></svg><div class="tip"></div>`;
    host.innerHTML = s;

    const svg = host.querySelector('svg'), tip = host.querySelector('.tip'), cross = host.querySelector('.cross');
    const move = (ev) => {
      const p = svg.createSVGPoint(); p.x = ev.clientX; p.y = ev.clientY;
      const sp = p.matrixTransform(svg.getScreenCTM().inverse());
      const t = from + (sp.x - padL) / (W - padL - padR) * (to - from);
      let best = pts[0];
      pts.forEach(q => { if (Math.abs(q.t - t) < Math.abs(best.t - t)) best = q; });
      cross.setAttribute('x1', x(best.t)); cross.setAttribute('x2', x(best.t)); cross.setAttribute('visibility', 'visible');
      const lg = (best.log ? `<br>${esc(member(best.log.member)?.name ?? '?')}: ${sayLog(best.log)}` : '') +
        (overlap(spans, best.t, best.t + 1) ? $t`<br>🔌 דוד חשמלי דלוק` : '');
      tip.innerHTML = `<b>${dayWord(best.t, now)} ${ltr(hhmm(best.t))}</b>${best.t > now ? $t` (תחזית)` : ''}<br>${ltr('~' + fmt(best.T) + '°C')}${lg}`;
      tip.style.display = 'block';
      const box = host.getBoundingClientRect();
      let left = ev.clientX - box.left + 12;
      if (left + tip.offsetWidth > box.width) left = ev.clientX - box.left - tip.offsetWidth - 12;
      tip.style.left = Math.max(0, left) + 'px';
      tip.style.top = Math.max(0, ev.clientY - box.top - tip.offsetHeight - 8) + 'px';
    };
    svg.addEventListener('pointermove', move);
    svg.addEventListener('pointerdown', move);
    svg.addEventListener('pointerleave', () => { tip.style.display = 'none'; cross.setAttribute('visibility', 'hidden'); });
  }

  // ---------- Deleting from the journal: two taps, then a few seconds to undo ----------
  // The first tap only turns ✕ into "מחיקה?" and warns what deleting a real entry does to the learning;
  // it goes back by itself if the second tap doesn't come.
  const ARM_MS = 8000;
  function armed(b, warning) {
    if (b.classList.contains('arm')) return true;
    b.classList.add('arm');
    b.textContent = $t`מחיקה?`;
    b.setAttribute('aria-label', $t`לחיצה נוספת תמחק`);
    showToast('⚠️ ' + warning, null, ARM_MS);
    setTimeout(() => {
      if (!b.isConnected || !b.classList.contains('arm')) return;
      b.classList.remove('arm'); b.textContent = '✕'; b.setAttribute('aria-label', $t`מחיקה`);
    }, ARM_MS);
    return false;
  }
  const undoable = (text, undo) => showToast(text, undo, 10000);
  let toast = null;
  // action: an "undo" callback for the button, or null for a message only
  // ---------- Starting the boiler, and "time's up" for a timed run started here ----------
  // Browsers let a page make a sound only after a tap, so the sound is made ready on the tap that starts the
  // run; when the time is up the page beeps, vibrates and says so – while it's open. (A locked phone or a
  // closed site can't beep: then the message waits for the next time it's opened.)
  function startBoiler(min, forName) {
    unlockAudio();
    const b = { id: uid(), t: Date.now(), min };
    commit([{ op: 'boiler', b }]);
    if (min != null) {
      armAlarm(b, forName);
      // on an iPhone a calendar alert can also ring when it's locked (Android's Chrome won't let a page set the
      // clock's timer); everywhere, the countdown keeps the screen on so the page's own beep sounds
      if (IOS) showToast($t`🔌 נרשם: הדוד דלוק ל-${min} דק׳${forName ? $t` (ל${forName})` : ''}`, () => calendarReminder(b, forName), 20000, $t`⏰ תזכורת ביומן`);
    }
    return true;
  }
  const IOS = /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  // iPhone: no web page can set the clock's timer, but a calendar event with an alert at the end time can be
  // added in two taps (Safari opens it with "Add to Calendar")
  function calendarReminder(b, forName) {
    const at = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
    const end = b.t + b.min * 60000;
    const text = (s) => s.replace(/[\\,;]/g, (c) => '\\' + c);
    const ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//solarwatermeter//HE', 'BEGIN:VEVENT',
      'UID:' + b.id + '@solarwatermeter', 'DTSTAMP:' + at(Date.now()), 'DTSTART:' + at(end), 'DTEND:' + at(end + 5 * 60000),
      'SUMMARY:' + text($t`🔌 לכבות את הדוד`),
      'DESCRIPTION:' + text($t`עברו ${b.min} הדקות${forName ? $t` – ${forName} יכול/ה להתקלח` : ''}. אם לדוד יש שעון שמכבה אותו לבד, אפשר להתעלם. (דּוּדוּשׁ)`),
      'BEGIN:VALARM', 'TRIGGER:PT0S', 'ACTION:DISPLAY', 'DESCRIPTION:' + text($t`🔌 לכבות את הדוד`), 'END:VALARM',
      'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
    location.href = 'data:text/calendar;charset=utf-8,' + encodeURIComponent(ics);
  }
  let audio = null;
  function unlockAudio() {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      audio.resume();
      const o = audio.createOscillator(), g = audio.createGain();
      g.gain.value = 0; o.connect(g); g.connect(audio.destination); o.start(); o.stop(audio.currentTime + 0.05);
    } catch {}
  }
  function beep() {
    try {
      if (!audio) return false;
      audio.resume();
      const t0 = audio.currentTime;
      for (let i = 0; i < 4; i++) { // four short high beeps
        const o = audio.createOscillator(), g = audio.createGain(), at = t0 + i * 0.4;
        o.type = 'sine'; o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, at); g.gain.exponentialRampToValueAtTime(0.5, at + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, at + 0.28);
        o.connect(g); g.connect(audio.destination); o.start(at); o.stop(at + 0.3);
      }
      return true;
    } catch { return false; }
  }
  const ALARMS = 'hwm.alarms'; // [{ id, end, min, name }] – runs started on this device
  function armAlarm(b, name) {
    const list = store.get(ALARMS, []).filter(a => a.end > Date.now() - DAY);
    list.push({ id: b.id, end: b.t + b.min * 60000, min: b.min, name });
    store.set(ALARMS, list);
    scheduleAlarms();
  }
  let alarmTimer = null;
  function scheduleAlarms() {
    clearTimeout(alarmTimer);
    const now = Date.now(), list = store.get(ALARMS, []);
    // switched off early ("כיביתי" sets its real length) or deleted: no alarm
    const live = list.filter(a => fam.boilers.some(x => x.id === a.id && x.min != null && x.t + x.min * 60000 === a.end));
    const due = live.filter(a => a.end <= now), later = live.filter(a => a.end > now);
    if (due.length || live.length !== list.length) store.set(ALARMS, later);
    if (due.length) ring(due[due.length - 1], now);
    const next = later.sort((x, y) => x.end - y.end)[0];
    if (next) alarmTimer = setTimeout(scheduleAlarms, Math.min(next.end - now + 200, 2 ** 31 - 1));
    countdown(next);
  }

  // A countdown at the top while a timed run started here is on, and the screen kept on (if the phone allows
  // it) – a sleeping page can't beep. One tap turns the screen-keeping off; it's remembered.
  let wakeLock = null, tick = null;
  const keepAwake = () => store.get('hwm.keepAwake', true);
  async function holdScreen(on) {
    try {
      if (on && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } else if (!on && wakeLock) { const w = wakeLock; wakeLock = null; await w.release(); }
    } catch { wakeLock = null; }
  }
  function countdown(a) {
    let el = $('countdown');
    if (!a) { if (el) el.remove(); clearInterval(tick); tick = null; holdScreen(false); return; }
    if (!el) {
      el = document.createElement('div');
      el.id = 'countdown'; el.className = 'countdown';
      el.innerHTML = '<span role="timer" aria-live="off"></span>' + ('wakeLock' in navigator ? '<button type="button" class="linkish" data-awake></button>' : '')
        + `<button type="button" class="x" data-cd-min aria-label="${esc($t`להקטין`)}">✕</button>`;
      document.body.appendChild(el);
    }
    // made small with ✕ (kept for this run): only the time, in a corner, out of the way
    el.classList.toggle('mini', store.get('hwm.cdMini', null) === a.id);
    el.dataset.run = a.id;
    const draw = () => {
      const left = Math.max(0, a.end - Date.now()), mm = Math.floor(left / 60000), ss = Math.floor(left % 60000 / 1000);
      el.firstChild.innerHTML = el.classList.contains('mini') ? `⏰ <b dir="ltr">${mm}:${String(ss).padStart(2, '0')}</b>`
        : $t`⏰ <b dir="ltr">${mm}:${String(ss).padStart(2, '0')}</b> עד סוף הדוד${a.name ? $t` (ל${esc(a.name)})` : ''}`;
      const btn = el.querySelector('[data-awake]');
      if (btn) btn.textContent = keepAwake() ? $t`📱 המסך יישאר דלוק עד הצפצוף · לא צריך` : $t`📱 להשאיר את המסך דלוק`;
    };
    draw();
    holdScreen(keepAwake());
    clearInterval(tick);
    tick = setInterval(() => { if (Date.now() >= a.end) scheduleAlarms(); else draw(); }, 1000);
  }
  document.addEventListener('click', (e) => {
    const cd = e.target.closest('#countdown');
    if (cd && (e.target.closest('[data-cd-min]') || cd.classList.contains('mini'))) {
      store.set('hwm.cdMini', cd.classList.contains('mini') ? null : cd.dataset.run);
      scheduleAlarms();
      return;
    }
    if (!e.target.closest('[data-awake]')) return;
    store.set('hwm.keepAwake', !keepAwake());
    scheduleAlarms();
  });
  function ring(a, now) {
    const late = now - a.end > 2 * 60000; // the page was closed or asleep when it was due
    if (!late) { beep(); try { navigator.vibrate && navigator.vibrate([300, 150, 300, 150, 300]); } catch {} }
    const what = $t`${a.min} הדקות של הדוד${a.name ? $t` (ל${a.name})` : ''}`;
    showToast($t`⏰ ${late ? $t`${what} נגמרו ב-${wx ? hhmm(a.end) : ''}` : $t`עברו ${what}`} – זה הזמן לכבות אותו, אם הוא לא כבה לבד.`, null, 60000);
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') scheduleAlarms(); }); // also takes the screen lock back
  // any tap makes the sound ready, so a run started before a reload can still beep
  document.addEventListener('pointerdown', () => { if (!audio && store.get(ALARMS, []).length) unlockAudio(); }, { passive: true });

  function showToast(text, action, ms, label = $t`ביטול`) {
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'toast';
      toast.setAttribute('role', 'status');
      document.body.appendChild(toast);
    }
    clearTimeout(toast.timer);
    toast.innerHTML = `<span>${esc(text)}</span>${action ? `<button type="button" class="act">${esc(label)}</button>` : ''}<button type="button" class="x" aria-label="${esc($t`סגירה`)}">✕</button>`;
    toast.hidden = false;
    if (action) toast.querySelector('.act').onclick = (e) => { e.stopPropagation(); toast.hidden = true; action(); };
    toast.onclick = () => { toast.hidden = true; }; // a tap anywhere on it (or on ✕) closes it
    toast.timer = setTimeout(() => { toast.hidden = true; }, ms);
  }

  // ---------- Events (delegated; the section is re-rendered on every change) ----------
  const uid = () => 'x' + Math.random().toString(36).slice(2, 10); // letter prefix keeps Sheets from reading it as a number

  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !$('family').contains(b)) return;
    if (b.id === 'addMember') {
      const name = $('newName').value.trim();
      if (!name) return;
      commit([{ op: 'member', m: { id: uid(), name, liters: null, n: 0, skip: {} } }]);
      $('newName').focus();
    } else if (b.dataset.delLog) {
      if (!armed(b, $t`מוחקים רק רישום שגוי. אם המקלחת באמת הייתה – מחיקה שלה תפגע בלמידה של הדוד והמשפחה. כדי למחוק, לוחצים שוב על "מחיקה?".`)) return;
      const l = fam.logs.find(x => x.id === b.dataset.delLog);
      fam.logs = fam.logs.filter(x => x !== l);
      commit([{ op: 'delLog', id: l.id }, ...fit()]);
      undoable($t`המקלחת של ${member(l.member)?.name ?? '?'} נמחקה מהיומן`, () => { fam.logs.push(l); commit([{ op: 'log', l }, ...fit()]); });
    } else if (b.dataset.delM) {
      const m = member(b.dataset.delM);
      if (!confirm($t`למחוק את ${m.name}?`)) return;
      commit([{ op: 'delMember', id: m.id }]);
    } else if (b.dataset.up) {
      const i = +b.dataset.up;
      const ids = fam.members.map(x => x.id);
      [ids[i - 1], ids[i]] = [ids[i], ids[i - 1]];
      commit([{ op: 'order', ids }]);
    } else if (b.id === 'exportBtn') {
      const blob = new Blob([JSON.stringify({ cfg, fam }, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'solarwatermeter.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    } else if (b.id === 'resetLearn') {
      if (!confirm($t`לאפס את מה שנלמד (ליטרים לכל אחד וכיול הדוד)? יומן המקלחות יישמר.`)) return;
      commit([...fam.members.map(m => ({ op: 'member', m: { id: m.id, liters: null, n: 0 } })), { op: 'cfg', cfg: { eff: DEFAULTS.eff, heaterEff: DEFAULTS.heaterEff, tau: DEFAULTS.tau, effMonths: null, heatMonths: null, tauMonths: null, driftAt: null, bg: 0 } }]);
    } else if (b.id === 'connectBtn') {
      b.disabled = true; b.textContent = $t`מתחבר…`;
      connect($('syncUrl').value, $('syncKey').value);
    } else if (b.dataset.boil) {
      startBoiler(b.dataset.boil === 'open' ? null : +b.dataset.boil);
    } else if (b.id === 'boilerOff') {
      const r = activeRun(Date.now());
      if (r) commit([{ op: 'boiler', b: { id: r.id, min: Math.floor((Date.now() - r.t) / 600) / 100 } }]); // rounded down so the run has ended by now
    } else if (b.id === 'boilAdd') {
      const v = $('boilStart').value, min = +$('boilMin').value;
      if (!v || !(min > 0)) return;
      commit([{ op: 'boiler', b: { id: uid(), t: Date.parse(v + ':00Z') - wx.off, min: Math.min(600, Math.round(min)) } }]);
    } else if (b.dataset.delBoil) {
      if (!armed(b, $t`מוחקים רק רישום שגוי. אם הדוד באמת הודלק – מחיקה תפגע בלמידה של קצב החימום, וההמלצות כמה דקות להדליק ייפגעו. כדי למחוק, לוחצים שוב על "מחיקה?".`)) return;
      const r = fam.boilers.find(x => x.id === b.dataset.delBoil);
      commit([{ op: 'delBoiler', id: r.id }]);
      undoable($t`הדלקת הדוד נמחקה מהיומן`, () => commit([{ op: 'boiler', b: r }]));
    } else if (b.id === 'openShare') {
      HWM.showTab('family');
      $('shareBox').open = true;
      $('shareBox').scrollIntoView({ block: 'start' });
    } else if (b.id === 'createFam') {
      b.disabled = true; b.textContent = $t`יוצר יומן…`;
      createFamily($('famName').value).then(ok => {
        if (ok) { $('shareBox').open = true; $('shareMsg').textContent = $t`היומן נוצר ✓ עכשיו שלחו את קישור ההצטרפות לבני המשפחה 👇`; }
      }).catch(err => { sync.err = err instanceof TypeError ? $t`אין חיבור לשרת` : err.message; render(); });
    } else if (b.id === 'syncBtn') {
      syncNow();
    } else if (b.id === 'disconnect') {
      if (!confirm($t`לנתק את המכשיר הזה מהיומן המשותף? הנתונים יישארו בגיליון ובשאר הטלפונים.`)) return;
      sync.conf = null; sync.outbox = []; sync.last = null; sync.err = null;
      store.set('hwm.sync', null); store.set('hwm.outbox', []);
      render();
    } else if (b.id === 'shareLink') {
      const url = joinLink();
      const done = (t) => { $('shareMsg').textContent = t; };
      if (navigator.share) navigator.share({ title: $t`דּוּדוּשׁ`, text: $t`הצטרפות ליומן המקלחות של המשפחה`, url }).catch(() => {});
      else navigator.clipboard.writeText(url).then(() => done($t`הקישור הועתק ✓ – שלחו אותו לבני המשפחה`), () => done(url));
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'newName') $('addMember').click();
  });

  document.addEventListener('change', (e) => {
    const el = e.target;
    if (!$('family').contains(el)) return;
    const row = el.closest('tr[data-id]');
    if (el.dataset.logOut) { correctLog(el.dataset.logOut, el.value); return; }
    if (el.dataset.cfg) {
      const k = el.dataset.cfg;
      let v = null;
      if (el.type === 'checkbox') { commit([{ op: 'cfg', cfg: { [k]: el.checked } }]); return; }
      if (k === 'heaterType') { setHeaterType(el.value); return; }
      if (k === 'currency') { commit([{ op: 'cfg', cfg: { currency: el.value } }]); return; }
      if (k === 'accel') { commit([{ op: 'cfg', cfg: { accel: el.value === 'yes' ? true : el.value === 'no' ? false : 'auto' } }]); return; }
      if (k === 'morning' || k === 'evening') { if (el.value) v = el.value; }
      else if ((k === 'tin' || k === 'tshower') && el.value === '') { commit([{ op: 'cfg', cfg: { [k]: null } }]); return; }
      else if (el.value !== '' && isFinite(+el.value) && (+el.value > 0 || ['tin', 'azimuth', 'tilt', 'ul'].includes(k))) v = +el.value;
      if (v != null) {
        const before = panelKey();
        commit([{ op: 'cfg', cfg: { [k]: v } }]);
        if (panelKey() !== before && window.HWM) HWM.reload();
      } else render();
    } else if (row) {
      const m = member(row.dataset.id);
      const patch = { id: m.id };
      if (el.classList.contains('m-name')) { if (el.value.trim()) patch.name = el.value.trim(); }
      else if (el.classList.contains('m-slot')) patch.skip = Object.assign({}, m.skip, { [el.dataset.slot]: !el.checked });
      commit([{ op: 'member', m: patch }]);
    } else if (el.id === 'importFile' && el.files[0]) {
      el.files[0].text().then(txt => {
        const j = JSON.parse(txt);
        if (!j.fam || !Array.isArray(j.fam.members)) throw new Error($t`קובץ לא תקין`);
        commit([{ op: 'replace', members: j.fam.members, logs: j.fam.logs || [], boilers: j.fam.boilers || [], cfg: Object.assign({}, cfg, j.cfg || {}) }]);
      }).catch(err => alert($t`ייבוא נכשל: ` + err.message));
    }
  });

  // ---------- Weather ----------
  // Open-Meteo hourly data → [{ start, end, gti, ta }] (gti: radiation on this family's collector)
  function hoursOf(d, off) {
    const h = d.hourly;
    const gti = h.tank_gti || (h.global_tilted_irradiance && h.global_tilted_irradiance.some(v => v != null) ? h.global_tilted_irradiance : h.shortwave_radiation);
    return h.time.map((t, i) => {
      const end = h.unix ? h.unix[i] : Date.parse(t + ':00Z') - off; // unix: true instants, also before a clock change
      return { start: end - HOUR, end, gti: Math.max(0, gti[i] ?? 0), ta: h.temperature_2m?.[i] };
    });
  }
  // Each hour's season: the average air temperature of the 14 days before it
  function addSeason(hours) {
    const W = 14 * 24;
    let sum = 0, n = 0;
    hours.forEach((h, i) => {
      if (h.ta != null) { sum += h.ta; n++; }
      const old = hours[i - W];
      if (old && old.ta != null) { sum -= old.ta; n--; }
      h.air = n ? sum / n : 20;
    });
  }
  const hourAt = (t) => { // binary search: the weather hour containing t, or null outside the data
    const H = wx.hours;
    let lo = 0, hi = H.length - 1;
    if (!H.length || t < H[0].start || t >= H[hi].end) return null;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (H[mid].end <= t) lo = mid + 1; else hi = mid; }
    return H[lo];
  };
  let forecastHours = [], archiveHours = [];
  function setHours() {
    const first = forecastHours.length ? forecastHours[0].start : Infinity;
    wx.hours = archiveHours.filter(h => h.end <= first).concat(forecastHours);
    addSeason(wx.hours);
    const h = hourAt(Math.min(Date.now(), wx.hours[wx.hours.length - 1].start));
    wx.airNow = h ? h.air : 20;
  }

  function onWeather(d) {
    const off = d.utc_offset_seconds * 1000;
    wx = { off, lat: d.latitude, lon: d.longitude, hours: [] };
    forecastHours = hoursOf(d, off);
    setHours();
    render();
    loadHistory().finally(refitOnce);
  }

  // Showers older than the forecast's 3 months (up to a year) get their weather from Open-Meteo's historical
  // archive (in UTC, so daylight saving can't shift it). It's fetched at most once a day and kept on this device.
  async function loadHistory() {
    if (!wx || !forecastHours.length) return;
    const now = Date.now(), first = forecastHours[0].start;
    const oldest = Math.min(...fam.logs.filter(l => l.t >= now - HISTORY && l.outcome !== 'planned').map(l => l.t));
    if (!(oldest < first)) return;
    const day = (t) => new Date(t).toISOString().slice(0, 10);
    const q = { lat: wx.lat, lon: wx.lon, tilt: cfg.tilt, az: cfg.azimuth, from: day(oldest - 3 * DAY), to: day(first - DAY) };
    const key = JSON.stringify(q);
    let cached = null;
    try { cached = JSON.parse(localStorage.getItem('hwm.history') || 'null'); } catch {}
    let d = cached && cached.key === key ? cached.d : null;
    if (!d) {
      try {
        const r = await fetch('https://archive-api.open-meteo.com/v1/archive?latitude=' + q.lat + '&longitude=' + q.lon +
          '&start_date=' + q.from + '&end_date=' + q.to + '&hourly=global_tilted_irradiance,shortwave_radiation,temperature_2m' +
          '&tilt=' + q.tilt + '&azimuth=' + q.az + '&timezone=GMT');
        if (!r.ok) return;
        d = await r.json();
        if (!d.hourly || !d.hourly.time) return;
        try { localStorage.setItem('hwm.history', JSON.stringify({ key, d })); } catch {} // too big for storage: fetch again next time
      } catch { return; } // offline: learn from the last 3 months for now
    }
    archiveHours = hoursOf(d, 0).filter(h => h.ta != null);
    setHours();
    render();
  }

  // The learning runs after each logged shower; once a day it also runs on opening, so a change in the
  // weather data (more history, a new day) or in how it learns reaches the factors without waiting for a shower.
  const FIT_VERSION = 2;
  // ---------- Is there a heating accelerator? Most people don't know, so the site checks ----------
  // Its fingerprint: after a long boiler run, the second or third shower still runs out – more minutes stop
  // helping once the top part is at the thermostat. With enough such evenings, both tanks are fitted to the
  // same answers: one mixed volume, and two layers with the element heating the top. The accelerator is
  // taken only when it explains them clearly better and heats a clear part of the tank – a tank without one
  // still lies in layers, which helps the two-layer fit a little, with the element "heating" most of it
  // (tested: accelerator 6.5–9.8 better with a share of 0.4–0.5; layered tank without one 3.6 with 0.63).
  // Once decided it's checked again weekly, and dropped only when it no longer helps at all.
  const ACCEL_RUNS = 4, ACCEL_GAIN = 5, ACCEL_MAX_SHARE = 0.6;
  let fitCost = 0;
  function accelEvidence(now) {
    const logs = learnableLogs();
    return fam.boilers.filter(b => runEnd(b, now) - b.t >= 30 * 60000 &&
      logs.filter(l => l.t > b.t && l.t - runEnd(b, now) < 3 * HOUR).length >= 2).length;
  }
  function detectAccel() {
    if (cfg.accel !== 'auto') return [];
    const now = Date.now(), evidence = accelEvidence(now);
    if (evidence < ACCEL_RUNS) return evidence !== cfg.accelEvidence ? [{ op: 'cfg', cfg: { accelEvidence: evidence } }] : [];
    if (cfg.accelFound !== null && cfg.accelCheckedAt && now - cfg.accelCheckedAt < 7 * DAY) return [];
    const keys = ['eff', 'tau', 'heaterEff', 'accFrac', 'effMonths', 'heatMonths', 'driftAt', 'accelFound'];
    const take = () => ({ cfg: Object.fromEntries(keys.map(k => [k, cfg[k]])), liters: fam.members.map(m => [m.liters, m.n]) });
    const put = (s) => { Object.assign(cfg, s.cfg); fam.members.forEach((m, i) => { [m.liters, m.n] = s.liters[i]; }); };
    const start = take();
    cfg.accelFound = false; const opsMixed = fit(), costMixed = fitCost, mixed = take();
    put(start); cfg.accelFound = true; const opsAcc = fit(), costAcc = fitCost;
    const found = costAcc < costMixed - (start.cfg.accelFound ? 0 : ACCEL_GAIN) && cfg.accFrac <= ACCEL_MAX_SHARE;
    if (!found) put(mixed);
    cfg.accelFound = found;
    Object.assign(cfg, { accelEvidence: evidence, accelCheckedAt: now });
    return [...(found ? opsAcc : opsMixed), { op: 'cfg', cfg: { accelFound: found, accelEvidence: evidence, accelCheckedAt: now } }];
  }

  function refitOnce() {
    const key = FIT_VERSION + ':' + new Date().toISOString().slice(0, 10);
    if (!wx || store.get('hwm.refit', '') === key || !learnableLogs().length) return;
    store.set('hwm.refit', key);
    const snap = () => JSON.stringify([+cfg.eff.toFixed(3), +cfg.tau.toFixed(1), +cfg.heaterEff.toFixed(3), fam.members.map(m => m.liters == null ? null : Math.round(m.liters))]);
    const before = snap();
    const wasFound = cfg.accelFound;
    const det = detectAccel();
    const ops = det.some(o => o.cfg && 'accelFound' in o.cfg) ? det : [...fit(), ...det];
    if (snap() !== before || cfg.accelFound !== wasFound) commit(ops); else saveLocal();
  }
  document.addEventListener('hwm:weather', (e) => onWeather(e.detail));
  if (window.HWM && HWM.weather) onWeather(HWM.weather);
  scheduleAlarms(); // a timed run started here before the page was reloaded
  if (location.hash === '#timer-failed') history.replaceState(null, '', location.pathname + location.search); // from an old version

  // keep "now" fresh while the page stays open
  // every minute while the boiler is on (the tank is warming), every 5 otherwise
  let lastTick = 0;
  setInterval(() => {
    const now = Date.now();
    if (!wx || typing() || sheet.kind) return;
    if (now - lastTick >= 5 * 60000 || activeRun(now)) { lastTick = now; render(); }
  }, 60000);

  // shared log: join via link, pull on start, every minute and when the app comes back to the foreground
  const joined = readJoinLink();
  if (joined && joined.u && joined.k) connect(joined.u, joined.k, joined.f);
  else syncNow();
  setInterval(() => { if (document.visibilityState === 'visible') syncNow(); }, 60000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') syncNow(); });
})();
