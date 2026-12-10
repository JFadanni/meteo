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
  const HANG_GRACE_H = 0.5;  // today: after the hang time + this, the day has started (see analyse)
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
  // ARPAV zone of a place ({ lat, lon, zoneId? }): the one chosen by hand, else the nearest; farther than 70 km from
  // every zone the place is outside Veneto and gets no ARPAV bulletin.
  function arpavZone({ lat, lon, zoneId = null }) {
    const nz = nearestZone(lat, lon);
    const manual = zoneId ? ZONES.find(z => z.id === zoneId) : null;
    return { zone: manual || nz.zone, inVeneto: !!manual || nz.distKm < 70, distKm: nz.distKm };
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

  // Sunrise, sunset and solar noon in local clock hours (Europe/Rome) from astronomy alone, for when no forecast is
  // at hand (the obstacle page). Same declination as solarPos; equation of time to ±1 min; −0.833° for refraction and
  // the sun's disc. Agrees with Open-Meteo's times within a few minutes.
  function sunTimes(ymd, lat, lon) {
    const [y, m, d] = ymd.split('-').map(Number);
    const doy = (Date.UTC(y, m - 1, d) - Date.UTC(y, 0, 0)) / 864e5;
    const dec = 23.44 * RAD * Math.sin(2 * Math.PI * (284 + doy) / 365);
    const B = 2 * Math.PI * (doy - 81) / 364;
    const eot = 9.87 * Math.sin(2 * B) - 7.53 * Math.cos(B) - 1.5 * Math.sin(B);          // minutes
    const off = Number(hourFmt.format(new Date(Date.UTC(y, m - 1, d, 12))).split(':')[0]) - 12;   // UTC+1 or +2
    const solarNoon = 12 - lon / 15 + off - eot / 60, phi = lat * RAD;
    const cw = (Math.sin(-0.833 * RAD) - Math.sin(phi) * Math.sin(dec)) / (Math.cos(phi) * Math.cos(dec));
    const half = Math.acos(clamp(cw, -1, 1)) / RAD / 15;
    return { sunrise: solarNoon - half, sunset: solarNoon + half, solarNoon };
  }
  // The same, shaped like Open-Meteo's daily sunrise/sunset (the `sun` argument of dayWindow) for the given days.
  function sunDaily(dates, lat, lon) {
    const iso = (ymd, h) => `${ymd}T${String(Math.floor(h)).padStart(2, '0')}:${String(Math.floor((h % 1) * 60)).padStart(2, '0')}`;
    const t = dates.map(d => sunTimes(d, lat, lon));
    return { daily: { time: dates, sunrise: t.map((x, i) => iso(dates[i], x.sunrise)), sunset: t.map((x, i) => iso(dates[i], x.sunset)) } };
  }

  // ---------------------------------------------------------------------------
  // HORIZON — buildings and trees around the rack, measured with the phone's camera and compass (orizzonte.html).
  // A sky mask on an angular grid of HZ_STEP° of compass azimuth × HZ_STEP° of elevation (0–90°). Each cell holds the
  // share of sky seen there: 0 = solid obstacle, 1 = open sky, in between = the gaps in a tree crown; NaN = not
  // measured (treated as open: the site's own rules still apply there). Kept as a string, one character per cell,
  // azimuth-major: '0'–'9' = share × 9 rounded, '.' = not measured, 'f' = a tree that loses its leaves (marked by hand:
  // HZ_TREE.bare from December to March, HZ_TREE.leafy from May to October, changing through April and November;
  // HZ_DECIDUOUS in the decoded cells). With setup.horizon (from decodeHorizon):
  //  - the direct beam is scaled by the sky share along the sun's path within each hour (sunAt → o.vis);
  //  - diffuse light and the infrared loss scale with the sky seen, relative to the same site with nothing around
  //    (horizonSky), and in a garden the measured mask replaces the "house" rule (the house is in the mask);
  //  - with global radiation only (stations, previous runs) GHI is split into direct and diffuse (Erbs) for the same.
  const HZ_STEP = 2, HZ_NAZ = 360 / HZ_STEP, HZ_NEL = 90 / HZ_STEP;
  // Diffuse light reflected by the obstacles toward the rack, as a share of the sky they hide: walls and crowns of
  // albedo ≈ 0.2 lit by about half the sky (urban radiation models, e.g. SOLWEIG, use wall albedo 0.20).
  const OBST_REFL = 0.1;
  // Trees marked by hand (sky share for the direct beam): a light or bare crown lets about half the sun through, a full
  // one about a tenth. Multiples of 1/9, the precision of the stored mask.
  const HZ_TREE = { bare: 5 / 9, leafy: 1 / 9 }, HZ_DECIDUOUS = -1;
  // Leaf cover of deciduous trees in the Veneto plain (0 bare – 1 full): bare December–March, leaves come out in April,
  // full May–October, they fall in November.
  function leafCover(ymd) {
    const [y, m, d] = ymd.split('-').map(Number), t = Date.UTC(y, m - 1, d), D = (mm, dd) => Date.UTC(y, mm - 1, dd);
    if (t < D(4, 1) || t >= D(12, 1)) return 0;
    if (t < D(5, 1)) return (t - D(4, 1)) / (D(5, 1) - D(4, 1));
    if (t < D(11, 1)) return 1;
    return (D(12, 1) - t) / (D(12, 1) - D(11, 1));
  }
  // Sky share of a deciduous cell on date ymd; without a date, the yearly mean (leaves for ≈ 214 days of 365).
  const deciduousValue = ymd => HZ_TREE.bare + (HZ_TREE.leafy - HZ_TREE.bare) * (ymd ? leafCover(ymd) : 214 / 365);
  function encodeHorizon(cells) {
    let s = '';
    for (let i = 0; i < HZ_NAZ * HZ_NEL; i++) {
      const v = cells[i];
      s += v === HZ_DECIDUOUS ? 'f' : Number.isFinite(v) ? String(Math.round(clamp(v, 0, 1) * 9)) : '.';
    }
    return s;
  }
  function decodeHorizon(str) {
    if (typeof str !== 'string' || str.length !== HZ_NAZ * HZ_NEL || /[^0-9.f]/.test(str)) return null;
    const cells = new Float32Array(str.length);
    let deciduous = 0;
    for (let i = 0; i < str.length; i++) {
      const c = str[i];
      cells[i] = c === '.' ? NaN : c === 'f' ? (deciduous++, HZ_DECIDUOUS) : Number(c) / 9;
    }
    return { cells, memo: {}, deciduous };
  }
  // The same horizon with the deciduous trees as they are on date ymd (memoised per leaf level): for the calculations
  // of a few days around a date, diffuse light included. Without deciduous cells, hz itself.
  function horizonForDate(hz, ymd) {
    if (!hz || !hz.deciduous) return hz;
    const lvl = Math.round(leafCover(ymd) * 20), key = `leaf${lvl}`;
    if (!hz.memo[key]) {
      const v = HZ_TREE.bare + (HZ_TREE.leafy - HZ_TREE.bare) * lvl / 20;
      hz.memo[key] = { cells: hz.cells.map(x => (x === HZ_DECIDUOUS ? v : x)), memo: {}, deciduous: 0 };
    }
    return hz.memo[key];
  }
  // Sky share at (el, az): the cell it falls in; 0 below the horizon; null where not measured. Deciduous trees as on
  // date ymd (yearly mean without a date).
  function horizonAt(hz, el, az, ymd = null) {
    if (!(el >= 0)) return 0;
    const i = Math.floor((((az % 360) + 360) % 360) / HZ_STEP) % HZ_NAZ, j = Math.min(HZ_NEL - 1, Math.floor(el / HZ_STEP));
    const v = hz.cells[i * HZ_NEL + j];
    return Number.isNaN(v) ? null : v === HZ_DECIDUOUS ? deciduousValue(ymd) : v;
  }
  // Share of the direct beam that reaches the rack in the hour [H, H+1): the sky share at the sun's position every
  // 10 minutes (1 where not measured), averaged over the moments with the sun above the horizon.
  function sunVisibility(hz, ymd, H, lat, solarNoon, n = 6) {
    let s = 0, k = 0;
    for (let i = 0; i < n; i++) {
      const { el, az } = solarPos(ymd, H + (i + 0.5) / n, lat, solarNoon);
      if (el <= 0) continue;
      s += horizonAt(hz, el, az, ymd) ?? 1; k++;
    }
    return k ? s / k : 1;
  }
  // The sun for the hour [H, H+1): position at mid-hour, plus vis (sunVisibility) with a measured horizon.
  function sunAt(ymd, H, lat, solarNoon, hz = null) {
    const p = solarPos(ymd, H + 0.5, lat, solarNoon);
    return hz ? { ...p, vis: sunVisibility(hz, ymd, H, lat, solarNoon) } : p;
  }
  // Sky seen by the laundry relative to the same site with nothing around. Vertical sheets weight the sky by
  // cos²(elevation): one cos for the solid angle, one for the incidence (averaged over the sheet's orientation). On a
  // balcony that faces a known way only the half in front counts, × cos(Δaz), and only below the balcony above
  // (site.cutoff): the site's own sky factor already accounts for the wall behind and the slab above. Measured cells
  // only; 1 when none; deciduous trees at their yearly mean (horizonForDate first for a given season). Memoised in the
  // decoded horizon.
  function horizonSky(hz, siteKey, facing) {
    const key = `${siteKey}|${facing}`;
    if (hz.memo[key] != null) return hz.memo[key];
    const site = SITES[siteKey] || SITES.aperto, f = site.facade ? FACINGS[facing] : null;
    let num = 0, den = 0;
    for (let i = 0; i < HZ_NAZ; i++) {
      let wa = 1;
      if (f != null) { wa = Math.cos(((i + 0.5) * HZ_STEP - f) * RAD); if (wa <= 0) continue; }
      for (let j = 0; j < HZ_NEL; j++) {
        const el = (j + 0.5) * HZ_STEP;
        if (site.facade && el > site.cutoff) break;
        const v0 = hz.cells[i * HZ_NEL + j], v = v0 === HZ_DECIDUOUS ? deciduousValue(null) : v0;
        if (Number.isNaN(v)) continue;
        const w = wa * Math.cos(el * RAD) ** 2;
        num += w * v; den += w;
      }
    }
    return (hz.memo[key] = den > 0 ? num / den : 1);
  }
  // Diffuse share of global radiation from the clearness index kt = GHI / (1361·sin el) (Erbs et al. 1982).
  function diffuseFraction(ghi, el) {
    if (!(el > 2) || !(ghi > 0)) return 1;
    const kt = clamp(ghi / (1361 * Math.sin(el * RAD)), 0, 1);
    return kt <= 0.22 ? 1 - 0.09 * kt
      : kt <= 0.8 ? 0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4 : 0.165;
  }

  // Direct beam intercepted per m² of hung sheet (both faces), before crowding. measured: the obstacles come from a
  // measured horizon (applied by the caller), so the garden's "house behind" rule is not used.
  function directOnSheet(dni, el, az, site, facing, measured = false) {
    if (dni <= 20 || el <= 0) return 0;
    const ce = Math.cos(el * RAD);
    const f = FACINGS[facing];
    if (!site.facade) {                                             // random orientation: mean |cos Δaz| = 2/π
      const beam = dni * ce * 2 / Math.PI;
      if (measured || f == null || az == null) return beam;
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

    // with a measured horizon: sky seen (infrared loss) and, for diffuse light, the sky plus what the obstacles reflect
    const hz = setup.horizon || null, hzSky = hz ? horizonSky(hz, setup.site, setup.facing) : 1;
    const hzDif = hzSky + OBST_REFL * (1 - hzSky);
    const sky = hz ? site.sky * hzSky : !site.facade && FACINGS[setup.facing] != null ? site.houseSky : site.sky;
    const skyDif = hz ? site.sky * hzDif : sky;
    const ghi = Math.max(0, o.ghi ?? 0);
    let sw;
    if (o.dni != null && o.dif != null) {
      const dni = Math.max(0, o.dni), dif = Math.max(0, o.dif);
      let el = o.el;                                                // from geometry, else from GHI = DNI·sinEl + DIF
      if (el == null) el = dni > 20 ? Math.asin(clamp((ghi - dif) / dni, 0, 1)) / RAD : 0;
      sw = directOnSheet(dni, el, o.az, site, setup.facing, !!hz) * (hz ? o.vis ?? 1 : 1) + skyDif * (dif + GROUND_ALB * ghi);
    } else {
      sw = (site.facade ? 0.6 : 1.1) * ghi;                         // fallback: typical sheet/horizontal ratio
      if (hz && o.el != null) {                                     // obstacles: on the diffuse and the direct share
        const kd = diffuseFraction(ghi, o.el);
        sw *= kd * hzDif + (1 - kd) * (o.vis ?? 1);
      }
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

  // When the direct sun reaches the rack on a clear day, between the hours start and end: every 5 minutes, the site's
  // own geometry (façade, balcony above, house) and, with a measured horizon, the sky share at the sun's position:
  // ≥ 0.7 sun, 0.15–0.7 partly ('filtrato': through branches, or on the edge of an obstacle), less = shade. Returns { spans: [{ from, to, kind }],
  // sole, filtrato } (hours).
  function directSunSpans({ hz = null, date, lat, solarNoon, start, end, setup = {} }) {
    const site = SITES[setup.site] || SITES.aperto, n = Math.round((end - start) * 12);
    const spans = [];
    let sole = 0, filtrato = 0;
    for (let i = 0; i < n; i++) {
      const t = start + i / 12;
      const { el, az } = solarPos(date, t + 1 / 24, lat, solarNoon);
      const v = directOnSheet(1000, el, az, site, setup.facing, !!hz) > 0 ? (hz ? horizonAt(hz, el, az, date) ?? 1 : 1) : 0;
      const kind = v >= 0.7 ? 'sole' : v >= 0.15 ? 'filtrato' : null;
      if (!kind) continue;
      if (kind === 'sole') sole += 1 / 12; else filtrato += 1 / 12;
      const last = spans[spans.length - 1];
      if (last && last.kind === kind && Math.abs(last.to - t) < 1e-6) last.to = t + 1 / 12;
      else spans.push({ from: t, to: t + 1 / 12, kind });
    }
    return { spans, sole, filtrato };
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

  // Previous runs: precipitation_previous_day1 drives the run-to-run consistency; the other variables
  // (day1 = issued ~24 h earlier, day2 = ~48 h earlier) feed the evening check's trend.
  const PREV_VARS = ['precipitation', 'temperature_2m', 'relative_humidity_2m', 'shortwave_radiation', 'wind_speed_10m', 'cloud_cover'];
  function parsePrevious(json) {
    const h = json.hourly, idx = indexByTime(h.time);
    const models = PREV_MODELS.map(id => {
      const s = {};
      for (const n of [1, 2]) for (const v of PREV_VARS) s[`${v}_${n}`] = h[`${v}_previous_day${n}_${id}`] || null;
      return { id, rain: s.precipitation_1, s };
    }).filter(m => m.rain);
    return { idx, models };
  }

  // ---- ARPAV bulletin XML ----
  // One parser for the browser and for Node (tools/verifica_serale.js, where there is no DOMParser): regular
  // expressions on the text of bollettino_widget.xml (days of a zone: sky, rain, temperatures) and bollettino_bot.xml
  // (the forecaster's reliability for each slot).
  const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
  const xmlDecode = s => String(s ?? '').replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
  const xmlAttr = (attrs, name) => { const m = new RegExp(`\\b${name}="([^"]*)"`).exec(attrs || ''); return m ? xmlDecode(m[1]) : null; };
  // "ven  4 dicembre notte/mattina" → 'YYYY-MM-DD'. The year comes from refYMD, the bulletin's own date: a bulletin
  // of late December can speak of January (next year), and one of early January of December (previous year).
  function italianDateToYMD(s, refYMD) {
    const m = /(\d{1,2})\s+([a-zà]+)/i.exec(s || ''); if (!m) return null;
    const mon = MESI.indexOf(m[2].toLowerCase()); if (mon < 0) return null;
    const refMon = Number(refYMD.slice(5, 7));
    let y = Number(refYMD.slice(0, 4));
    if (mon === 0 && refMon === 12) y++;
    if (mon === 11 && refMon === 1) y--;
    return `${y}-${String(mon + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
  }
  // { issued: 'YYYY-MM-DD HH:MM', date: 'YYYY-MM-DD', updated, zoneName, days: [{ date, time ('am'|'pm'|'all'), tmin,
  // tmax, tLabel, img, sky, rainPerc, rain, att? }] }. today: fallback for the year when the bulletin has no date.
  function parseArpav(widget, bot, zoneId, today = todayYMD()) {
    widget = widget || '';
    const head = /<bulletin\b([^>]*)>/.exec(widget);
    const date = head ? xmlAttr(head[1], 'date') : null, time = head ? xmlAttr(head[1], 'time') : null;
    const upd = /<data_aggiornamento\b([^>]*)>/.exec(widget);
    const mg = new RegExp(`<meteogram\\b([^>]*\\bzoneid="${zoneId}"[^>]*)>([\\s\\S]*?)</meteogram>`).exec(widget);
    const days = [];
    for (const d of mg ? mg[2].matchAll(/<day\b([^>]*)>([\s\S]*?)<\/day>/g) : []) {
      const temps = [...d[2].matchAll(/<temp\b([^>]*?)\/?>/g)].map(t => t[1]);
      const t = temps.find(a => !xmlAttr(a, 'meters')) ?? temps[0];
      const sky = /<sky\b([^>]*?)(?:\/>|>([\s\S]*?)<\/sky>)/.exec(d[2]);
      const rain = /<rain\b([^>]*?)(?:\/>|>([\s\S]*?)<\/rain>)/.exec(d[2]);
      days.push({
        date: xmlAttr(d[1], 'date'), time: xmlAttr(d[1], 'time'),
        tmin: (t && xmlAttr(t, 'min')) || '', tmax: (t && xmlAttr(t, 'max')) || '',
        tLabel: t && xmlAttr(t, 'meters') ? `${xmlAttr(t, 'meters')} m` : '',
        img: (sky && xmlAttr(sky[1], 'img')) || '', sky: sky ? xmlDecode(sky[2]) : '',
        rainPerc: parseInt((rain && xmlAttr(rain[1], 'perc')) || '0', 10) || 0, rain: rain ? xmlDecode(rain[2]) : '',
      });
    }
    const ref = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : today;
    const mz = new RegExp(`<meteogramma\\b[^>]*\\bzoneid="${zoneId}"[^>]*>([\\s\\S]*?)</meteogramma>`).exec(bot || '');
    for (const sc of mz ? mz[1].matchAll(/<scadenza\b([^>]*)>([\s\S]*?)<\/scadenza>/g) : []) {
      const lab = xmlAttr(sc[1], 'data') || '';
      const when = italianDateToYMD(lab, ref);
      const slot = /notte|mattin/i.test(lab) ? 'am' : /pomerig|sera/i.test(lab) ? 'pm' : 'all';
      const att = xmlDecode((/<ATTENDIBILITA\b[^>]*>([\s\S]*?)<\/ATTENDIBILITA>/.exec(sc[2]) || [])[1]);
      const e = days.find(x => x.date === when && x.time === slot);
      if (e && att) e.att = att;
    }
    return { issued: head ? `${date} ${time}` : '', date: ref, updated: (upd && xmlAttr(upd[1], 'date')) || '',
      zoneName: (mg && xmlAttr(mg[1], 'name')) || '', days };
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

  // Drying window of a day: ~1.5 h after sunrise (dew gone) until ~15 min before sunset; stesa = a later hang time
  // (whole hour), when chosen. Without sunrise/sunset data: 7:30–17:00. The same for the forecast and the observations.
  function dayWindow(sun, date, stesa = null) {
    const i = sun ? sun.daily.time.indexOf(date) : -1;
    const sunrise = i >= 0 ? hourOf(sun.daily.sunrise[i]) : 7.5, sunset = i >= 0 ? hourOf(sun.daily.sunset[i]) : 17;
    const winStart = Math.round(sunrise + 1.5);
    return { sunrise, sunset, winStart, start: Number.isInteger(stesa) && stesa > winStart ? stesa : winStart,
      end: Math.floor(sunset - 0.25), solarNoon: (sunrise + sunset) / 2 };
  }

  // Score of a day, 0–100. dryFrac², not ^0.8: laundry that is only half dry at sunset (grey, humid days) still needs a
  // full indoor dry, so the day is close to useless. Used for the forecasts and, with P = 0 or 1, for what was observed.
  // round = false: unrounded, for averages (the drift of the evening check).
  function scoreOf({ dryFrac, P, gust = null, damp = false }, round = true) {
    let s = 100 * dryFrac * dryFrac * Math.pow(1 - P, 1.3);
    if (gust > 60) s *= 0.8;                        // laundry blown off the line
    if (damp) s *= 0.85;                            // fog / low stratus → damp
    return round ? Math.round(s) : s;
  }

  // ---------------------------------------------------------------------------
  // MAIN per-day analysis
  // setup: { rpm, site, spacing, facing } (see DEFAULT_SETUP); lat for the sun's path.
  // stesa: ora di stesa scelta per oggi (intera, ora italiana), solo se più tarda dell'inizio della finestra; stesaDate
// la applica a un altro giorno (es. la previsione di ieri sera per oggi). Senza,
// anche oggi si calcola come se il bucato fosse steso all'inizio della finestra: il punteggio non scende col passare
// delle ore, e si può confrontare con la previsione della sera prima. Quando l'ora di stesa è passata da più di
// HANG_GRACE_H (day.started) oggi non è più tra i giorni da consigliare: chi doveva stendere l'ha già fatto.
function analyse({ det, ens, prev, sun, arpav, load = 'misto', setup = {}, lat = 45.5, now = new Date(), stesa = null, stesaDate = null }) {
    const today = todayYMD(now);
    const stesaDay = stesaDate ?? today;
    const nowH = nowHourFloat(now);
    const opts = { ...DEFAULT_SETUP, ...setup, load: LOADS[load] ? load : 'misto' };
    const { water: target } = dryingCurve([], opts);
    const days = [];

    for (let d = 0; d < DAYS; d++) {
      const date = addDays(today, d);
      // drying window: today as well from its start, unless a later hang time was chosen (stesa)
      const { sunrise, sunset, winStart, start, end, solarNoon } = dayWindow(sun, date, date === stesaDay ? stesa : null);
      const lateToday = end - start < 3;
      const started = d === 0 && nowH >= start + HANG_GRACE_H;

      // Hour intervals [H, H+1) are represented by Open-Meteo time H+1 (precip/radiation are
      // sums/means over the preceding hour).
      const hours = [];
      for (let H = start; H < end; H++) hours.push({ H, key: `${date}T${String(H + 1).padStart(2, '0')}:00` });

      // --- deterministic multimodel ---
      // sun position at mid-interval (radiation is the mean over the hour)
      const sunPos = hours.map(({ H }) => sunAt(date, H, lat, solarNoon, opts.horizon));

      const perModel = [];
      if (det && hours.length) {
        for (const m of det.models) {
          const rates = [], rhs = [], rain = [], gust = [], rh = [], temp = [], wsp = [], ghiA = [], ccA = [];
          let wu = 0, wv = 0, ws = 0, wn = 0;                         // wind vector sum (direction it comes FROM)
          hours.forEach(({ key }, k) => {
            const i = det.idx.get(key);
            const g = v => (i != null && m.s[v] ? m.s[v][i] : null);
            const f = fabricFluxes({
              T: g('temperature_2m'), RH: g('relative_humidity_2m'), vpd: g('vapour_pressure_deficit'),
              wind: g('wind_speed_10m'), windDir: g('wind_direction_10m'), ghi: g('shortwave_radiation'), dni: g('direct_normal_irradiance'),
              dif: g('diffuse_radiation'), cc: g('cloud_cover'), el: sunPos[k].el, az: sunPos[k].az, vis: sunPos[k].vis,
            }, opts);
            rates.push(f ? f.E : null); rhs.push(f ? f.rhs : null);
            const spd = g('wind_speed_10m'), dir = g('wind_direction_10m');
            if (spd != null) { ws += spd; wn++; if (dir != null) { wu += spd * Math.sin(dir * RAD); wv += spd * Math.cos(dir * RAD); } }
            rain.push(g('precipitation')); gust.push(g('wind_gusts_10m')); rh.push(g('relative_humidity_2m'));
            temp.push(g('temperature_2m')); wsp.push(spd); ghiA.push(g('shortwave_radiation')); ccA.push(g('cloud_cover'));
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
            temp, wind: wsp, ghi: ghiA, cc: ccA,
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
      const score = P != null && perModel.length && !lateToday ? scoreOf({ dryFrac, P, gust, damp: fogArpav || rhMean > 92 }) : null;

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
        date, d, start, winStart, started, end, sunrise, sunset, lateToday, hours, meanRates, meanRHs, hourlyP, target,
        load: opts.load, perModel, cumE: cum, dryFrac, dryAt, limit, byLoad, Pdet, Pens, nMem, nWet, wetMeanMm, ensBy,
        tMax: wavg(m => m.tMax), tMin: wavg(m => m.tMin), Parpav, arpavAtt, P, shares, rainMean, gust, windSpeed, windDir, windSteady, rhMean,
        spread, lamShare, PdetPrev, jump, arpavDay, fogArpav, score, conf, confNotes, rainFrom,
      });
    }

    // best day: highest score, earlier day wins ties (within 3 points); not today once its hang time has passed
    let best = null;
    for (const day of days) {
      if (day.score == null || day.started) continue;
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

  // ===========================================================================
  // FORECAST AS ISSUED AT 20:00 THE EVENING BEFORE (Open-Meteo single-runs API)
  // For each model, the latest run that was already available at that time. `every` = hours between runs,
  // `lag` = hours from initialisation to availability on Open-Meteo (measured Nov 2026, rounded up).
  const RUN_SCHEDULE = {
    meteoswiss_icon_ch1: { every: 3, lag: 2.5 }, italia_meteo_arpae_icon_2i: { every: 12, lag: 3 },
    icon_d2: { every: 3, lag: 2 }, meteoswiss_icon_ch2: { every: 6, lag: 3.5 },
    meteofrance_arome_france: { every: 3, lag: 4.5 }, ecmwf_ifs: { every: 6, lag: 7 },
    ecmwf_aifs025_single: { every: 6, lag: 7 }, icon_eu: { every: 3, lag: 3 },
    meteofrance_arpege_europe: { every: 6, lag: 5 }, ukmo_seamless: { every: 6, lag: 7 },   // GFS: no single runs
  };
  const EVENING_HOUR = 20;
  // UTC instant of HH:00 local time on ymd (Europe/Rome, DST-aware).
  const partsFmt = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  function localToUTC(ymd, hh) {
    const [y, m, d] = ymd.split('-').map(Number);
    const want = Date.UTC(y, m - 1, d, hh);
    let t = want;                                       // first guess: local = UTC
    for (let i = 0; i < 2; i++) {
      const p = Object.fromEntries(partsFmt.formatToParts(new Date(t)).map(x => [x.type, x.value]));
      const local = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour);
      t = want - (local - t);                           // offset = local − UTC
    }
    return new Date(t);
  }
  // Initialisation time (UTC, Date) of the run of `model` available at `deadline`; `back` steps further back.
  function runAvailableAt(model, deadline, back = 0) {
    const s = RUN_SCHEDULE[model]; if (!s) return null;
    const t = deadline.getTime() - s.lag * 3600e3;
    const step = s.every * 3600e3;
    return new Date(Math.floor(t / step) * step - back * step);
  }
  const isoRun = d => d.toISOString().slice(0, 16);
  // Merge single-model responses ({id, json}) into the multi-model shape parseDeterministic expects.
  function mergeRuns(list) {
    const times = new Set();
    for (const { json } of list) for (const t of json.hourly.time) times.add(t);
    const time = [...times].sort(), idx = indexByTime(time), hourly = { time };
    for (const { id, json } of list) {
      for (const v of HOURLY_VARS) {
        const src = json.hourly[v]; if (!src) continue;
        const arr = new Array(time.length).fill(null);
        json.hourly.time.forEach((t, i) => { arr[idx.get(t)] = src[i]; });
        hourly[`${v}_${id}`] = arr;
      }
    }
    return { hourly };
  }

  // ===========================================================================
  // OBSERVATIONS (ARPAV stations, via the `dati` branch published by tools/archivia.py)
  // Effective distance: horizontal km plus 1 km per 10 m of height difference (temperature and humidity
  // change with height, and valley/hill stations sit in different air on calm nights).
  function stationDistance(s, lat, lon, elev) {
    const k = Math.cos(lat * RAD);
    const dKm = Math.hypot((s.lat - lat) * 111.2, (s.lon - lon) * 111.2 * k);
    const dz = elev != null && s.z != null ? Math.abs(s.z - elev) : 0;
    return { dKm, eff: Math.hypot(dKm, dz / 10) };
  }
  // Wind measured at hW metres → 10 m (log profile, z0 = 0.1 m), m/s → km/h.
  const windTo10m = (w, hW) => (w == null ? null : w * 3.6 * (hW && hW !== 10 ? Math.log(100) / Math.log(hW / 0.1) : 1));
  // {key: {T, RH, P, SW, W (km/h at 10 m), WD}} from the station files (sun/wind possibly from other stations).
  function obsByHour({ main, sun, wind }) {
    const out = new Map();
    const put = (st, vars, f = v => v) => {
      if (!st) return;
      st.time.forEach((k, i) => {
        for (const v of vars) {
          const x = st[v]?.[i]; if (x == null) continue;
          if (!out.has(k)) out.set(k, {});
          out.get(k)[v] = v === 'W' ? windTo10m(x, st.hW) : f(x);
        }
      });
    };
    put(main, ['T', 'RH', 'P']);
    put(sun, ['SW']);
    put(wind, ['W', 'WD']);
    return out;
  }

  // Weighted multimodel mean of one variable at one time key (weights for lead day d).
  function detMean(det, key, v, d = 0) {
    if (!det) return null;
    const i = det.idx.get(key); if (i == null) return null;
    let s = 0, w = 0;
    for (const m of det.models) {
      const x = m.s[v]?.[i];
      if (x != null) { const ww = m.w[Math.min(d, m.w.length - 1)]; s += ww * x; w += ww; }
    }
    return w ? s / w : null;
  }
  const OBS_VARS = { T: 'temperature_2m', RH: 'relative_humidity_2m', P: 'precipitation', SW: 'shortwave_radiation', W: 'wind_speed_10m' };

  // One day (today by default, or `date`), hour by hour: observed vs current forecast vs the forecast issued at 20:00
  // the evening before that day. Also the drying of the chosen load computed from each, over the part of the day's
  // window already observed. For a past day `det` must include it (Open-Meteo past_days).
  // stesa: ora di stesa (intera) se più tarda dell'inizio della finestra, come in analyse.
  function compareToday({ obs, det, evening, sun, lat = 45.5, load = 'misto', setup = {}, now = new Date(), date = todayYMD(now), stesa = null }) {
    const keys = []; for (let H = 1; H <= 24; H++) keys.push(`${date}T${String(H).padStart(2, '0')}:00`);
    keys[23] = `${addDays(date, 1)}T00:00`;
    const rows = keys.map((key, k) => {
      const o = obs?.get(key) || {};
      const row = { key, H: k + 1, obs: o, now: {}, eve: {}, cc: detMean(det, key, 'cloud_cover', 0) };
      for (const [v, ov] of Object.entries(OBS_VARS)) { row.now[v] = detMean(det, key, ov, 0); row.eve[v] = detMean(evening, key, ov, 1); }
      return row;
    });
    const lastObs = [...rows].reverse().find(r => r.obs.T != null || r.obs.RH != null);

    // error statistics over the observed hours (bias = forecast − observed)
    const stats = {};
    for (const v of ['T', 'RH', 'SW', 'W']) {
      for (const src of ['now', 'eve']) {
        const pairs = rows.filter(r => r.obs[v] != null && r[src][v] != null && (v !== 'SW' || r.obs.SW > 5 || r[src].SW > 5));
        if (pairs.length < 2) continue;
        const e = pairs.map(r => r[src][v] - r.obs[v]);
        (stats[v] ||= {})[src] = { n: pairs.length, bias: avg(e), mae: avg(e.map(Math.abs)),
          obsSum: pairs.reduce((a, r) => a + r.obs[v], 0), fcSum: pairs.reduce((a, r) => a + r[src][v], 0) };
      }
    }
    // rain: totals over the hours with observations
    const rainHours = rows.filter(r => r.obs.P != null);
    const rain = rainHours.length ? {
      n: rainHours.length, obs: rainHours.reduce((a, r) => a + r.obs.P, 0),
      now: rainHours.reduce((a, r) => a + (r.now.P ?? 0), 0), eve: rainHours.reduce((a, r) => a + (r.eve.P ?? 0), 0),
    } : null;

    // drying over today's window, up to the last hour observed, with the same physics as the forecast.
    // Stations measure only global radiation, so all three use GHI alone (no direct/diffuse split) — fair comparison.
    const { winStart, start, end, solarNoon } = dayWindow(sun, date, stesa);
    const opts = { ...DEFAULT_SETUP, ...setup, load: LOADS[load] ? load : 'misto' };
    const drying = {};
    const sunObs = rows.some(r => r.obs.SW != null), windObs = rows.some(r => r.obs.W != null);
    for (const src of ['obs', 'now', 'eve']) {
      const steps = [];
      const stop = src === 'obs' ? end : Math.min(end, drying.obs?.until ?? end);   // forecasts: up to the same hour
      for (let H = start; H < stop; H++) {
        const r = rows[H]; if (!r) break;           // rows[H] is the hour ending at H+1
        const x = r[src];
        // a station without a pyranometer/anemometer borrows the current forecast for that variable
        const ghi = src === 'obs' && !sunObs ? r.now.SW : x.SW;
        const wind = src === 'obs' && !windObs ? r.now.W : x.W;
        if (x.T == null || x.RH == null || ghi == null) break;
        const { el, az, vis } = sunAt(date, H, lat, solarNoon, opts.horizon);
        const f = fabricFluxes({ T: x.T, RH: x.RH, wind, windDir: src === 'obs' ? x.WD : null, ghi, cc: r.cc, el, az, vis }, opts);
        steps.push({ H, E: f?.E ?? null, rhs: f?.rhs ?? null, wet: (x.P ?? 0) >= RAIN_HOUR_MM });
      }
      if (!steps.length) continue;
      const c = dryingCurve(steps, opts);
      drying[src] = { until: steps[steps.length - 1].H + 1, hours: steps.length, dryAt: c.dryAt, dryFrac: c.dryFrac,
        rainHours: steps.filter(s => s.wet).length, steps };
    }
    // rain and humidity over the observed window, for the observed score
    const winRows = rows.slice(start, end);                 // rows[H] is the hour [H, H+1)
    const winObs = {
      rain: winRows.length && winRows.every(r => r.obs.P != null) ? winRows.reduce((a, r) => a + r.obs.P, 0) : null,   // only if complete
      rh: avg(winRows.map(r => r.obs.RH).filter(x => x != null)),
    };
    return { date, rows, lastObs: lastObs ? lastObs.key : null, stats, rain, drying, winObs, window: { start, end, winStart }, sunObs, windObs,
      oriz: !!opts.horizon };
  }

  // The day as it went, from the station data, scored like a forecast (rain in the window: P = 1, else 0). Only once
  // the observations cover the whole drying window (in practice, in the evening); null before. With a gap in the rain
  // data the drying is still given, but not the rain nor the score (rain, P, score null).
  function observedDay(c) {
    const o = c?.drying?.obs;
    if (!o || o.until < c.window.end) return null;
    const rain = c.winObs.rain, P = rain == null ? null : rain >= RAIN_DAY_MM ? 1 : 0;
    return { start: c.window.start, end: c.window.end, dryAt: o.dryAt, dryFrac: o.dryFrac, rain, P, rhMean: c.winObs.rh,
      score: P == null ? null : scoreOf({ dryFrac: o.dryFrac, P, damp: c.winObs.rh != null && c.winObs.rh > 92 }) };
  }

  // How dry the laundry hung at day.start would be at hour t (float, today): the hours already observed at the station
  // (compare, from compareToday) and then the current forecast (day.meanRates). null before the hang time or without
  // data. Returns { frac, dryAt, t (capped at the end of the window), obsUntil (hour up to which it is observed) }.
  function dryingNow({ day, compare = null, t, load = 'misto', setup = {} }) {
    if (!day || day.lateToday || t <= day.start) return null;
    const opts = { ...DEFAULT_SETUP, ...setup, load: LOADS[load] ? load : 'misto' };
    const tt = Math.min(t, day.end);
    const obsSteps = new Map((compare?.date === day.date ? compare.drying?.obs?.steps || [] : []).map(s => [s.H, s]));
    const steps = [];
    let obsUntil = null;
    for (let H = day.start; H < Math.ceil(tt); H++) {
      const o = obsSteps.get(H);
      if (o?.E != null) { steps.push(o); obsUntil = H + 1; continue; }     // observed hours: a prefix (compareToday stops at the first gap)
      const k = H - day.start;
      steps.push({ H, E: day.meanRates[k] ?? null, rhs: day.meanRHs?.[k] ?? null });
    }
    if (!steps.length) return null;
    const full = dryingCurve(steps, opts);
    const partial = tt - Math.floor(tt);
    let frac = full.dryFrac;
    if (partial > 0 && (full.dryAt == null || full.dryAt > tt)) {            // interpolate inside the current hour
      const before = steps.length > 1 ? dryingCurve(steps.slice(0, -1), opts).dryFrac : 0;
      frac = before + (full.dryFrac - before) * partial;
    }
    const dryAt = full.dryAt != null && full.dryAt <= tt ? full.dryAt : null;
    return { frac: dryAt != null ? 1 : frac, dryAt, t: tt, obsUntil };
  }

  // ===========================================================================
  // EVENING CHECK — the evening before the best day, how likely is the verdict to hold until morning?
  //
  // The things that most often turn an evening "sunny tomorrow" into a morning surprise in the Veneto plain:
  //  1. ensemble members disagree with the deterministic verdict (front timing, weak disturbances);
  //  2. the forecast has been drifting run after run (it usually keeps drifting the same way);
  //  3. fog / low stratus in the morning, on which km-scale models often disagree (Nov–Feb);
  //  4. rain at the edges of the window (timing uncertainty of a few hours);
  //  5. the models were clearly wrong today at the local station;
  //  6. ARPAV's own reliability for that day; a score sitting on a category threshold.
  // Each lowers a reliability index R ∈ [0,1] (alta ≥ 0.7, media ≥ 0.45, bassa below).

  // Ensemble members with all the variables needed for the drying physics.
  const ENS_FULL_VARS = ['temperature_2m', 'relative_humidity_2m', 'precipitation', 'wind_speed_10m', 'wind_direction_10m',
    'shortwave_radiation', 'direct_normal_irradiance', 'diffuse_radiation', 'cloud_cover'];
  function parseEnsembleFull(json) {
    const h = json.hourly, idx = indexByTime(h.time);
    const ids = [...ENS_MODELS].sort((a, b) => b.length - a.length);
    const members = new Map();
    for (const k of Object.keys(h)) {
      const v = ENS_FULL_VARS.find(x => k === x || k.startsWith(`${x}_`)); if (!v) continue;
      const rest = k.slice(v.length);
      if (!rest) continue;
      const src = ids.find(id => rest.includes(id)); if (!src) continue;
      const mm = /_member(\d+)/.exec(rest), mid = `${src}#${mm ? Number(mm[1]) : 0}`;
      if (!members.has(mid)) members.set(mid, { src, s: {} });
      members.get(mid).s[v] = h[k];
    }
    return { idx, members: [...members.values()] };
  }

  const category = s => (s == null ? null : s >= 70 ? 3 : s >= 50 ? 2 : s >= 30 ? 1 : 0);
  const CAT_NAME = ['sotto 30', 'tra 30 e 49', 'tra 50 e 69', 'da 70 in su'];   // the score bands of the verdicts
  function quantile(sorted, q) {          // sorted: [{v, w}] by v, weights summing to 1
    let c = 0;
    for (const x of sorted) { c += x.w; if (c >= q) return x.v; }
    return sorted.length ? sorted[sorted.length - 1].v : null;
  }

  function eveningCheck({ day, ensFull, prev, compare, setup = {}, lat = 45.5 }) {
    const opts = { ...DEFAULT_SETUP, ...setup, load: day.load };
    const solarNoon = (day.sunrise + day.sunset) / 2;
    const sunPos = day.hours.map(({ H }) => sunAt(day.date, H, lat, solarNoon, opts.horizon));
    const reasons = [];
    let R = 1;
    const cat = category(day.score);

    // --- 1. ensemble: drying + rain per member → distribution of the score ---
    let ens = null;
    if (ensFull && day.hours.length) {
      const pts = [];
      const by = {};
      for (const mem of ensFull.members) {
        const sys = ENSEMBLES.find(e => e.id === mem.src); if (!sys) continue;
        const g = (v, i) => (i == null || !mem.s[v] ? null : mem.s[v][i]);
        const steps = [], rainV = [], rhV = [];
        let ok = true;
        day.hours.forEach(({ H, key }, k) => {
          const i = ensFull.idx.get(key);
          const p = g('precipitation', i); if (p == null) { ok = false; return; }
          rainV.push(p); rhV.push(g('relative_humidity_2m', i));
          const f = fabricFluxes({ T: g('temperature_2m', i), RH: g('relative_humidity_2m', i), wind: g('wind_speed_10m', i),
            windDir: g('wind_direction_10m', i), ghi: g('shortwave_radiation', i), dni: g('direct_normal_irradiance', i),
            dif: g('diffuse_radiation', i), cc: g('cloud_cover', i), el: sunPos[k].el, az: sunPos[k].az, vis: sunPos[k].vis }, opts);
          if (!f) { ok = false; return; }                 // e.g. ICON-EU-EPS has no humidity: not usable for drying
          steps.push({ H, E: f.E, rhs: f.rhs });
        });
        if (!ok) continue;
        // the same score as the day (scoreOf), with this scenario's rain and humidity
        const wet = rainV.reduce((a, b) => a + b, 0) >= RAIN_DAY_MM;
        const { dryFrac } = dryingCurve(steps, opts);
        (by[sys.id] ||= { sys, list: [] }).list.push(scoreOf({ dryFrac, P: wet ? 1 : 0, gust: day.gust, damp: day.fogArpav || avg(rhV) > 92 }));
      }
      let wsum = 0;
      for (const { sys, list } of Object.values(by)) {
        if (list.length < 5) continue;
        const w = sys.w[Math.min(day.d, sys.w.length - 1)];
        wsum += w;
        for (const v of list) pts.push({ v, w: w / list.length, sys: sys.id });
      }
      if (wsum > 0 && pts.length) {
        pts.forEach(p => { p.w /= wsum; });
        pts.sort((a, b) => a.v - b.v);
        const pSame = pts.reduce((a, p) => a + (category(p.v) === cat ? p.w : 0), 0);
        const pGood = pts.reduce((a, p) => a + (p.v >= 50 ? p.w : 0), 0);
        const pBad = pts.reduce((a, p) => a + (p.v < 30 ? p.w : 0), 0);
        ens = { n: pts.length, pSame, pGood, pBad, q10: quantile(pts, 0.1), q50: quantile(pts, 0.5), q90: quantile(pts, 0.9),
          systems: Object.values(by).filter(b => b.list.length >= 5).map(b => ({ id: b.sys.id, name: b.sys.name, n: b.list.length })) };
        R -= 1.2 * (1 - pSame);                  // alta needs ≳ 75 scenarios in 100 agreeing; a coin flip is bassa
        if (pSame < 0.6) reasons.push({ k: 'ens', sev: pSame < 0.4 ? 2 : 1,
          t: `gli scenari dell’ensemble non sono d’accordo: il punteggio resta ${CAT_NAME[cat]} solo in ${Math.round(pSame * 100)} casi su 100` });
      }
    }

    // --- 2. drift over the last runs (deterministic, same GHI-only physics for every run age) ---
    let trend = null;
    if (prev && day.hours.length) {
      const ages = { 0: [], 1: [], 2: [] };
      for (const pm of prev.models) {
        const nowM = day.perModel.find(m => m.id === pm.id); if (!nowM) continue;
        for (const n of [1, 2]) {
          const steps = [], rain = [];
          let ok = true;
          day.hours.forEach(({ H, key }, k) => {
            const i = prev.idx.get(key);
            const g = v => (i == null ? null : pm.s[`${v}_${n}`]?.[i] ?? null);
            const f = fabricFluxes({ T: g('temperature_2m'), RH: g('relative_humidity_2m'), wind: g('wind_speed_10m'),
              ghi: g('shortwave_radiation'), cc: g('cloud_cover'), el: sunPos[k].el, az: sunPos[k].az, vis: sunPos[k].vis }, opts);
            if (!f || g('precipitation') == null) { ok = false; return; }
            steps.push({ H, E: f.E, rhs: f.rhs }); rain.push(g('precipitation'));
          });
          if (!ok) continue;
          const df = dryingCurve(steps, opts).dryFrac, wet = rain.reduce((a, b) => a + b, 0) >= RAIN_DAY_MM;
          ages[n].push({ w: nowM.w, s: scoreOf({ dryFrac: df, P: wet ? 1 : 0 }, false) });
        }
        // the current run of the same model, through the same GHI-only path
        const steps = day.hours.map(({ H }, k) => {
          const f = fabricFluxes({ T: nowM.temp?.[k], RH: nowM.rh[k], wind: nowM.wind?.[k], ghi: nowM.ghi?.[k], cc: nowM.cc?.[k],
            el: sunPos[k].el, az: sunPos[k].az, vis: sunPos[k].vis }, opts);
          return f ? { H, E: f.E, rhs: f.rhs } : { H, E: null };
        });
        const df = dryingCurve(steps, opts).dryFrac;
        ages[0].push({ w: nowM.w, s: scoreOf({ dryFrac: df, P: nowM.rainSum >= RAIN_DAY_MM ? 1 : 0 }, false) });
      }
      const mean = a => (a.length ? a.reduce((x, y) => x + y.w * y.s, 0) / a.reduce((x, y) => x + y.w, 0) : null);
      const s0 = mean(ages[0]), s1 = mean(ages[1]), s2 = mean(ages[2]);
      if (s0 != null && s1 != null) {
        trend = { s0, s1, s2, d1: s0 - s1, d2: s2 != null ? s1 - s2 : null };
        const mag = Math.abs(trend.d1), same = trend.d2 != null && Math.sign(trend.d1) === Math.sign(trend.d2) && Math.abs(trend.d2) >= 8;
        R -= 0.25 * Math.min(1, mag / 30) + (same ? 0.1 : 0);
        if (mag >= 15) reasons.push({ k: 'trend', sev: mag >= 30 ? 2 : 1,
          t: `la previsione è ${trend.d1 < 0 ? 'peggiorata' : 'migliorata'} di ${Math.round(mag)} punti rispetto a ieri${same ? ', e nella stessa direzione del giorno prima: la tendenza può continuare' : ''}` });
      }
    }

    // --- 3. morning fog / low stratus: do the models agree? ---
    const morning = day.perModel.map(m => ({ w: m.w, rh: avg(m.rh.slice(0, 2)), wind: m.windMean }));   // first 2 h: when you hang it
    let fog = null;
    if (morning.length) {
      const W = morning.reduce((a, m) => a + m.w, 0);
      const share = morning.reduce((a, m) => a + (m.rh >= 95 ? m.w : 0), 0) / W;
      fog = { share };
      if (share >= 0.2 && share <= 0.8) {
        R -= 0.15;
        reasons.push({ k: 'fog', sev: 1, t: `nebbia o nubi basse al mattino: ${Math.round(share * 100)}% dei modelli le prevede, gli altri no — è la causa più comune di sorprese in pianura` });
      } else if (share > 0.8 || day.fogArpav) {
        reasons.push({ k: 'fog', sev: 0, t: 'probabile nebbia al mattino: stendi solo quando si è diradata' });
      }
    }

    // --- 4. rain timing at the edges of the window ---
    const hp = day.hourlyP.filter(p => p != null);
    if (hp.length && (day.P ?? 0) < 0.6) {
      const mid = hp.filter(p => p >= 0.2 && p <= 0.6).length;
      if (mid >= 1) {
        R -= 0.1;
        const k = day.hourlyP.findIndex(p => p != null && p >= 0.2);
        reasons.push({ k: 'timing', sev: 1, t: `possibile pioggia ${k >= 0 ? `dalle ${day.hours[k].H}` : 'in alcune ore'}: l’orario esatto è incerto di qualche ora` });
      }
    }

    // --- 5. how wrong were the models today, at the nearest station? ---
    if (compare?.stats) {
      const t = compare.stats.T?.now, h = compare.stats.RH?.now, r = compare.rain;
      const bad = [];
      if (t && t.n >= 4 && Math.abs(t.bias) >= 2.5) bad.push(`temperatura ${t.bias > 0 ? 'più alta' : 'più bassa'} di ${Math.abs(t.bias).toFixed(1).replace('.', ',')}°`);
      if (h && h.n >= 4 && Math.abs(h.bias) >= 10) bad.push(`umidità ${h.bias > 0 ? 'più alta' : 'più bassa'} di ${Math.round(Math.abs(h.bias))} punti`);
      if (r && r.obs >= 1 && r.now < 0.3) bad.push(`${r.obs.toFixed(1).replace('.', ',')} mm di pioggia non prevista`);
      if (bad.length) {
        R -= 0.1;
        reasons.push({ k: 'today', sev: 1, t: `oggi alla stazione i modelli hanno sbagliato (${bad.join(', ')}): la situazione è più difficile del solito da prevedere` });
      }
    }

    // --- 6. ARPAV reliability, model spread, closeness to a threshold ---
    if (day.arpavAtt && ARPAV_W[day.arpavAtt] <= 0.35) {
      R -= 0.1; reasons.push({ k: 'arpav', sev: 1, t: `ARPAV stessa indica un’attendibilità ${day.arpavAtt} per domani` });
    }
    if (day.spread != null && day.spread > 0.5) {
      R -= 0.05; reasons.push({ k: 'spread', sev: 0, t: 'i modelli differiscono molto sulla velocità di asciugatura' });
    }
    const near = [30, 50, 70].map(th => Math.abs(day.score - th)).reduce((a, b) => Math.min(a, b), 99);
    if (day.score != null && near <= 4) {
      R -= 0.1; reasons.push({ k: 'edge', sev: 0, t: `il punteggio (${day.score}) è al confine tra due giudizi` });
    }

    R = clamp(R, 0, 1);
    const rel = R >= 0.7 ? 'alta' : R >= 0.45 ? 'media' : 'bassa';
    reasons.sort((a, b) => b.sev - a.sev);
    return { date: day.date, score: day.score, cat, catName: CAT_NAME[cat], R, rel, ens, trend, fog, reasons };
  }

  // In the morning the comparison page also shows yesterday's full day, until this hour (local time).
  const YESTERDAY_UNTIL = 12;
  const showYesterday = (now = new Date()) => nowHourFloat(now) < YESTERDAY_UNTIL;

  return { TZ, MODELS, PREV_MODELS, PREV_VARS, ENSEMBLES, ENS_MODELS, HOURLY_VARS, ENS_FULL_VARS, ZONES, DAYS,
    LOADS, FIBRES, SITES, SPACINGS, FACINGS, RPMS, DEFAULT_SETUP, RUN_SCHEDULE, EVENING_HOUR, HANG_GRACE_H, OBS_VARS,
    nearestZone, arpavZone, dayWindow, todayYMD, addDays, nowHourFloat, scoreOf, observedDay, dryingNow, parseArpav, italianDateToYMD, esWater, esIce, RMC, emc, solarPos, windExposure, fabricFluxes, dryingRate, dryingCurve, estimateDryHours,
    sunTimes, sunDaily, HZ_STEP, HZ_NAZ, HZ_NEL, HZ_TREE, HZ_DECIDUOUS, leafCover, deciduousValue, encodeHorizon, decodeHorizon, horizonForDate,
    horizonAt, sunVisibility, sunAt, horizonSky, diffuseFraction, directSunSpans,
    parseDeterministic, parseEnsemble, parsePrevious, parseEnsembleFull, analyse, verdict, verdictCause,
    localToUTC, runAvailableAt, isoRun, mergeRuns, stationDistance, windTo10m, obsByHour, detMean,
    compareToday, eveningCheck, category, YESTERDAY_UNTIL, showYesterday };
})();

if (typeof module !== 'undefined') module.exports = Core;
