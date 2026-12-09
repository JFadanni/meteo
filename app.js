// app.js — main page: best day, evening check, rendering. Needs core.js and shared.js.
'use strict';

// ---------------- main flow ----------------
// Every load has a number: answers that arrive after a newer load started (e.g. the location was changed meanwhile)
// are dropped, so a slow reply for the old place can't overwrite the new one.
let loadSeq = 0;
const isCurrent = seq => seq === loadSeq;
async function load() {
  const seq = ++loadSeq;
  const place = { ...loc };
  const { zone, inVeneto } = Core.arpavZone(place);
  renderHeader(zone, inVeneto);
  setStatus('Caricamento previsioni…');
  obsState = null; ensFull = null; evening.requested = false; evening.error = null;
  for (const d of Object.keys(verifiche20)) delete verifiche20[d];

  const [det, ens, sun, arp, prev] = await Promise.allSettled([
    fetchDeterministic(place), fetchEnsemble(place), fetchSun(place), inVeneto ? fetchArpav(zone.id) : Promise.reject(new Error('Fuori dal Veneto')), fetchPrevious(place),
  ]);
  if (!isCurrent(seq)) return;
  const ok = r => (r.status === 'fulfilled' ? r.value : null);
  // without the deterministic models there is no score: the last complete data saved for this place, if any
  if (!ok(det)) {
    const cached = store.get(LS_CACHE);
    if (cached && cached.locName === place.name && cached.raw?.det) {
      setStatus(`Offline — dati salvati il ${new Date(cached.at).toLocaleString('it-IT')}`, true);
      lastLoadAt = cached.at;                             // back in the foreground: they are old, so it reloads
      return render(cached.raw, zone, inVeneto);
    }
    return setStatus('Impossibile caricare le previsioni. Controlla la connessione e riprova.', true);
  }
  const raw = { det: ok(det), ens: ok(ens), sun: ok(sun), arpav: ok(arp), prev: ok(prev) };
  store.set(LS_CACHE, { at: Date.now(), locName: place.name, raw });
  const warn = [];
  if (!raw.arpav && inVeneto) warn.push('bollettino ARPAV non disponibile');
  if (!raw.ens) warn.push('ensemble non disponibile');
  setStatus(warn.length ? `Dati parziali: ${warn.join(', ')}` : '', !!warn.length);
  lastLoadAt = Date.now();
  const base = render(raw, zone, inVeneto);
  hist.snapshot(base, new Date(), place);               // track how the forecast for today/tomorrow evolves (oggi: stesa all'inizio)
  loadObs(seq, place);
  loadVerifiche(seq, place);
}

// Server evening checks (20:00): for tomorrow (shown in the evening) and for today (the morning reference).
const verifiche20 = {};
async function loadVerifiche(seq, place) {
  const today = Core.todayYMD();
  await Promise.all([today, Core.addDays(today, 1)].map(async d => {
    try {
      const v = await fetchVerifica20(d, place);
      if (!v || !isCurrent(seq)) return;
      verifiche20[d] = v;
      hist.set(d, 'auto20', auto20Record(v), place);
    } catch { /* not computed yet, or location not archived */ }
  }));
  if (isCurrent(seq) && lastRender) render(...lastRender);
}

// Refresh automatically: at 20:00 (the evening check is redone with the new runs), at 20:20 (the server check is out),
// and whenever the app comes back to the foreground with data older than 30 minutes or from before 20:00.
let lastLoadAt = 0;
function scheduleRefresh() {
  const now = new Date(), h = Core.nowHourFloat(now);
  for (const at of [Core.EVENING_HOUR + 0.01, Core.EVENING_HOUR + 1 / 3]) {
    if (h < at) setTimeout(() => load(), (at - h) * 3600e3);
  }
}
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible' || !lastLoadAt) return;
  const crossed20 = Core.nowHourFloat(new Date(lastLoadAt)) < Core.EVENING_HOUR && Core.nowHourFloat() >= Core.EVENING_HOUR &&
    Core.todayYMD(new Date(lastLoadAt)) === Core.todayYMD();
  if (crossed20 || Date.now() - lastLoadAt > 30 * 60e3) load();
});

// ---------------- observations at the nearest ARPAV station ----------------
let obsState = null;          // { pick, map, compare } once loaded
async function loadObs(seq, place) {
  try {
    const o = await fetchObs(place);
    if (!o.pick || !isCurrent(seq)) return;
    obsState = o;
    if (lastRender) render(...lastRender);
  } catch { /* station data are optional */ }
}

// Returns the analysis with today's laundry hung at the start of the window (the one kept in the history).
let baseToday = null;
function render(raw, zone, inVeneto) {
  lastRender = [raw, zone, inVeneto];
  const det = raw.det ? Core.parseDeterministic(raw.det) : null;
  const ens = raw.ens ? Core.parseEnsemble(raw.ens) : null;
  const prev = raw.prev ? Core.parsePrevious(raw.prev) : null;
  const cs = calcSetup(loc);                            // with the obstacles measured around the rack, if any
  const args = { det, ens, prev, sun: raw.sun, arpav: raw.arpav, load: loadType, setup: cs, lat: loc.lat };
  const base = Core.analyse(args);
  const stesa = stesaOggi();
  const res = stesa != null ? Core.analyse({ ...args, stesa }) : base;
  baseToday = base.days[0];
  if (obsState) obsState.compare = Core.compareToday({ obs: obsState.map, det, sun: raw.sun, lat: loc.lat, load: loadType, setup: cs });
  renderLoadPicker();
  renderSetup();
  renderDayBar(res);
  renderHero(res);
  renderDays(res, raw.arpav);
  renderArpavText(raw.arpav, inVeneto);
  renderEvening(res, prev);
  $('#updated').textContent = `Aggiornato alle ${new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}` +
    (raw.arpav ? ` · Bollettino ARPAV ${raw.arpav.issued}${raw.arpav.updated ? `, aggiornamento ${raw.arpav.updated}` : ''}` : '');
  return base;
}

// ---------------- evening check ----------------
// From 17:00 (the 12 UTC runs are out, the sun has set) when tomorrow is the best day, or on request.
const EVENING_FROM = 17;
const evening = { requested: false, loading: false, error: null };
let ensFull = null;           // parsed full ensemble, fetched once per load
// From 17:00 when tomorrow is the best day; from 20:00 always (a check made earlier is redone with the new runs).
const eveningActive = res => res.days[1]?.score != null &&
  (evening.requested || Core.nowHourFloat() >= Core.EVENING_HOUR || (Core.nowHourFloat() >= EVENING_FROM && res.best && res.best.d === 1));
function renderEvening(res, prev) {
  const box = $('#evening'); if (!box) return;
  const tomorrow = res.days[1];
  if (!eveningActive(res)) { box.hidden = true; return; }
  box.hidden = false;
  if (!ensFull) {
    box.className = 'evening'; box.replaceChildren(el('div', { class: 'ev-kicker' }, 'Verifica serale per domani'),
      el('p', { class: 'muted' }, evening.error ? `Verifica non riuscita: ${evening.error}` : 'Controllo scenari, tendenza delle ultime corse, nebbia e osservazioni di oggi…'));
    if (!evening.loading && !evening.error) {
      evening.loading = true;
      const seq = loadSeq;
      fetchEnsembleFull(loc).then(j => { if (isCurrent(seq)) ensFull = Core.parseEnsembleFull(j); })
        .catch(e => { if (isCurrent(seq)) evening.error = e.message; })
        .finally(() => { evening.loading = false; if (isCurrent(seq) && lastRender) render(...lastRender); });
    }
    return;
  }
  const chk = Core.eveningCheck({ day: tomorrow, ensFull, prev, compare: obsState?.compare, setup: calcSetup(loc), lat: loc.lat });
  const oriz = !!orizzonte.at(loc);
  const isEvening = Core.nowHourFloat() >= EVENING_FROM;
  let saved = hist.day(tomorrow.date);
  if (isEvening) {
    saved = hist.addCheck(tomorrow.date, { at: new Date().toISOString(), score: chk.score, cat: chk.cat, rel: chk.rel, R: round2(chk.R),
      pSame: round2(chk.ens?.pSame), pGood: round2(chk.ens?.pGood), q10: chk.ens?.q10, q50: chk.ens?.q50, q90: chk.ens?.q90,
      trend: chk.trend ? Math.round(chk.trend.d1) : null, P: round2(tomorrow.P), dryFrac: round2(tomorrow.dryFrac),
      reasons: chk.reasons.map(r => r.k), load: tomorrow.load, ...(oriz ? { oriz: true } : {}) });
  }
  const after20 = Core.nowHourFloat() >= Core.EVENING_HOUR;
  // the first check of the evening made before 20:00, if this one replaces it
  const earlier = after20 ? (saved?.serali || []).find(c => !isAfter20(c.at)) : null;
  const srv = verifiche20[tomorrow.date];
  const head = {
    alta: ['✅', res.best?.d === 1 ? 'Previsione solida: domani è il giorno giusto' : 'Previsione solida per domani', 'È improbabile che cambi domattina.'],
    media: ['🟡', 'Probabile, ma ricontrolla domattina', 'Prima di stendere guarda di nuovo l’app: dopo le 7 sono uscite le corse della notte.'],
    bassa: ['⚠️', 'Affidabilità bassa: la previsione per domani può cambiare', 'Non contarci troppo e ricontrolla domattina prima di stendere.'],
  }[chk.rel];
  const alt = chk.rel !== 'alta' ? res.days.filter(d => d.d !== 1 && d.score != null && !d.lateToday && !d.started).sort((a, b) => b.score - a.score)[0] : null;
  const ens = chk.ens;
  const tr = chk.trend;
  box.className = `evening r-${chk.rel}`;
  box.replaceChildren(...kids(
    el('div', { class: 'ev-kicker' }, `Verifica serale per ${dayName(tomorrow.date, 1).toLowerCase()} ${dateShort(tomorrow.date)}`,
      isEvening ? el('span', { class: 'muted' }, ` · alle ${new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })}`) : null),
    el('div', { class: 'ev-head' }, el('span', { 'aria-hidden': 'true' }, head[0] + ' '), head[1]),
    el('p', { class: 'ev-sub' }, head[2]),
    !after20 && isEvening ? el('p', { class: 'ev-note' }, '🕗 Verifica provvisoria: dopo le 20 viene rifatta in automatico con le corse nuove dei modelli.') : null,
    earlier ? el('p', { class: 'ev-note' }, `🔄 Aggiornata dopo le 20. Alle ${hhmm(earlier.at)} era: punteggio ${earlier.score}, affidabilità ${earlier.rel}` +
      (earlier.rel === chk.rel && Core.category(earlier.score) === chk.cat ? ' — confermata.' : ` — ora ${chk.score}, ${chk.rel}.`)) : null,
    srv ? el('p', { class: 'ev-note' }, `🖥 Verifica automatica delle ${hhmm(srv.emessa)}: punteggio ${srv.score}, affidabilità ${srv.rel}` +
      (srv.ens ? `, regge in ${Math.round(srv.ens.pSame * 100)} scenari su 100` : '') + (srv.carico !== tomorrow.load ? ` (calcolata per carico ${srv.carico})` : '') +
      (oriz ? ' (senza gli ostacoli che hai misurato)' : '') + '.') : null,
    el('dl', { class: 'metrics ev-metrics' },
      metric('Affidabilità', chk.rel, `indice ${Math.round(chk.R * 100)}/100`),
      ens ? metric('Il giudizio regge', `${Math.round(ens.pSame * 100)} su 100`, `scenari con punteggio ${chk.catName}`) : metric('Ensemble', '–', 'non disponibile'),
      ens ? metric('Punteggio negli scenari', `${ens.q10}–${ens.q90}`, `mediana ${ens.q50} · previsione ${chk.score}`) : null,
      tr ? metric('Rispetto a ieri', `${tr.d1 >= 0 ? '+' : '−'}${Math.abs(Math.round(tr.d1))} punti`, tr.d2 != null ? `due giorni fa → ieri: ${tr.d2 >= 0 ? '+' : '−'}${Math.abs(Math.round(tr.d2))}` : 'corse di 24 h fa') : null),
    chk.reasons.length
      ? el('ul', { class: 'ev-reasons' }, chk.reasons.map(r => el('li', { class: `sev${r.sev}` }, r.t)))
      : el('p', { class: 'muted small' }, 'Nessun segnale di instabilità: scenari concordi, previsione stabile tra una corsa e l’altra.'),
    alt && alt.score > tomorrow.score - 15 ? el('p', { class: 'ev-alt' }, `Alternativa: ${dayName(alt.date, alt.d).toLowerCase()} ${dateShort(alt.date)} (punteggio ${alt.score}).`) : null,
    el('details', { class: 'ev-why' }, el('summary', {}, 'Come funziona la verifica'),
      el('p', {}, 'Per ognuno degli scenari dell’ensemble (fino a 103 con umidità e radiazione) si rifà il calcolo completo dell’asciugatura e della pioggia, e si conta in quanti il giudizio resta lo stesso. ' +
        'Poi si guarda come è cambiata la previsione nelle corse di 24 e 48 ore fa (una tendenza tende a continuare), se i modelli sono d’accordo sulla nebbia del mattino, ' +
        'se la pioggia è al bordo della finestra di stesa, quanto i modelli hanno sbagliato oggi alla stazione ARPAV più vicina e l’attendibilità indicata da ARPAV.'),
      el('p', {}, 'Ogni sera il risultato viene salvato sul telefono, e la pagina di confronto lo mette a fianco di ciò che è successo davvero: servirà a tarare la verifica.'))));
}


// ---------------- rendering ----------------


function renderHeader(zone, inVeneto) {
  $('#place').textContent = loc.name;
  $('#zone').textContent = inVeneto ? `Zona ARPAV: ${zone.name}${loc.zoneId ? ' (manuale)' : ''}` : 'Fuori dal Veneto — solo modelli';
}

function renderHero({ best, days }) {
  const h = $('#hero'); h.replaceChildren();
  if (!best) { h.append(el('p', {}, 'Dati insufficienti per consigliare un giorno.')); return; }
  const v = Core.verdict(best);
  const allBad = days.every(d => d.score == null || d.score < 30);
  h.className = `hero v-${v.key}`;
  h.append(
    el('div', { class: 'hero-kicker' }, allBad ? 'Nessun giorno buono all’aperto — il meno peggio' : 'Giorno migliore per il bucato'),
    el('div', { class: 'hero-day' }, `${dayName(best.date, best.d)} `, el('span', { class: 'hero-date' }, dateShort(best.date))),
    el('div', { class: 'hero-row' },
      scoreRing(best, 64),
      el('div', {},
        el('div', { class: 'hero-verdict' }, v.label),
        whyLine(best, v),
        el('div', { class: 'hero-detail' }, plan(best)),
        hintLine(best, v))),
  );
}

// Today: what was forecast last evening, what the nearest station measured so far, link to the comparison page.
// base = today with the laundry hung at the start of the window, like the evening check: same window, fair comparison.
// Only a check made for the same load as now (the server's uses the load of tools/localita.json, the phone's the one
// chosen that evening) and with the same obstacles: the server never has the ones measured on the phone (oriz).
function eveningVsNow(base) {
  const h = hist.day(base.date);
  const oriz = !!orizzonte.at(loc);
  const sameLoad = c => c && (c.carico ?? c.load ?? base.load) === base.load && !!c.oriz === oriz;
  const e = [h?.auto20, h?.serale].find(sameLoad);
  if (!e || base.score == null) return null;
  const nowCat = Core.category(base.score), cat = e.cat ?? Core.category(e.score), same = nowCat === cat;
  const who = e === h?.auto20 ? `Verifica delle ${hhmm(e.at)} di ieri` : `La tua verifica di ieri alle ${hhmm(e.at)}`;
  return el('div', { class: `track-eve ${same ? 'same' : 'changed'}` },
    `${who}: ${e.score} (affidabilità ${e.rel}) → ora ${base.score}, stesa alle ${fmtH(base.start)}: `,
    el('b', {}, same ? 'confermato ✓' : nowCat > cat ? 'migliorato' : 'peggiorato'));
}
// Ora di stesa di oggi: di default l'inizio della finestra; un'altra ora solo se la scegli. Tutte le ore della finestra,
// anche quelle già passate: è l'ora a cui hai steso davvero (il cerchio interno dice quanto è asciutto adesso), o a cui
// pensi di stendere. Le ore dopo l'ora attuale sono segnate.
function stesaPicker(day) {
  const cur = stesaOggi();
  const hours = [];
  for (let H = day.winStart + 1; H < day.end; H++) hours.push(H);
  if (cur != null && cur > day.winStart && !hours.includes(cur)) hours.push(cur);       // fuori dalla finestra di oggi (non dovrebbe)
  const nowH = Core.nowHourFloat();
  const sel = el('select', { onchange: e => { setStesa(e.target.value === '' ? null : Number(e.target.value)); if (lastRender) render(...lastRender); } },
    el('option', { value: '' }, `alle ${fmtH(day.winStart)} (inizio della finestra)`),
    hours.map(H => el('option', { value: String(H) }, `alle ${fmtH(H)}${H > nowH ? ' (più tardi)' : ''}`)));
  sel.value = cur != null && cur > day.winStart ? String(cur) : '';
  return el('label', { class: 'stesa' }, el('span', {}, 'Calcolato con stesa '), sel);
}
// Only with a later hang time chosen: how much it costs compared to hanging at the start of the window.
function lateLine(day, base) {
  if (!base || day.start === base.start || base.score == null) return null;
  const what = day.lateToday ? 'troppo tardi, restano meno di 3 ore di finestra'
    : `punteggio ${day.score} invece di ${base.score} · ${day.dryAt ? `asciutto verso le ${fmtH(day.dryAt)}` : `asciutto al ${Math.round(day.dryFrac * 100)}% al ritiro (${fmtH(day.end)})`}`;
  return el('div', { class: 'track-eve late' }, `Previsione stendendo alle ${fmtH(day.start)} invece che alle ${fmtH(base.start)}: `, el('b', {}, what));
}
function todayTrack(day) {
  const box = el('div', { class: 'track' });
  box.append(stesaPicker(day));
  if (!day.lateToday) { const dn = dryNowLine(day, dryNowOf(day)); if (dn) box.append(dn); }
  const late = lateLine(day, baseToday);
  if (late) box.append(late);
  const ev = baseToday && eveningVsNow(baseToday);
  if (ev) box.append(ev);
  const c = obsState?.compare, st = obsState?.pick?.main;
  if (c?.lastObs && st) {
    const r = c.rows.find(x => x.key === c.lastObs);
    const o = r.obs, f = r.now;
    const rainToday = c.rain ? c.rain.obs : null;
    box.append(el('div', { class: 'track-obs' },
      el('span', { class: 'src' }, 'OSSERVATO'),
      el('span', {}, `${st.nome} alle ${c.lastObs.slice(11, 16)}: `, el('b', {}, `${fmt(o.T, 1, '°')}, UR ${fmt(o.RH, 0, '%')}`),
        rainToday != null ? `, pioggia oggi ${fmt(rainToday, 1, ' mm')}` : '',
        el('span', { class: 'muted' }, ` · previsto ${fmt(f.T, 1, '°')}, ${fmt(f.RH, 0, '%')}`))));
  }
  box.append(el('a', { class: 'track-link', href: 'confronto.html' }, 'Confronto tra previsioni e meteo osservato →'));
  return box;
}

function plan(day) {
  const parts = [`Stendi alle ${fmtH(day.start)}`];
  if (day.dryAt) parts.push(`asciutto verso le ${fmtH(day.dryAt)}`);
  else parts.push(`asciutto al ~${Math.round(day.dryFrac * 100)}% al tramonto`);
  if (day.rainFrom != null) parts.push(`ritira prima delle ${fmtH(day.rainFrom)} (probabile pioggia)`);
  else parts.push(`ritira entro le ${fmtH(day.end)}`);
  return parts.join(' · ');
}

// Why the day isn't better, in words: rain, humid air, or a load too heavy for the day.
const CAUSE_ICON = { rain: '🌧', humid: '💧', slow: '⏳', both: '🌧💧' };
const CAUSE_SHORT = { rain: 'pioggia', humid: 'umido', slow: 'lento', both: 'pioggia' };
function whyText(day, v) {
  const rain = `pioggia ${pct(day.P)}${day.rainFrom != null ? ` dalle ${fmtH(day.rainFrom)}` : ''}`;
  const left = `al tramonto asciutto al ${Math.round(day.dryFrac * 100)}%`;
  const damp = day.limit === 'humid'
    ? `aria umida${day.rhMean != null ? ` (${Math.round(day.rhMean)}%)` : ''}: ${day.load === 'sintetici' ? 'i capi non arrivano asciutti' : 'il cotone non arriva asciutto'}, ${left}`
    : `${day.load === 'pesante' ? 'capi pesanti, ' : ''}poco sole e vento per finire: ${left}`;
  return { rain, humid: damp, slow: damp, both: `${rain} · ${damp}` }[v.cause] || null;
}
function whyLine(day, v) {
  const t = v.cause ? whyText(day, v) : null;
  return t ? el('div', { class: 'why' }, el('span', { 'aria-hidden': 'true' }, `${CAUSE_ICON[v.cause]} `), t) : null;
}
// When this load won't dry but a lighter one would (before any rain), say so.
const LIGHTER = { pesante: ['misto', 'leggero', 'sintetici'], misto: ['leggero', 'sintetici'], leggero: ['sintetici'], sintetici: [] };
const LOAD_PHRASE = { misto: 'un carico misto asciuga', leggero: 'i capi leggeri asciugano', sintetici: 'i capi sintetici asciugano' };
function hintLine(day, v) {
  if (!['humid', 'slow', 'both'].includes(v.cause) || day.dryFrac >= 0.97 || (day.P ?? 0) >= 0.5 || !day.byLoad) return null;
  const k = (LIGHTER[day.load] || []).find(l => day.byLoad[l]?.dryAt != null && day.byLoad[l].dryAt < (day.rainFrom ?? Infinity));
  if (!k) return null;
  return el('div', { class: 'hint' }, `👉 Invece ${LOAD_PHRASE[k]} entro le ${fmtH(day.byLoad[k].dryAt)}`);
}

// Today: how dry the laundry hung at the chosen hour would be now (observed hours from the station, then forecast).
const dryNowOf = day => Core.dryingNow({ day, compare: obsState?.compare, t: Core.nowHourFloat(), load: loadType, setup: calcSetup(loc) });

// Double ring for today: outside the score, inside how dry the laundry is now (dn from dryNowOf; null = not hung yet).
function doubleRing(day, dn, size = 58) {
  const R = 15.9, r = 11.4, C = 2 * Math.PI * R, c = 2 * Math.PI * r, v = Core.verdict(day);
  const f = dn ? dn.frac : 0, txt = dn ? `${Math.round(f * 100)}%` : '–';
  const svg = `<svg viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--ring-bg)" stroke-width="3"/>
    <circle cx="18" cy="18" r="${R}" fill="none" stroke="var(--c-${v.key})" stroke-width="3" stroke-linecap="round"
      stroke-dasharray="${(C * (day.score ?? 0)) / 100} ${C}" transform="rotate(-90 18 18)"/>
    <circle cx="18" cy="18" r="${r}" fill="none" stroke="var(--ring-bg)" stroke-width="2.4"/>
    <circle cx="18" cy="18" r="${r}" fill="none" stroke="var(--dried)" stroke-width="2.4" stroke-linecap="round"
      stroke-dasharray="${c * f} ${c}" transform="rotate(-90 18 18)"/>
    <text x="18" y="16.2" text-anchor="middle" dominant-baseline="central" font-size="8.5" font-weight="700" fill="currentColor">${day.score ?? '–'}</text>
    <text x="18" y="23" text-anchor="middle" dominant-baseline="central" font-size="5.2" font-weight="600" fill="var(--dried)">${txt}</text></svg>`;
  const s = el('div', { class: 'ring', role: 'img',
    'aria-label': `Punteggio ${day.score ?? 'n.d.'} su 100; ${dn ? `asciutto al ${Math.round(f * 100)}% adesso` : 'non ancora steso'}` });
  s.innerHTML = svg; // static template, numeric values only
  return s;
}
// The line under the hang-time picker that explains the inner ring.
function dryNowLine(day, dn) {
  if (dn == null) {
    return Core.nowHourFloat() < day.start ? el('div', { class: 'dry-now' }, el('i'), `Da stendere alle ${fmtH(day.start)}.`) : null;
  }
  const at = dn.t >= day.end ? `Al ritiro (${fmtH(day.end)})` : `Adesso (${new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' })})`;
  const what = dn.dryAt != null ? `asciutto dalle ${fmtH(dn.dryAt)}` : `asciutto al ${Math.round(dn.frac * 100)}%`;
  const src = dn.obsUntil == null ? 'secondo la previsione'
    : dn.obsUntil >= Math.ceil(dn.t) ? `coi dati osservati a ${obsState?.pick?.main?.nome || 'una stazione vicina'}`
    : `osservato fino alle ${fmtH(dn.obsUntil)}, poi previsto`;
  return el('div', { class: 'dry-now' }, el('i'), `${at}: `, el('b', {}, what), el('span', { class: 'muted' }, ` · ${src}`));
}

function scoreRing(day, size = 48) {
  const score = day.score;
  const r = 15.9, c = 2 * Math.PI * r, v = Core.verdict(day);
  const svg = `<svg viewBox="0 0 36 36" width="${size}" height="${size}" aria-hidden="true">
    <circle cx="18" cy="18" r="${r}" fill="none" stroke="var(--ring-bg)" stroke-width="3.2"/>
    <circle cx="18" cy="18" r="${r}" fill="none" stroke="var(--c-${v.key})" stroke-width="3.2" stroke-linecap="round"
      stroke-dasharray="${(c * (score ?? 0)) / 100} ${c}" transform="rotate(-90 18 18)"/>
    <text x="18" y="18" text-anchor="middle" dominant-baseline="central" font-size="11" font-weight="700" fill="currentColor">${score ?? '–'}</text></svg>`;
  const s = el('div', { class: 'ring', role: 'img', 'aria-label': `Punteggio ${score ?? 'n.d.'} su 100` });
  s.innerHTML = svg; // static template, numeric values only
  return s;
}

function renderDays({ days, best }) {
  const box = $('#days'); box.replaceChildren();
  for (const day of days) {
    const v = Core.verdict(day);
    const card = el('article', { id: `day-${day.date}`, class: `day v-${v.key}${best && day.date === best.date ? ' best' : ''}` });

    card.append(el('header', { class: 'day-head' },
      el('div', {},
        el('h3', {}, dayName(day.date, day.d), ' ', el('span', { class: 'muted' }, dateShort(day.date))),
        el('div', { class: `verdict t-${v.key}` }, day.lateToday ? (day.start > day.winStart ? `Troppo tardi per stendere alle ${fmtH(day.start)}` : 'Troppo tardi per oggi') : v.label),
        day.lateToday ? null : whyLine(day, v),
        day.lateToday ? null : hintLine(day, v)),
      day.lateToday ? null : day.d === 0 ? doubleRing(day, dryNowOf(day)) : scoreRing(day, 48)));
    if (day.d === 0) card.append(todayTrack(day));
    if (day.d === 1 && day.score != null && !eveningActive({ days, best })) {
      card.append(el('button', { type: 'button', class: 'ev-btn', onclick: () => {
        evening.requested = true; evening.error = null; render(...lastRender);
        $('#evening')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      } }, '🔎 Verifica approfondita della previsione per domani'));
    }

    if (!day.lateToday) {
      // ARPAV row
      if (day.arpavDay.length) {
        card.append(el('div', { class: 'arpav' },
          el('span', { class: 'src' }, 'ARPAV'),
          ...day.arpavDay.map(e => el('div', { class: 'arpav-slot', title: e.sky },
            arpavIcon(e.img) ? el('img', { src: arpavIcon(e.img), alt: e.sky, width: 34, height: 34, loading: 'lazy' }) : null,
            el('div', {},
              el('div', { class: 'slot-t' }, e.time === 'am' ? 'Mattina' : e.time === 'pm' ? 'Pomeriggio' : 'Giornata'),
              el('div', { class: 'slot-s' }, e.sky),
              el('div', { class: 'slot-r' }, `Pioggia ${e.rainPerc}%`, e.tmax && !e.tLabel ? ` · ${e.tmin ? e.tmin + '…' : ''}${e.tmax}°` : ''),
              e.att ? el('div', { class: 'slot-a' }, `attendibilità ${e.att.toLowerCase()}`) : null))),
        ));
      } else {
        card.append(el('div', { class: 'arpav none' }, el('span', { class: 'src' }, 'ARPAV'), 'Bollettino ufficiale non ancora disponibile per questo giorno'));
      }

      // metrics
      card.append(el('dl', { class: 'metrics' },
        metric('Prob. pioggia', pct(day.P), day.shares ? sharesText(day.shares) : '–'),
        metric('Temperatura', day.tMax != null ? `${Math.round(day.tMin)}–${Math.round(day.tMax)}°` : '–', 'min–max nella finestra'),
        metric('Modelli con pioggia', day.Pdet != null ? pct(day.Pdet) : '–', `${day.perModel.length} modelli`),
        metric('Asciugatura', day.dryAt ? `entro le ${fmtH(day.dryAt)}` : `${Math.round(day.dryFrac * 100)}%`, `finestra ${fmtH(day.start)}–${fmtH(day.end)}`),
        metric('Umidità', day.rhMean != null ? `${Math.round(day.rhMean)}%` : '–', 'media nella finestra'),
        windMetric(day),
      ));

      const sl = sunLine(day);
      if (sl) card.append(sl);
      card.append(ensembleBox(day));
      card.append(hourStrip(day));
      if (day.conf) card.append(confLine(day));

      // details per model
      const tbl = el('table', { class: 'models' },
        el('thead', {}, el('tr', {}, el('th', {}, 'Modello'), el('th', {}, 'Ris.'), el('th', {}, 'Peso'), el('th', {}, 'Pioggia (mm)'), el('th', {}, 'Asciug.'), el('th', {}, 'Raffica'))),
        el('tbody', {}, [...day.perModel].sort((a, b) => b.w - a.w).map(m => el('tr', {},
          el('td', {}, m.name), el('td', {}, m.res), el('td', {}, m.w.toFixed(1).replace('.', ',')), el('td', {}, m.rainSum.toFixed(1)),
          el('td', {}, `${Math.round(m.dryFrac * 100)}%`),
          el('td', {}, `${Math.round(m.gustMax)} km/h`)))));
      card.append(el('details', {}, el('summary', {}, 'Dettaglio modello per modello'), el('div', { class: 'tbl-wrap' }, tbl)));
    }
    box.append(card);
  }
}

// Prevailing wind: arrow pointing downwind, sector it blows from, mean speed; gusts underneath.
// With the balcony/garden side set, also whether it blows onto the laundry or it is sheltered.
const SECTORS = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
function windMetric(day) {
  const gust = day.gust != null ? `raffiche fino a ${Math.round(day.gust)} km/h` : '';
  if (day.windSpeed == null) return metric('Vento', '–', gust);
  const spd = `${Math.round(day.windSpeed)} km/h`;
  const variable = day.windDir == null || day.windSteady < 0.5 || day.windSpeed < 5;
  if (variable) return metric('Vento', `${spd} variabile`, gust);
  const from = SECTORS[Math.round(day.windDir / 45) % 8];
  const arrow = el('span', { class: 'wind-arrow', 'aria-hidden': 'true', style: `transform:rotate(${Math.round(day.windDir + 180)}deg)` }, '↑');
  const value = el('span', {}, arrow, ` da ${from} · ${spd}`);
  const site = Core.SITES[setup.site];
  const x = Core.windExposure(day.windSpeed, day.windDir, site, setup.facing);
  const side = !setup.facing || x === 1 ? null
    : x > 1.1 ? (site.facade ? 'soffia sul tuo balcone' : 'arriva dal lato libero')
    : x < 0.9 ? (site.facade ? 'balcone sottovento, al riparo' : 'la casa ripara lo stendino') : null;
  return metric('Vento', value, [side, gust].filter(Boolean).join(' · '));
}

function metric(label, value, hint) {
  return el('div', { class: 'metric' }, el('dt', {}, label), el('dd', {}, value), el('small', {}, hint));
}

function hourStrip(day) {
  const maxRate = 0.15; // mm/h → full bar
  const strip = el('div', { class: 'strip', 'aria-label': 'Velocità di asciugatura e probabilità di pioggia orarie' });
  day.hours.forEach(({ H }, k) => {
    const r = day.meanRates[k], p = day.hourlyP[k];
    const hgt = r == null ? 0 : Math.min(100, (r / maxRate) * 100);
    strip.append(el('div', { class: 'hr', title: `${fmtH(H)}–${fmtH(H + 1)}: asciugatura ${r?.toFixed(2) ?? '–'} mm/h, pioggia ${pct(p)}` },
      el('div', { class: 'hr-rain', style: `opacity:${p == null ? 0 : Math.max(0.08, p)}` }, p != null && p >= 0.2 ? `${Math.round(p * 100)}` : ''),
      el('div', { class: 'hr-bar' }, el('div', { style: `height:${hgt}%` })),
      el('div', { class: 'hr-h' }, String(H))));
  });
  return el('div', {}, strip, el('div', { class: 'legend' },
    el('span', {}, el('i', { class: 'lg-dry' }), 'velocità di asciugatura'), el('span', {}, el('i', { class: 'lg-rain' }), 'prob. pioggia %')));
}

function renderArpavText(arpav, inVeneto) {
  const box = $('#arpav-text'); box.replaceChildren();
  if (!inVeneto) { box.hidden = false; box.append(el('p', { class: 'muted' }, 'ARPAV copre solo il Veneto: per questa località si usano solo i modelli.')); return; }
  if (!arpav?.text) { box.hidden = true; return; }
  box.hidden = false;
  const t = arpav.text, today = Core.todayYMD();
  box.append(el('div', { class: 'ab-head' },
    el('span', { class: 'src' }, 'ARPAV · PREVISIONE UFFICIALE'),
    el('h2', {}, t.name),
    el('p', { class: 'muted small' }, [t.title, arpav.updated ? `aggiornamento ${arpav.updated}` : null].filter(Boolean).join(' · '))));
  if (t.avviso) box.append(el('div', { class: 'ab-alert' }, el('b', {}, '⚠ Avviso: '), t.avviso));
  if (t.fenomeni) box.append(el('div', { class: 'ab-alert warn' }, el('b', {}, 'Fenomeni particolari: '), t.fenomeni));
  if (t.evol) box.append(el('div', { class: 'ab-evol' }, el('h3', {}, 'Situazione generale'), el('p', {}, t.evol)));

  let shown = 0;
  for (const g of t.days) {
    if (g.date && g.date < today) continue;                     // yesterday's afternoon slot
    const d = g.date ? Math.round((Date.parse(g.date) - Date.parse(today)) / 864e5) : null;
    const secs = g.sections || [];
    const lead = secs[0];
    const det = el('details', { class: 'ab-day' });
    if (shown++ < 2) det.open = true;
    det.append(el('summary', {},
      el('div', { class: 'ab-sum' },
        el('span', { class: 'ab-dayname' }, g.date ? `${dayName(g.date, d)} ${dateShort(g.date)}` : g.data),
        g.attendibilita ? el('span', { class: `badge ${reliabilityClass(g.attendibilita)}` }, `Attendibilità ${g.attendibilita.toLowerCase()}`) : null),
      lead ? el('div', { class: 'ab-preview' }, lead.text) : null));
    if (g.maps?.length) {
      det.append(el('div', { class: 'ab-maps' }, g.maps.map(m => el('a', { href: m.src, target: '_blank', rel: 'noopener' },
        el('img', { src: m.src, alt: `Mappa ARPAV ${m.caption}`, loading: 'lazy' }),
        el('span', {}, m.caption.replace(/^\d+\s+\S+\s*/, '') || 'mappa')))));
    }
    det.append(el('dl', { class: 'ab-secs' }, secs.map(sx => el('div', { class: 'ab-sec' },
      el('dt', {}, el('span', { class: 'ab-ico', 'aria-hidden': 'true' }, sectionIcon(sx.label)), shortLabel(sx.label)),
      el('dd', {}, sx.text)))));
    if (g.previsore) det.append(el('p', { class: 'muted small' }, `Previsore: ${g.previsore}`));
    box.append(det);
  }
}

function sectionIcon(label) {
  const l = label.toLowerCase();
  if (/precip/.test(l)) return '🌧';
  if (/temperat/.test(l)) return '🌡';
  if (/vent/.test(l)) return '💨';
  if (/mare/.test(l)) return '🌊';
  if (/neve|zero termico/.test(l)) return '❄';
  return '🌤';
}
const shortLabel = l => (/^tendenza/i.test(l) ? 'Tendenza' : /^previsione/i.test(l) ? 'Previsione' : l || 'Previsione');
const reliabilityClass = a => (/ottima|buona|alta/i.test(a) ? 'ok' : /discreta|media/i.test(a) ? 'mid' : 'low');

// Sticky top bar: the 5 days with their scores, always visible.
function renderDayBar({ days, best }) {
  const bar = $('#daybar'); bar.replaceChildren();
  for (const day of days) {
    const v = day.lateToday ? { key: 'na' } : Core.verdict(day);
    const isBest = best && day.date === best.date;
    const label = day.d === 0 ? 'Oggi' : day.d === 1 ? 'Domani' : shortWeekday(day.date);
    bar.append(el('button', {
      type: 'button', class: `db-item v-${v.key}${isBest ? ' best' : ''}`,
      'aria-label': `${label} ${dateShort(day.date)}: punteggio ${day.lateToday ? 'non disponibile' : day.score}`,
      onclick: () => document.getElementById(`day-${day.date}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
    },
      el('span', { class: 'db-day' }, label),
      el('span', { class: 'db-date' }, dateShort(day.date)),
      el('span', { class: 'db-score' }, day.lateToday || day.score == null ? '–' : String(day.score)),
      el('span', { class: 'db-best' }, isBest ? '★ migliore'
        : (v.key === 'iffy' || v.key === 'bad') && v.cause ? `${CAUSE_ICON[v.cause]} ${CAUSE_SHORT[v.cause]}` : ' ')));
  }
}
const shortWeekday = ymd => { const [y, m, d] = ymd.split('-').map(Number); const s = new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('it-IT', { weekday: 'short', timeZone: 'UTC' }); return s.charAt(0).toUpperCase() + s.slice(1).replace('.', ''); };

// Ensemble box: one dot per scenario, blue = rain while the laundry is out.
function ensembleBox(day) {
  const box = el('div', { class: 'ens' });
  if (day.Pens == null) {
    box.append(el('div', { class: 'ens-head' }, el('b', {}, 'Ensemble'), el('span', { class: 'muted' }, ' non disponibile per questo giorno')));
    return box;
  }
  const head = day.nWet === 0 ? `Nessuno dei ${day.nMem} scenari prevede pioggia`
    : day.nWet === day.nMem ? `Tutti i ${day.nMem} scenari prevedono pioggia`
    : `${day.nWet} scenari su ${day.nMem} prevedono pioggia`;
  box.append(el('div', { class: 'ens-head' },
    el('div', {}, el('div', { class: 'ens-kicker' }, 'ENSEMBLE · SCENARI POSSIBILI'), el('b', {}, head),
      el('div', { class: 'ens-sub' }, 'probabilità pesata per affidabilità del sistema a questa scadenza')),
    el('span', { class: `ens-pct ${day.Pens >= 0.5 ? 'hi' : day.Pens >= 0.2 ? 'mid' : 'lo'}` }, pct(day.Pens))));
  for (const src of day.ensBy) {
    const dots = el('div', { class: 'dots', 'aria-hidden': 'true' });
    for (let i = 0; i < src.n; i++) dots.append(el('i', { class: i < src.wet ? 'wet' : '' }));
    box.append(el('div', { class: 'ens-row' },
      el('span', { class: 'ens-src' }, src.name, el('small', {}, `${src.wet}/${src.n} · peso ${Math.round(src.wn * 100)}%`)), dots));
  }
  let amount = '';
  if (day.wetMeanMm != null) {
    const mm = day.wetMeanMm;
    const kind = mm < 1 ? 'qualche goccia' : mm < 5 ? 'pioggia debole' : mm < 15 ? 'pioggia moderata' : 'pioggia forte';
    amount = ` Negli scenari piovosi cadono in media ${mm.toFixed(1).replace('.', ',')} mm (${kind}).`;
  }
  box.append(el('p', { class: 'ens-note' },
    el('span', { class: 'legend-dot wet' }), 'pioggia mentre il bucato è steso  ',
    el('span', { class: 'legend-dot' }), 'asciutto.', amount));
  box.append(el('details', { class: 'ens-why' }, el('summary', {}, 'Cos’è un ensemble?'),
    el('p', {}, 'Invece di una sola previsione, i centri meteo fanno girare lo stesso modello decine di volte, ' +
      'ogni volta con condizioni iniziali leggermente diverse, per tener conto dell’incertezza. Ogni pallino è uno di questi scenari: ' +
      'blu se piove (≥0,3 mm) durante la finestra di stesura.'),
    el('p', {}, 'Per oggi e domani pesano di più gli ensemble ad alta risoluzione (ICON-D2 del servizio tedesco, ICON-CH1/CH2 di MeteoSvizzera, 1–2 km), ' +
      'che descrivono meglio rilievi, nebbie e rovesci locali; dal terzo giorno pesa di più l’ensemble ECMWF, il più affidabile a medio termine. ' +
      'La percentuale è la media pesata delle probabilità dei singoli sistemi.')));
  return box;
}

function sharesText(sh) {
  const p = [];
  if (sh.arpav) p.push(`ARPAV ${Math.round(sh.arpav * 100)}%`);
  if (sh.ens) p.push(`ens. ${Math.round(sh.ens * 100)}%`);
  if (sh.det) p.push(`modelli ${Math.round(sh.det * 100)}%`);
  return p.join(' · ');
}

function confLine(day) {
  const notes = [...(day.confNotes || [])];
  if (day.lamShare > 0.5 && day.d <= 1) notes.push('modelli ad alta risoluzione');
  if (day.fogArpav) notes.push('prevista nebbia/nubi basse');
  const line = el('div', { class: `conf c-${day.conf}` }, el('b', {}, `Affidabilità ${day.conf}`), notes.length ? ` · ${notes.join(' · ')}` : '');
  if (day.jump != null && day.jump >= 0.2) {
    line.append(el('div', { class: 'conf-jump' },
      `Ieri i modelli davano pioggia nel ${pct(day.PdetPrev)} dei casi, oggi nel ${pct(day.Pdet)}: previsione in evoluzione, ricontrolla più tardi.`));
  }
  return line;
}

// Load type selector (changes the amount of water to evaporate)
function renderLoadPicker() {
  const box = $('#load'); if (!box) return;
  box.replaceChildren(el('span', { class: 'load-l' }, 'Bucato:'),
    ...Object.entries(Core.LOADS).map(([k, v]) => el('button', {
      type: 'button', class: k === loadType ? 'on' : '', 'aria-pressed': String(k === loadType), title: v.desc,
      onclick: () => { loadType = k; store.set(LS_LOAD, k); if (lastRender) render(...lastRender); },
    }, v.label)));
}

// "Come stendi" panel: where and how the laundry is hung, spin speed. Stored locally.
const FACING_NAMES = { N: 'Nord', NE: 'Nord-est', E: 'Est', SE: 'Sud-est', S: 'Sud', SO: 'Sud-ovest', O: 'Ovest', NO: 'Nord-ovest' };
function renderSetup() {
  const box = $('#setup'); if (!box) return;
  const site = Core.SITES[setup.site];
  const change = (k, v) => { setup = sanitizeSetup({ ...setup, [k]: v }); store.set(LS_SETUP, setup); if (lastRender) render(...lastRender); };
  const select = (label, key, options, hint) => {
    const sel = el('select', { onchange: e => change(key, key === 'rpm' ? Number(e.target.value) : e.target.value || null) },
      options.map(([v, t]) => el('option', { value: v ?? '' }, t)));
    sel.value = setup[key] ?? '';
    return el('label', {}, el('span', {}, label), sel, hint ? el('small', { class: 'muted' }, hint) : null);
  };
  const summary = [site.label + (setup.facing ? (site.facade ? ` ${setup.facing}` : `, lato ${setup.facing} della casa`) : ''), Core.SPACINGS[setup.spacing].label.toLowerCase(), `${setup.rpm} giri`];
  if (orizzonte.at(loc)) summary.push('ostacoli misurati');
  const open = box.querySelector('details')?.open ?? false;
  const det = el('details', {},
    el('summary', {}, el('span', { class: 'load-l' }, 'Come stendi: '), summary.join(' · ')),
    el('div', { class: 'setup-grid' },
      select('Dove', 'site', Object.entries(Core.SITES).map(([k, v]) => [k, v.label]), site.desc),
      site.facade
        ? select('Il balcone è rivolto a', 'facing', [[null, 'Non so'], ...Object.keys(Core.FACINGS).map(k => [k, FACING_NAMES[k]])],
          'decide quando arriva il sole e quanto vento prende')
        : select('Lo stendino è sul lato della casa', 'facing', [[null, 'Lontano da edifici'], ...Object.keys(Core.FACINGS).map(k => [k, FACING_NAMES[k]])],
          'col sole o il vento dietro la casa, lo stendino è in ombra o al riparo'),
      select('Stendino', 'spacing', Object.entries(Core.SPACINGS).map(([k, v]) => [k, v.label]), 'i capi interni ricevono meno sole e vento'),
      select('Centrifuga', 'rpm', Core.RPMS.map(r => [r, `${r} giri/min`]), 'più giri, meno acqua da asciugare'),
      obstaclesRow()));
  det.open = open;
  box.replaceChildren(det);
}

// Obstacles around the rack (palazzi, alberi) measured with the camera on orizzonte.html: state and link.
function obstaclesRow() {
  const o = orizzonte.get(), here = o && orizzonte.distKm(o, loc) <= HZ_RADIUS_KM;
  const link = (t) => el('a', { href: 'orizzonte.html' }, t);
  let txt, act;
  if (!o) { txt = 'non misurati'; act = link('📷 Misurali con la fotocamera'); }
  else if (!here) { txt = `misurati a ${o.nome}, non qui`; act = link('📷 Misura qui'); }
  else if (o.attivo === false) { txt = `misurati il ${dateShort(o.data)}, ma non usati`; act = link('Vedi'); }
  else { txt = `misurati il ${dateShort(o.data)}, usati nel calcolo`; act = link('Vedi o rifai'); }
  return el('div', { class: 'setup-hz' }, el('span', {}, el('b', {}, 'Palazzi e alberi attorno: '), txt), act,
    el('small', { class: 'muted' }, 'quanto sole arriva davvero allo stendino; le immagini non lasciano il telefono'));
}

// When the direct sun reaches the rack on a clear day, with the measured obstacles (day cards; only with a measurement).
function sunLine(day) {
  const hz = orizzonte.at(loc);
  if (!hz || day.sunrise == null) return null;
  const solarNoon = (day.sunrise + day.sunset) / 2;
  const t = Core.directSunSpans({ hz, date: day.date, lat: loc.lat, solarNoon, start: day.start, end: day.end, setup });
  const spans = t.spans.map(s => `${fmtHM(s.from)}–${fmtHM(s.to)}${s.kind === 'filtrato' ? ' in parte' : ''}`);
  return el('div', { class: 'sun-line' }, '☀ ', el('b', {}, 'Sole diretto sullo stendino'), ' (se sereno): ',
    spans.length ? spans.join(', ') : 'mai, per gli ostacoli attorno', el('span', { class: 'muted' }, ` · ${fmtDur(t.sole + 0.5 * t.filtrato)}`));
}

// ---------------- location UI ----------------
function setupLocationUI() {
  const panel = $('#loc-panel');
  $('#change-loc').addEventListener('click', () => { panel.hidden = !panel.hidden; if (!panel.hidden) $('#q').focus(); });
  $('#refresh').addEventListener('click', () => load());

  const sel = $('#zone-sel');
  sel.append(el('option', { value: '' }, 'Automatica (la più vicina)'), ...Core.ZONES.map(z => el('option', { value: z.id }, `${z.id}. ${z.name}`)));
  sel.value = loc.zoneId || '';
  sel.addEventListener('change', () => { loc.zoneId = sel.value ? Number(sel.value) : null; store.set(LS_LOC, loc); load(); });

  $('#gps').addEventListener('click', () => {
    if (!navigator.geolocation) return setStatus('Geolocalizzazione non disponibile in questo browser.', true);
    setStatus('Rilevamento posizione…');
    navigator.geolocation.getCurrentPosition(async pos => {
      const { latitude: lat, longitude: lon } = pos.coords;
      loc = { name: `La mia posizione (${lat.toFixed(3)}, ${lon.toFixed(3)})`, lat, lon, zoneId: loc.zoneId };
      store.set(LS_LOC, loc); panel.hidden = true; load();
    }, err => setStatus(`Errore di posizione: ${err.message}. Su Android la pagina deve essere aperta via https o localhost, e Firefox deve avere il permesso di posizione.`, true),
    { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
  });

  let timer;
  $('#q').addEventListener('input', e => {
    clearTimeout(timer);
    const q = e.target.value.trim();
    const list = $('#results');
    if (q.length < 2) { list.replaceChildren(); return; }
    timer = setTimeout(async () => {
      try {
        const r = await getJSON(`${OM_GEO}?${new URLSearchParams({ name: q, count: 8, language: 'it', countryCode: 'IT' })}`);
        list.replaceChildren(...(r.results || []).map(p => el('li', {}, el('button', {
          type: 'button',
          onclick: () => {
            loc = { name: p.name, lat: p.latitude, lon: p.longitude, zoneId: null };
            sel.value = ''; store.set(LS_LOC, loc); panel.hidden = true; e.target.value = ''; list.replaceChildren(); load();
          },
        }, p.name, el('span', { class: 'muted' }, ` ${[p.admin3, p.admin2, p.admin1].filter(Boolean).join(', ')}`)))));
        if (!r.results) list.append(el('li', { class: 'muted' }, 'Nessuna località trovata'));
      } catch { list.replaceChildren(el('li', { class: 'muted' }, 'Ricerca non riuscita (offline?)')); }
    }, 300);
  });
}

// Back from orizzonte.html (page restored from the back-forward cache): the obstacles may have changed.
addEventListener('pageshow', e => { if (e.persisted && lastRender) render(...lastRender); });

// ---------------- boot ----------------
setupLocationUI();
load();
scheduleRefresh();
