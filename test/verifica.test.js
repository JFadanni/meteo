// Tests for the forecast-vs-observed comparison and the evening check. Run with: node test/verifica.test.js
'use strict';
const Core = require('../core.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}

// ---- time helpers ----
check('20:00 in winter = 19:00 UTC', Core.localToUTC('2026-11-29', 20).toISOString() === '2026-11-29T19:00:00.000Z');
check('20:00 in summer = 18:00 UTC', Core.localToUTC('2026-07-31', 20).toISOString() === '2026-07-31T18:00:00.000Z');
check('24:00 on the last day of the month', Core.localToUTC('2026-11-30', 24).toISOString() === '2026-11-30T23:00:00.000Z');
const dl = Core.localToUTC('2026-11-29', 20);
check('ICON-2I: 12 UTC run available at 20:00', Core.isoRun(Core.runAvailableAt('italia_meteo_arpae_icon_2i', dl)) === '2026-11-29T12:00');
check('ICON-D2: 15 UTC run available at 20:00', Core.isoRun(Core.runAvailableAt('icon_d2', dl)) === '2026-11-29T15:00');
check('fallback goes one run back', Core.isoRun(Core.runAvailableAt('icon_d2', dl, 1)) === '2026-11-29T12:00');

// ---- synthetic forecast for today (2026-11-30) and tomorrow ----
const NOW = new Date('2026-11-30T08:00:00Z');       // 09:00 local
const keys = [];
for (const d of ['2026-11-30', '2026-12-01', '2026-12-02']) for (let h = 0; h < 24; h++) keys.push(`${d}T${String(h).padStart(2, '0')}:00`);
const sunJson = { daily: { time: ['2026-11-30', '2026-12-01', '2026-12-02'], sunrise: ['2026-11-30T07:30', '2026-12-01T07:31', '2026-12-02T07:32'],
  sunset: ['2026-11-30T16:30', '2026-12-01T16:30', '2026-12-02T16:30'] } };
const lat = 45.4;
function sky(k) {                                      // a sunny, dry late-November day
  const h = Number(k.slice(11, 13)), s = Math.max(0, Math.sin(Math.PI * (h - 7.5) / 9));
  return { T: 3 + 7 * s, RH: 85 - 35 * s, ghi: 350 * s, dni: 650 * s, dif: 60 * s, wind: 8, cc: 5, P: 0 };
}
function detJson(models, tweak = () => ({})) {
  const hourly = { time: keys };
  for (const id of models) {
    const vals = keys.map(k => ({ ...sky(k), ...tweak(k, id) }));
    hourly[`temperature_2m_${id}`] = vals.map(v => v.T);
    hourly[`relative_humidity_2m_${id}`] = vals.map(v => v.RH);
    hourly[`vapour_pressure_deficit_${id}`] = vals.map(() => null);
    hourly[`precipitation_${id}`] = vals.map(v => v.P);
    hourly[`wind_speed_10m_${id}`] = vals.map(v => v.wind);
    hourly[`wind_direction_10m_${id}`] = vals.map(() => 60);
    hourly[`wind_gusts_10m_${id}`] = vals.map(() => 20);
    hourly[`shortwave_radiation_${id}`] = vals.map(v => v.ghi);
    hourly[`direct_normal_irradiance_${id}`] = vals.map(v => v.dni);
    hourly[`diffuse_radiation_${id}`] = vals.map(v => v.dif);
    hourly[`cloud_cover_${id}`] = vals.map(v => v.cc);
  }
  return { hourly };
}
const MODS = ['meteoswiss_icon_ch1', 'italia_meteo_arpae_icon_2i', 'icon_d2', 'ecmwf_ifs'];
const det = Core.parseDeterministic(detJson(MODS));
const res = Core.analyse({ det, sun: sunJson, lat, now: NOW, load: 'leggero', setup: { site: 'aperto', spacing: 'normale' } });
const tomorrow = res.days[1];
check('synthetic tomorrow is a good drying day', tomorrow.score >= 50, `score ${tomorrow.score}, dryFrac ${tomorrow.dryFrac.toFixed(2)}`);

// ---- today: hung at the start of the window, whatever the hour (a later hang time only if chosen) ----
const at = h => new Date(Date.UTC(2026, 10, 30, h - 1));   // h ora italiana (inverno) del 30/11
const today = (h, stesa) => Core.analyse({ det, sun: sunJson, lat, now: at(h), load: 'leggero', setup: { site: 'aperto', spacing: 'normale' }, stesa });
const t9 = today(9).days[0], t14 = today(14).days[0], t20 = today(20).days[0];
check('oggi alle 9: finestra dalle 9 (alba 7:30 + 1,5 h)', t9.start === 9 && t9.winStart === 9);
check('oggi alle 14 e alle 20: stessa finestra e stesso punteggio delle 9', t14.start === 9 && t20.start === 9 && t14.score === t9.score && t20.score === t9.score && t14.dryAt === t9.dryAt,
  `${t9.score} / ${t14.score} / ${t20.score}`);
check('oggi alle 9 non è ancora iniziata, alle 14 sì', !t9.started && t14.started);
check('giorno migliore alle 9: può essere oggi', today(9).best?.d === 0, `migliore d=${today(9).best?.d}`);
check('giorno migliore alle 14: non più oggi (ora di stesa passata)', today(14).best && today(14).best.d !== 0, `migliore d=${today(14).best?.d}`);
const s13 = today(12, 13), s13d = s13.days[0];
check('stesa scelta alle 13: finestra dalle 13, punteggio più basso', s13d.start === 13 && s13d.winStart === 9 && s13d.score < t9.score && !s13d.started,
  `${s13d.score} invece di ${t9.score}`);
check('stesa scelta alle 13, alle 12: oggi resta tra i giorni consigliabili', !s13d.started && s13.best && (s13.best.d === 0 || s13.best.score > s13d.score),
  `migliore d=${s13.best?.d} (${s13.best?.score}), oggi ${s13d.score}`);
check('stesa scelta alle 14 (fine finestra 16): troppo tardi', today(12, 14).days[0].lateToday && today(12, 14).days[0].score == null);
check('stesa prima dell’inizio o non intera: ignorata', today(12, 8).days[0].start === 9 && today(12, 10.5).days[0].start === 9);
check('stesa vale solo per oggi', s13.days[1].start === s13.days[1].winStart);

// ---- mergeRuns: single-model responses → multi-model ----
const single = id => ({ id, json: { hourly: { time: keys.slice(10, 40), ...Object.fromEntries(Core.HOURLY_VARS.map(v => [v, keys.slice(10, 40).map(() => 1)])) } } });
const merged = Core.mergeRuns([single('icon_d2'), { id: 'ecmwf_ifs', json: { hourly: { time: keys.slice(0, 20), temperature_2m: keys.slice(0, 20).map(() => 2) } } }]);
check('mergeRuns: union of times', merged.hourly.time.length === 40 && merged.hourly.time[0] === keys[0]);
check('mergeRuns: values aligned by time', merged.hourly.temperature_2m_icon_d2[10] === 1 && merged.hourly.temperature_2m_icon_d2[9] === null && merged.hourly.temperature_2m_ecmwf_ifs[19] === 2);

// ---- stations (chosen by tools/archivia.py; the app uses the distance with the height rule) ----
const dPlain = Core.stationDistance({ lat: 45.3972, lon: 11.8455, z: 11 }, 45.36, 11.70, 20);
const dHill = Core.stationDistance({ lat: 45.3556, lon: 11.6894, z: 465 }, 45.36, 11.70, 20);
check('a hill station 450 m higher counts as farther than a plain one (10 m = 1 km)', dHill.dKm < dPlain.dKm && dHill.eff > dPlain.eff,
  `collina ${dHill.dKm.toFixed(1)} km → ${dHill.eff.toFixed(1)}, pianura ${dPlain.dKm.toFixed(1)} km → ${dPlain.eff.toFixed(1)}`);
check('wind at 5 m → 10 m: ×1.18, and m/s → km/h', Math.abs(Core.windTo10m(1, 5) - 3.6 * 1.177) < 0.02);

// ---- compareToday: observations 1 °C colder and 10 % more humid than forecast ----
const obsSt = { main: { id: 234, time: keys.slice(0, 16), T: keys.slice(0, 16).map(k => sky(k).T - 1), RH: keys.slice(0, 16).map(k => sky(k).RH + 10), P: keys.slice(0, 16).map(() => 0) },
  sun: { id: 111, time: keys.slice(0, 16), SW: keys.slice(0, 16).map(k => sky(k).ghi) }, wind: null };
const obs = Core.obsByHour(obsSt);
const NOW15 = new Date('2026-11-30T14:30:00Z');
const cmp = Core.compareToday({ obs, det, evening: det, sun: sunJson, lat, load: 'leggero', setup: { site: 'aperto' }, now: NOW15 });
check('bias T ≈ +1 (forecast warmer)', Math.abs(cmp.stats.T.now.bias - 1) < 0.01, cmp.stats.T.now.bias.toFixed(2));
check('bias RH ≈ −10 (forecast drier)', Math.abs(cmp.stats.RH.eve.bias + 10) < 0.01, cmp.stats.RH.eve.bias.toFixed(1));
check('last observed hour', cmp.lastObs === '2026-11-30T15:00');
check('observed drying slower than forecast (colder, more humid)', cmp.drying.obs.dryFrac <= cmp.drying.now.dryFrac,
  `obs ${cmp.drying.obs.dryFrac.toFixed(2)} vs forecast ${cmp.drying.now.dryFrac.toFixed(2)}`);
check('forecast drying cut at the last observed hour', cmp.drying.now.until === cmp.drying.obs.until, `${cmp.drying.now.until} / ${cmp.drying.obs.until}`);

// ---- com'è andata: punteggio dai dati osservati, solo a finestra completa ----
check('punteggio: stessa formula per previsione e osservato (scoreOf)', t9.score === Core.scoreOf({ dryFrac: t9.dryFrac, P: t9.P, gust: t9.gust, damp: t9.fogArpav || t9.rhMean > 92 }));
check('osservato fino alle 15, finestra fino alle 16: ancora niente esito', Core.observedDay(cmp) === null);
const obsUpTo = (n, rainAt = null) => Core.obsByHour({ main: { id: 234, time: keys.slice(0, n), T: keys.slice(0, n).map(k => sky(k).T - 1), RH: keys.slice(0, n).map(k => sky(k).RH + 10),
  P: keys.slice(0, n).map(k => (k.slice(11, 13) === rainAt ? 0.6 : 0)) }, sun: { id: 111, time: keys.slice(0, n), SW: keys.slice(0, n).map(k => sky(k).ghi) }, wind: null });
const sera = { det, sun: sunJson, lat, load: 'leggero', setup: { site: 'aperto' }, now: new Date('2026-11-30T19:30:00Z') };
const cmpSera = Core.compareToday({ ...sera, obs: obsUpTo(20) });
const od = Core.observedDay(cmpSera);
check('la sera (osservato fino alle 19): esito su tutta la finestra 9–16', od && od.start === 9 && od.end === 16 && od.P === 0 && od.dryFrac === cmpSera.drying.obs.dryFrac,
  od && `punteggio ${od.score}, ${od.dryAt != null ? `asciutto alle ${od.dryAt}` : `${od.dryFrac}`}`);
check('esito: punteggio con la stessa formula (pioggia 0)', od.score === Core.scoreOf({ dryFrac: od.dryFrac, P: 0, damp: od.rhMean > 92 }));
const odWet = Core.observedDay(Core.compareToday({ ...sera, obs: obsUpTo(20, '12') }));
check('pioggia osservata nella finestra (0,6 mm) → punteggio 0', odWet.P === 1 && odWet.score === 0 && Math.abs(odWet.rain - 0.6) < 1e-9);
const odDry = Core.observedDay(Core.compareToday({ ...sera, obs: obsUpTo(20, '07') }));
check('pioggia prima della finestra: non conta', odDry.P === 0 && odDry.rain === 0);
const obsGap = obsUpTo(20); obsGap.get('2026-11-30T13:00').P = undefined; delete obsGap.get('2026-11-30T13:00').P;
const odGap = Core.observedDay(Core.compareToday({ ...sera, obs: obsGap }));
check('un’ora senza pioggia nella finestra: asciugatura sì, pioggia e punteggio no', odGap && odGap.dryFrac === od.dryFrac && odGap.rain === null && odGap.P === null && odGap.score === null);
const cmp11 = Core.compareToday({ ...sera, obs: obsUpTo(20), stesa: 11 });
check('confronto con stesa alle 11: finestra 11–16, asciugatura dalle 11', cmp11.window.start === 11 && cmp11.window.winStart === 9 && cmp11.drying.obs.steps[0].H === 11 &&
  Core.observedDay(cmp11).dryFrac <= od.dryFrac + 1e-9);
const eve11 = Core.analyse({ det, sun: sunJson, lat, now: NOW, load: 'leggero', setup: { site: 'aperto' }, stesa: 11, stesaDate: '2026-12-01' });
check('stesa per un altro giorno (previsione di ieri sera per oggi)', eve11.days[1].start === 11 && eve11.days[0].start === 9);

// ---- asciutto adesso (cerchio interno della home) ----
const dnArgs = { day: t14, load: 'pesante', setup: { site: 'aperto', spacing: 'normale' } };
check('prima dell’ora di stesa: niente', Core.dryingNow({ ...dnArgs, t: 8.5 }) === null && Core.dryingNow({ ...dnArgs, t: 9 }) === null);
const dn = t => Core.dryingNow({ ...dnArgs, t });
check('cresce con le ore', dn(10.5).frac < dn(12).frac && dn(12).frac <= dn(14.5).frac, [10.5, 12, 14.5].map(t => dn(t).frac.toFixed(2)).join(' → '));
check('dentro l’ora: interpolato fra le due ore intere', dn(11.5).frac > dn(11).frac && dn(11.5).frac < dn(12).frac);
const endDn = dn(20), curve = Core.dryingCurve(t14.hours.map(({ H }, k) => ({ H, E: t14.meanRates[k], rhs: t14.meanRHs[k] })), { ...Core.DEFAULT_SETUP, ...dnArgs.setup, load: 'pesante' });
check('dopo il ritiro: fermo alla fine della finestra, come la previsione del giorno', endDn.t === 16 && Math.abs(endDn.frac - (curve.dryAt != null ? 1 : curve.dryFrac)) < 1e-9 && endDn.obsUntil === null,
  `${endDn.frac.toFixed(3)} / ${curve.dryFrac.toFixed(3)}`);
const dnObs = Core.dryingNow({ ...dnArgs, t: 14.5, compare: cmp });
check('con le osservazioni (fino alle 15): usate per le ore già passate', dnObs.obsUntil === 15 && dnObs.frac <= dn(14.5).frac + 1e-9,
  `oss ${dnObs.frac.toFixed(2)} / prev ${dn(14.5).frac.toFixed(2)}`);
const dnMix = Core.dryingNow({ ...dnArgs, t: 15.5, compare: Core.compareToday({ obs: obsUpTo(13), det, sun: sunJson, lat, load: 'pesante', setup: { site: 'aperto' }, now: NOW15 }) });
check('osservato fino alle 12, poi previsione', dnMix.obsUntil === 12, `obsUntil ${dnMix.obsUntil}`);
check('ora di stesa scelta: si parte da lì', Core.dryingNow({ ...dnArgs, day: s13d, t: 13.5 }).frac < dn(13.5).frac);

// ---- evening check ----
function ensJson(nMem, wetShare) {                    // ICON-D2-EPS-like members: dry, or rain all afternoon
  const hourly = { time: keys };
  for (let m = 0; m < nMem; m++) {
    const sfx = m === 0 ? '_icon_d2_eps' : `_member${String(m).padStart(2, '0')}_icon_d2_eps`;
    const wet = m < nMem * wetShare;
    const vals = keys.map(k => { const v = sky(k), h = Number(k.slice(11, 13)); return wet && h >= 12 ? { ...v, P: 0.8, RH: 95, ghi: 30, dni: 0, dif: 30, cc: 100 } : v; });
    hourly[`temperature_2m${sfx}`] = vals.map(v => v.T);
    hourly[`relative_humidity_2m${sfx}`] = vals.map(v => v.RH);
    hourly[`precipitation${sfx}`] = vals.map(v => v.P);
    hourly[`wind_speed_10m${sfx}`] = vals.map(v => v.wind);
    hourly[`wind_direction_10m${sfx}`] = vals.map(() => 60);
    hourly[`shortwave_radiation${sfx}`] = vals.map(v => v.ghi);
    hourly[`direct_normal_irradiance${sfx}`] = vals.map(v => v.dni);
    hourly[`diffuse_radiation${sfx}`] = vals.map(v => v.dif);
    hourly[`cloud_cover${sfx}`] = vals.map(v => v.cc);
  }
  return { hourly };
}
const parsedAgree = Core.parseEnsembleFull(ensJson(20, 0));
check('parseEnsembleFull: 20 members with all variables', parsedAgree.members.length === 20 && Object.keys(parsedAgree.members[3].s).length === 9);
const setup = { site: 'aperto', spacing: 'normale' };
const agree = Core.eveningCheck({ day: tomorrow, ensFull: parsedAgree, setup, lat });
check('all scenarios agree → reliability alta', agree.rel === 'alta', `R ${agree.R.toFixed(2)}, pSame ${agree.ens.pSame.toFixed(2)}, ${agree.reasons.map(r => r.k).join(',')}`);
const humidEns = ensJson(20, 0);
for (const k of Object.keys(humidEns.hourly)) if (k.startsWith('relative_humidity_2m')) humidEns.hourly[k] = humidEns.hourly[k].map(() => 95);
const humid = Core.eveningCheck({ day: tomorrow, ensFull: Core.parseEnsembleFull(humidEns), setup, lat });
check('scenari con aria umida (UR 95%): penalità come per il punteggio del giorno (scoreOf)', humid.ens.q90 <= 85, `q50 ${humid.ens.q50}, q90 ${humid.ens.q90}`);
const split = Core.eveningCheck({ day: tomorrow, ensFull: Core.parseEnsembleFull(ensJson(20, 0.5)), setup, lat });
check('half the scenarios rain → reliability bassa', split.rel === 'bassa', `R ${split.R.toFixed(2)}, pSame ${split.ens.pSame.toFixed(2)}`);
check('…and the reason says so', split.reasons[0].k === 'ens');
check('ensemble score range spans dry and wet', split.ens.q10 === 0 && split.ens.q90 >= 50, `${split.ens.q10}–${split.ens.q90}`);

// models were 3 °C off today at the station → reliability drops
const badToday = Core.eveningCheck({ day: tomorrow, ensFull: parsedAgree, setup, lat,
  compare: { stats: { T: { now: { n: 6, bias: 3 } } }, rain: null } });
check('models wrong today at the station → lower reliability', badToday.R < agree.R && badToday.reasons.some(r => r.k === 'today'));

// morning fog: half of the models give RH ≥ 95% in the first hours of the window
const fogDet = Core.parseDeterministic(detJson(MODS, (k, id) => (k.startsWith('2026-12-01') && Number(k.slice(11, 13)) <= 11 && (id === 'icon_d2' || id === 'ecmwf_ifs') ? { RH: 98, ghi: 20, dni: 0, dif: 20, cc: 100 } : {})));
const fogDay = Core.analyse({ det: fogDet, sun: sunJson, lat, now: NOW, load: 'leggero', setup }).days[1];
const fog = Core.eveningCheck({ day: fogDay, ensFull: parsedAgree, setup, lat });
check('models split on morning fog → flagged', fog.reasons.some(r => r.k === 'fog' && r.sev >= 1), `share ${fog.fog.share.toFixed(2)}`);

// ---- yesterday's comparison on the comparison page: shown until 12:00 local time, then only today ----
check('11:59 in winter → yesterday shown', Core.showYesterday(new Date('2026-12-03T10:59:00Z')) === true);
check('12:00 in winter → only today', Core.showYesterday(new Date('2026-12-03T11:00:00Z')) === false);
check('11:59 in summer → yesterday shown', Core.showYesterday(new Date('2027-07-03T09:59:00Z')) === true);
check('12:00 in summer → only today', Core.showYesterday(new Date('2027-07-03T10:00:00Z')) === false);
check('00:30 → yesterday shown', Core.showYesterday(new Date('2026-12-02T23:30:00Z')) === true);

// ---- compareToday for a past day (`date`): the same result as on that day, and the whole day once observed ----
const NEXT_MORNING = new Date('2026-12-01T09:30:00Z');              // 10:30 of the following day
const cmpPast = Core.compareToday({ obs, det, evening: det, sun: sunJson, lat, load: 'leggero', setup: { site: 'aperto' }, now: NEXT_MORNING, date: '2026-11-30' });
check('past day: same date, observed hours and errors as on the day itself', cmpPast.date === '2026-11-30' && cmpPast.lastObs === cmp.lastObs &&
  Math.abs(cmpPast.stats.T.now.bias - cmp.stats.T.now.bias) < 1e-9 && cmpPast.drying.obs.dryFrac === cmp.drying.obs.dryFrac);
const fullKeys = keys.slice(1, 25);                                  // 2026-11-30T01:00 … 2026-12-01T00:00
const obsFull = Core.obsByHour({ main: { id: 234, time: [...fullKeys, ...keys.slice(25, 30)], T: [...fullKeys, ...keys.slice(25, 30)].map(k => sky(k).T - 1),
  RH: [...fullKeys, ...keys.slice(25, 30)].map(k => sky(k).RH + 10), P: [...fullKeys, ...keys.slice(25, 30)].map(() => 0) },
  sun: { id: 111, time: fullKeys, SW: fullKeys.map(k => sky(k).ghi) }, wind: null });
const cmpFull = Core.compareToday({ obs: obsFull, det, evening: det, sun: sunJson, lat, load: 'leggero', setup: { site: 'aperto' }, now: NEXT_MORNING, date: '2026-11-30' });
check('whole past day: observations up to 24:00, next day ignored', cmpFull.lastObs === '2026-12-01T00:00' && cmpFull.rows.length === 24 && cmpFull.rain.n === 24);
check('whole past day: drying over the whole window', cmpFull.drying.obs.until === cmpFull.window.end || cmpFull.drying.obs.dryAt != null,
  `until ${cmpFull.drying.obs.until}, end ${cmpFull.window.end}, dryAt ${cmpFull.drying.obs.dryAt}`);

console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
if (failed && typeof process !== 'undefined') process.exit(1);
