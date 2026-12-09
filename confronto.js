// confronto.js — "Previsto e osservato": today (and, in the morning until Core.YESTERDAY_UNTIL, yesterday) at the
// nearest ARPAV station vs the current forecast and the one issued at 20:00 the evening before; how the forecast for
// today evolved; history of the evening checks.
'use strict';

const SERIES = { obs: { cls: 's-obs' }, now: { cls: 's-now' }, eve: { cls: 's-eve' } };
// The two days the page can compare. Same sections and charts, different labels and containers.
const DAY_CTX = {
  oggi: {
    title: 'Oggi', isToday: true, ids: { summary: 'summary', drying: 'drying', charts: 'charts' },
    label: { obs: 'Osservato', now: 'Previsione attuale', eve: 'Previsione delle 20 di ieri' },
    short: { now: 'attuale', eve: 'ieri sera' }, col: { now: 'att.', eve: 'ieri' },
    eveLong: 'previsione delle 20 di ieri', arpWhen: 'delle 16 di ieri', laundry: 'Il bucato oggi', noObs: 'Ancora nessuna osservazione per oggi',
  },
  ieri: {
    title: 'Ieri', isToday: false, ids: { summary: 'summary-ieri', drying: 'drying-ieri', charts: 'charts-ieri' },
    label: { obs: 'Osservato', now: 'Previsione più recente', eve: 'Previsione delle 20 dell’altro ieri' },
    short: { now: 'più recente', eve: 'altro ieri sera' }, col: { now: 'rec.', eve: 'a.ieri' },
    eveLong: 'previsione delle 20 dell’altro ieri', arpWhen: 'delle 16 dell’altro ieri', laundry: 'Il bucato ieri', noObs: 'Nessuna osservazione di ieri',
  },
};
const signed = (x, nd = 0, u = '') => {
  if (x == null) return '–';
  const r = Math.abs(x).toFixed(nd);                  // sign of the rounded value: no "−0"
  return `${Number(r) === 0 ? '±' : x > 0 ? '+' : '−'}${r.replace('.', ',')}${u}`;
};
// last observed hour of a comparison: the key of the hour ending at midnight belongs to the next day → "24:00"
const obsUntil = c => (c.lastObs ? (c.lastObs.startsWith(c.date) ? c.lastObs.slice(11, 16) : '24:00') : null);

// The page shows either the app's location or one of the localities of interest.
let view = { ...loc };
const isAppLocation = () => Math.abs(view.lat - loc.lat) < 1e-4 && Math.abs(view.lon - loc.lon) < 1e-4;


// force: tasto ⟳ (chiede l'aggiornamento dei dati osservati anche se hanno meno di 2 ore)
// Ogni caricamento ha un numero: le risposte che arrivano dopo l'inizio di uno più nuovo (es. hai cambiato località)
// si scartano, e la località si fissa all'inizio.
let loadSeq = 0;
async function load({ force = false } = {}) {
  const seq = ++loadSeq, place = view;
  const stale = () => seq !== loadSeq;
  $('#place').textContent = place.name;
  setStatus('Caricamento…');
  const now = new Date();
  const today = Core.todayYMD(now), ieri = Core.addDays(today, -1);
  const withIeri = Core.showYesterday(now);             // fino alle 12 anche il confronto di ieri
  const { zone, inVeneto } = Core.arpavZone(place);
  const arpavOf = d => (inVeneto ? fetchArpav(zone.id, evenArchivePath(d)) : Promise.reject(new Error('fuori dal Veneto')));
  const past = { pastDays: withIeri ? 1 : 0 };          // la previsione e il sole di ieri

  const [det, sun, eve, arpEve, ver20, eveY, arpEveY] = await Promise.allSettled([
    fetchDeterministic(place, past), fetchSun(place, past), fetchEveningRuns(place, today), arpavOf(today), fetchVerifica20(today, place),
    withIeri ? fetchEveningRuns(place, ieri) : null, withIeri ? arpavOf(ieri) : null,
  ]);
  if (stale()) return;
  const ok = r => (r.status === 'fulfilled' ? r.value : null);
  if (!ok(det)) return setStatus('Impossibile caricare le previsioni. Controlla la connessione e riprova.', true);
  let obs = null;
  try { obs = await fetchObs(place); } catch { /* shown below */ }
  if (stale()) return;
  renderPlaces(obs);
  lastObs = obs;
  maybeUpdate(obs, force);                              // in background: la pagina si ricarica quando ha finito

  const warn = [];
  if (!ok(eve)) warn.push('previsione delle 20 di ieri non disponibile');
  if (inVeneto && !ok(arpEve)) warn.push('bollettino ARPAV delle 16 di ieri non archiviato');
  if (!obs) warn.push('dati delle stazioni ARPAV non raggiungibili');
  else if (!obs.pick) warn.push(inVeneto ? 'questa località non è tra quelle archiviate: aggiungila qui sotto per avere i dati osservati' : 'fuori dal Veneto: nessuna stazione ARPAV');
  setStatus(warn.length ? `Dati parziali: ${warn.join(', ')}` : '', !!warn.length);

  const detP = Core.parseDeterministic(ok(det));
  const cs = calcSetup(place);                          // with the obstacles measured around the rack, if they apply here
  const common = { obs: obs?.map || new Map(), det: detP, sun: ok(sun), lat: place.lat, load: loadType, setup: cs, now };
  const eveP = ok(eve) ? Core.parseDeterministic(ok(eve).json) : null;
  // oggi con l'ora di stesa scelta nella pagina principale (o l'inizio della finestra); lo storico sempre con l'inizio
  const stesa = stesaOggi();
  const cmp = Core.compareToday({ ...common, evening: eveP, stesa });
  const cmpBase = stesa != null ? Core.compareToday({ ...common, evening: eveP }) : cmp;

  // the forecast for today as it stood at 20:00 yesterday, through the same scoring as the main page
  const scoreArgs = { sun: ok(sun), arpav: ok(arpEve), load: loadType, setup: cs, lat: place.lat, stesa, stesaDate: today };
  const eveDay = eveP ? Core.analyse({ ...scoreArgs, det: eveP, now: Core.localToUTC(ieri, Core.EVENING_HOUR) }).days[1] : null;

  // the server's evening check for today (issued yesterday at 20:00), in this place's history
  if (ok(ver20)) hist.set(today, 'auto20', auto20Record(ok(ver20)), place);

  saveEsito(today, cmpBase, obs, place);
  renderDay(DAY_CTX.oggi, cmp, { obs, eve: ok(eve), arpav: ok(arpEve) });

  $('#ieri').hidden = !withIeri;
  if (withIeri) {
    const eveYP = ok(eveY) ? Core.parseDeterministic(ok(eveY).json) : null;
    const cmpY = Core.compareToday({ ...common, evening: eveYP, date: ieri });
    const missing = [];
    if (obs?.pick && !cmpY.lastObs) missing.push('le osservazioni delle stazioni');
    if (!eveYP) missing.push('la previsione delle 20 dell’altro ieri');
    if (inVeneto && !ok(arpEveY)) missing.push('il bollettino ARPAV delle 16 dell’altro ieri');
    saveEsito(ieri, cmpY, obs, place);
    renderDay(DAY_CTX.ieri, cmpY, { obs, eve: ok(eveY), arpav: ok(arpEveY), missing });
  }
  const evo = { eveDay, arpEve: ok(arpEve), cmp, observed: Core.observedDay(cmp), station: obs?.pick?.main?.nome, stesa };
  renderEvolution(evo);
  renderHistory(place);
  // la sera (osservazioni su tutta la finestra): anche la previsione delle 9 di stamattina, con le corse di quell'ora
  if (evo.observed) {
    try {
      const m = await fetchRunsAt(place, Core.localToUTC(today, MORNING_HOUR), today);
      evo.morning = Core.analyse({ ...scoreArgs, det: Core.parseDeterministic(m.json), now: Core.localToUTC(today, MORNING_HOUR) }).days[0];
    } catch { evo.morning = null; evo.morningError = true; }
    if (!stale()) renderEvolution(evo);
  }
}
const MORNING_HOUR = 9;   // la previsione "del mattino": le corse disponibili alle 9, come la fascia 9 dell'archivio

// Outcome of a day, for the local history of the place (and the calibration): observed drying and model errors. A
// longer observation of the day replaces a shorter one, never the opposite: in the morning yesterday's full day
// replaces what was saved while it was still going on.
function saveEsito(date, c, obs, place) {
  if (!c.drying.obs) return;
  const old = hist.day(date, place)?.esito;
  if (old && old.until > c.drying.obs.until) return;
  hist.set(date, 'esito', { at: new Date().toISOString(), station: obs.pick.main.id, until: c.drying.obs.until,
    dryFrac: round2(c.drying.obs.dryFrac), dryAt: round2(c.drying.obs.dryAt), rain: round2(c.rain?.obs),
    biasT: round2(c.stats.T?.eve?.bias), biasRH: round2(c.stats.RH?.eve?.bias), load: loadType, ...(orizzonte.at(place) ? { oriz: true } : {}) }, place);
}

function renderDay(ctx, c, info) {
  renderSummary(c, info, ctx);
  renderDrying(c, ctx);
  renderCharts(c, ctx);
}

// ---------------- summary ----------------
function stationLine(label, s) {
  if (!s) return null;
  const d = Core.stationDistance(s, view.lat, view.lon, null).dKm;
  return el('li', {}, `${label}: `, el('b', {}, s.nome), ` (ARPAV, ${fmt(d, 1)} km, ${fmt(s.z, 0)} m)`);
}
// ARPAV bulletin archived the evening before, for that day: sky and chance of rain per slot.
function arpavLine(arpav, date, ctx) {
  const days = (arpav?.days || []).filter(d => d.date === date);
  if (!days.length) return null;
  const slot = t => (t === 'am' ? 'mattina' : t === 'pm' ? 'pomeriggio' : 'giornata');
  return el('p', { class: 'small' }, el('b', {}, 'Bollettino ARPAV'), ` ${ctx.arpWhen}: `,
    days.map(d => `${slot(d.time)} ${d.sky.toLowerCase()}, pioggia ${d.rainPerc}%`).join(' · '));
}
function renderSummary(c, { obs, eve, arpav, missing = [] }, ctx) {
  const box = $(`#${ctx.ids.summary}`); box.replaceChildren();
  box.append(el('h2', {}, `${ctx.title}, ${dateShort(c.date)}`));
  if (obs?.pick) {
    const p = obs.pick, same = (a, b) => a && b && a.id === b.id;
    if (ctx.isToday) {
      box.append(el('ul', { class: 'cmp-stations' },
        stationLine(same(p.sun, p.main) && same(p.wind, p.main) ? 'Stazione' : 'Temperatura, umidità, pioggia', p.main),
        same(p.sun, p.main) ? null : stationLine('Sole', p.sun),
        same(p.wind, p.main) ? null : stationLine('Vento', p.wind)));
    }
    box.append(el('p', { class: 'muted small' }, c.lastObs ? `Osservazioni fino alle ${obsUntil(c)}` : ctx.noObs,
      ctx.isToday ? ` · scaricate da ARPAV alle ${hhmm(obs.updated)}${dayOf(obs.updated) !== c.date ? ` del ${dateShort(dayOf(obs.updated))}` : ''}` +
        ` (alle 9, 13, 16, 20 e 22${ghConf.get().token ? ', o da qui se hanno più di 2 ore' : ''})` : ', stesse stazioni di oggi'));
    const age = Aggiorna.ageHours(p.main.ultimo);
    if (ctx.isToday && age > 3) {
      box.append(el('p', { class: 'small warn-text' }, `⚠ L’ultima osservazione della stazione ha ${fmtAge(age)}.`));
    }
  }
  if (missing.length) box.append(el('p', { class: 'small warn-text' }, `Non disponibili: ${missing.join(', ')}. Le sezioni qui sotto mostrano il resto.`));
  box.append(arpavLine(arpav, c.date, ctx) || '');
  if (eve) {
    const runs = eve.runs.map(r => `${(Core.MODELS.find(m => m.id === r.id)?.name || r.id).replace(/^(MeteoSwiss|ItaliaMeteo|DWD|Météo-France|ECMWF|UK) /, '')} ${r.run.slice(11, 13)} UTC`);
    box.append(el('details', { class: 'small' }, el('summary', {}, `Corse usate per la ${ctx.eveLong}`), el('p', { class: 'muted' }, runs.join(' · '))));
  }
  // error chips: bias of each forecast over the hours observed so far
  const chips = el('div', { class: 'chips' });
  const chip = (label, v, nd, u, good) => {
    const st = c.stats[v]; if (!st) return;
    const parts = ['eve', 'now'].filter(k => st[k]).map(k => el('span', { class: `chip-v ${SERIES[k].cls}` },
      el('i', { 'aria-hidden': 'true' }), `${ctx.short[k]} ${signed(st[k].bias, nd, u)}`));
    const worst = Math.max(...['eve', 'now'].filter(k => st[k]).map(k => Math.abs(st[k].bias)));
    chips.append(el('div', { class: `chip ${worst <= good ? 'ok' : worst <= 2 * good ? 'mid' : 'bad'}` },
      el('div', { class: 'chip-l' }, label), ...parts));
  };
  chip('Temperatura', 'T', 1, '°', 1);
  chip('Umidità', 'RH', 0, '%', 5);
  if (c.sunObs) chip('Sole (W/m²)', 'SW', 0, '', 40);
  if (c.windObs) chip('Vento (km/h)', 'W', 0, '', 4);
  if (c.rain) {
    chips.append(el('div', { class: `chip ${Math.abs(c.rain.eve - c.rain.obs) < 0.5 ? 'ok' : Math.abs(c.rain.eve - c.rain.obs) < 2 ? 'mid' : 'bad'}` },
      el('div', { class: 'chip-l' }, `Pioggia fino alle ${obsUntil(c) ?? '–'}`),
      el('span', { class: 'chip-v s-obs' }, el('i', { 'aria-hidden': 'true' }), `osservata ${fmt(c.rain.obs, 1, ' mm')}`),
      el('span', { class: 'chip-v s-eve' }, el('i', { 'aria-hidden': 'true' }), `${ctx.short.eve} ${fmt(c.rain.eve, 1, ' mm')}`),
      el('span', { class: 'chip-v s-now' }, el('i', { 'aria-hidden': 'true' }), `${ctx.short.now} ${fmt(c.rain.now, 1, ' mm')}`)));
  }
  if (chips.childElementCount) {
    box.append(el('p', { class: 'small muted' }, `Errore medio delle previsioni nelle ore ${ctx.isToday ? 'già ' : ''}osservate (previsto − osservato):`), chips);
  }
}

// ---------------- drying with the observed weather ----------------
// Only whether obstacles were measured and used (records computed with them carry oriz: true), never the sky mask:
// the file may end up in a public repository for the calibration, and a skyline is enough to recognise a place.
function hzExport() { const o = orizzonte.get(); return o ? { data: o.data, attivo: o.attivo !== false } : null; }

function renderDrying(c, ctx) {
  const box = $(`#${ctx.ids.drying}`);
  const d = c.drying;
  if (!d.obs) { box.hidden = true; return; }
  box.hidden = false;
  const L = Core.LOADS[loadType], S = Core.SITES[setup.site];
  const line = (k, label) => {
    const x = d[k]; if (!x) return null;
    const val = x.dryAt != null ? `asciutto alle ${fmtH(x.dryAt)}` : `asciutto al ${Math.round(x.dryFrac * 100)}% alle ${fmtH(x.until)}`;
    return el('div', { class: `dry-row ${SERIES[k].cls}` }, el('i', { 'aria-hidden': 'true' }), el('span', {}, label), el('b', {}, val));
  };
  // compare at the same hour: forecasts cut at the last observed hour
  const until = d.obs.until;
  box.replaceChildren(...kids(
    el('h2', {}, ctx.laundry),
    el('p', { class: 'muted small' }, `${L.label} (${L.desc}), ${S.label.toLowerCase()}${c.oriz ? ' con gli ostacoli misurati' : ''}, steso alle ${fmtH(c.window.start)}.`,
      !c.sunObs ? ' La stazione non misura il sole: per quello si usa la previsione più recente.' : ''),
    line('obs', 'Con il meteo osservato'),
    line('eve', `Secondo la ${ctx.eveLong}`),
    line('now', `Secondo la ${ctx.label.now.toLowerCase()}`),
    until < c.window.end ? el('p', { class: 'muted small' }, `I dati osservati arrivano alle ${fmtH(until)}: anche le previsioni sono calcolate fino a quell’ora, per confrontarle alla pari. La finestra di stesa finisce alle ${fmtH(c.window.end)}.`) : null,
    d.obs.rainHours ? el('p', { class: 'warn-text' }, `🌧 Pioggia osservata in ${d.obs.rainHours} ${d.obs.rainHours === 1 ? 'ora' : 'ore'} della finestra di stesa.`) : null));
}

// ---------------- charts (one per variable, never two y-axes) ----------------
function renderCharts(c, ctx) {
  const box = $(`#${ctx.ids.charts}`);
  const anyObs = c.rows.some(r => r.obs.T != null);
  box.hidden = false;
  const legend = el('div', { class: 'cmp-legend' }, Object.entries(SERIES).map(([k, s]) => el('span', { class: s.cls }, el('i', { 'aria-hidden': 'true' }), ctx.label[k])));
  box.replaceChildren(el('h2', {}, ctx.isToday ? 'Ora per ora' : 'Ieri, ora per ora'), legend);
  if (!anyObs) box.append(el('p', { class: 'muted small' }, `${ctx.noObs}: le linee mostrano solo le previsioni.`));
  box.append(lineChart(c, ctx, 'T', 'Temperatura', '°C', 1));
  box.append(lineChart(c, ctx, 'RH', 'Umidità relativa', '%', 0, [0, 100]));
  box.append(barChart(c, ctx, 'P', 'Pioggia', 'mm', 1));
  if (c.sunObs) box.append(lineChart(c, ctx, 'SW', 'Radiazione solare globale', 'W/m²', 0, [0, null]));
  if (c.windObs) box.append(lineChart(c, ctx, 'W', 'Vento a 10 m', 'km/h', 0, [0, null]));
  box.append(dataTable(c, ctx));
}

const NS = 'http://www.w3.org/2000/svg';
const svgEl = (tag, attrs = {}) => { const e = document.createElementNS(NS, tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); return e; };
const CW = 640, CH = 180, PAD = { l: 40, r: 10, t: 10, b: 24 };
const xOf = H => PAD.l + (H / 24) * (CW - PAD.l - PAD.r);
function niceRange(vals, fixed) {
  let lo = fixed?.[0] ?? Math.min(...vals), hi = fixed?.[1] ?? Math.max(...vals);
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) { lo = 0; hi = 1; }
  if (hi - lo < 1e-6) { hi = lo + 1; }
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500].find(s => (hi - lo) / s <= 5) || 1000;
  return { lo: Math.floor(lo / step) * step, hi: Math.ceil(hi / step) * step, step };
}
function chartFrame(title, unit, range, ctx) {
  const wrap = el('figure', { class: 'cmp-chart' });
  wrap.append(el('figcaption', {}, el('b', {}, title), el('span', { class: 'muted' }, ` · ${unit}`)));
  const svg = svgEl('svg', { viewBox: `0 0 ${CW} ${CH}`, role: 'img', 'aria-label': `${title}, ${unit}: osservato e previsto ora per ora` });
  const yOf = v => PAD.t + (1 - (v - range.lo) / (range.hi - range.lo)) * (CH - PAD.t - PAD.b);
  for (let v = range.lo; v <= range.hi + 1e-9; v += range.step) {
    svg.append(svgEl('line', { x1: PAD.l, x2: CW - PAD.r, y1: yOf(v), y2: yOf(v), class: 'grid' }));
    const t = svgEl('text', { x: PAD.l - 6, y: yOf(v), class: 'tick', 'text-anchor': 'end', 'dominant-baseline': 'central' });
    t.textContent = fmt(v, range.step < 1 ? 1 : 0); svg.append(t);
  }
  for (let H = 0; H <= 24; H += 3) {
    const t = svgEl('text', { x: xOf(H), y: CH - 6, class: 'tick', 'text-anchor': 'middle' });
    t.textContent = String(H); svg.append(t);
  }
  if (ctx.isToday) {                                   // the current hour, only on today's charts
    const nowH = Core.nowHourFloat();
    svg.append(svgEl('line', { x1: xOf(nowH), x2: xOf(nowH), y1: PAD.t, y2: CH - PAD.b, class: 'now-line' }));
  }
  wrap.append(svg);
  return { wrap, svg, yOf };
}
function addHover(wrap, svg, c, ctx, v, nd, unit) {
  const tip = el('div', { class: 'cmp-tip', hidden: '' });
  const cross = svgEl('line', { y1: PAD.t, y2: CH - PAD.b, class: 'cross', visibility: 'hidden' });
  svg.append(cross);
  wrap.append(tip);
  const move = e => {
    const r = svg.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width * CW;
    const H = Math.round(((x - PAD.l) / (CW - PAD.l - PAD.r)) * 24);
    const row = c.rows[H - 1];
    if (!row) { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); return; }
    cross.setAttribute('x1', xOf(H)); cross.setAttribute('x2', xOf(H)); cross.setAttribute('visibility', 'visible');
    tip.replaceChildren(el('div', { class: 'tip-h' }, `ore ${String(H).padStart(2, '0')}:00`),
      ...Object.entries(SERIES).map(([k, s]) => el('div', { class: s.cls }, el('i', { 'aria-hidden': 'true' }), `${ctx.label[k]}: `, el('b', {}, fmt(row[k][v], nd, ` ${unit}`)))));
    tip.hidden = false;
    const left = Math.min(r.width - 190, Math.max(0, (xOf(H) / CW) * r.width + 10));
    tip.style.left = `${left}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', move);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
}
function lineChart(c, ctx, v, title, unit, nd, fixed) {
  const vals = c.rows.flatMap(r => [r.obs[v], r.now[v], r.eve[v]]).filter(x => x != null);
  const range = niceRange(vals.length ? vals : [0, 1], fixed);
  const { wrap, svg, yOf } = chartFrame(title, unit, range, ctx);
  for (const k of ['eve', 'now', 'obs']) {
    const pts = c.rows.map(r => (r[k][v] == null ? null : [xOf(r.H), yOf(r[k][v])]));
    let d = '', pen = false;
    for (const p of pts) { if (!p) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`; pen = true; }
    if (d) svg.append(svgEl('path', { d, class: `ln ${SERIES[k].cls}` }));
    if (k === 'obs') for (const p of pts) if (p) svg.append(svgEl('circle', { cx: p[0], cy: p[1], r: 4, class: `dot ${SERIES[k].cls}` }));
  }
  addHover(wrap, svg, c, ctx, v, nd, unit);
  return wrap;
}
function barChart(c, ctx, v, title, unit, nd) {
  const vals = c.rows.flatMap(r => [r.obs[v], r.now[v], r.eve[v]]).filter(x => x != null);
  const range = niceRange([0, Math.max(1, ...vals)], [0, null]);
  const { wrap, svg, yOf } = chartFrame(title, unit, range, ctx);
  const slot = (CW - PAD.l - PAD.r) / 24, bw = Math.max(2, (slot - 4) / 3);
  c.rows.forEach(r => {
    ['obs', 'eve', 'now'].forEach((k, j) => {
      const x = r[k][v]; if (x == null || x <= 0) return;
      const x0 = xOf(r.H - 1) + 2 + j * bw, y = yOf(x), h = yOf(0) - y;
      svg.append(svgEl('rect', { x: x0, y, width: Math.max(1, bw - 1), height: Math.max(1, h), rx: Math.min(2, bw / 2), class: `bar ${SERIES[k].cls}` }));
    });
  });
  if (!vals.some(x => x > 0)) {
    const t = svgEl('text', { x: CW / 2, y: CH / 2, class: 'tick', 'text-anchor': 'middle' }); t.textContent = 'Nessuna pioggia, né prevista né osservata'; svg.append(t);
  }
  addHover(wrap, svg, c, ctx, v, nd, unit);
  return wrap;
}
function dataTable(c, ctx) {
  const vars = [['T', '°C', 1], ['RH', '%', 0], ['P', 'mm', 1]];
  if (c.sunObs) vars.push(['SW', 'W/m²', 0]);
  if (c.windObs) vars.push(['W', 'km/h', 0]);
  const head = el('tr', {}, el('th', {}, 'Ora'), vars.flatMap(([v, u]) => ['obs', 'eve', 'now'].map(k => el('th', { class: SERIES[k].cls }, `${v} ${k === 'obs' ? 'oss.' : ctx.col[k]}`))));
  const body = c.rows.filter(r => r.H >= 6 && r.H <= 21).map(r => el('tr', {}, el('td', {}, `${String(r.H).padStart(2, '0')}:00`),
    vars.flatMap(([v, , nd]) => ['obs', 'eve', 'now'].map(k => el('td', {}, fmt(r[k][v], nd))))));
  return el('details', {}, el('summary', {}, 'Tabella dei valori (6–21)'),
    el('div', { class: 'tbl-wrap' }, el('table', { class: 'models cmp-table' }, el('thead', {}, head), el('tbody', {}, body))));
}

// ---------------- how the forecast for today evolved ----------------
// Solo: la previsione delle 20 di ieri; la sera anche quella delle 9 di stamattina e com'è andata davvero (dati
// osservati), tutte col bucato steso alla stessa ora (inizio della finestra, o l'ora scelta nella pagina principale).
function renderEvolution({ eveDay, arpEve, cmp, observed, morning, morningError, station, stesa }) {
  const box = $('#evolution'); box.hidden = false;
  const start = cmp.window.start, end = cmp.window.end;
  const rows = [];
  const fc = (when, src, d) => d?.score != null && rows.push({ when, src, score: d.score, P: d.P, dryAt: d.dryAt, dryFrac: d.dryFrac,
    detail: `pioggia ${pct(d.P)} · ${d.dryAt != null ? `asciutto alle ${fmtH(d.dryAt)}` : `asciutto al ${Math.round(d.dryFrac * 100)}% alle ${fmtH(end)}`}` });
  const arpTxt = arpEve ? ' + bollettino ARPAV delle 16 di ieri' : '';
  fc('Ieri alle 20', `previsione: modelli di quell’ora${arpTxt}`, eveDay);
  if (observed) {
    fc('Stamattina alle 9', `previsione: modelli di quell’ora${arpTxt}`, morning);
    rows.push({ when: 'Com’è andata', src: `calcolato coi dati osservati${station ? ` a ${station}` : ''}`, score: observed.score, P: observed.P,
      dryAt: observed.dryAt, dryFrac: observed.dryFrac,
      detail: `${observed.rain == null ? 'pioggia: dati incompleti, punteggio non calcolabile' : `pioggia ${fmt(observed.rain, 1)} mm`} · ${observed.dryAt != null ? `asciutto alle ${fmtH(observed.dryAt)}` : `asciutto al ${Math.round(observed.dryFrac * 100)}% alle ${fmtH(end)}`}` });
  }
  box.replaceChildren(el('h2', {}, 'Come è cambiata la previsione per oggi'),
    el('p', { class: 'muted small' }, `Bucato steso alle ${fmtH(start)} e ritirato alle ${fmtH(end)} (${stesa != null ? 'ora di stesa scelta nella pagina principale' : 'inizio della finestra'}).`));
  if (!rows.length) { box.append(el('p', { class: 'muted' }, 'Previsione delle 20 di ieri non disponibile.')); return; }
  box.append(el('ol', { class: 'evo' }, rows.map(r => el('li', {},
    el('span', { class: 'evo-score', style: `--c: var(--c-${Core.verdict({ score: r.score, dryFrac: r.dryFrac ?? 1, P: r.P ?? 0, limit: 'slow' }).key})` }, r.score ?? '–'),
    el('div', {}, el('b', {}, r.when), el('span', { class: 'muted small' }, ` · ${r.src}`), el('div', { class: 'small' }, r.detail))))));
  if (!observed) {
    box.append(el('p', { class: 'muted small' }, `Stasera, quando i dati delle stazioni copriranno tutta la finestra (fino alle ${fmtH(end)}), qui compariranno anche la previsione delle 9 di stamattina e com’è andata davvero.`));
  } else if (morning === undefined) {
    box.append(el('p', { class: 'muted small' }, 'Carico la previsione delle 9 di stamattina…'));
  } else if (morningError || !morning) {
    box.append(el('p', { class: 'muted small' }, 'Previsione delle 9 di stamattina non disponibile.'));
  }
}

// ---------------- evening checks vs what happened ----------------
function renderHistory(place) {
  const box = $('#history');
  const all = hist.all(place);
  const dates = Object.keys(all).filter(d => all[d].serale || all[d].auto20 || all[d].esito).sort().reverse();
  box.hidden = false;
  box.replaceChildren(el('h2', {}, 'Verifiche serali e com’è andata'), el('p', { class: 'muted small' }, `Storico di ${place.name} su questo telefono.`));
  if (!dates.length) {
    box.append(el('p', { class: 'muted' }, 'Ancora vuoto. Ogni sera in cui domani è il giorno migliore, l’app salva la verifica (per le località archiviate anche quella automatica delle 20); qui la vedrai accanto all’asciugatura calcolata col meteo osservato.'));
  } else {
    const rows = dates.map(d => {
      // the check computed with the same obstacles as the outcome (the server's never has those measured on the phone)
      const e = all[d].esito, same = c => c && !!c.oriz === !!e?.oriz;
      const s = [all[d].auto20, all[d].serale].find(same) || all[d].auto20 || all[d].serale;
      const morning = (all[d].snaps || []).find(x => x.d === 0 && Core.nowHourFloat(new Date(x.at)) < 11);   // ora italiana
      return el('tr', {}, el('td', {}, dateShort(d)),
        el('td', {}, s ? `${s.score} · ${s.rel}` : '–'),
        el('td', {}, morning ? String(morning.score) : '–'),
        el('td', {}, e ? (e.dryAt != null ? `asciutto ${fmtH(e.dryAt)}` : `${Math.round(e.dryFrac * 100)}% alle ${fmtH(e.until)}`) : '–'),
        el('td', {}, e?.rain != null ? fmt(e.rain, 1) : '–'));
    });
    box.append(el('div', { class: 'tbl-wrap' }, el('table', { class: 'models' },
      el('thead', {}, el('tr', {}, el('th', {}, 'Giorno'), el('th', {}, 'Sera prima'), el('th', {}, 'Mattina'), el('th', {}, 'Osservato'), el('th', {}, 'Pioggia mm'))),
      el('tbody', {}, rows))));
  }
  box.append(el('div', { class: 'export' },
    el('button', { type: 'button', onclick: exportHistory }, 'Esporta lo storico (JSON)'),
    el('span', { class: 'muted small' }, ' per la taratura: previsioni salvate, verifiche serali ed esiti di questo telefono, per tutte le località.')));
}
function exportHistory() {
  // versione 2: uno storico per località (luoghi), come in bucato.storico; luogo = la località dell'app
  const data = { app: 'bucato', versione: 2, esportato: new Date().toISOString(), luogo: { nome: loc.name, lat: round2(loc.lat), lon: round2(loc.lon) },
    setup, carico: loadType, luoghi: hist.places(), orizzonte: hzExport() };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `bucato-storico-${Core.todayYMD()}.json` });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

// ---------------- localities of interest (max 5) ----------------
let placesOpen = false;
function renderPlaces(obs) {
  const box = $('#places');
  let list = places.get();
  if (!list) { list = [{ nome: loc.name.replace(/^La mia posizione.*/, 'Casa'), lat: loc.lat, lon: loc.lon, carico: loadType, setup: { ...setup } }]; places.set(list); }
  const archived = obs?.localita || [];
  const isArchived = p => !!nearestArchived(archived, p.lat, p.lon);
  const same = p => Math.abs(p.lat - view.lat) < 1e-4 && Math.abs(p.lon - view.lon) < 1e-4;
  const go = p => { view = { name: p.nome ?? p.name, lat: p.lat, lon: p.lon, zoneId: p.zoneId ?? null }; load(); };
  const appInList = list.some(p => Math.abs(p.lat - loc.lat) < 1e-3 && Math.abs(p.lon - loc.lon) < 1e-3);
  const chips = el('div', { class: 'place-chips' },
    appInList ? null : el('button', { type: 'button', class: `place-chip${isAppLocation() ? ' on' : ''}`, onclick: () => go({ name: loc.name, lat: loc.lat, lon: loc.lon, zoneId: loc.zoneId }) },
      '📍 ', loc.name.length > 22 ? 'Posizione dell’app' : loc.name),
    list.map((p, i) => el('span', { class: `place-chip${same(p) || (appInList && isAppLocation() && Math.abs(p.lat - loc.lat) < 1e-3 && Math.abs(p.lon - loc.lon) < 1e-3) ? ' on' : ''}` },
      el('button', { type: 'button', class: 'pc-go', onclick: () => go(p) }, p.nome,
        el('small', {}, isArchived(p) ? ' ✓ archiviata' : ' · non ancora archiviata')),
      el('button', { type: 'button', class: 'pc-x', 'aria-label': `Togli ${p.nome}`, onclick: () => { list.splice(i, 1); places.set(list); renderPlaces(obs); } }, '×'))));
  const add = el('div', { class: 'place-add' });
  if (list.length < MAX_PLACES) {
    const input = el('input', { type: 'search', placeholder: 'Aggiungi un comune (es. Treviso)', autocomplete: 'off' });
    const res = el('ul', { class: 'results' });
    let timer;
    const push = p => { if (list.length >= MAX_PLACES) return; list.push(p); places.set(list); renderPlaces(obs); };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      const q = input.value.trim();
      if (q.length < 2) { res.replaceChildren(); return; }
      timer = setTimeout(async () => {
        try {
          const r = await getJSON(`${OM_GEO}?${new URLSearchParams({ name: q, count: 6, language: 'it', countryCode: 'IT' })}`);
          res.replaceChildren(...(r.results || []).map(g => el('li', {}, el('button', { type: 'button', onclick: () => push({ nome: g.name, lat: g.latitude, lon: g.longitude, carico: loadType, setup: { ...setup } }) },
            g.name, el('span', { class: 'muted' }, ` ${[g.admin2, g.admin1].filter(Boolean).join(', ')}`)))));
        } catch { res.replaceChildren(el('li', { class: 'muted' }, 'Ricerca non riuscita')); }
      }, 300);
    });
    const inList = list.some(p => Math.abs(p.lat - loc.lat) < 1e-3 && Math.abs(p.lon - loc.lon) < 1e-3);
    add.append(...kids(input, res, inList ? null : el('button', { type: 'button', class: 'linkish', onclick: () => {
      const nome = (prompt('Nome per questa località', loc.name.startsWith('La mia posizione') ? 'Casa' : loc.name) || '').trim();
      if (nome) push({ nome: nome.slice(0, 40), lat: loc.lat, lon: loc.lon, carico: loadType, setup: { ...setup } });
    } }, `＋ Aggiungi la posizione dell’app (${loc.name})`)));
  } else {
    add.append(el('p', { class: 'muted small' }, `Al massimo ${MAX_PLACES} località: togline una per aggiungerne un’altra.`));
  }
  // what the archive job knows vs this list
  const pending = list.filter(p => !isArchived(p));
  const extra = archived.filter(a => !list.some(p => Core.stationDistance(a, p.lat, p.lon, null).dKm <= ARCHIVE_RADIUS_KM));
  const cfg = places.config(list);
  const sync = el('div', { class: 'place-sync' },
    pending.length || extra.length
      ? el('p', { class: 'small' }, '⚠ L’archivio automatico non ha ancora questa lista',
        pending.length ? ` (mancano: ${pending.map(p => p.nome).join(', ')})` : '',
        extra.length ? ` (archivia anche: ${extra.map(p => p.nome).join(', ')})` : '',
        '. Copia la configurazione e incollala su GitHub: le nuove località entrano nell’archivio dal giro successivo (9, 13, 16, 20 o 22).')
      : el('p', { class: 'small muted' }, 'L’archivio automatico salva ogni giorno queste località: osservazioni delle stazioni ARPAV più vicine e previsioni delle 20 e delle 9.'),
    el('div', { class: 'export' },
      el('button', { type: 'button', onclick: async e => {
        try { await navigator.clipboard.writeText(cfg); e.target.textContent = 'Copiata ✓'; }
        catch { pre.hidden = false; }
      } }, 'Copia configurazione'), ' ',
      el('a', { href: CONFIG_EDIT_URL, target: '_blank', rel: 'noopener' }, 'Apri tools/localita.json'), ' · ',
      el('a', { href: VARS_URL, target: '_blank', rel: 'noopener' }, 'oppure la variabile BUCATO_LOCALITA')),
    el('p', { class: 'muted small' }, 'Il repository è pubblico: nel file le coordinate si vedono (arrotondate a ~1 km). ' +
      'Nella variabile del repository (Settings → Secrets and variables → Actions → Variables, nome BUCATO_LOCALITA) restano private; ' +
      'nei dati pubblicati compaiono solo il nome, la stazione e una posizione arrotondata a ~5 km.'));
  const pre = el('pre', { class: 'cfg', hidden: '' }, cfg);
  sync.append(pre);
  const det = el('details', { class: 'places-det' }, el('summary', {}, `Località archiviate (${list.length}/${MAX_PLACES})`), add, sync);
  det.open = placesOpen;
  det.addEventListener('toggle', () => { placesOpen = det.open; });
  box.hidden = false;
  box.replaceChildren(chips, det);
}

// ---------------- aggiornamento dei dati osservati a richiesta (aggiorna.js) ----------------
// Token personale di GitHub e ultima richiesta, solo su questo telefono.
const LS_GH = 'bucato.github';
const ghConf = {
  get() { return store.get(LS_GH) || {}; },
  set(v) { store.set(LS_GH, { ...this.get(), ...v }); },
  clear() { store.set(LS_GH, {}); },
};
const dayOf = iso => Core.todayYMD(new Date(iso));
function fmtAge(h) {
  if (!Number.isFinite(h)) return 'età sconosciuta';
  if (h < 1) return `${Math.max(1, Math.round(h * 60))} minuti`;
  if (h < 48) { const n = Math.round(h); return `${n} ${n === 1 ? 'ora' : 'ore'}`; }
  return `${Math.round(h / 24)} giorni`;
}
function showAgg(parts, warn = false) {
  const s = $('#agg');
  if (!parts) { s.hidden = true; return; }
  s.replaceChildren(...[].concat(parts)); s.hidden = false; s.classList.toggle('warn', warn);
}
let lastObs = null, updating = false;
async function maybeUpdate(obs, force) {
  if (updating || !obs?.pick?.main) return;               // località non archiviata: niente da aggiornare
  const conf = ghConf.get();
  const d = Aggiorna.decide({ lastKey: obs.pick.main.ultimo, lastDispatch: conf.lastDispatch, force, token: conf.token });
  if (!d.go) {
    if (force && d.why === 'token') showAgg('Per scaricare subito i dati osservati serve un token di GitHub: vedi “Aggiornamento dei dati osservati” in fondo alla pagina.');
    else if (force && d.why === 'appena-chiesto') showAgg('Aggiornamento dei dati osservati già chiesto pochi minuti fa.');
    return;
  }
  updating = true;
  ghConf.set({ lastDispatch: Date.now() });
  const perche = d.why === 'tasto' ? 'Aggiornamento dei dati osservati' : `I dati osservati hanno ${fmtAge(d.age)}: aggiornamento`;
  const link = url => (url ? [' · ', el('a', { href: url, target: '_blank', rel: 'noopener' }, 'vedi su GitHub')] : []);
  try {
    const r = await Aggiorna.run({
      token: conf.token,
      onStep: (step, x = {}) => showAgg([`⏳ ${perche} ${step === 'avvio' ? 'chiesto a GitHub…' : step === 'in-coda' ? 'in coda su GitHub…' : 'in corso (circa un minuto)…'}`, ...link(x.url)]),
    });
    ghConf.set({ last: { at: new Date().toISOString(), esito: 'ok', url: r.url } });
    datiApiToken = conf.token;                            // rilegge il ramo dati senza cache
    showAgg(['✓ Dati osservati aggiornati', ...link(r.url)]);
    setTimeout(() => showAgg(null), 15e3);
    updating = false;
    load();
  } catch (e) {
    ghConf.set({ last: { at: new Date().toISOString(), esito: e.message, url: null } });
    showAgg(`Aggiornamento non riuscito: ${e.message}. Restano i dati già scaricati.`, true);
  } finally {
    updating = false;
    renderGhSettings();
  }
}

function renderGhSettings(note) {
  const box = $('#gh-set');
  const conf = ghConf.get();
  const msg = note ? el('p', { class: `small ${note.warn ? 'warn-text' : ''}` }, note.text) : null;
  const last = conf.last ? el('p', { class: 'muted small' }, `Ultima richiesta: ${new Date(conf.last.at).toLocaleString('it-IT', { timeZone: Core.TZ, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}, `,
    conf.last.esito === 'ok' ? 'riuscita' : `non riuscita (${conf.last.esito})`,
    conf.last.url ? [' · ', el('a', { href: conf.last.url, target: '_blank', rel: 'noopener' }, 'vedi su GitHub')] : []) : null;
  const intro = el('p', { class: 'small' }, 'I dati delle stazioni li scarica da ARPAV un lavoro automatico su GitHub, alle 9, 13, 16, 20 e 22, che però a volte salta. ' +
    'Se all’apertura di questa pagina hanno più di 2 ore, la pagina può chiedere a GitHub di scaricarli subito (ci vuole circa un minuto). ' +
    'Il tasto ⟳ lo chiede anche prima. Serve un token personale di GitHub, che resta solo su questo telefono.');
  let body;
  if (conf.token) {
    body = [el('p', { class: 'small' }, `Token salvato (…${conf.token.slice(-4)}).`), last, el('div', { class: 'export' },
      el('button', { type: 'button', onclick: async () => {
        try { const r = await Aggiorna.check({ token: conf.token }); renderGhSettings({ text: `✓ Token valido; il workflow è ${r.state === 'active' ? 'attivo' : r.state}.` }); }
        catch (e) { renderGhSettings({ text: `✗ ${e.message}.`, warn: true }); }
      } }, 'Prova il token'), ' ',
      el('button', { type: 'button', onclick: () => maybeUpdate(lastObs, true) }, 'Aggiorna adesso'), ' ',
      el('button', { type: 'button', class: 'linkish', onclick: () => { ghConf.clear(); datiApiToken = null; renderGhSettings({ text: 'Token tolto da questo telefono (su GitHub resta valido finché non lo revochi).' }); } }, 'Togli il token'))];
  } else {
    const input = el('input', { type: 'password', placeholder: 'github_pat_…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Token di GitHub' });
    body = [el('div', { class: 'export' }, input, ' ', el('button', { type: 'button', onclick: async () => {
      const token = input.value.trim();
      if (!/^(github_pat_|ghp_)\w{20,}$/.test(token)) { renderGhSettings({ text: 'Questo non sembra un token di GitHub (inizia con github_pat_).', warn: true }); return; }
      try { await Aggiorna.check({ token }); }
      catch (e) { if (e.code === 'token') { renderGhSettings({ text: `✗ ${e.message}: non salvato.`, warn: true }); return; } }
      ghConf.set({ token });
      renderGhSettings({ text: '✓ Token salvato su questo telefono.' });
    } }, 'Salva')),
    el('p', { class: 'muted small' }, 'Come crearlo: GitHub → Settings → Developer settings → Fine-grained tokens → Generate new token; ',
      'Repository access: solo meteo; permessi: Actions “Read and write” e Contents “Read-only”. ',
      el('a', { href: 'https://github.com/settings/personal-access-tokens/new', target: '_blank', rel: 'noopener' }, 'Crea il token')),
    last];
  }
  box.hidden = false;
  box.replaceChildren(...kids(el('h2', {}, 'Aggiornamento dei dati osservati'), intro, msg, ...body,
    el('p', { class: 'muted small' }, 'Con questo token si possono solo avviare, fermare e leggere i lavori automatici del repository meteo (e leggerne i file, già pubblici). Si revoca da GitHub in qualsiasi momento.')));
}

$('#refresh').addEventListener('click', () => load({ force: true }));
renderGhSettings();
load();
