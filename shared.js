// shared.js — state, fetching (ARPAV, Open-Meteo, station data), ARPAV XML parsing, formatting. Used by every page.
'use strict';

const ARPAV_XML = 'https://www.arpa.veneto.it/risorse/data-bollettini/meteo/bollettini/it/xml/';
const OM = 'https://api.open-meteo.com/v1/forecast';
const OM_ENS = 'https://ensemble-api.open-meteo.com/v1/ensemble';
const OM_GEO = 'https://geocoding-api.open-meteo.com/v1/search';
const LS_LOC = 'bucato.location';
const LS_CACHE = 'bucato.cache';

// Version of the app files: the same as CACHE in sw.js ('bucato-' + VERSIONE), checked by test/versione.test.js.
// Shown at the bottom of every page, so it is easy to see which version the phone is running.
const VERSIONE = 'v15';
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

// ---------------- fetching ----------------
async function getJSON(url, cached = false) {
  const r = await fetch(url, { cache: cached ? 'default' : 'no-store' });
  if (!r.ok) throw new Error(`${r.status} ${url}`);
  return r.json();
}
async function getXML(url, cached = false) {
  const r = await fetch(url, { cache: cached ? 'default' : 'no-store' });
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

const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
function italianDateToYMD(s) {
  const m = /(\d{1,2})\s+([a-zà]+)/i.exec(s || ''); if (!m) return null;
  const mon = MESI.indexOf(m[2].toLowerCase()); if (mon < 0) return null;
  const today = Core.todayYMD(); let y = Number(today.slice(0, 4));
  if (mon === 0 && today.slice(5, 7) === '12') y++;            // bulletin crossing new year
  return `${y}-${String(mon + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
}

// base: the live ARPAV folder, or an archived copy in the `dati` branch (the evening bulletin: issued at 13:00, updated at 16:00).
async function fetchArpav(zoneId, base = ARPAV_XML) {
  const xml = base === ARPAV_XML ? getXML : f => getDati(f, 'xml');
  const [widget, utenti, bot] = await Promise.allSettled([xml(base + 'bollettino_widget.xml'),
    base === ARPAV_XML ? getXML(base + 'bollettino_utenti.xml') : Promise.reject(new Error('non archiviato')), xml(base + 'bollettino_bot.xml')]);
  if (widget.status !== 'fulfilled') throw widget.reason;
  const w = widget.value;
  const bul = w.querySelector('bulletin');
  const mg = w.querySelector(`meteogram[zoneid="${zoneId}"]`);
  const days = mg ? [...mg.querySelectorAll('day')].map(d => {
    const t = [...d.querySelectorAll('temp')].find(x => !x.getAttribute('meters')) || d.querySelector('temp');
    const sky = d.querySelector('sky'), rain = d.querySelector('rain');
    return {
      date: d.getAttribute('date'), time: d.getAttribute('time'),
      tmin: t?.getAttribute('min') || '', tmax: t?.getAttribute('max') || '',
      tLabel: t?.getAttribute('meters') ? `${t.getAttribute('meters')} m` : '',
      img: sky?.getAttribute('img') || '', sky: sky?.textContent.trim() || '',
      rainPerc: parseInt(rain?.getAttribute('perc') || '0', 10) || 0, rain: rain?.textContent.trim() || '',
    };
  }) : [];

  // forecaster's reliability ("attendibilità") for each slot of this zone
  if (bot.status === 'fulfilled') {
    const mz = bot.value.querySelector(`meteogramma[zoneid="${zoneId}"]`);
    for (const sc of mz ? mz.querySelectorAll('scadenza') : []) {
      const lab = sc.getAttribute('data') || '';
      const date = italianDateToYMD(lab);
      const time = /notte|mattin/i.test(lab) ? 'am' : /pomerig|sera/i.test(lab) ? 'pm' : 'all';
      const att = sc.querySelector('ATTENDIBILITA')?.textContent.trim();
      const e = days.find(x => x.date === date && x.time === time);
      if (e && att) e.att = att;
    }
  }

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
          date: italianDateToYMD(g.getAttribute('data')),
          maps: [...g.querySelectorAll('img')].map(i => ({ src: i.getAttribute('src'), caption: i.getAttribute('caption') || '' }))
            .filter(m => /^https:\/\//.test(m.src)),
          ...splitSections(g.querySelector('text')?.textContent),
        })),
      };
    }
  }
  return {
    issued: bul ? `${bul.getAttribute('date')} ${bul.getAttribute('time')}` : '',
    updated: w.querySelector('data_aggiornamento')?.getAttribute('date') || '',
    zoneName: mg?.getAttribute('name') || '', days, text,
  };
}


// ---------------- formatting ----------------
const fmtH = h => { if (h == null) return '–'; const H = Math.floor(h), M = Math.round((h - H) * 60 / 15) * 15; return `${String(H + (M === 60 ? 1 : 0)).padStart(2, '0')}:${String(M % 60).padStart(2, '0')}`; };
const pct = p => (p == null ? '–' : `${Math.round(p * 100)}%`);
const dayName = (ymd, d) => {
  if (d === 0) return 'Oggi';
  if (d === 1) return 'Domani';
  const [y, m, dd] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, dd, 12)).toLocaleDateString('it-IT', { weekday: 'long', timeZone: 'UTC' }).replace(/^./, c => c.toUpperCase());
};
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
const datiUrl = path => (datiBase || DATI_BASES[0]) + path;
// Station data exist only for the localities archived by tools/archivia.py (at most 5, with their stations chosen by
// the same rule as Core.pickStations). A location within 10 km of one of them uses its stations.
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
  const files = Object.fromEntries(await Promise.all(ids.map(async id => [id, await getDati(`obs/${id}.json`)])));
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
// bucato.storico = { 'YYYY-MM-DD': { snaps: [{at, d, score, P, dryFrac, dryAt, conf, load}], serale: {...}, esito: {...} } }
const LS_HIST = 'bucato.storico';
const hist = {
  all() { return store.get(LS_HIST) || {}; },
  save(h) {
    const keys = Object.keys(h).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - 60))) delete h[k];   // keep ~2 months
    store.set(LS_HIST, h);
  },
  day(date) { return this.all()[date] || null; },
  // one snapshot per day shown, at most one every 30 min (the last one wins)
  snapshot(res, at = new Date()) {
    const h = this.all();
    for (const day of res.days.slice(0, 2)) {
      if (day.score == null) continue;
      const e = (h[day.date] ||= { snaps: [] });
      // start: ora di stesa del calcolo (da v14 anche oggi l'inizio della finestra; prima, per oggi, l'ora di apertura)
      const snap = { at: at.toISOString(), d: day.d, score: day.score, P: round2(day.P), dryFrac: round2(day.dryFrac),
        dryAt: day.dryAt != null ? round2(day.dryAt) : null, conf: day.conf, load: day.load, start: day.start };
      const last = e.snaps[e.snaps.length - 1];
      if (last && at - Date.parse(last.at) < 30 * 60e3) e.snaps[e.snaps.length - 1] = snap; else e.snaps.push(snap);
      e.snaps = e.snaps.slice(-24);
    }
    this.save(h);
  },
  set(date, key, value) { const h = this.all(); (h[date] ||= { snaps: [] })[key] = value; this.save(h); },
  // Evening checks made by the app for `date`: all kept in `serali` (one per 30 min); `serale` is the reference one,
  // i.e. the latest made from 20:00 on (after the 12 UTC runs), or else simply the latest.
  addCheck(date, check) {
    const h = this.all(), e = (h[date] ||= { snaps: [] });
    const list = e.serali || (e.serale ? [e.serale] : []);
    const last = list[list.length - 1];
    if (last && Date.parse(check.at) - Date.parse(last.at) < 30 * 60e3 && isAfter20(last.at) === isAfter20(check.at)) list[list.length - 1] = check;
    else list.push(check);
    e.serali = list.slice(-8);
    e.serale = [...e.serali].reverse().find(c => isAfter20(c.at)) || e.serali[e.serali.length - 1];
    this.save(h);
    return e;
  },
};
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
