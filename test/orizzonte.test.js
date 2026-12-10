// Test della misura degli ostacoli attorno allo stendino: geometria della fotocamera, separazione cielo/ostacoli,
// accumulo, tarature (orizzonte.js) e il loro effetto sull'asciugatura (core.js). I fotogrammi sono sintetici: un
// "mondo" con palazzi, un albero poroso e il sole, ripreso da una fotocamera virtuale. In fondo, un controllo statico
// di riservatezza sul codice della pagina. Run with: node test/orizzonte.test.js
'use strict';
const fs = require('fs');
const path = require('path');
const Core = require('../core.js');
const O = require('../orizzonte.js');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };
const f1 = x => (Number.isFinite(x) ? x.toFixed(1) : String(x));
const LAT = 45.4064, LON = 11.8768;

// ---------------- geometria ----------------
// telefono in verticale, fotocamera verso l'azimut psi, inclinata in su di p gradi: beta = 90 + p, alpha = −psi;
// roll = rotazione attorno all'asse ottico (asse z del dispositivo), in senso antiorario guardando lo schermo
function orient(psi, p = 0, roll = 0) {
  const R = O.rotazione(O.wrap360(-psi), 90 + p, 0), c = Math.cos(roll * Math.PI / 180), s = Math.sin(roll * Math.PI / 180);
  const Z = [c, -s, 0, s, c, 0, 0, 0, 1], M = new Array(9);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[3 * i + j] = R[3 * i] * Z[j] + R[3 * i + 1] * Z[3 + j] + R[3 * i + 2] * Z[6 + j];
  return M;
}
{
  const cam = O.camera({ R: orient(0), w: 72, h: 96, f: 80 });
  const c = O.versoCielo(cam, 36, 48);
  check('telefono dritto verso nord: centro a azimut 0°, elevazione 0°', Math.abs(O.angDiff(c.az, 0)) < 1e-6 && Math.abs(c.el) < 1e-6, `${f1(c.az)} ${f1(c.el)}`);
  const s = O.versoCielo(O.camera({ R: orient(180, 20), w: 72, h: 96, f: 80 }), 36, 48);
  check('verso sud, inclinato di 20°: centro a 180°, 20°', Math.abs(s.az - 180) < 1e-6 && Math.abs(s.el - 20) < 1e-6, `${f1(s.az)} ${f1(s.el)}`);
  const top = O.versoCielo(cam, 36, 0);
  check('il bordo alto del fotogramma è più in alto', top.el > 25 && Math.abs(top.el - Math.atan(48 / 80) * 180 / Math.PI) < 1e-6, f1(top.el));
  const right = O.versoCielo(cam, 72, 48);
  check('il bordo destro è a est del centro (verso nord)', right.az > 20 && right.az < 40, f1(right.az));
  // andata e ritorno, anche con rollio, schermo ruotato e correzione della bussola
  let maxe = 0;
  for (const [psi, p, roll, sch, corr] of [[123, 15, 0, 0, 0], [250, -10, 8, 0, 4.2], [37, 30, -12, 90, -7], [300, 5, 3, 270, 2]]) {
    const k = O.camera({ R: orient(psi, p, roll), w: 72, h: 96, f: 84, schermo: sch, corr });
    for (const [x, y] of [[3, 5], [70, 90], [36, 48], [10, 60]]) {
      const d = O.versoCielo(k, x, y), q = O.versoFoto(k, d.az, d.el);
      maxe = Math.max(maxe, Math.hypot(q.x - x, q.y - y));
    }
  }
  check('versoCielo → versoFoto: andata e ritorno', maxe < 1e-6, `errore max ${maxe.toExponential(1)} punti`);
  check('versoFoto: dietro la fotocamera → null', O.versoFoto(cam, 180, 0) === null);
  const a = O.assetto(O.camera({ R: orient(200, 12, 0), w: 72, h: 96, f: 80 }));
  check('assetto: azimut, inclinazione e rollio nullo', Math.abs(a.az - 200) < 1e-6 && Math.abs(a.el - 12) < 1e-6 && a.rollio < 1e-4, `${f1(a.az)} ${f1(a.el)} ${f1(a.rollio)}`);
  check('assetto: rollio di 8°', Math.abs(O.assetto(O.camera({ R: orient(200, 0, 8), w: 72, h: 96, f: 80 })).rollio - 8) < 0.01);
  check('declinazione a Padova nel 2027 ≈ 4,1° est', Math.abs(O.declinazione(LON) - 4.1) < 0.3, f1(O.declinazione(LON)));
}

// ---------------- un mondo sintetico ----------------
// Palazzi: a sud-est un palazzo di 28° (120–165°), a sud un albero con la chioma da 12° a 35° (175–215°, 45% di
// buchi), a sud-ovest un palazzo basso di 9° (215–260°), altrove orizzonte libero a 2° (case lontane).
const TREE = { a0: 175, a1: 215, base: 12, top: 35, buchi: 0.45 };
function topOf(az) {
  if (az >= 120 && az < 165) return 28;
  if (az >= 215 && az < 260) return 9;
  return 2;
}
const hash = (a, b) => { const s = Math.sin(a * 127.1 + b * 311.7) * 43758.5453; return s - Math.floor(s); };
function treeAt(az, el) {
  if (az < TREE.a0 || az >= TREE.a1 || el >= TREE.top) return null;
  const mid = (TREE.a0 + TREE.a1) / 2, half = (TREE.a1 - TREE.a0) / 2;
  const crown = TREE.top - (TREE.top - TREE.base) * ((az - mid) / half) ** 2;        // chioma tondeggiante
  if (el >= crown) return null;
  return el < TREE.base ? 'tronco' : hash(Math.floor(az * 2), Math.floor(el * 2)) < TREE.buchi ? 'buco' : 'ramo';
}
const SUN_R = 2.5;
function colore(az, el, sole) {
  if (sole && Math.hypot(O.angDiff(az, sole.az) * Math.cos(el * Math.PI / 180), el - sole.el) < SUN_R) return [255, 255, 255];
  const t = treeAt(az, el);
  if (t === 'ramo' || t === 'tronco') return [55, 70, 40];
  if (t !== 'buco' && el < topOf(az)) {
    const win = (Math.floor(az / 3) + Math.floor(el / 3)) % 4 === 0;                  // finestre
    return win ? [60, 65, 75] : [190, 175, 160];                                          // intonaco chiaro al sole
  }
  if (el < 0) return [120, 115, 100];
  const g = Math.min(1, el / 60);                                                       // cielo sereno, più chiaro in basso
  return [Math.round(150 - 60 * g), Math.round(185 - 40 * g), Math.round(235 - 10 * g)];
}
// Fotogramma w×h con sovracampionamento 3×3 (i punti sul bordo sono misti, come in un'immagine vera rimpicciolita).
function render(cam, sole = null) {
  const { w, h } = cam, rgba = new Uint8ClampedArray(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let r = 0, g = 0, b = 0;
    for (let sy = 0; sy < 3; sy++) for (let sx = 0; sx < 3; sx++) {
      const d = O.versoCielo(cam, x + (sx + 0.5) / 3, y + (sy + 0.5) / 3);
      const c = colore(d.az, d.el, sole);
      r += c[0]; g += c[1]; b += c[2];
    }
    const i = 4 * (y * w + x);
    rgba[i] = r / 9; rgba[i + 1] = g / 9; rgba[i + 2] = b / 9; rgba[i + 3] = 255;
  }
  return rgba;
}

// ---------------- segmentazione di un fotogramma ----------------
const W = 72, H = 96, F_TRUE = O.fuocoDa(W, H, 70);                 // la fotocamera "vera" ha 70° di diagonale
{
  const cam = O.camera({ R: orient(140, 12), w: W, h: H, f: F_TRUE });
  const seg = O.segmenta(render(cam), W, H);
  check('fotogramma con palazzo e cielo: segmentazione riuscita', seg.ok, seg.perche);
  let errMax = 0;
  for (let x = 0; x < W; x++) {
    const az = O.versoCielo(cam, x + 0.5, 48).az;
    if (Math.abs(O.angDiff(az, 120)) < 2 || Math.abs(O.angDiff(az, 165)) < 2) continue;  // vicino agli spigoli
    const el = O.versoCielo(cam, x + 0.5, seg.b[x]).el;
    errMax = Math.max(errMax, Math.abs(el - topOf(az)));
  }
  check('linea del cielo sul bordo dei palazzi (muro chiaro con finestre) entro 1,5°', errMax < 1.5, `errore max ${f1(errMax)}°`);

  const camT = O.camera({ R: orient(195, 15), w: W, h: H, f: F_TRUE });
  const segT = O.segmenta(render(camT), W, H);
  // porosità della chioma sotto la linea: media del cielo nei punti della chioma (escluso il tronco)
  let sum = 0, n = 0, above = 0, na = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const d = O.versoCielo(camT, x + 0.5, y + 0.5);
    const t = treeAt(d.az, d.el);
    if (t === 'ramo' || t === 'buco') { sum += segT.v[y * W + x] / 255; n++; if (y < segT.b[x]) { above++; } na++; }
  }
  check('albero: la linea del cielo passa sopra la chioma', above / na < 0.1, `${Math.round(100 * above / na)}% della chioma sopra la linea`);
  check('albero: porosità misurata vicino a quella vera (45%)', n > 50 && sum / n > 0.25 && sum / n < 0.6, `${Math.round(100 * sum / n)}%`);

  const allSky = O.segmenta(render(O.camera({ R: orient(0, 60), w: W, h: H, f: F_TRUE })), W, H);
  check('fotogramma tutto cielo: scartato (niente da separare)', !allSky.ok, allSky.perche);
  const dark = new Uint8ClampedArray(W * H * 4).map((_, i) => (i % 4 === 3 ? 255 : 20 + (i % 7)));
  check('fotogramma buio: scartato', !O.segmenta(dark, W, H).ok);
}

// ---------------- il sole e la taratura della bussola ----------------
{
  const date = '2026-12-09', st = Core.sunTimes(date, LAT, LON);
  const sole = Core.solarPos(date, 11.5, LAT, st.solarNoon);           // 11:30, basso a sud-sud-est
  const camTrue = O.camera({ R: orient(sole.az, sole.el), w: W, h: H, f: F_TRUE });
  const img = render(camTrue, sole);
  const s = O.trovaSole(img, W, H);
  check('sole trovato al centro dell’inquadratura', s && Math.hypot(s.x - W / 2, s.y - H / 2) < 1.5, s ? `${f1(s.x)}, ${f1(s.y)}` : 'null');
  // la bussola sbaglia di 7° (ringhiera di ferro): il sensore dice azimut − 7
  const camMeas = O.camera({ R: orient(sole.az - 7, sole.el), w: W, h: H, f: F_TRUE });
  const c = O.confrontoSole(camMeas, s, sole);
  check('confronto col sole: correzione della bussola di +7°', c && Math.abs(c.dAz - 7) < 0.5 && Math.abs(c.dEl) < 0.5, c ? `${f1(c.dAz)}° ${f1(c.dEl)}°` : 'null');
  check('correzione dalla mediana di campioni concordi', Math.abs(O.correzioneSole([6.8, 7.1, 7.3, 6.9, 7.0].map(dAz => ({ dAz }))).dAz - 7) < 0.2);
  check('campioni discordi: nessuna correzione', O.correzioneSole([1, 7, 15, -4, 9].map(dAz => ({ dAz }))) === null);
  check('troppi pochi campioni: nessuna correzione', O.correzioneSole([7, 7].map(dAz => ({ dAz }))) === null);
  check('scarto oltre 30° con la bussola: scartato', O.confrontoSole(O.camera({ R: orient(sole.az - 40, sole.el), w: W, h: H, f: F_TRUE }), s, sole) === null);
  check('senza bussola (maxDaz 180) anche 40° vanno bene',
    Math.abs(O.confrontoSole(O.camera({ R: orient(sole.az - 40, sole.el), w: W, h: H, f: F_TRUE }), s, sole, 180).dAz - 40) < 0.5);
  // una nuvola grande e luminosa non è il sole
  const cloud = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) { const x = i % W, y = (i - x) / W; const v = x > 10 && x < 60 && y > 5 && y < 40 ? 255 : 150; cloud.set([v, v, v, 255], 4 * i); }
  check('macchia satura grande (nuvola): non è il sole', O.trovaSole(cloud, W, H) === null);
}

// ---------------- una misura completa: giro da est a ovest ----------------
{
  const fDef = O.fuocoDa(W, H);                                       // l'app parte da 78° di diagonale
  const ERR = -5;                                                     // la bussola segna 5° in meno
  const frames = [];
  for (let psi = 80; psi <= 290; psi += 3) {
    for (const p of [5, 20]) frames.push({ psi, p, Rtrue: orient(psi, p), Rmeas: orient(psi + ERR, p) });
  }
  // taratura del campo visivo da coppie successive (stessa inclinazione)
  const segs = frames.map(fr => { const rgba = render(O.camera({ R: fr.Rtrue, w: W, h: H, f: F_TRUE })); return { ...fr, rgba, seg: O.segmenta(rgba, W, H) }; });
  const camMeas = { w: W, h: H, f: fDef };
  const camp = [];
  const byP = p => segs.filter(s => s.p === p && s.seg.ok);
  for (const p of [5, 20]) {
    const l = byP(p);
    for (let i = 2; i < l.length; i++) {                              // fotogrammi a 6° di distanza, come nella pagina (4–12°)
      const v = O.campioneFuoco({ b: l[i - 2].seg.b, R: l[i - 2].Rmeas }, { b: l[i].seg.b, R: l[i].Rmeas }, camMeas);
      if (v != null) camp.push(v);
    }
  }
  const est = O.stimaFuoco(camp, W, H);
  check('taratura del campo visivo: 70° stimati partendo da 78°', est && Math.abs(est.fov - 70) < 2.5, est ? `${f1(est.fov)}° da ${est.n} coppie` : `${camp.length} campioni`);

  // accumulo con f tarato e la correzione della bussola trovata col sole (qui: quella vera)
  const fUse = est ? est.f : fDef;
  const acc = O.nuovoAccumulo();
  for (const s of segs) if (s.seg.ok) O.accumula(acc, O.camera({ R: s.Rmeas, w: W, h: H, f: fUse, corr: -ERR }), s.seg);
  const cells = O.maschera(acc);
  const hz = Core.decodeHorizon(Core.encodeHorizon(cells));
  const topMeasured = az => { for (let el = 0; el < 90; el += 0.5) if ((Core.horizonAt(hz, el, az) ?? 1) >= 0.5) return el; return 90; };
  const errs = [];
  for (const az of [130, 140, 150, 160, 225, 235, 245, 255, 100, 270]) errs.push(Math.abs(topMeasured(az) - topOf(az)));
  check('profilo dei palazzi misurato entro 2,5° (celle di 2°)', Math.max(...errs) <= 2.5, errs.map(f1).join(' '));
  const treeSky = [];
  for (const az of [185, 195, 205]) for (const el of [20, 26]) treeSky.push(Core.horizonAt(hz, el, az));
  const tm = treeSky.reduce((a, b) => a + b, 0) / treeSky.length;
  check('albero: semitrasparente nella maschera (né muro né cielo)', tm > 0.15 && tm < 0.7, `cielo ${Math.round(tm * 100)}%`);
  check('nord non misurato', Core.horizonAt(hz, 10, 0) === null);
  const sec = O.settoreSole({ lat: LAT, lon: LON, setup: { site: 'aperto' } });
  const cov = O.copertura(acc, sec, 0);
  check('settore del sole: da circa 75° a 290° in giardino', sec[180] && sec[100] && sec[280] && !sec[0] && !sec[40] && !sec[320]);
  check('copertura del settore del sole quasi completa', cov.quota > 0.85, `${Math.round(cov.quota * 100)}%, manca ${f1(cov.vicino)}`);
  const secB = O.settoreSole({ lat: LAT, lon: LON, setup: { site: 'balcone', facing: 'E' } });
  check('balcone a est: solo il mattino (azimut < 180°)', secB[100] && !secB[200]);

  // ---------------- foto panoramica ----------------
  const toRGB = rgba => { const o = new Uint8Array(rgba.length / 4 * 3); for (let i = 0, j = 0; i < rgba.length; i += 4) { o[j++] = rgba[i]; o[j++] = rgba[i + 1]; o[j++] = rgba[i + 2]; } return o; };
  const ft = O.foto(segs.filter(x => x.seg.ok).map(x => ({ R: x.Rmeas, schermo: 0, w: W, h: H, rgb: toRGB(x.rgba) })), { f: fUse, corr: -ERR });
  const pxAt = (az, el) => { const x = Math.floor(O.wrap360(az - ft.az0) / ft.passo), y = ft.h - 1 - Math.floor(el / ft.passo);
    if (x >= ft.w || y < 0 || y >= ft.h) return null; const o = 3 * (y * ft.w + x); return [ft.rgb[o], ft.rgb[o + 1], ft.rgb[o + 2]]; };
  const Fp = c => (c ? 2.5 * c[2] - 1.5 * c[0] : null);                 // "cielosità" come in segmenta
  check('foto: ritagliata sulla parte vista (il nord non c’è), mezzo grado per punto',
    ft && ft.passo === 0.5 && pxAt(0, 10) === null && pxAt(140, 20) !== null && ft.w * ft.passo < 300, ft && `${ft.w}×${ft.h} da ${ft.az0}°`);
  check('foto: cielo sopra il palazzo, palazzo sotto', Fp(pxAt(140, 40)) - Fp(pxAt(140, 15)) > 150, `${f1(Fp(pxAt(140, 40)))} / ${f1(Fp(pxAt(140, 15)))}`);
  // bordi del palazzo (120° e 165°) a 20° di elevazione: dove la cielosità attraversa la metà
  const edges = [];
  let prev = null;
  for (let a = 100; a < 172; a += 0.5) {                               // fino a prima dell'albero (175°)
    const v = Fp(pxAt(a, 20)), mid = (Fp(pxAt(100, 20)) + Fp(pxAt(140, 20))) / 2;
    if (prev != null && (prev - mid) * (v - mid) < 0) edges.push(a);
    prev = v;
  }
  check('foto allineata alla maschera: bordi del palazzo entro 1,5°', edges.length === 2 && Math.abs(edges[0] - 120) <= 1.5 && Math.abs(edges[1] - 165) <= 1.5,
    edges.map(f1).join(' '));
  const enc = O.aBase64(ft.rgb), dec = O.daBase64(enc);
  check('foto: base64 andata e ritorno', dec && dec.length === ft.rgb.length && dec.every((v, i) => v === ft.rgb[i]) && enc.length === Math.ceil(ft.rgb.length / 3) * 4);
  check('base64: lunghezze non multiple di 3 e stringhe non valide', [1, 2, 3, 4, 5].every(n => { const u = Uint8Array.from({ length: n }, (_, i) => 200 + i), d = O.daBase64(O.aBase64(u)); return d && d.length === n && d.every((v, i) => v === u[i]); })
    && O.daBase64('ab$=') === null && O.daBase64('abc') === null);

  // ---------------- effetto sull'asciugatura ----------------
  const date = '2026-12-09', st = Core.sunTimes(date, LAT, LON);
  // il sole d'inverno sta sotto i 22°: il palazzo di 28° a sud-est lo copre la mattina, l'albero a mezzogiorno lo filtra
  const spans = Core.directSunSpans({ hz, date, lat: LAT, solarNoon: st.solarNoon, start: 9, end: 16, setup: { site: 'aperto' } });
  const free = Core.directSunSpans({ hz: null, date, lat: LAT, solarNoon: st.solarNoon, start: 9, end: 16, setup: { site: 'aperto' } });
  check('dicembre: meno sole diretto con gli ostacoli', spans.sole < free.sole - 2 && free.sole > 6.5, `${f1(spans.sole)} h di sole + ${f1(spans.filtrato)} h tra i rami contro ${f1(free.sole)} h`);
  check('dicembre: sole tra i rami attorno a mezzogiorno', spans.spans.some(s => s.kind === 'filtrato' && s.from < 12.5 && s.to > 11.5), JSON.stringify(spans.spans.map(s => [f1(s.from), f1(s.to), s.kind])));
  const june = '2027-06-21', sj = Core.sunTimes(june, LAT, LON);
  const sJ = Core.directSunSpans({ hz, date: june, lat: LAT, solarNoon: sj.solarNoon, start: 9, end: 18, setup: { site: 'aperto' } });
  check('giugno: il sole alto passa sopra gli ostacoli quasi tutto il giorno', sJ.sole > 8, `${f1(sJ.sole)} h`);

  const sky = Core.horizonSky(hz, 'aperto', null);
  check('cielo visibile ridotto ma non annullato', sky > 0.75 && sky < 0.98, f1(sky * 100) + '%');

  // ore di sole sereno d'inverno: asciuga meno con gli ostacoli
  const hours = [];
  for (let H0 = 9; H0 < 16; H0++) {
    const s = Core.sunAt(date, H0, LAT, st.solarNoon, hz), s0 = Core.sunAt(date, H0, LAT, st.solarNoon);
    const sin = Math.max(0, Math.sin(s.el * Math.PI / 180));
    hours.push({ T: 5, RH: 72, wind: 4, cc: 0, dni: 700, dif: 90, ghi: 700 * sin + 90, el: s.el, az: s.az, vis: s.vis, vis0: s0.vis });
  }
  check('sunAt senza orizzonte: nessuna visibilità', hours.every(h => h.vis0 === undefined));
  const base = { site: 'aperto', spacing: 'normale', load: 'pesante' };
  const without = Core.estimateDryHours(hours, base), withHz = Core.estimateDryHours(hours, { ...base, horizon: hz });
  check('giornata serena d’inverno: con gli ostacoli asciuga più lentamente', withHz.dryFrac < without.dryFrac - 0.08,
    `${Math.round(withHz.dryFrac * 100)}% contro ${Math.round(without.dryFrac * 100)}%`);
  // solo radiazione globale (stazioni, corse precedenti): stesso verso
  const ghiOnly = hours.map(({ dni, dif, ...o }) => o);
  const g0 = Core.estimateDryHours(ghiOnly, base), g1 = Core.estimateDryHours(ghiOnly, { ...base, horizon: hz });
  check('solo radiazione globale: con gli ostacoli asciuga più lentamente', g1.dryFrac < g0.dryFrac - 0.03,
    `${Math.round(g1.dryFrac * 100)}% contro ${Math.round(g0.dryFrac * 100)}%`);
  // giornata grigia: conta solo il cielo visibile, l'effetto è piccolo
  const grey = hours.map(h => ({ ...h, dni: 0, dif: 70, ghi: 70, cc: 100, RH: 80 }));
  const gr0 = Core.estimateDryHours(grey, base), gr1 = Core.estimateDryHours(grey, { ...base, horizon: hz });
  const lossSun = (without.dryFrac - withHz.dryFrac) / without.dryFrac, lossGrey = (gr0.dryFrac - gr1.dryFrac) / gr0.dryFrac;
  check('giornata grigia: perde meno che col sole (solo il cielo nascosto)', gr1.dryFrac <= gr0.dryFrac && lossGrey < lossSun / 2,
    `${Math.round(gr1.dryFrac * 100)}% contro ${Math.round(gr0.dryFrac * 100)}%; col sole −${Math.round(lossSun * 100)}%, grigio −${Math.round(lossGrey * 100)}%`);
}

// ---------------- maschera: casi limite e fisica ----------------
{
  const N = Core.HZ_NAZ * Core.HZ_NEL;
  const open = new Float32Array(N).fill(1);
  const hzOpen = Core.decodeHorizon(Core.encodeHorizon(open));
  check('maschera tutta cielo: cielo visibile 100%', Math.abs(Core.horizonSky(hzOpen, 'aperto', null) - 1) < 1e-6);
  const p = { site: 'aperto', spacing: 'normale', load: 'misto' };
  const o = { T: 15, RH: 55, wind: 8, cc: 10, dni: 600, dif: 100, ghi: 500, el: 35, az: 170 };
  const a = Core.fabricFluxes(o, p).E, b = Core.fabricFluxes({ ...o, vis: Core.sunAt('2027-04-10', 12, LAT, 13.2, hzOpen).vis }, { ...p, horizon: hzOpen }).E;
  check('maschera tutta cielo in giardino: stessa asciugatura che senza', Math.abs(a - b) < 1e-9, `${a} ${b}`);
  // muro di 30° tutt'intorno: cielo visibile = 1 − ∫₀^30 cos² / ∫₀^90 cos²
  const wall = new Float32Array(N);
  for (let i = 0; i < Core.HZ_NAZ; i++) for (let j = 0; j < Core.HZ_NEL; j++) wall[i * Core.HZ_NEL + j] = (j + 0.5) * Core.HZ_STEP < 30 ? 0 : 1;
  const hzW = Core.decodeHorizon(Core.encodeHorizon(wall));
  const exact = 1 - (Math.PI / 6 / 2 + Math.sin(Math.PI / 3) / 4) / (Math.PI / 4);
  check('muro di 30° tutt’intorno: cielo visibile ≈ 39%', Math.abs(Core.horizonSky(hzW, 'aperto', null) - exact) < 0.02, `${f1(Core.horizonSky(hzW, 'aperto', null) * 100)}% (esatto ${f1(exact * 100)}%)`);
  check('balcone a sud: conta solo davanti e sotto il balcone di sopra', Core.horizonSky(hzW, 'balcone', 'S') < Core.horizonSky(hzW, 'aperto', null));
  check('sole a 20° dietro il muro: visibilità 0', Core.sunVisibility(hzW, '2026-12-21', 11, LAT, 12.2) === 0);
  check('sole di giugno a mezzogiorno sopra il muro: visibilità 1', Core.sunVisibility(hzW, '2027-06-21', 13, LAT, 13.2) === 1);
  check('codifica: lunghezza sbagliata → null', Core.decodeHorizon('123') === null && Core.decodeHorizon(null) === null);
  check('codifica: caratteri estranei → null', Core.decodeHorizon('x'.repeat(N)) === null);
  const enc = Core.encodeHorizon(new Float32Array(N).fill(NaN));
  check('codifica: celle non misurate → "."', /^\.+$/.test(enc) && Core.horizonAt(Core.decodeHorizon(enc), 10, 180) === null);
  check('sotto l’orizzonte: cielo 0', Core.horizonAt(hzOpen, -1, 180) === 0);
  check('Erbs: sereno → poca diffusa, coperto → tutta diffusa', Core.diffuseFraction(800, 45) < 0.25 && Core.diffuseFraction(80, 45) > 0.95);
  // correzione a mano: bordo a 20° attorno a 90°
  const cells = O.correggi(new Float32Array(N).fill(1), 90, 20);
  const hzC = Core.decodeHorizon(Core.encodeHorizon(cells));
  check('correzione a mano: sotto il bordo ostacolo, sopra cielo, fuori dal pennello invariato',
    Core.horizonAt(hzC, 19, 90) === 0 && Core.horizonAt(hzC, 21, 90) === 1 && Core.horizonAt(hzC, 5, 100) === 1);
  // pennello albero sopra il palazzo appena disegnato, poi un buco di cielo
  O.dipingi(cells, 90, 26, O.ALBERO.rado);
  const hzT = Core.decodeHorizon(Core.encodeHorizon(cells));
  check('pennello albero rado: 8°×8° a metà sole, il palazzo sotto resta, fuori invariato',
    Math.abs(Core.horizonAt(hzT, 26, 90) - 5 / 9) < 1e-6 && Math.abs(Core.horizonAt(hzT, 23, 87) - 5 / 9) < 1e-6 && Core.horizonAt(hzT, 15, 90) === 0
    && Core.horizonAt(hzT, 32, 90) === 1 && Core.horizonAt(hzT, 26, 96) === 1);
  O.dipingi(cells, 90, 10, 1, 2);
  const hzS = Core.decodeHorizon(Core.encodeHorizon(cells));
  check('pennello cielo: toglie l’ostacolo solo lì', Core.horizonAt(hzS, 10, 90) === 1 && Core.horizonAt(hzS, 15, 90) === 0);
  // un albero (largo: il sole in un'ora fa circa 15° di azimut) davanti al sole di mezzogiorno: fitto lo toglie quasi
  // tutto, rado circa metà
  const noon = Core.sunTimes('2026-12-21', LAT, LON).solarNoon, sN = Core.solarPos('2026-12-21', noon, LAT, noon);
  const treeCells = k => Core.decodeHorizon(Core.encodeHorizon(O.dipingi(new Float32Array(N).fill(1), sN.az, sN.el, O.ALBERO[k], 20)));
  const visR = Core.sunVisibility(treeCells('rado'), '2026-12-21', noon, LAT, noon), visF = Core.sunVisibility(treeCells('fitto'), '2026-12-21', noon, LAT, noon);
  check('albero davanti al sole: rado ≈ metà, fitto ≈ un decimo', Math.abs(visR - 5 / 9) < 0.05 && Math.abs(visF - 1 / 9) < 0.05, `${f1(visR * 100)}% / ${f1(visF * 100)}%`);
}

// ---------------- albero che perde le foglie ----------------
{
  const N = Core.HZ_NAZ * Core.HZ_NEL;
  const lc = d => Core.leafCover(d);
  check('foglie: spoglio dicembre–marzo, pieno maggio–ottobre, a metà a metà aprile e metà novembre',
    lc('2027-01-15') === 0 && lc('2027-03-31') === 0 && Math.abs(lc('2027-04-16') - 0.5) < 0.04 && lc('2027-05-01') === 1 && lc('2027-10-31') === 1
    && Math.abs(lc('2027-11-16') - 0.5) < 0.04 && lc('2027-12-01') === 0, ['01-15', '04-16', '07-01', '11-16'].map(d => f1(lc(`2027-${d}`))).join(' '));
  const cells = new Float32Array(N).fill(1);
  O.dipingi(cells, 180, 20, O.ALBERO.caduco, 6);
  const str = Core.encodeHorizon(cells), hz = Core.decodeHorizon(str);
  check('caduco: salvato come "f" e riletto', /f/.test(str) && hz && hz.deciduous > 0 && hz.cells.some(v => v === Core.HZ_DECIDUOUS) && Core.encodeHorizon(hz.cells) === str);
  check('maschera con caratteri estranei: rifiutata', Core.decodeHorizon(str.replace('f', 'x')) === null);
  check('caduco: rado d’inverno, fitto d’estate, medio senza data',
    Math.abs(Core.horizonAt(hz, 20, 180, '2027-01-10') - 5 / 9) < 1e-6 && Math.abs(Core.horizonAt(hz, 20, 180, '2027-07-10') - 1 / 9) < 1e-6
    && Core.horizonAt(hz, 20, 180) > 1 / 9 && Core.horizonAt(hz, 20, 180) < 5 / 9);
  // tutto il cielo di caducifoglie: il sole diretto passa per metà a dicembre, per un decimo a giugno
  const all = Core.decodeHorizon(Core.encodeHorizon(new Float32Array(N).fill(Core.HZ_DECIDUOUS)));
  const visAt = d => { const st = Core.sunTimes(d, LAT, LON); return Core.sunVisibility(all, d, Math.floor(st.solarNoon), LAT, st.solarNoon); };
  check('caduco: sole diretto ≈ 56% a dicembre, ≈ 11% a giugno', Math.abs(visAt('2026-12-21') - 5 / 9) < 1e-3 && Math.abs(visAt('2027-06-21') - 1 / 9) < 1e-3,
    `${f1(visAt('2026-12-21') * 100)}% / ${f1(visAt('2027-06-21') * 100)}%`);
  const sp = d => { const st = Core.sunTimes(d, LAT, LON); return Core.directSunSpans({ hz: all, date: d, lat: LAT, solarNoon: st.solarNoon, start: 10, end: 14, setup: { site: 'aperto' } }); };
  check('caduco: d’inverno sole in parte, d’estate ombra', sp('2026-12-21').filtrato > 3.9 && sp('2027-06-21').filtrato === 0 && sp('2027-06-21').sole === 0);
  const jan = Core.horizonForDate(all, '2027-01-10'), jul = Core.horizonForDate(all, '2027-07-10');
  check('horizonForDate: senza caducifoglie, con i valori della stagione, memorizzato',
    !jan.deciduous && Math.abs(jan.cells[0] - 5 / 9) < 1e-6 && Math.abs(jul.cells[0] - 1 / 9) < 1e-6 && Core.horizonForDate(all, '2027-01-20') === jan
    && Core.horizonForDate(hz.deciduous ? Core.decodeHorizon('0'.repeat(N)) : null, '2027-01-10').deciduous === 0);
  const skyJan = Core.horizonSky(jan, 'aperto', null), skyJul = Core.horizonSky(jul, 'aperto', null), skyMean = Core.horizonSky(all, 'aperto', null);
  check('caduco: d’estate meno cielo visibile che d’inverno, senza data in mezzo', skyJul < skyMean && skyMean < skyJan, `${f1(skyJan * 100)} / ${f1(skyMean * 100)} / ${f1(skyJul * 100)}%`);
}

// ---------------- campo visivo segnato ----------------
{
  const N = Core.HZ_NAZ * Core.HZ_NEL;
  // si parte a 120° e si ruota verso destra fino a 250°; oppure da 250° verso sinistra fino a 120°: stesso campo
  const dx = O.campoDa({ az: 120, giro: 1000 }, { az: 250, giro: 1130 }), sx = O.campoDa({ az: 250, giro: 50 }, { az: 120, giro: -80 });
  check('campo: verso destra e verso sinistra danno lo stesso campo', dx.da === 120 && dx.amp === 130 && sx.da === 120 && sx.amp === 130);
  // attraverso il nord: da 300° a 40° verso destra
  const nord = O.campoDa({ az: 300, giro: 300 }, { az: 40, giro: 400 });
  check('campo: anche a cavallo del nord', nord.da === 300 && nord.amp === 100 && O.nelCampo(nord, 10) && O.nelCampo(nord, 350) && !O.nelCampo(nord, 180));
  // più di mezzo giro: il verso conta (da 100° verso destra per 220° arriva a 320°)
  const largo = O.campoDa({ az: 100, giro: 0 }, { az: 320, giro: 220 });
  check('campo: più largo di mezzo giro', O.nelCampo(largo, 200) && O.nelCampo(largo, 310) && !O.nelCampo(largo, 340) && !O.nelCampo(largo, 60));
  check('campo: quasi un giro intero = nessun muro', O.campoDa({ az: 0, giro: 0 }, { az: 355, giro: 355 }) === null);
  const cells = O.chiudiCampo(new Float32Array(N).fill(1), dx), hz = Core.decodeHorizon(Core.encodeHorizon(cells));
  check('fuori dal campo un muro a ogni altezza, dentro invariato', Core.horizonAt(hz, 5, 100) === 0 && Core.horizonAt(hz, 80, 300) === 0 && Core.horizonAt(hz, 5, 180) === 1 && Core.horizonAt(hz, 40, 125) === 1);
  const sec = O.settoreSole({ lat: LAT, lon: LON, setup: { site: 'aperto' } }), secC = O.settoreNelCampo(sec, dx);
  check('settore del sole ristretto al campo', secC[180] && !secC[100] && !secC[280] && sec[100] && sec[280]);
}

// ---------------- riservatezza: il codice della misura non trasforma in file né invia immagini ----------------
// La foto panoramica (scelta dell'utente) è a bassa risoluzione e resta nel localStorage del telefono, in una chiave
// a parte che non entra nella configurazione per GitHub.
{
  const root = path.join(typeof __dirname !== 'undefined' ? __dirname : 'test', '..');
  for (const f of ['orizzonte.js', 'misura.js']) {
    const p = path.join(root, f);
    if (!fs.existsSync(p)) { check(`${f} esiste`, false); continue; }
    const src = fs.readFileSync(p).toString().replace(/\/\/.*$/gm, '');                 // senza i commenti
    const bad = ['toDataURL', 'toBlob', 'MediaRecorder', 'ImageCapture', 'takePhoto', 'fetch(', 'XMLHttpRequest', 'sendBeacon',
      'WebSocket', 'indexedDB', 'createObjectURL', 'navigator.share', 'download'].filter(k => src.includes(k));
    check(`${f}: nessuna via per trasformare in file o inviare immagini`, !bad.length, bad.join(', '));
  }
  const mis = fs.existsSync(path.join(root, 'misura.js')) ? fs.readFileSync(path.join(root, 'misura.js')).toString() : '';
  const small = Number((mis.match(/const SMALL = (\d+)/) || [])[1]);
  check('fotogrammi analizzati piccoli (≤ 96 punti di lato) e foto a non meno di mezzo grado per punto', small > 0 && small <= 96 && O.FOTO.PASSO >= 0.5, `SMALL ${small}, passo ${O.FOTO.PASSO}°`);
  const cfr = fs.existsSync(path.join(root, 'confronto.js')) ? fs.readFileSync(path.join(root, 'confronto.js')).toString() : '';
  const exp = (cfr.match(/function hzExport\(\)[^\n]*/) || [''])[0];
  check('nella configurazione per GitHub solo data e uso degli ostacoli, né maschera né foto', /data: o\.data, attivo:/.test(exp) && !/cielo|foto|lat|lon|nome/.test(exp), exp);
  const m = fs.existsSync(path.join(root, 'misura.js')) ? fs.readFileSync(path.join(root, 'misura.js')).toString() : '';
  check('misura.js: la fotocamera si spegne (track.stop) e chiede una risoluzione bassa', /\.stop\(\)/.test(m) && /width:\s*\{\s*ideal:\s*640/.test(m));
  check('misura.js: niente audio', /audio:\s*false/.test(m));
}

console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
if (failed && typeof process !== 'undefined') process.exit(1);
