// core.js — pure meteorological logic (no DOM). Loaded before app.js.
// Everything here is deterministic given the fetched data, so it can be reasoned about / tested.
'use strict';

const Core = (() => {
  const TZ = 'Europe/Rome';
  const DAYS = 5;

  // ---------------------------------------------------------------------------
  // SOURCES
  // Deterministic models. `w` = blending weight by lead day [oggi, +1, +2, +3, +4].
  // At D0–D1 the kilometre-scale limited-area models (LAM) dominate: they resolve the
  // Prealps/Euganei orography, Po-valley fog/low stratus, sea breeze and convection far
  // better than global models. From D+2 their advantage fades (and most stop) and the
  // ECMWF HRES/AIFS global forecasts become the reference.
  const MODELS = [
    { id: 'meteoswiss_icon_ch1',        name: 'MeteoSwiss ICON-CH1', res: '1 km',   w: [1.5, 1.5, 1.0, 1.0, 1.0] },
    { id: 'italia_meteo_arpae_icon_2i', name: 'ItaliaMeteo ICON-2I', res: '2,2 km', w: [1.5, 1.5, 1.2, 1.0, 1.0] },
    { id: 'icon_d2',                    name: 'DWD ICON-D2',         res: '2,2 km', w: [1.3, 1.3, 1.0, 1.0, 1.0] },
    { id: 'meteoswiss_icon_ch2',        name: 'MeteoSwiss ICON-CH2', res: '2,1 km', w: [1.3, 1.3, 1.0, 0.9, 0.9] },
    { id: 'meteofrance_arome_france',   name: 'Météo-France AROME',  res: '2,5 km', w: [1.2, 1.2, 1.0, 1.0, 1.0] },
    { id: 'ecmwf_ifs',                  name: 'ECMWF IFS HRES',      res: '9 km',   w: [1.2, 1.2, 1.5, 1.5, 1.5] },
    { id: 'ecmwf_aifs025_single',       name: 'ECMWF AIFS (IA)',     res: '28 km',  w: [0.6, 0.6, 1.0, 1.2, 1.2] },
    { id: 'icon_eu',                    name: 'DWD ICON-EU',         res: '7 km',   w: [0.8, 0.8, 1.0, 1.0, 1.0] },
    { id: 'meteofrance_arpege_europe',  name: 'Météo-France ARPEGE', res: '11 km',  w: [0.6, 0.6, 0.8, 0.8, 0.8] },
    { id: 'ukmo_seamless',              name: 'UK Met Office',       res: '10 km',  w: [0.7, 0.7, 1.0, 1.0, 1.0] },
    { id: 'gfs_seamless',               name: 'NOAA GFS',            res: '13 km',  w: [0.4, 0.4, 0.6, 0.7, 0.7] },
  ];
  // Models also queried 24 h earlier (Open-Meteo previous-runs) to measure run-to-run stability.
  const PREV_MODELS = ['italia_meteo_arpae_icon_2i', 'icon_d2', 'meteoswiss_icon_ch2', 'meteofrance_arome_france', 'ecmwf_ifs'];

  // Ensembles. Probabilities are computed per system and then blended with lead-dependent
  // weights (pooling members would let the biggest ensemble dominate regardless of skill).
  const ENSEMBLES = [
    { id: 'icon_d2',             name: 'ICON-D2-EPS',  w: [0.30, 0.30, 0.25, 0.25, 0.25] },
    { id: 'meteoswiss_icon_ch1', name: 'ICON-CH1-EPS', w: [0.25, 0.25, 0.20, 0.20, 0.20] },
    { id: 'meteoswiss_icon_ch2', name: 'ICON-CH2-EPS', w: [0.20, 0.20, 0.25, 0.25, 0.25] },
    { id: 'ecmwf_ifs025',        name: 'ECMWF ENS',    w: [0.15, 0.15, 0.50, 0.50, 0.50] },
    { id: 'icon_eu',             name: 'ICON-EU-EPS',  w: [0.10, 0.10, 0.25, 0.25, 0.25] },
  ];
  const ENS_MODELS = ENSEMBLES.map(e => e.id);

  const HOURLY_VARS = ['temperature_2m', 'relative_humidity_2m', 'vapour_pressure_deficit',
    'precipitation', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'shortwave_radiation',
    'direct_normal_irradiance', 'diffuse_radiation', 'cloud_cover'];

  // ARPAV weight in the rain blend, from the forecaster's own reliability ("attendibilità").
  const ARPAV_W = { ottima: 0.55, buona: 0.45, discreta: 0.35, sufficiente: 0.30, scarsa: 0.25, bassa: 0.25 };
  const ENS_W = 0.4, DET_W = 0.2;

  // ---------------------------------------------------------------------------
  // THRESHOLDS AND LAUNDRY
  const RAIN_DAY_MM = 0.3;   // rain in the drying window that re-wets the laundry (sum, mm)
  const RAIN_HOUR_MM = 0.1;  // hourly "wet" threshold for the hourly strip
  // Laundry is tracked as moisture content M (kg of water per kg of dry fabric):
  //   start    M0 = RMC(rpm): residual moisture after the spin
  //   dry      M ≤ Mdry: what feels dry to the hand (cotton 0.11; standard regain is 0.085 at 65% RH)
  //   stage 1  M > Mc: free water between the fibres keeps the surface wet → Penman rate
  //   stage 2  M ≤ Mc: water bound in the fibres (and, in thick items, trapped in the core):
  //            rate × (M − Meq)/(Mc − Meq), with Meq the sorption equilibrium at the cloth surface.
  //            If Meq > Mdry the load can't get dry outdoors, however long it hangs.
  // w = dry fabric per m² of hung sheet, all layers included (both sides of a shirt, a towel folded over
  // the line, hems and seams) ≈ 0.45 kg/m² per mm of thickness. Mc is higher in thick items: the
  // surface dries while the core is still wet, so the slow stage starts earlier.
  const FIBRES = {
    // Oswin desorption isotherm M = A·(a/(1−a))^B, fitted to cotton: 0.055 @30%, 0.095 @65%, 0.17 @90% RH
    cotone:    { A: 0.0756, B: 0.369, Mdry: 0.11, rmc: 1.0 },
    // polyester/polyamide: hydrophobic (regain 1–3%), holds about half the water of cotton after the spin
    sintetico: { A: 0.015,  B: 0.40,  Mdry: 0.04, rmc: 0.5 },
  };
  const LOADS = {
    leggero:   { label: 'Leggero',   desc: 'magliette, camicie, intimo di cotone', fibre: 'cotone',    mm: 0.75, w: 0.34, Mc: 0.27 },
    misto:     { label: 'Misto',     desc: 'carico tipico, lenzuola',              fibre: 'cotone',    mm: 1.25, w: 0.56, Mc: 0.30 },
    pesante:   { label: 'Pesante',   desc: 'asciugamani, jeans, felpe, maglioni',  fibre: 'cotone',    mm: 2.0,  w: 0.90, Mc: 0.35 },
    sintetici: { label: 'Sintetici', desc: 'capi tecnici e sportivi, pile',        fibre: 'sintetico', mm: 0.75, w: 0.30, Mc: 0.08 },
  };
  // Residual moisture of cotton after the spin (energy label / AATCC TM 202); 800 rpm extrapolated.
  const RMC_TABLE = [[800, 0.70], [1000, 0.62], [1200, 0.53], [1400, 0.44], [1600, 0.40]];
  const RPMS = RMC_TABLE.map(r => r[0]);

  // Where the laundry hangs.
  //  wind   wind at the laundry / wind at 10 m (garden: log profile with hedges/fences, z0 ≈ 0.2 m; balcony: lee of the building)
  //  sky    fraction of the sky (diffuse light, infrared loss) seen by the laundry; the rest is walls at ~air temperature
  //  lee    wind direction, when the side of the building is known: wind on the laundry × (1 + up·cos)
  //         with the wind blowing onto that side (cos > 0), × (1 + down·cos) from behind the building
  //         (cos < 0, sheltered); faded out below 5 km/h, where model directions are almost random
  //  facade the laundry hangs parallel to a façade: direct sun only when the sun is in front of it,
  //         reduced by the parapet (sun) and cut off by the balcony above when its profile angle exceeds `cutoff`
  const SITES = {
    // garden next to a house (facing set): the house hides the sun when it is behind it and below
    // houseCutoff (≈ 7 m house, rack ~5 m away), and a slice of sky
    aperto:  { label: 'Giardino / terrazzo', desc: 'all’aperto, sole e vento da ogni lato', wind: 0.5, sky: 1.0, facade: false,
               houseCutoff: 45, houseSky: 0.85, lee: { up: 0, down: 0.4 } },
    balcone: { label: 'Balcone', desc: 'riparato dal palazzo su un lato', wind: 0.3, sky: 0.5, facade: true, sun: 0.6, cutoff: 60,
               lee: { up: 0.5, down: 0.5 } },
    coperto: { label: 'Balcone coperto / loggia', desc: 'tetto o balcone sopra, poco sole', wind: 0.2, sky: 0.3, facade: true, sun: 0.5, cutoff: 35,
               lee: { up: 0.5, down: 0.5 } },
  };
  // How crowded the rack is. conv: convective exchange (wind can't get between close items);
  // rad: share of the laundry area reached by sun and sky (inner rows are shaded by the outer ones).
  const SPACINGS = {
    affollato: { label: 'Stendino pieno',   conv: 0.45, rad: 0.2 },
    normale:   { label: 'Normale',          conv: 0.6,  rad: 0.35 },
    arioso:    { label: 'Capi distanziati', conv: 0.8,  rad: 0.6 },
  };
  // Side of the building where the laundry is (compass azimuth): the way the balcony faces, or the side
  // of the house the garden rack stands on. null = unknown (balcony) / away from buildings (garden).
  const FACINGS = { N: 0, NE: 45, E: 90, SE: 135, S: 180, SO: 225, O: 270, NO: 315 };
  const DEFAULT_SETUP = { rpm: 1200, site: 'balcone', spacing: 'normale', facing: null };

  // ARPAV forecast zones: approximate centroids used to pick the nearest zone.
  const ZONES = [
    { id: 1,  name: 'Dolomiti Nord-Est',            lat: 46.55, lon: 12.35 },
    { id: 2,  name: 'Dolomiti Sud-Ovest',           lat: 46.40, lon: 11.90 },
    { id: 3,  name: 'Belluno e Prealpi orientali',  lat: 46.14, lon: 12.22 },
    { id: 4,  name: 'Prealpi centrali',             lat: 45.97, lon: 11.80 },
    { id: 5,  name: 'Pedemontana orientale',        lat: 45.84, lon: 12.15 },
    { id: 6,  name: 'Treviso e pianura orientale',  lat: 45.67, lon: 12.25 },
    { id: 7,  name: 'Veneziano orientale',          lat: 45.72, lon: 12.78 },
    { id: 8,  name: 'Prealpi occidentali',          lat: 45.85, lon: 11.40 },
    { id: 9,  name: 'Vicenza e pedemontana',        lat: 45.60, lon: 11.55 },
    { id: 10, name: 'Padova e pianura centrale',    lat: 45.40, lon: 11.88 },
    { id: 11, name: 'Venezia e laguna',             lat: 45.46, lon: 12.25 },
    { id: 12, name: 'Delta del Po',                 lat: 44.98, lon: 12.30 },
    { id: 13, name: 'Rovigo e pianura meridionale', lat: 45.07, lon: 11.70 },
    { id: 14, name: 'Verona e pedemontana',         lat: 45.42, lon: 11.00 },
    { id: 15, name: 'Area del Garda',               lat: 45.58, lon: 10.72 },
    { id: 16, name: 'Litorale nord',                lat: 45.52, lon: 12.68 },
    { id: 17, name: 'Litorale centrale',            lat: 45.33, lon: 12.33 },
    { id: 18, name: 'Litorale sud',                 lat: 45.12, lon: 12.33 },
  ];

  function nearestZone(lat, lon) {
    const k = Math.cos(lat * Math.PI / 180);
    let best = ZONES[0], bd = Infinity;
    for (const z of ZONES) {
      const d = (z.lat - lat) ** 2 + ((z.lon - lon) * k) ** 2;
      if (d < bd) { bd = d; best = z; }
    }
    // > ~70 km from any centroid → outside Veneto, ARPAV not meaningful
    return { zone: best, distKm: Math.sqrt(bd) * 111 };
  }

  // ---- dates in Europe/Rome ----
  const ymdFmt = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' });
  const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false });
  function todayYMD(now = new Date()) { return ymdFmt.format(now); }
  function nowHourFloat(now = new Date()) {
    const [h, m] = hourFmt.format(now).split(':').map(Number);
    return (h % 24) + m / 60;
  }
  function addDays(ymd, n) {
    const [y, m, d] = ymd.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d + n));
    return t.toISOString().slice(0, 10);
  }
  const hourOf = iso => { const [h, m] = iso.slice(11, 16).split(':').map(Number); return h + m / 60; };

  // ---------------------------------------------------------------------------
  // PHYSICS — evaporation from wet fabric hanging vertically on a line or rack.
  //
  // Penman combination equation for a saturated surface (no surface resistance),
  // written per m² of hung sheet with BOTH faces evaporating:
  //     λE = [ Δ·Rn + 2·h·VPD ] / (Δ + γ)
  //   Δ   slope of the saturation curve (kPa/K), γ psychrometric constant (0.066 kPa/K at λ = 2.45 MJ/kg)
  //   h   convective heat-transfer coefficient per face, Watmuff et al. (1977): h = (2.8 + 3.0·u)·conv
  //       u = wind at the laundry = site.wind·u10, min 0.3 m/s (free convection); conv = rack crowding.
  //       Crowding scales heat and vapour exchange alike, so γ is unchanged.
  //   Rn  net radiation absorbed by the laundry (both faces), × rad (share of the rack reached by sun/sky):
  //       direct: open site → sheet of random orientation, DNI·cos(elev)·2/π;
  //               balcony → sheet parallel to the façade, DNI·cos(elev)·cos(Δaz) when the sun is in front
  //               and below the balcony above;
  //       diffuse DIF and ground-reflected 0.2·GHI, × sky view; absorbed with a = 0.6 (wet fabric);
  //       longwave 0.95·σT⁴·(ε_sky − 1) × sky view, ε_sky = c + (1−c)·1.24·(e_a/T)^(1/7) (Brutsaert 1975).
  //   Below 0 °C the fabric is frozen: vapour pressure, Δ and latent heat over ice (Buck 1981). The NWP RH
  //   is over water, so sublimation stops at RH = es_ice/es_water (≈ 91% at −10 °C), not at 100%.
  // Returns mm/h (= kg m⁻² h⁻¹ of hung sheet) for wet fabric, plus the RH at the surface of nearly
  // dry fabric (warmed by the sun or cooled by a clear sky), which sets the sorption equilibrium.
  const SIGMA = 5.67e-8, ABS_WET = 0.6, ABS_DRY = 0.5, GROUND_ALB = 0.2, RAD = Math.PI / 180;
  const GAMMA_L = 0.066 * 2.45e6;                       // γ·λ: γ = cp·p/(0.622·λ)
  const L_SUB = 2.834e6;                                // latent heat of sublimation, J/kg
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  // Saturation vapour pressure, kPa (Buck 1981, "enhanced" coefficients)
  const esWater = T => 0.61121 * Math.exp((18.678 - T / 234.5) * (T / (257.14 + T)));
  const esIce = T => 0.61115 * Math.exp((23.036 - T / 333.7) * (T / (279.82 + T)));

  // Residual moisture after the spin, kg water / kg dry fabric (linear interpolation in rpm).
  function RMC(rpm = 1200, fibre = 'cotone') {
    const t = RMC_TABLE, r = clamp(rpm ?? 1200, t[0][0], t[t.length - 1][0]);
    let v = t[t.length - 1][1];
    for (let i = 1; i < t.length; i++) {
      if (r <= t[i][0]) { const [r0, v0] = t[i - 1], [r1, v1] = t[i]; v = v0 + (v1 - v0) * (r - r0) / (r1 - r0); break; }
    }
    return v * (FIBRES[fibre] || FIBRES.cotone).rmc;
  }
  // Equilibrium moisture content of the fibre at relative humidity rh (%).
  function emc(rh, fibre = 'cotone') {
    const F = FIBRES[fibre] || FIBRES.cotone, a = clamp((rh ?? 80) / 100, 0.01, 0.98);
    return F.A * Math.pow(a / (1 - a), F.B);
  }

  // Sun position from latitude, local clock hour and local solar noon (midpoint of sunrise and sunset,
  // so no time-zone or equation-of-time bookkeeping is needed). Azimuth is compass (0 = N, 180 = S).
  function solarPos(ymd, hour, lat, solarNoon) {
    const [y, m, d] = ymd.split('-').map(Number);
    const doy = (Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 864e5;
    const dec = 23.44 * RAD * Math.sin(2 * Math.PI * (284 + doy) / 365);
    const phi = lat * RAD, w = 15 * RAD * (hour - solarNoon);
    const sinEl = Math.sin(phi) * Math.sin(dec) + Math.cos(phi) * Math.cos(dec) * Math.cos(w);
    const az = 180 + Math.atan2(Math.sin(w), Math.cos(w) * Math.sin(phi) - Math.tan(dec) * Math.cos(phi)) / RAD;
    return { el: Math.asin(clamp(sinEl, -1, 1)) / RAD, az };
  }

  // Direct beam intercepted per m² of hung sheet (both faces), before crowding.
  function directOnSheet(dni, el, az, site, facing) {
    if (dni <= 20 || el <= 0) return 0;
    const ce = Math.cos(el * RAD);
    const f = FACINGS[facing];
    if (!site.facade) {                                             // random orientation: mean |cos Δaz| = 2/π
      const beam = dni * ce * 2 / Math.PI;
      if (f == null || az == null) return beam;
      const cd = Math.cos((az - f) * RAD);
      if (cd >= 0) return beam;                                     // sun on the garden side of the house
      const profile = Math.atan(Math.tan(el * RAD) / -cd) / RAD;   // sun behind the house: above its roof?
      return profile < site.houseCutoff ? 0 : beam;
    }
    if (f == null || az == null) return el < site.cutoff ? dni * ce / Math.PI * site.sun : 0;  // unknown façade
    const cd = Math.cos((az - f) * RAD);
    if (cd <= 0.02) return 0;                                       // sun behind the building
    const profile = Math.atan(Math.tan(el * RAD) / cd) / RAD;      // shadow angle of the balcony above
    return profile > site.cutoff ? 0 : dni * ce * cd * site.sun;
  }

  // Wind on the laundry relative to the site's average, from the wind direction (where it blows FROM)
  // and the side of the building the laundry is on. Balcony: windward ≈ ×1.5, lee ≈ ×0.5; garden on one
  // side of a house: sheltered (×0.6) when the wind comes over the house. 1 when either is unknown.
  function windExposure(wind, dir, site, facing) {
    const f = FACINGS[facing];
    if (f == null || dir == null || wind == null || !site.lee) return 1;
    const fade = clamp((wind - 5) / 5, 0, 1);                       // km/h: 0 below 5, full from 10
    const c = Math.cos((dir - f) * RAD);                            // +1 wind onto that side, −1 from behind
    return 1 + fade * c * (c > 0 ? site.lee.up : site.lee.down);
  }

  function fabricFluxes(o, setup = {}) {
    const { T, RH } = o;
    if (T == null || RH == null) return null;
    const site = SITES[setup.site] || SITES.aperto, sp = SPACINGS[setup.spacing] || SPACINGS.normale;
    const ice = T < 0, esf = ice ? esIce : esWater;
    const esW = esWater(T), es = esf(T);
    const ea = esW * clamp(RH, 0, 100) / 100;                      // NWP RH is relative to water
    const vpd = !ice && o.vpd != null ? Math.max(0, o.vpd) : Math.max(0, es - ea);
    const delta = (esf(T + 0.05) - esf(T - 0.05)) / 0.1;           // kPa/K
    const lambda = ice ? L_SUB : 2.501e6 - 2361 * T;               // J/kg
    const gamma = GAMMA_L / lambda;
    const u = Math.max(0.3, ((o.wind ?? 5) / 3.6) * site.wind * windExposure(o.wind, o.windDir, site, setup.facing));
    const h = (2.8 + 3.0 * Math.min(u, 10)) * sp.conv;

    const sky = !site.facade && FACINGS[setup.facing] != null ? site.houseSky : site.sky;
    const ghi = Math.max(0, o.ghi ?? 0);
    let sw;
    if (o.dni != null && o.dif != null) {
      const dni = Math.max(0, o.dni), dif = Math.max(0, o.dif);
      let el = o.el;                                                // from geometry, else from GHI = DNI·sinEl + DIF
      if (el == null) el = dni > 20 ? Math.asin(clamp((ghi - dif) / dni, 0, 1)) / RAD : 0;
      sw = directOnSheet(dni, el, o.az, site, setup.facing) + sky * (dif + GROUND_ALB * ghi);
    } else {
      sw = (site.facade ? 0.6 : 1.1) * ghi;                         // fallback: typical sheet/horizontal ratio
    }
    const TK = T + 273.15;
    const c = clamp((o.cc ?? 50) / 100, 0, 1);
    const epsSky = c + (1 - c) * 1.24 * Math.pow(ea * 10 / TK, 1 / 7);
    const lw = 0.95 * SIGMA * TK ** 4 * (epsSky - 1) * sky;
    const Rn = sp.rad * (ABS_WET * sw + lw);

    const LE = (delta * Rn + 2 * h * vpd) / (delta + gamma);       // W/m²
    const E = Math.max(0, LE) / lambda * 3600;                      // mm/h

    // Nearly dry fabric: no evaporative cooling, so it settles where absorbed radiation balances
    // convection plus infrared exchange with surroundings at air temperature (h_r ≈ 2εσT³).
    const hr = 2 * 0.95 * SIGMA * TK ** 3;
    const dTs = clamp(sp.rad * (ABS_DRY * sw + lw) / (2 * (h + hr)), -2, 10);
    const rhs = clamp(100 * ea / esWater(T + dTs), 0, 100);
    return { E, rhs, dTs };
  }
  const dryingRate = (o, setup) => fabricFluxes(o, setup)?.E ?? null;

  // Integrate the drying in 15-min steps. steps: [{ H, E (mm/h), rhs (%) }], one per hour.
  // Returns dryAt (hour, or null), dryFrac (share of the removable water gone), water (kg/m² to remove)
  // and limit: 'humid' if even the driest hour leaves the fibre above its "dry" moisture (the load can't
  // dry however long it hangs), else 'slow' (it could, but evaporation is too slow for the window).
  function dryingCurve(steps, { load = 'misto', rpm = 1200 } = {}) {
    const L = LOADS[load] || LOADS.misto, F = FIBRES[L.fibre];
    const M0 = RMC(rpm, L.fibre), Mdry = F.Mdry, Mc = Math.min(L.Mc, M0);
    let M = M0, dryAt = null, minMeq = Infinity;
    for (const { H, E, rhs } of steps) {
      if (E == null) continue;
      const Meq = emc(rhs, L.fibre);
      minMeq = Math.min(minMeq, Meq);
      for (let s = 0; s < 4; s++) {
        const f = M > Mc ? 1 : clamp((M - Meq) / Math.max(Mc - Meq, 0.02), 0, 1);
        const dM = E * f / 4 / L.w;
        if (dryAt == null && dM > 0 && M - dM <= Mdry) dryAt = H + (s + (M - Mdry) / dM) / 4;
        M -= dM;
      }
    }
    return { dryAt, dryFrac: clamp((M0 - M) / (M0 - Mdry), 0, 1), water: L.w * (M0 - Mdry),
      limit: minMeq >= Mdry ? 'humid' : 'slow' };
  }

  // Convenience for tests / what-if: hourly = [{T, RH, wind, windDir?, ghi, dni, dif, cc, el?, az?}] from hour 0.
  // Returns { hours (Infinity if it doesn't dry), dryFrac }.
  function estimateDryHours(hourly, opts = {}) {
    const setup = { ...DEFAULT_SETUP, ...opts };
    const steps = hourly.map((o, H) => ({ H, ...(fabricFluxes(o, setup) || { E: null }) }));
    const { dryAt, dryFrac } = dryingCurve(steps, setup);
    return { hours: dryAt ?? Infinity, dryFrac };
  }

  // ---------------------------------------------------------------------------
  // PARSING Open-Meteo
  function indexByTime(times) { const m = new Map(); times.forEach((t, i) => m.set(t, i)); return m; }

  function parseDeterministic(json) {
    const h = json.hourly, idx = indexByTime(h.time);
    const models = MODELS.map(m => {
      const s = {};
      for (const v of HOURLY_VARS) s[v] = h[`${v}_${m.id}`] || null;
      return { ...m, s };
    }).filter(m => m.s.precipitation && m.s.precipitation.some(v => v != null));
    return { time: h.time, idx, models };
  }

  function parseEnsemble(json) {
    const h = json.hourly, idx = indexByTime(h.time);
    // longest id first so "meteoswiss_icon_ch1" is not mistaken for another system
    const ids = [...ENS_MODELS].sort((a, b) => b.length - a.length);
    const members = Object.keys(h).filter(k => k.startsWith('precipitation')).map(k => {
      const src = ids.find(id => k.endsWith(id) || k.includes(`_${id}_`) || k.includes(`${id}_ensemble`) || k.includes(`${id}_eps`)) || 'other';
      return { src, data: h[k] };
    });
    return { time: h.time, idx, members };
  }

  function parsePrevious(json) {
    const h = json.hourly, idx = indexByTime(h.time);
    const models = PREV_MODELS.map(id => ({ id, rain: h[`precipitation_previous_day1_${id}`] || null })).filter(m => m.rain);
    return { idx, models };
  }

  // ---- ARPAV rain probability and reliability for a date ----
  function arpavRainProb(entries) {
    if (!entries || !entries.length) return null;
    const p = t => { const e = entries.find(x => x.time === t); return e ? e.rainPerc / 100 : null; };
    const all = p('all'), am = p('am'), pm = p('pm');
    if (all != null) return all;
    // "am" = night/morning (includes the night, less relevant); "pm" = afternoon/evening
    const vals = [am != null ? 0.8 * am : null, pm].filter(v => v != null);
    return vals.length ? Math.max(...vals) : null;
  }
  function arpavWeight(entries) {
    const atts = (entries || []).map(e => (e.att || '').toLowerCase()).filter(Boolean);
    if (!atts.length) return { w: 0.4, att: null };
    // most conservative slot of the day
    let worst = atts[0];
    for (const a of atts) if ((ARPAV_W[a] ?? 0.4) < (ARPAV_W[worst] ?? 0.4)) worst = a;
    return { w: ARPAV_W[worst] ?? 0.4, att: worst };
  }

  // ---------------------------------------------------------------------------
  // MAIN per-day analysis
  // setup: { rpm, site, spacing, facing } (see DEFAULT_SETUP); lat for the sun's path.
  function analyse({ det, ens, prev, sun, arpav, load = 'misto', setup = {}, lat = 45.5, now = new Date() }) {
    const today = todayYMD(now);
    const nowH = nowHourFloat(now);
    const opts = { ...DEFAULT_SETUP, ...setup, load: LOADS[load] ? load : 'misto' };
    const { water: target } = dryingCurve([], opts);
    const days = [];

    for (let d = 0; d < DAYS; d++) {
      const date = addDays(today, d);
      const sIdx = sun ? sun.daily.time.indexOf(date) : -1;
      const sunrise = sIdx >= 0 ? hourOf(sun.daily.sunrise[sIdx]) : 7.5;
      const sunset = sIdx >= 0 ? hourOf(sun.daily.sunset[sIdx]) : 17;

      // Drying window: ~1.5 h after sunrise (dew gone) until ~15 min before sunset.
      let start = Math.round(sunrise + 1.5);
      const end = Math.floor(sunset - 0.25);
      let lateToday = false;
      if (d === 0) { const s = Math.ceil(nowH); if (s > start) start = s; }
      if (end - start < 3) lateToday = true;

      // Hour intervals [H, H+1) are represented by Open-Meteo time H+1 (precip/radiation are
      // sums/means over the preceding hour).
      const hours = [];
      for (let H = start; H < end; H++) hours.push({ H, key: `${date}T${String(H + 1).padStart(2, '0')}:00` });

      // --- deterministic multimodel ---
      // sun position at mid-interval (radiation is the mean over the hour)
      const solarNoon = (sunrise + sunset) / 2;
      const sunPos = hours.map(({ H }) => solarPos(date, H + 0.5, lat, solarNoon));

      const perModel = [];
      if (det && hours.length) {
        for (const m of det.models) {
          const rates = [], rhs = [], rain = [], gust = [], rh = [], temp = [];
          let wu = 0, wv = 0, ws = 0, wn = 0;                         // wind vector sum (direction it comes FROM)
          hours.forEach(({ key }, k) => {
            const i = det.idx.get(key);
            const g = v => (i != null && m.s[v] ? m.s[v][i] : null);
            const f = fabricFluxes({
              T: g('temperature_2m'), RH: g('relative_humidity_2m'), vpd: g('vapour_pressure_deficit'),
              wind: g('wind_speed_10m'), windDir: g('wind_direction_10m'), ghi: g('shortwave_radiation'), dni: g('direct_normal_irradiance'),
              dif: g('diffuse_radiation'), cc: g('cloud_cover'), el: sunPos[k].el, az: sunPos[k].az,
            }, opts);
            rates.push(f ? f.E : null); rhs.push(f ? f.rhs : null);
            const spd = g('wind_speed_10m'), dir = g('wind_direction_10m');
            if (spd != null) { ws += spd; wn++; if (dir != null) { wu += spd * Math.sin(dir * RAD); wv += spd * Math.cos(dir * RAD); } }
            rain.push(g('precipitation')); gust.push(g('wind_gusts_10m')); rh.push(g('relative_humidity_2m'));
            temp.push(g('temperature_2m'));
          });
          const valid = rates.filter(r => r != null).length;
          const validRain = rain.filter(r => r != null).length;
          if (valid < 0.8 * hours.length || validRain < 0.8 * hours.length) continue; // model doesn't cover this day
          const rainSum = rain.reduce((a, b) => a + (b || 0), 0);
          const cum = rates.reduce((a, b) => a + (b || 0), 0) * hours.length / valid;
          const ts = temp.filter(x => x != null);
          const { dryFrac } = dryingCurve(hours.map(({ H }, k) => ({ H, E: rates[k], rhs: rhs[k] })), opts);
          perModel.push({
            id: m.id, name: m.name, res: m.res, w: m.w[Math.min(d, m.w.length - 1)], rates, rhs, rain, rh, rainSum, cum, dryFrac,
            gustMax: Math.max(...gust.filter(x => x != null), 0),
            windMean: wn ? ws / wn : null, windU: wn ? wu / wn : 0, windV: wn ? wv / wn : 0,
            rhMean: avg(rh), tMax: Math.max(...ts), tMin: Math.min(...ts),
          });
        }
      }
      const W = perModel.reduce((a, m) => a + m.w, 0);
      const wavg = f => (W ? perModel.reduce((a, m) => a + m.w * f(m), 0) / W : null);
      const hourWavg = (k, f) => {
        let s = 0, ww = 0;
        for (const m of perModel) { const v = f(m, k); if (v != null) { s += m.w * v; ww += m.w; } }
        return ww ? s / ww : null;
      };
      const meanRates = hours.map((_, k) => hourWavg(k, (m, j) => m.rates[j]));
      const meanRHs = hours.map((_, k) => hourWavg(k, (m, j) => m.rhs[j]));

      // two-stage drying (free water, then bound water vs. sorption equilibrium), 15-min steps
      const steps = hours.map(({ H }, k) => ({ H, E: meanRates[k], rhs: meanRHs[k] }));
      const { dryAt, dryFrac, limit } = dryingCurve(steps, opts);
      // same day for every load, to suggest a lighter one when this one won't dry
      const byLoad = Object.fromEntries(Object.keys(LOADS).map(k => {
        const c = dryingCurve(steps, { ...opts, load: k });
        return [k, { dryAt: c.dryAt, dryFrac: c.dryFrac }];
      }));
      const cum = meanRates.reduce((a, r) => a + (r ?? 0), 0);

      const Pdet = W ? wavg(m => (m.rainSum >= RAIN_DAY_MM ? 1 : 0)) : null;
      const rainMean = wavg(m => m.rainSum);
      const gust = wavg(m => m.gustMax);
      // prevailing wind in the window: speed-weighted vector mean over hours and models.
      // windSteady = |mean vector| / mean speed: near 1 steady direction, low = variable / calm-dominated.
      const windSpeed = wavg(m => m.windMean ?? 0);
      const wU = wavg(m => m.windU), wV = wavg(m => m.windV);
      const windDir = wU || wV ? (Math.atan2(wU, wV) / RAD + 360) % 360 : null;
      const windSteady = windSpeed ? Math.hypot(wU, wV) / windSpeed : 0;
      const rhMean = wavg(m => m.rhMean ?? 0);
      const cums = perModel.map(m => m.cum);
      const spread = cums.length > 1 ? std(cums) / Math.max(avg(cums), 0.02) : null;
      const lamShare = W ? perModel.filter(m => /icon_2i|icon_d2|icon_ch|arome/.test(m.id)).reduce((a, m) => a + m.w, 0) / W : 0;

      // --- ensembles: probability per system, then lead-dependent blend ---
      let Pens = null, nMem = 0, nWet = 0, wetMeanMm = null, hourlyEns = hours.map(() => null);
      const ensBy = [];
      if (ens && hours.length) {
        const by = new Map(); let wetSum = 0;
        for (const mem of ens.members) {
          const vals = hours.map(({ key }) => { const i = ens.idx.get(key); return i == null ? null : mem.data[i]; });
          if (vals.some(v => v == null)) continue;           // member doesn't reach this day
          const sum = vals.reduce((a, b) => a + b, 0), wet = sum >= RAIN_DAY_MM;
          if (!by.has(mem.src)) by.set(mem.src, { id: mem.src, n: 0, wet: 0, hw: hours.map(() => 0) });
          const b = by.get(mem.src); b.n++; if (wet) b.wet++;
          vals.forEach((v, k) => { if (v >= RAIN_HOUR_MM) b.hw[k]++; });
          nMem++; if (wet) { nWet++; wetSum += sum; }
        }
        let ws = 0, ps = 0; const hp = hours.map(() => 0);
        for (const sys of ENSEMBLES) {
          const b = by.get(sys.id);
          if (!b || b.n < 5) continue;
          const w = sys.w[Math.min(d, sys.w.length - 1)];
          ensBy.push({ id: sys.id, name: sys.name, n: b.n, wet: b.wet, p: b.wet / b.n, w });
          ws += w; ps += w * b.wet / b.n;
          b.hw.forEach((c, k) => { hp[k] += w * c / b.n; });
        }
        if (ws > 0) {
          Pens = ps / ws; hourlyEns = hp.map(v => v / ws);
          wetMeanMm = nWet ? wetSum / nWet : null;
          ensBy.forEach(e => { e.wn = e.w / ws; });
        }
      }

      // --- run-to-run consistency (forecast issued 24 h earlier for the same hours) ---
      let PdetPrev = null, jump = null;
      if (prev && d <= 2 && hours.length) {
        let s = 0, ww = 0, sNow = 0;
        for (const pm of prev.models) {
          const now = perModel.find(m => m.id === pm.id); if (!now) continue;
          const vals = hours.map(({ key }) => { const i = prev.idx.get(key); return i == null ? null : pm.rain[i]; });
          if (vals.some(v => v == null)) continue;
          const wetPrev = vals.reduce((a, b) => a + b, 0) >= RAIN_DAY_MM ? 1 : 0;
          s += now.w * wetPrev; sNow += now.w * (now.rainSum >= RAIN_DAY_MM ? 1 : 0); ww += now.w;
        }
        if (ww > 0) { PdetPrev = s / ww; jump = Math.abs(sNow / ww - PdetPrev); }
      }

      // --- ARPAV ---
      const arpavDay = arpav ? arpav.days.filter(e => e.date === date) : [];
      const Parpav = arpavRainProb(arpavDay);
      const { w: wArpav, att: arpavAtt } = arpavWeight(arpavDay);
      const fogArpav = arpavDay.some(e => /nebbi|nubi basse|foschi/i.test(e.sky));

      // --- blend rain probability ---
      const parts = [[Parpav, wArpav], [Pens, ENS_W], [Pdet, DET_W]].filter(([p]) => p != null);
      const wsum = parts.reduce((a, [, w]) => a + w, 0);
      const P = wsum ? parts.reduce((a, [p, w]) => a + p * w, 0) / wsum : null;
      const shares = wsum ? { arpav: Parpav != null ? wArpav / wsum : 0, ens: Pens != null ? ENS_W / wsum : 0, det: Pdet != null ? DET_W / wsum : 0 } : null;

      // --- score ---
      let score = null;
      if (P != null && perModel.length && !lateToday) {
        // dryFrac², not ^0.8: laundry that is only half dry at sunset (grey, humid days) still needs a
        // full indoor dry, so the day is close to useless.
        let s = 100 * dryFrac * dryFrac * Math.pow(1 - P, 1.3);
        if (gust > 60) s *= 0.8;                        // laundry blown off the line
        if (fogArpav || rhMean > 92) s *= 0.85;         // fog / low stratus → damp
        score = Math.round(s);
      }

      // confidence: agreement on rain, model spread on drying, lead time, run-to-run jumps, ARPAV reliability
      let conf = null, confNotes = [];
      if (score != null) {
        const rainAmb = 1 - Math.abs(2 * P - 1);           // 0 = sure, 1 = coin flip
        let c = 1 - 0.5 * rainAmb - 0.3 * Math.min(1, spread ?? 0.5) - 0.05 * d;
        if (jump != null) c -= 0.3 * jump;
        if (arpavAtt && ARPAV_W[arpavAtt] <= 0.35) c -= 0.1;
        conf = c > 0.7 ? 'alta' : c > 0.45 ? 'media' : 'bassa';
        if (jump != null) confNotes.push(jump < 0.2 ? 'stabile rispetto a ieri' : jump < 0.4 ? 'un po’ cambiata rispetto a ieri' : 'cambiata molto rispetto a ieri');
      }

      // first likely-rain hour
      let rainFrom = null;
      const hourlyDet = hours.map((_, k) => (W ? wavg(m => ((m.rain[k] ?? 0) >= RAIN_HOUR_MM ? 1 : 0)) : null));
      const hourlyP = hours.map((_, k) => (hourlyEns[k] != null ? hourlyEns[k] : hourlyDet[k]));
      hours.forEach(({ H }, k) => {
        if (rainFrom == null && hourlyP[k] != null && hourlyP[k] >= 0.4) rainFrom = H;
      });

      days.push({
        date, d, start, end, sunrise, sunset, lateToday, hours, meanRates, hourlyP, target,
        load: opts.load, perModel, cumE: cum, dryFrac, dryAt, limit, byLoad, Pdet, Pens, nMem, nWet, wetMeanMm, ensBy,
        tMax: wavg(m => m.tMax), tMin: wavg(m => m.tMin), Parpav, arpavAtt, P, shares, rainMean, gust, windSpeed, windDir, windSteady, rhMean,
        spread, lamShare, PdetPrev, jump, arpavDay, fogArpav, score, conf, confNotes, rainFrom,
      });
    }

    // best day: highest score, earlier day wins ties (within 3 points)
    let best = null;
    for (const day of days) {
      if (day.score == null) continue;
      if (!best || day.score > best.score + 3) best = day;
    }
    return { days, best, target };
  }

  // Severity (key, colour) comes from the score; the wording from what limits the day.
  // score = 100 · dryFrac² · (1−P)^1.3, so compare the two factors: the smaller one is the cause.
  //   rain   rain is likely while the laundry is out
  //   humid  the air is too humid for the fibre to get dry (dryingCurve limit)
  //   slow   it could dry, but sun and wind aren't enough for this load in this window
  //   both   rain and damp count about the same
  // dryFrac < 0.97 → the load won't fully dry outdoors (damp seams, hems), so never call it "great".
  const VERDICTS = {
    iffy: {
      rain: 'Rischio pioggia — stendi al riparo e tieni d’occhio il cielo',
      humid: 'Aria umida — asciuga solo in parte, finisci in casa',
      slow: 'Asciuga solo in parte — finisci in casa',
      both: 'Incerto — rischio pioggia e asciugatura lenta',
    },
    bad: {
      rain: 'Pioggia probabile — asciuga in casa',
      humid: 'Troppo umido — fuori non asciuga',
      slow: 'Asciuga troppo poco — meglio in casa',
      both: 'Pioggia e aria umida — asciuga in casa',
    },
  };
  function verdictCause({ dryFrac, P, limit }) {
    const damp = limit === 'humid' ? 'humid' : 'slow';
    const rainF = Math.pow(1 - (P ?? 0), 1.3), dryF = dryFrac * dryFrac;
    if (dryFrac >= 0.97 || (P ?? 0) >= 0.6 || rainF < dryF - 0.15) return 'rain';   // likely rain: damp is moot
    if (dryF < rainF - 0.15) return damp;
    return 'both';
  }
  function verdict(day) {
    if (!day || day.score == null) return { key: 'na', label: 'Dati insufficienti', cause: null };
    const { score, dryFrac, P } = day;
    if (score >= 70 && dryFrac >= 0.97) return { key: 'great', label: 'Ottimo — stendi fuori', cause: null };
    const cause = verdictCause(day);
    if (score >= 50) {
      if (dryFrac < 0.97) return { key: 'good', label: 'Buono, ma finisci in casa', cause: day.limit === 'humid' ? 'humid' : 'slow' };
      if (P >= 0.25) return { key: 'good', label: 'Buono, ma può piovere — tieni d’occhio il cielo', cause: 'rain' };
      return { key: 'good', label: 'Buona giornata per asciugare', cause: null };
    }
    const key = score >= 30 ? 'iffy' : 'bad';
    return { key, label: VERDICTS[key][cause], cause };
  }

  function avg(a) { const v = a.filter(x => x != null); return v.length ? v.reduce((s, x) => s + x, 0) / v.length : null; }
  function std(a) { const m = avg(a); return Math.sqrt(avg(a.map(x => (x - m) ** 2))); }

  return { TZ, MODELS, PREV_MODELS, ENSEMBLES, ENS_MODELS, HOURLY_VARS, ZONES, DAYS,
    LOADS, FIBRES, SITES, SPACINGS, FACINGS, RPMS, DEFAULT_SETUP,
    nearestZone, todayYMD, addDays, esWater, esIce, RMC, emc, solarPos, windExposure, fabricFluxes, dryingRate, dryingCurve, estimateDryHours,
    parseDeterministic, parseEnsemble, parsePrevious, analyse, verdict, verdictCause };
})();

if (typeof module !== 'undefined') module.exports = Core;
