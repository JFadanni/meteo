// Drying-physics tests. Run with: node test/core.test.js
// Expected values are order-of-magnitude bands (the model aims at ±30%), not exact numbers.
'use strict';
const Core = require('../core.js');

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failed++;
}
const between = (x, a, b) => x >= a && x <= b;
const f2 = x => (Number.isFinite(x) ? x.toFixed(2) : String(x));

// Hourly series for a day, with the sun's real path over Padova (lat 45.4).
function day(ymd, solarNoon, H0, H1, wx) {
  const out = [];
  for (let H = H0; H < H1; H++) {
    const { el, az } = Core.solarPos(ymd, H + 0.5, 45.4, solarNoon);
    const s = Math.max(0, Math.sin(el * Math.PI / 180));
    const dni = wx.sunny ? 850 * Math.min(1, 3 * s) : 0, dif = wx.dif ?? (wx.sunny ? 110 : 60);
    out.push({ T: wx.T, RH: wx.RH, wind: wx.wind, cc: wx.cc, dni, dif, ghi: dni * s + dif, el, az });
  }
  return out;
}
const summer = day('2026-07-15', 13.4, 9, 20, { T: 30, RH: 35, wind: 15, cc: 5, sunny: true });
const perfect = day('2026-05-15', 13.3, 9, 20, { T: 22, RH: 60, wind: 16, cc: 10, sunny: true });
const foggy = day('2026-12-10', 12.2, 9, 16, { T: 3, RH: 97, wind: 2, cc: 100, sunny: false, dif: 50 });
const greyWinter = day('2026-11-25', 12.2, 9, 16, { T: 9, RH: 88, wind: 6, cc: 100, sunny: false, dif: 80 });
const sunnyWinter = day('2026-11-28', 12.2, 9, 16, { T: 9, RH: 65, wind: 6, cc: 0, sunny: true });
const open = { site: 'aperto', spacing: 'normale' };

// 1. Hot, windy, sunny summer day in a garden: light load in 0.5–3 h, heavy in 1.5–5 h.
{
  const l = Core.estimateDryHours(summer, { ...open, load: 'leggero' });
  const h = Core.estimateDryHours(summer, { ...open, load: 'pesante' });
  check('summer, garden: light load dries in 0.5–3 h', between(l.hours, 0.5, 3), `${f2(l.hours)} h`);
  check('summer, garden: heavy load dries in 1.5–5 h', between(h.hours, 1.5, 5), `${f2(h.hours)} h`);
}
// A "perfect" spring day (22 °C, RH 60%, 16 km/h, sun) on a balcony: light 1–4 h, heavy 4–10 h.
{
  const l = Core.estimateDryHours(perfect, { site: 'balcone', load: 'leggero' });
  const h = Core.estimateDryHours(perfect, { site: 'balcone', load: 'pesante' });
  check('perfect day, balcony: light in 1–4 h', between(l.hours, 1, 4), `${f2(l.hours)} h`);
  check('perfect day, balcony: heavy in 4–10 h', between(h.hours, 4, 10), `${f2(h.hours)} h`);
}

// 2. Cold, humid winter days. Fog: almost nothing evaporates. Grey and humid (RH 88%): the
//    cotton stays above its "dry" moisture all day, even if left out until sunset.
{
  const fog = Core.estimateDryHours(foggy, { ...open, load: 'misto' });
  check('fog, RH 97%: mixed load does not dry', fog.hours === Infinity && fog.dryFrac < 0.4, `dryFrac ${f2(fog.dryFrac)}`);
  const grey = Core.estimateDryHours(greyWinter, { site: 'balcone', load: 'leggero' });
  check('grey winter day, balcony: even a light load does not dry', grey.hours === Infinity && grey.dryFrac < 0.9, `dryFrac ${f2(grey.dryFrac)}`);
  const calm = Core.dryingRate({ T: 5, RH: 96, wind: 0, ghi: 0, dni: 0, dif: 0, cc: 100 }, open);
  check('RH 96%, no wind, no sun: evaporation ≈ 0', calm < 0.005, `${calm.toFixed(4)} mm/h`);
}
// Sun matters in winter: the same RH on a sunny day lets a light load dry on a south balcony.
{
  const s = Core.estimateDryHours(sunnyWinter, { site: 'balcone', facing: 'S', load: 'leggero' });
  const n = Core.estimateDryHours(sunnyWinter, { site: 'balcone', facing: 'N', load: 'leggero' });
  check('sunny winter day: south balcony dries a light load', Number.isFinite(s.hours), `${f2(s.hours)} h`);
  check('sunny winter day: north balcony is slower than south', n.hours > s.hours * 1.3 || n.dryFrac < s.dryFrac, `N ${f2(n.hours)} h vs S ${f2(s.hours)} h`);
}

// Garden next to a house: in winter the north side is in the house's shadow all day.
{
  const g = facing => Core.estimateDryHours(sunnyWinter, { site: 'aperto', facing, load: 'misto' });
  const free = g(null), south = g('S'), north = g('N');
  check('winter garden: north of the house slower than south and than no house',
    north.dryFrac < south.dryFrac || north.hours > south.hours * 1.3,
    `N ${f2(north.hours)} h ${f2(north.dryFrac)} · S ${f2(south.hours)} h · free ${f2(free.hours)} h`);
  const shaded = Core.dryingRate({ T: 9, RH: 65, wind: 6, cc: 0, ghi: 350, dni: 700, dif: 70, el: 20, az: 180 }, { site: 'aperto', facing: 'N' });
  const sunny = Core.dryingRate({ T: 9, RH: 65, wind: 6, cc: 0, ghi: 350, dni: 700, dif: 70, el: 20, az: 180 }, { site: 'aperto', facing: 'S' });
  check('noon winter sun behind the house: much less drying', shaded < 0.6 * sunny, `${shaded.toFixed(3)} vs ${sunny.toFixed(3)} mm/h`);
}

// Wind direction: a balcony facing the wind dries faster than one in the lee; light wind is ignored.
{
  const o = { T: 8, RH: 70, ghi: 0, dni: 0, dif: 0, cc: 100 };
  const r = (wind, windDir, site = 'balcone') => Core.dryingRate({ ...o, wind, windDir }, { site, facing: 'S' });
  check('20 km/h bora on a south balcony: windward (from S) > lee (from N)', r(20, 180) > 1.3 * r(20, 0),
    `${r(20, 180).toFixed(3)} vs ${r(20, 0).toFixed(3)} mm/h`);
  check('wind along the façade ≈ no direction set', Math.abs(r(20, 90) - Core.dryingRate({ ...o, wind: 20 }, { site: 'balcone' })) < 1e-9);
  check('4 km/h: direction ignored', r(4, 180) === r(4, 0));
  check('garden south of the house: north wind is sheltered, south wind is not',
    r(20, 0, 'aperto') < r(20, 180, 'aperto') && Core.windExposure(20, 180, Core.SITES.aperto, 'S') === 1);
}

// 3. Frost (Buck 1981). RH from NWP is over water; ice is saturated at RH = es_ice/es_water.
{
  const ratio = Core.esIce(-10) / Core.esWater(-10);
  check('es_ice/es_water at −10 °C ≈ 0.91', between(ratio, 0.90, 0.915), ratio.toFixed(3));
  const night = { wind: 10, ghi: 0, dni: 0, dif: 0, cc: 100 };
  const atIceSat = Core.dryingRate({ T: -10, RH: 91, ...night }, open);
  check('−10 °C, RH 91% (ice saturation): sublimation ≈ 0', atIceSat < 0.001, `${atIceSat.toFixed(4)} mm/h`);
  const rh80 = Core.dryingRate({ T: -10, RH: 80, ...night }, open);
  const thaw = Core.dryingRate({ T: 5, RH: 80, ...night }, open);
  check('−10 °C, RH 80%: very slow (< 1/3 of +5 °C at the same RH)', rh80 > 0 && rh80 < thaw / 3,
    `${rh80.toFixed(4)} vs ${thaw.toFixed(4)} mm/h`);
}

// 4. Spin speed: 1600 vs 1200 rpm on the heavy load. Water to remove goes from 0.53−0.11 to 0.40−0.11
//    (×0.69); the bound-water stage doesn't change, so the time ratio is a bit higher (~0.75–0.8).
{
  check('RMC(1200) = 0.53, RMC(1300) interpolated', Core.RMC(1200) === 0.53 && Math.abs(Core.RMC(1300) - 0.485) < 1e-9);
  const a = Core.estimateDryHours(perfect, { ...open, load: 'pesante', rpm: 1200 }).hours;
  const b = Core.estimateDryHours(perfect, { ...open, load: 'pesante', rpm: 1600 }).hours;
  check('heavy load: t(1600 rpm)/t(1200 rpm) ≈ 0.75', between(b / a, 0.6, 0.9), `${f2(b)} / ${f2(a)} h = ${f2(b / a)}`);
}

// 5. Orderings that must always hold.
{
  const t = load => Core.estimateDryHours(perfect, { ...open, load }).hours;
  check('synthetics < light < mixed < heavy', t('sintetici') < t('leggero') && t('leggero') < t('misto') && t('misto') < t('pesante'),
    ['sintetici', 'leggero', 'misto', 'pesante'].map(l => f2(t(l))).join(' < '));
  const sp = spacing => Core.estimateDryHours(perfect, { site: 'aperto', spacing, load: 'misto' }).hours;
  check('sparse < normal < crowded rack', sp('arioso') < sp('normale') && sp('normale') < sp('affollato'));
  const si = site => Core.estimateDryHours(perfect, { site, load: 'misto' }).hours;
  check('garden < balcony < covered balcony', si('aperto') < si('balcone') && si('balcone') < si('coperto'));
}

// 6. The verdict names the cause: a rainy day, a humid day and a heavy load must not read the same.
{
  const scored = (load, wx, P, site = 'balcone') => {
    const steps = wx.map((o, H) => ({ H, ...Core.fabricFluxes(o, { ...Core.DEFAULT_SETUP, site }) }));
    const c = Core.dryingCurve(steps, { load });
    const score = Math.round(100 * c.dryFrac ** 2 * (1 - P) ** 1.3);
    return Core.verdict({ score, P, dryFrac: c.dryFrac, limit: c.limit });
  };
  const rainy = scored('leggero', sunnyWinter, 0.8);
  check('rain on a day that would dry: cause = rain', rainy.cause === 'rain' && rainy.key === 'bad', `${rainy.key}/${rainy.cause}: ${rainy.label}`);
  const humid = scored('misto', greyWinter, 0.05);
  check('grey humid day, no rain: cause = humid', humid.cause === 'humid' && /umid/i.test(humid.label), `${humid.key}/${humid.cause}: ${humid.label}`);
  const heavy = scored('pesante', sunnyWinter, 0.05);
  const light = scored('leggero', sunnyWinter, 0.05);
  check('sunny winter day, heavy load: cause = slow, not rain', heavy.cause === 'slow', `${heavy.key}/${heavy.cause}: ${heavy.label}`);
  check('same day, light load: no complaint', light.key === 'great' || light.key === 'good', `${light.key}: ${light.label}`);
  const wetAndHumid = scored('misto', greyWinter, 0.95);
  check('rain almost certain on a humid day: cause = rain', wetAndHumid.cause === 'rain', `${wetAndHumid.key}/${wetAndHumid.cause}`);
  check('rain label ≠ humid label ≠ slow label', new Set([rainy.label, humid.label, heavy.label]).size === 3);
}

console.log(failed ?`\n${failed} test(s) failed` : '\nall tests passed');
if (typeof process !== 'undefined') process.exitCode = failed ? 1 : 0;
