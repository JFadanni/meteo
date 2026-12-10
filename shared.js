// shared.js — state, fetching (ARPAV, Open-Meteo, station data), the ARPAV text bulletin, formatting. Used by every page.
'use strict';

const ARPAV_XML = 'https://www.arpa.veneto.it/risorse/data-bollettini/meteo/bollettini/it/xml/';
const OM = 'https://api.open-meteo.com/v1/forecast';
const OM_ENS = 'https://ensemble-api.open-meteo.com/v1/ensemble';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const LS_LOC = 'bucato.location';
const LS_CACHE = 'bucato.cache';

// Version of the app files: the same as CACHE in sw.js ('bucato-' + VERSIONE), checked by test/versione.test.js.
// Shown at the bottom of every page, so it is easy to see which version the phone is running.
const VERSIONE = 'v21';
const DEFAULT_LOC = { name: 'Padova', lat: 45.4064, lon: 11.8768, zoneId: null };

const $ = s => document.querySelector(s);
const el = (tag, attrs = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v;
    else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (v != null) e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(String(c)));
  return e;
};

// replaceChildren/append turn null into the text "null": drop empty slots first.
const kids = (...a) => a.flat().filter(x => x != null && x !== false);

const store = {
  get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* ignore */ } },
};

let loc = store.get(LS_LOC) || DEFAULT_LOC;
const LS_LOAD = 'bucato.load';
const LS_SETUP = 'bucato.setup';
let loadType = store.get(LS_LOAD);
if (!Core.LOADS[loadType]) loadType = 'misto';
let setup = sanitizeSetup(store.get(LS_SETUP));
let lastRender = null; // re-render without refetching when the load type or setup changes

// Ora di stesa di oggi, scelta nella scheda di oggi della pagina principale e usata anche dalla pagina di confronto:
// vale solo per la data in cui è stata scelta. null = inizio della finestra.
const LS_STESA = 'bucato.stesa';
function stesaOggi() {
  const v = store.get(LS_STESA);
  return v && v.date === Core.todayYMD() && Number.isInteger(v.h) ? v.h : null;
}
function setStesa(h) { store.set(LS_STESA, h == null ? null : { date: Core.todayYMD(), h }); }

// Where/how the laundry is hung and the spin speed; anything unknown falls back to the default.
function sanitizeSetup(v) {
  const d = Core.DEFAULT_SETUP, o = v && typeof v === 'object' ? v : {};
  return {
    rpm: Core.RPMS.includes(o.rpm) ? o.rpm : d.rpm,
    site: Core.SITES[o.site] ? o.site : d.site,
    spacing: Core.SPACINGS[o.spacing] ? o.spacing : d.spacing,
    facing: o.facing in Core.FACINGS ? o.facing : null,
  };
}

// Obstacles around the rack (buildings, trees), measured with the camera on orizzonte.html. The sky mask is kept on this
// phone and, only if the user chooses so, a blurred panorama (half a degree per pixel) in its own key
// (bucato.orizzonte.foto, written by misura.js). Both are kept apart from `setup`, so they never end up in the
// configuration copied for GitHub (the repository is public, and a skyline is enough to recognise a place).
// bucato.orizzonte = { v: 1, data, lat, lon, nome, cielo (Core.encodeHorizon), attivo, bussola, corr, fov, copertura }
// It applies within HZ_RADIUS_KM of where it was measured: elsewhere the rack is not there.
const LS_HZ = 'bucato.orizzonte', HZ_RADIUS_KM = 2;
let hzMemo = { s: null, hz: null };
const orizzonte = {
  get() {
    const o = store.get(LS_HZ);
    if (!o || o.v !== 1 || !Number.isFinite(o.lat) || !Number.isFinite(o.lon) || typeof o.cielo !== 'string') return null;
    if (hzMemo.s !== o.cielo) hzMemo = { s: o.cielo, hz: Core.decodeHorizon(o.cielo) };
    return hzMemo.hz ? { ...o, hz: hzMemo.hz } : null;
  },
  set(o) { store.set(LS_HZ, o); },
  remove() { try { localStorage.removeItem(LS_HZ); localStorage.removeItem(`${LS_HZ}.foto`); } catch { /* ignore */ } },
  distKm(o, p) { return Core.stationDistance(o, p.lat, p.lon, null).dKm; },
  // the measured horizon for place p ({ lat, lon }), if in use and measured within HZ_RADIUS_KM; else null
  at(p) { const o = this.get(); return o && o.attivo !== false && p && this.distKm(o, p) <= HZ_RADIUS_KM ? o.hz : null; },
};
// The setup for the calculations at place p: with the measured horizon where it applies, deciduous trees as they are
// today (the forecast covers only a few days).
const calcSetup = p => { const hz = orizzonte.at(p); return hz ? { ...setup, horizon: Core.horizonForDate(hz, Core.todayYMD()) } : setup; };

// ---------------- fetching ----------------
async function getJSON(url, cached = false) {
  const r = await fetch(url, { cache: cached ? 'default' : 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function getText(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.text();
}
async function getXML(url) {
  const r = await fetch(url, { cache: 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  const doc = new DOMParser().parseFromString(await r.text(), 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('ARPAV XML parse error');
  return doc;
}

// pastDays: also the previous days (the comparison page uses 1 for yesterday's comparison).
function fetchDeterministic({ lat, lon }, { pastDays = 0 } = {}) {
  const q = new URLSearchParams({
    latitude: lat, longitude: lon, hourly: Core.HOURLY_VARS.join(','),
    models: Core.MODELS.map(m => m.id).join(','), forecast_days: 6, timezone: Core.TZ,
  });
  if (pastDays) q.set('past_days', pastDays);
  return getJSON(`${OM}?${q}`);
}
function fetchEnsemble({ lat, lon }) {
  const q = new URLSearchParams({
    latitude: lat, longitude: lon, hourly: 'precipitation',
    models: Core.ENS_MODELS.join(','), forecast_days: 6, timezone: Core.TZ,
  });
  return getJSON(`${OM_ENS}?${q}`);
}
// Same models, forecast issued 24 h earlier for the same hours → run-to-run stability (D0–D2).
function fetchPrevious({ lat, lon }) {
  const vars = [1, 2].flatMap(n => Core.PREV_VARS.map(v => `${v}_previous_day${n}`));
  const q = new URLSearchParams({
    latitude: lat, longitude: lon, hourly: vars.join(','),
    models: Core.PREV_MODELS.join(','), forecast_days: 3, timezone: Core.TZ,
  });
  return getJSON(`https://previous-runs-api.open-meteo.com/v1/forecast?${q}`);
}
function fetchSun({ lat, lon }, { pastDays = 0 } = {}) {
  const q = new URLSearchParams({ latitude: lat, longitude: lon, daily: 'sunrise,sunset', forecast_days: 6, timezone: Core.TZ });
  if (pastDays) q.set('past_days', pastDays);
  return getJSON(`${OM}?${q}`);
}

// Strip HTML/entities from ARPAV CDATA safely (never injected as HTML).
const plain = s => new DOMParser().parseFromString(s || '', 'text/html').body.textContent.replace(/\s+/g, ' ').trim();

// ARPAV day text is HTML like "<b>Tempo atteso: </b>…<br /><b>Precipitazioni: </b>…".
// Split it into labelled sections (as plain text, never injected as HTML).
function splitSections(html) {
  const body = new DOMParser().parseFromString(html || '', 'text/html').body;
  const sections = []; let cur = null;
  for (const n of body.childNodes) {
    if (n.nodeName === 'B' || n.nodeName === 'STRONG') {
      cur = { label: n.textContent.replace(/[:\s]+$/, '').trim(), text: '' }; sections.push(cur);
    } else if (n.nodeName !== 'BR') {
      if (!cur) { cur = { label: '', text: '' }; sections.push(cur); }
      cur.text += n.textContent;
    }
  }
  let previsore = null, attendibilita = null;
  const out = [];
  for (const s of sections) {
    s.text = s.text.replace(/\s*Previsore:\s*([^\n]+)/i, (_, p) => { previsore = p.trim(); return ''; }).replace(/\s+/g, ' ').trim();
    if (/^attendibilit/i.test(s.label)) { attendibilita = s.text; continue; }
    if (s.label || s.text) out.push(s);
  }
  return { sections: out, previsore, attendibilita };
}

// base: the live ARPAV folder, or an archived copy in the `dati` branch (the evening bulletin: issued at 13:00, updated at 16:00).
// The meteogram and the reliability are read by Core.parseArpav (the same parser as the server's evening check).
async function fetchArpav(zoneId, base = ARPAV_XML) {
  const live = base === ARPAV_XML;
  const fetchText = f => (live ? getText(base + f) : getDati(base + f, 'text'));
  const [widget, utenti, bot] = await Promise.allSettled([fetchText('bollettino_widget.xml'),
    live ? getXML(base + 'bollettino_utenti.xml') : Promise.reject(new Error('non archiviato')), fetchText('bollettino_bot.xml')]);
  if (widget.status !== 'fulfilled') throw widget.reason;
  if (!/<bulletin\b/.test(widget.value)) throw new Error('bollettino ARPAV non valido');
  const a = Core.parseArpav(widget.value, bot.status === 'fulfilled' ? bot.value : null, zoneId);

  let text = null;
  if (utenti.status === 'fulfilled') {
    // Dolomiti Meteo for mountains/prealps, Meteo Pianura for plain and coast, Meteo Veneto otherwise
    const id = [1, 2, 3, 4, 8].includes(zoneId) ? 'DM' : zoneId === 5 ? 'MV' : 'MP';
    const b = utenti.value.querySelector(`bollettino[bollettinoid="${id}"]`) ||
      utenti.value.querySelector('bollettino[bollettinoid="MV"]') || utenti.value.querySelector('bollettino');
    if (b) {
      text = {
        name: b.getAttribute('name'), title: b.getAttribute('title'),
        evol: plain(b.querySelector('evoluzionegenerale')?.textContent),
        avviso: plain(b.querySelector('avviso')?.textContent),
        fenomeni: plain(b.querySelector('fenomeniparticolari')?.textContent),
        days: [...b.querySelectorAll('giorno')].map(g => ({
          data: g.getAttribute('data'),
          date: Core.italianDateToYMD(g.getAttribute('data'), a.date),
          maps: [...g.querySelectorAll('img')].map(i => ({ src: i.getAttribute('src'), caption: i.getAttribute('caption') || '' }))
            .filter(m => /^https:\/\//.test(m.src)),
          ...splitSections(g.querySelector('text')?.textContent),
        })),
      };
    }
  }
  return { issued: a.issued, updated: a.updated, zoneName: a.zoneName, days: a.days, text };
}


// ---------------- formatting ----------------
const hhmm = iso => new Date(iso).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', timeZone: Core.TZ });
function setStatus(msg, warn = false) {
  const s = $('#status'); s.textContent = msg; s.hidden = !msg; s.classList.toggle('warn', warn);
}
const fmtH = h => { if (h == null) return '–'; const H = Math.floor(h), M = Math.round((h - H) * 60 / 15) * 15; return `${String(H + (M === 60 ? 1 : 0)).padStart(2, '0')}:${String(M % 60).padStart(2, '0')}`; };
const pct = p => (p == null ? '–' : `${Math.round(p * 100)}%`);
// A number in Italian: comma, real minus sign, nd decimals, unit u; '–' when missing.
const fmt = (x, nd = 0, u = '') => (x == null || !Number.isFinite(x) ? '–' : `${x.toFixed(nd).replace('.', ',').replace(/^-/, '−')}${u}`);
const dayName = (ymd, d) => {
  if (d === 0) return 'Oggi';
  if (d === 1) return 'Domani';
  const [y, m, dd] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd, 12)).toLocaleDateString('it-IT', { weekday: 'long', timeZone: 'UTC' }).replace(/^./, c => c.toUpperCase());
};
// Hours and durations to the minute (direct sun on the rack, obstacles page): 9:05, 2 h 30, 45 min.
const fmtHM = h => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; };
const fmtDur = h => { const m = Math.round(h * 60); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${String(m % 60).padStart(2, '0')}` : ''}`; };
const dateShort = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('it-IT', { day: 'numeric', month: 'short', timeZone: 'UTC' }); };
const arpavIcon = img => (img ? `https://www.arpa.veneto.it/risorse/data-bollettini/meteo/icone/meteo/${img}` : null);

// ---------------- forecast issued at 20:00 the evening before ----------------
const OM_SINGLE = 'https://single-runs-api.open-meteo.com/v1/forecast';
// For each model, the latest run already available at 20:00 yesterday (Core.RUN_SCHEDULE), one request per model.
// If that run is missing on Open-Meteo, the one before. Returns the merged multi-model JSON plus the runs used.
function fetchEveningRuns(view, date = Core.todayYMD()) {
  return fetchRunsAt(view, Core.localToUTC(Core.addDays(date, -1), Core.EVENING_HOUR), date);
}
// The forecast for `date` as it stood at `deadline` (Date): for each model the last run out by then.
async function fetchRunsAt({ lat, lon }, deadline, date = Core.todayYMD()) {
  const endOfDay = Core.localToUTC(date, 24);
  const one = async (id, back = 0) => {
    const run = Core.runAvailableAt(id, deadline, back);
    const hours = Math.ceil((endOfDay - run) / 3600e3) + 1;
    const q = new URLSearchParams({ latitude: lat, longitude: lon, hourly: Core.HOURLY_VARS.join(','), models: id,
      run: Core.isoRun(run), forecast_hours: hours, timezone: Core.TZ });
    try {
      const json = await getJSON(`${OM_SINGLE}?${q}`, true);
      if (json.error || !json.hourly) throw new Error(json.reason || 'vuota');
      return { id, run, json };
    } catch (e) {
      if (back < 1) return one(id, back + 1);
      return null;
    }
  };
  const res = (await Promise.all(Object.keys(Core.RUN_SCHEDULE).map(id => one(id)))).filter(Boolean);
  if (!res.length) throw new Error('nessuna corsa disponibile');
  return { at: deadline.toISOString(), runs: res.map(r => ({ id: r.id, run: r.run.toISOString() })), json: Core.mergeRuns(res) };
}

// Ensemble with every variable the drying physics needs (only for the evening check: ~300 kB).
function fetchEnsembleFull({ lat, lon }) {
  const q = new URLSearchParams({ latitude: lat, longitude: lon, hourly: Core.ENS_FULL_VARS.join(','),
    models: Core.ENS_MODELS.join(','), forecast_days: 2, timezone: Core.TZ });
  return getJSON(`${OM_ENS}?${q}`);
}

// ---------------- ARPAV station data and archive (branch `dati`, written by tools/archivia.py) ----------------
// Same origin first (local test server, or a future Pages deployment that includes it), then GitHub raw.
const DATI_BASES = ['dati/', 'https://raw.githubusercontent.com/JFadanni/meteo/dati/'];
let datiBase = null;
// After an update requested from the comparison page (aggiorna.js), the `dati` branch is read through the GitHub API
// with the phone's token: raw.githubusercontent.com may serve a copy up to 5 minutes old.
let datiApiToken = null;
function parseDati(text, kind) {
  if (kind === 'json') return JSON.parse(text);
  if (kind === 'text') return text;
  const doc = new DOMParser().parseFromString(text, 'text/xml');
  if (doc.querySelector('parsererror')) throw new Error('XML non valido');
  return doc;
}
async function getDati(path, kind = 'json') {
  if (datiApiToken && typeof Aggiorna !== 'undefined') {
    try { return parseDati(await Aggiorna.getDatiFile(path, { token: datiApiToken }), kind); } catch { /* the usual way below */ }
  }
  const bases = datiBase ? [datiBase] : DATI_BASES;
  let err;
  for (const b of bases) {
    try {
      const r = await fetch(b + path, { cache: 'no-store' });
      if (!r.ok) throw new Error(`${r.status} ${b + path}`);
      datiBase = b;
      return parseDati(await r.text(), kind);
    } catch (e) { err = e; }
  }
  throw err;
}
// Station data exist only for the localities archived by tools/archivia.py (at most 5, with their stations chosen
// there). A location within 10 km of one of them uses its stations.
const ARCHIVE_RADIUS_KM = 10;
function nearestArchived(locs, lat, lon) {
  return (locs || []).map(l => ({ l, d: Core.stationDistance(l, lat, lon, null).dKm }))
    .sort((a, b) => a.d - b.d).find(x => x.d <= ARCHIVE_RADIUS_KM)?.l || null;
}
async function fetchObs({ lat, lon }) {
  const list = await getDati('obs/stazioni.json');
  const locs = list.localita || [];
  const near = nearestArchived(locs, lat, lon);
  if (!near?.stazioni?.main) return { updated: list.aggiornato, localita: locs, archived: null, pick: null, map: null };
  const byId = Object.fromEntries(list.stazioni.map(s => [s.id, s]));
  const ids = [...new Set(Object.values(near.stazioni))].filter(id => byId[id]);
  // one file missing (e.g. a sun station not yet copied) must not throw away the others: only the main one is needed
  const got = await Promise.allSettled(ids.map(id => getDati(`obs/${id}.json`)));
  const files = Object.fromEntries(ids.map((id, i) => [id, got[i].status === 'fulfilled' ? got[i].value : null]));
  const full = id => (id != null && files[id] ? { ...byId[id], ...files[id] } : null);
  const st = { main: full(near.stazioni.main), sun: full(near.stazioni.sun), wind: full(near.stazioni.wind) };
  if (!st.main) return { updated: list.aggiornato, localita: locs, archived: near, pick: null, map: null };
  return { updated: list.aggiornato, localita: locs, archived: near, pick: st, map: Core.obsByHour(st) };
}

// Localities of interest chosen on this phone (max 5). The archive job reads them from tools/localita.json or
// the repository variable BUCATO_LOCALITA, which the comparison page helps to fill in.
const LS_PLACES = 'bucato.localita';
const MAX_PLACES = 5;
const places = {
  get() { const v = store.get(LS_PLACES); return Array.isArray(v) ? v.filter(p => p && Number.isFinite(p.lat) && Number.isFinite(p.lon)).slice(0, MAX_PLACES) : null; },
  set(list) { store.set(LS_PLACES, list.slice(0, MAX_PLACES)); },
  config(list) {
    return JSON.stringify({ localita: list.map(p => ({ nome: p.nome, lat: Math.round(p.lat * 100) / 100, lon: Math.round(p.lon * 100) / 100,
      carico: p.carico || loadType, setup: p.setup || setup })) }, null, 2);
  },
};
const CONFIG_EDIT_URL = 'https://github.com/JFadanni/meteo/edit/main/tools/localita.json';
const VARS_URL = 'https://github.com/JFadanni/meteo/settings/variables/actions';

const evenArchivePath = date => `archivio/${date.slice(0, 4)}/${date}/sera/`;

// ---------------- local history (this phone only; exportable for the calibration) ----------------
// One history per place, so forecasts, checks and outcomes of different places never mix:
// bucato.storico = { v: 2, luoghi: { '<lat,lon>': { nome, lat, lon, usato, giorni: { 'YYYY-MM-DD': {
//   snaps: [{at, d, score, P, dryFrac, dryAt, conf, load, start}], serali: [...], serale, auto20, esito } } } } }
// A place within PLACE_RADIUS_KM of one already kept is the same place (a GPS position moves a little every time).
// Kept: HIST_DAYS days per place, the HIST_PLACES places used most recently (always including the app's place).
// Up to v16 the history was { 'YYYY-MM-DD': {...} } with no place: at the first use it goes to the app's place.
const LS_HIST = 'bucato.storico';
const HIST_DAYS = 60, HIST_PLACES = 10, PLACE_RADIUS_KM = 2;
const isYMD = k => /^\d{4}-\d{2}-\d{2}$/.test(k);
const hist = {
  load() {
    let h = store.get(LS_HIST);
    if (h && h.v === 2 && h.luoghi && typeof h.luoghi === 'object') return h;
    const old = h && typeof h === 'object' ? Object.fromEntries(Object.entries(h).filter(([k]) => isYMD(k))) : {};
    h = { v: 2, luoghi: {} };
    if (Object.keys(old).length) this.placeOf(h, loc, true).giorni = old;
    this.save(h);
    return h;
  },
  save(h) {
    for (const e of Object.values(h.luoghi)) {
      const days = Object.keys(e.giorni).sort();
      for (const k of days.slice(0, Math.max(0, days.length - HIST_DAYS))) delete e.giorni[k];
    }
    const app = this.placeId(h, loc);                    // the app's own place is never dropped
    const ids = Object.keys(h.luoghi).filter(id => id !== app)
      .sort((x, y) => String(h.luoghi[y].usato).localeCompare(String(h.luoghi[x].usato)));
    for (const id of ids.slice(HIST_PLACES - (app ? 1 : 0))) delete h.luoghi[id];
    store.set(LS_HIST, h);
  },
  // Id of the place kept for p ({ lat, lon }): the nearest within PLACE_RADIUS_KM, or null.
  placeId(h, p) {
    let best = null, bd = Infinity;
    for (const [id, e] of Object.entries(h.luoghi)) {
      const d = Core.stationDistance(e, p.lat, p.lon, null).dKm;
      if (d <= PLACE_RADIUS_KM && d < bd) { best = id; bd = d; }
    }
    return best;
  },
  // The entry of place p ({ name, lat, lon }); with create, a new one if none is kept.
  placeOf(h, p, create = false) {
    let best = this.placeId(h, p);
    if (!best && !create) return null;
    if (!best) { best = `${p.lat.toFixed(3)},${p.lon.toFixed(3)}`; h.luoghi[best] = { lat: round3(p.lat), lon: round3(p.lon), giorni: {} }; }
    const e = h.luoghi[best];
    if (create) { e.nome = p.name ?? p.nome ?? e.nome; e.usato = new Date().toISOString(); }
    return e;
  },
  edit(p, f) { const h = this.load(); const r = f(this.placeOf(h, p, true).giorni); this.save(h); return r; },
  all(p = loc) { return this.placeOf(this.load(), p)?.giorni || {}; },
  places() { return Object.values(this.load().luoghi); },
  day(date, p = loc) { return this.all(p)[date] || null; },
  // one snapshot per day shown, at most one every 30 min (the last one wins)
  snapshot(res, at = new Date(), p = loc) {
    this.edit(p, g => {
      for (const day of res.days.slice(0, 2)) {
        if (day.score == null) continue;
        const e = (g[day.date] ||= { snaps: [] });
        // start: ora di stesa del calcolo (da v14 anche oggi l'inizio della finestra; prima, per oggi, l'ora di apertura)
        const snap = { at: at.toISOString(), d: day.d, score: day.score, P: round2(day.P), dryFrac: round2(day.dryFrac),
          dryAt: day.dryAt != null ? round2(day.dryAt) : null, conf: day.conf, load: day.load, start: day.start };
        e.snaps ||= [];
        const last = e.snaps[e.snaps.length - 1];
        if (last && at - Date.parse(last.at) < 30 * 60e3) e.snaps[e.snaps.length - 1] = snap; else e.snaps.push(snap);
        e.snaps = e.snaps.slice(-24);
      }
    });
  },
  set(date, key, value, p = loc) { this.edit(p, g => { (g[date] ||= { snaps: [] })[key] = value; }); },
  // Evening checks made by the app for `date`: all kept in `serali` (one per 30 min); `serale` is the reference one,
  // i.e. the latest made from 20:00 on (after the 12 UTC runs), or else simply the latest.
  addCheck(date, check, p = loc) {
    return this.edit(p, g => {
      const e = (g[date] ||= { snaps: [] });
      const list = e.serali || (e.serale ? [e.serale] : []);
      const last = list[list.length - 1];
      if (last && Date.parse(check.at) - Date.parse(last.at) < 30 * 60e3 && isAfter20(last.at) === isAfter20(check.at)) list[list.length - 1] = check;
      else list.push(check);
      e.serali = list.slice(-8);
      e.serale = [...e.serali].reverse().find(c => isAfter20(c.at)) || e.serali[e.serali.length - 1];
      return e;
    });
  },
};
const round3 = x => Math.round(x * 1000) / 1000;
const round2 = x => (x == null ? null : Math.round(x * 100) / 100);
const isAfter20 = iso => Core.nowHourFloat(new Date(iso)) >= Core.EVENING_HOUR;

// Evening check computed on the server at 20:00 (tools/verifica_serale.js), for the archived locality near here.
async function fetchVerifica20(date, { lat, lon }) {
  const v = await getDati(`verifica/${date}.json`);
  const e = nearestArchived(v.localita, lat, lon);
  return e && e.score != null ? { ...e, emessa: v.emessa, giorno: v.giorno } : null;
}
// What the local history keeps of a server check (hist 'auto20'), for the main page and the comparison page.
const auto20Record = v => ({ at: v.emessa, score: v.score, rel: v.rel, R: v.R, pSame: v.ens?.pSame ?? null, q10: v.ens?.q10, q90: v.ens?.q90,
  verdetto: v.verdetto, carico: v.carico, cat: Core.category(v.score) });

// ---------------- version and service worker (both pages) ----------------
document.querySelector('footer.foot')?.append(el('div', { class: 'versione' }, `Bucato ${VERSIONE}`));
// updateViaCache 'none': the browser checks sw.js on the server at every page load, never in its HTTP cache
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).catch(() => {});
}
