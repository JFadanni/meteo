// confronto.js — "Previsto e osservato": today at the nearest ARPAV station vs the current forecast and the one
// issued at 20:00 the evening before; how the forecast for today evolved; history of the evening checks.
'use strict';

const SERIES = {
  obs: { label: 'Osservato', cls: 's-obs' },
  now: { label: 'Previsione attuale', cls: 's-now' },
  eve: { label: 'Previsione delle 20 di ieri', cls: 's-eve' },
};
const fmt = (x, nd = 0, u = '') => (x == null || !Number.isFinite(x) ? '–' : `${x.toFixed(nd).replace('.', ',').replace(/^-/, '−')}${u}`);
const signed = (x, nd = 0, u = '') => (x == null ? '–' : `${x >= 0 ? '+' : '−'}${Math.abs(x).toFixed(nd).replace('.', ',')}${u}`);
const hhmm = iso => new Date(iso).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit', timeZone: Core.TZ });

function setStatus(msg, warn = false) {
  const s = $('#status'); s.textContent = msg; s.hidden = !msg; s.classList.toggle('warn', warn);
}

async function load() {
  $('#place').textContent = loc.name;
  setStatus('Caricamento…');
  const today = Core.todayYMD();
  const nz = Core.nearestZone(loc.lat, loc.lon);
  const zone = loc.zoneId ? Core.ZONES.find(z => z.id === loc.zoneId) : nz.zone;
  const inVeneto = loc.zoneId || nz.distKm < 70;

  const [det, sun, eve, arpEve] = await Promise.allSettled([
    fetchDeterministic(loc), fetchSun(loc), fetchEveningRuns(loc, today),
    inVeneto ? fetchArpav(zone.id, evenArchivePath(today)) : Promise.reject(new Error('fuori dal Veneto')),
  ]);
  const ok = r => (r.status === 'fulfilled' ? r.value : null);
  if (!ok(det)) return setStatus('Impossibile caricare le previsioni. Controlla la connessione e riprova.', true);
  let obs = null;
  try { obs = await fetchObs(loc, ok(det).elevation); } catch { /* shown below */ }

  const warn = [];
  if (!ok(eve)) warn.push('previsione delle 20 di ieri non disponibile');
  if (inVeneto && !ok(arpEve)) warn.push('bollettino ARPAV delle 20 di ieri non archiviato');
  if (!obs?.pick) warn.push(inVeneto ? 'dati delle stazioni ARPAV non disponibili' : 'fuori dal Veneto: nessuna stazione ARPAV');
  setStatus(warn.length ? `Dati parziali: ${warn.join(', ')}` : '', !!warn.length);

  const detP = Core.parseDeterministic(ok(det));
  const eveP = ok(eve) ? Core.parseDeterministic(ok(eve).json) : null;
  const cmp = Core.compareToday({ obs: obs?.map || new Map(), det: detP, evening: eveP, sun: ok(sun), lat: loc.lat, load: loadType, setup });

  // the forecast for today as it stood at 20:00 yesterday, through the same scoring as the main page
  let eveDay = null;
  if (eveP) {
    const at = Core.localToUTC(Core.addDays(today, -1), Core.EVENING_HOUR);
    eveDay = Core.analyse({ det: eveP, sun: ok(sun), arpav: ok(arpEve), load: loadType, setup, lat: loc.lat, now: at }).days[1];
  }
  const nowDay = Core.analyse({ det: detP, sun: ok(sun), load: loadType, setup, lat: loc.lat }).days[0];

  // outcome of the day, for the history (and the calibration): observed drying and model errors
  if (cmp.drying.obs) {
    hist.set(today, 'esito', { at: new Date().toISOString(), station: obs.pick.main.id, until: cmp.drying.obs.until,
      dryFrac: round2(cmp.drying.obs.dryFrac), dryAt: round2(cmp.drying.obs.dryAt), rain: round2(cmp.rain?.obs),
      biasT: round2(cmp.stats.T?.eve?.bias), biasRH: round2(cmp.stats.RH?.eve?.bias), load: loadType });
  }

  renderSummary(cmp, obs, ok(eve));
  renderDrying(cmp);
  renderCharts(cmp);
  renderEvolution(today, eveDay, ok(eve), ok(arpEve), nowDay);
  renderHistory();
}

// ---------------- summary ----------------
function stationLine(label, s) {
  if (!s) return null;
  const d = Core.stationDistance(s, loc.lat, loc.lon, null).dKm;
  return el('li', {}, `${label}: `, el('b', {}, s.nome), ` (ARPAV, ${fmt(d, 1)} km, ${fmt(s.z, 0)} m)`);
}
function renderSummary(c, obs, eve) {
  const box = $('#summary'); box.replaceChildren();
  box.append(el('h2', {}, `Oggi, ${dateShort(c.date)}`));
  if (obs?.pick) {
    const p = obs.pick, same = (a, b) => a && b && a.id === b.id;
    box.append(el('ul', { class: 'cmp-stations' },
      stationLine(same(p.sun, p.main) && same(p.wind, p.main) ? 'Stazione' : 'Temperatura, umidità, pioggia', p.main),
      same(p.sun, p.main) ? null : stationLine('Sole', p.sun),
      same(p.wind, p.main) ? null : stationLine('Vento', p.wind)));
    box.append(el('p', { class: 'muted small' }, c.lastObs ? `Osservazioni fino alle ${c.lastObs.slice(11, 16)}` : 'Nessuna osservazione di oggi',
      ` · scaricate da ARPAV alle ${hhmm(obs.updated)} (aggiornamenti alle 9, 12 e 16)`));
  }
  if (eve) {
    const runs = eve.runs.map(r => `${(Core.MODELS.find(m => m.id === r.id)?.name || r.id).replace(/^(MeteoSwiss|ItaliaMeteo|DWD|Météo-France|ECMWF|UK) /, '')} ${r.run.slice(11, 13)} UTC`);
    box.append(el('details', { class: 'small' }, el('summary', {}, 'Corse usate per la previsione delle 20 di ieri'), el('p', { class: 'muted' }, runs.join(' · '))));
  }
  // error chips: bias of each forecast over the hours observed so far
  const chips = el('div', { class: 'chips' });
  const chip = (label, v, nd, u, good) => {
    const st = c.stats[v]; if (!st) return;
    const parts = ['eve', 'now'].filter(k => st[k]).map(k => el('span', { class: `chip-v ${SERIES[k].cls}` },
      el('i', { 'aria-hidden': 'true' }), `${k === 'eve' ? 'ieri sera' : 'attuale'} ${signed(st[k].bias, nd, u)}`));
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
      el('div', { class: 'chip-l' }, `Pioggia fino alle ${c.lastObs?.slice(11, 16) ?? '–'}`),
      el('span', { class: 'chip-v s-obs' }, el('i', { 'aria-hidden': 'true' }), `osservata ${fmt(c.rain.obs, 1, ' mm')}`),
      el('span', { class: 'chip-v s-eve' }, el('i', { 'aria-hidden': 'true' }), `ieri sera ${fmt(c.rain.eve, 1, ' mm')}`),
      el('span', { class: 'chip-v s-now' }, el('i', { 'aria-hidden': 'true' }), `attuale ${fmt(c.rain.now, 1, ' mm')}`)));
  }
  if (chips.childElementCount) {
    box.append(el('p', { class: 'small muted' }, 'Errore medio delle previsioni nelle ore già osservate (previsto − osservato):'), chips);
  }
}

// ---------------- drying with the observed weather ----------------
function renderDrying(c) {
  const box = $('#drying');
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
    el('h2', {}, 'Il bucato oggi'),
    el('p', { class: 'muted small' }, `${L.label} (${L.desc}), ${S.label.toLowerCase()}, steso alle ${fmtH(c.window.start)}.`,
      !c.sunObs ? ' La stazione non misura il sole: per quello si usa la previsione attuale.' : ''),
    line('obs', 'Con il meteo osservato'),
    line('eve', 'Secondo la previsione delle 20 di ieri'),
    line('now', 'Secondo la previsione attuale'),
    until < c.window.end ? el('p', { class: 'muted small' }, `I dati osservati arrivano alle ${fmtH(until)}: anche le previsioni sono calcolate fino a quell’ora, per confrontarle alla pari. La finestra di stesa finisce alle ${fmtH(c.window.end)}.`) : null,
    d.obs.rainHours ? el('p', { class: 'warn-text' }, `🌧 Pioggia osservata in ${d.obs.rainHours} ${d.obs.rainHours === 1 ? 'ora' : 'ore'} della finestra di stesa.`) : null));
}

// ---------------- charts (one per variable, never two y-axes) ----------------
function renderCharts(c) {
  const box = $('#charts');
  const anyObs = c.rows.some(r => r.obs.T != null);
  box.hidden = false;
  const legend = el('div', { class: 'cmp-legend' }, Object.values(SERIES).map(s => el('span', { class: s.cls }, el('i', { 'aria-hidden': 'true' }), s.label)));
  box.replaceChildren(el('h2', {}, 'Ora per ora'), legend);
  if (!anyObs) box.append(el('p', { class: 'muted small' }, 'Ancora nessuna osservazione per oggi: le linee mostrano solo le previsioni.'));
  box.append(lineChart(c, 'T', 'Temperatura', '°C', 1));
  box.append(lineChart(c, 'RH', 'Umidità relativa', '%', 0, [0, 100]));
  box.append(barChart(c, 'P', 'Pioggia', 'mm', 1));
  if (c.sunObs) box.append(lineChart(c, 'SW', 'Radiazione solare globale', 'W/m²', 0, [0, null]));
  if (c.windObs) box.append(lineChart(c, 'W', 'Vento a 10 m', 'km/h', 0, [0, null]));
  box.append(dataTable(c));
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
function chartFrame(title, unit, range) {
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
  const nowH = Core.nowHourFloat();
  svg.append(svgEl('line', { x1: xOf(nowH), x2: xOf(nowH), y1: PAD.t, y2: CH - PAD.b, class: 'now-line' }));
  wrap.append(svg);
  return { wrap, svg, yOf };
}
function addHover(wrap, svg, c, v, nd, unit) {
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
      ...Object.entries(SERIES).map(([k, s]) => el('div', { class: s.cls }, el('i', { 'aria-hidden': 'true' }), `${s.label}: `, el('b', {}, fmt(row[k][v], nd, ` ${unit}`)))));
    tip.hidden = false;
    const left = Math.min(r.width - 190, Math.max(0, (xOf(H) / CW) * r.width + 10));
    tip.style.left = `${left}px`;
  };
  svg.addEventListener('pointermove', move);
  svg.addEventListener('pointerdown', move);
  svg.addEventListener('pointerleave', () => { tip.hidden = true; cross.setAttribute('visibility', 'hidden'); });
}
function lineChart(c, v, title, unit, nd, fixed) {
  const vals = c.rows.flatMap(r => [r.obs[v], r.now[v], r.eve[v]]).filter(x => x != null);
  const range = niceRange(vals.length ? vals : [0, 1], fixed);
  const { wrap, svg, yOf } = chartFrame(title, unit, range);
  for (const k of ['eve', 'now', 'obs']) {
    const pts = c.rows.map(r => (r[k][v] == null ? null : [xOf(r.H), yOf(r[k][v])]));
    let d = '', pen = false;
    for (const p of pts) { if (!p) { pen = false; continue; } d += `${pen ? 'L' : 'M'}${p[0].toFixed(1)},${p[1].toFixed(1)}`; pen = true; }
    if (d) svg.append(svgEl('path', { d, class: `ln ${SERIES[k].cls}` }));
    if (k === 'obs') for (const p of pts) if (p) svg.append(svgEl('circle', { cx: p[0], cy: p[1], r: 4, class: `dot ${SERIES[k].cls}` }));
  }
  addHover(wrap, svg, c, v, nd, unit);
  return wrap;
}
function barChart(c, v, title, unit, nd) {
  const vals = c.rows.flatMap(r => [r.obs[v], r.now[v], r.eve[v]]).filter(x => x != null);
  const range = niceRange([0, Math.max(1, ...vals)], [0, null]);
  const { wrap, svg, yOf } = chartFrame(title, unit, range);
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
  addHover(wrap, svg, c, v, nd, unit);
  return wrap;
}
function dataTable(c) {
  const vars = [['T', '°C', 1], ['RH', '%', 0], ['P', 'mm', 1]];
  if (c.sunObs) vars.push(['SW', 'W/m²', 0]);
  if (c.windObs) vars.push(['W', 'km/h', 0]);
  const head = el('tr', {}, el('th', {}, 'Ora'), vars.flatMap(([v, u]) => ['obs', 'eve', 'now'].map(k => el('th', { class: SERIES[k].cls }, `${v} ${k === 'obs' ? 'oss.' : k === 'eve' ? 'ieri' : 'att.'}`))));
  const body = c.rows.filter(r => r.H >= 6 && r.H <= 21).map(r => el('tr', {}, el('td', {}, `${String(r.H).padStart(2, '0')}:00`),
    vars.flatMap(([v, , nd]) => ['obs', 'eve', 'now'].map(k => el('td', {}, fmt(r[k][v], nd))))));
  return el('details', {}, el('summary', {}, 'Tabella dei valori (6–21)'),
    el('div', { class: 'tbl-wrap' }, el('table', { class: 'models cmp-table' }, el('thead', {}, head), el('tbody', {}, body))));
}

// ---------------- how the forecast for today evolved ----------------
function renderEvolution(today, eveDay, eve, arpEve, nowDay) {
  const box = $('#evolution'); box.hidden = false;
  const h = hist.day(today);
  const rows = [];
  if (eveDay) {
    const v = Core.verdict(eveDay);
    rows.push({ when: 'Ieri alle 20', src: `modelli${arpEve ? ' + bollettino ARPAV' : ''} di quell’ora`, score: eveDay.score, P: eveDay.P, dryAt: eveDay.dryAt, dryFrac: eveDay.dryFrac, label: v.label });
  }
  if (h?.serale) {
    const s = h.serale;
    rows.push({ when: `Ieri alle ${hhmm(s.at)}`, src: `tua verifica serale · affidabilità ${s.rel}${s.pSame != null ? `, regge in ${Math.round(s.pSame * 100)} scenari su 100` : ''}`,
      score: s.score, P: s.P, dryFrac: s.dryFrac, dryAt: null });
  }
  for (const s of h?.snaps || []) {
    const sameDay = Core.todayYMD(new Date(s.at)) === today;
    rows.push({ when: `${sameDay ? 'Oggi' : 'Ieri'} alle ${hhmm(s.at)}`, src: s.d === 0 ? 'app aperta (finestra dall’ora attuale)' : 'app aperta', score: s.score, P: s.P, dryAt: s.dryAt, dryFrac: s.dryFrac });
  }
  if (nowDay?.score != null) rows.push({ when: 'Adesso', src: 'ultime corse, solo modelli', score: nowDay.score, P: nowDay.P, dryAt: nowDay.dryAt, dryFrac: nowDay.dryFrac });
  box.replaceChildren(el('h2', {}, 'Come è cambiata la previsione per oggi'));
  if (!rows.length) { box.append(el('p', { class: 'muted' }, 'Ancora nessuna previsione registrata per oggi.')); return; }
  box.append(el('ol', { class: 'evo' }, rows.map(r => el('li', {},
    el('span', { class: 'evo-score', style: `--c: var(--c-${Core.verdict({ score: r.score, dryFrac: r.dryFrac ?? 1, P: r.P ?? 0, limit: 'slow' }).key})` }, r.score ?? '–'),
    el('div', {}, el('b', {}, r.when), el('span', { class: 'muted small' }, ` · ${r.src}`),
      el('div', { class: 'small' }, `pioggia ${pct(r.P)} · ${r.dryAt != null ? `asciutto alle ${fmtH(r.dryAt)}` : r.dryFrac != null ? `asciutto al ${Math.round(r.dryFrac * 100)}%` : ''}`))))));
  box.append(el('p', { class: 'muted small' }, 'Le aperture dell’app di oggi calcolano la finestra dall’ora in cui l’hai aperta, quindi il punteggio scende col passare delle ore anche se il tempo non cambia.'));
}

// ---------------- evening checks vs what happened ----------------
function renderHistory() {
  const box = $('#history');
  const all = hist.all();
  const dates = Object.keys(all).filter(d => all[d].serale || all[d].esito).sort().reverse();
  box.hidden = false;
  box.replaceChildren(el('h2', {}, 'Verifiche serali e com’è andata'));
  if (!dates.length) {
    box.append(el('p', { class: 'muted' }, 'Ancora vuoto. Ogni sera in cui domani è il giorno migliore, l’app salva la verifica; qui la vedrai accanto all’asciugatura calcolata col meteo osservato.'));
  } else {
    const rows = dates.map(d => {
      const s = all[d].serale, e = all[d].esito;
      const morning = (all[d].snaps || []).find(x => x.d === 0 && new Date(x.at).getHours() < 11);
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
    el('span', { class: 'muted small' }, ' per la taratura: previsioni salvate, verifiche serali ed esiti di questo telefono.')));
}
function exportHistory() {
  const data = { app: 'bucato', esportato: new Date().toISOString(), luogo: { nome: loc.name, lat: round2(loc.lat), lon: round2(loc.lon) }, setup, carico: loadType, storico: hist.all() };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: `bucato-storico-${Core.todayYMD()}.json` });
  document.body.append(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

$('#refresh').addEventListener('click', () => load());
load();
