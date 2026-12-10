// orizzonte.js — misura degli ostacoli attorno allo stendino (palazzi, alberi) con la fotocamera e i sensori di
// orientamento del telefono. Logica pura, senza DOM: geometria della fotocamera, separazione cielo/ostacoli su
// fotogrammi piccoli, accumulo nella maschera del cielo di Core (celle di Core.HZ_STEP gradi), tarature del campo
// visivo e della bussola. La pagina è misura.js (orizzonte.html); test in test/orizzonte.test.js.
//
// Riservatezza: qui arrivano solo fotogrammi già rimpiccioliti a circa 72×96 punti (un punto ≈ 0,7°: un volto o una
// targa non si distinguono). Di ognuno resta quanto cielo c'è in ogni punto e, a fine misura, il suo contributo alla
// foto panoramica alla stessa risoluzione (foto, mezzo grado per punto), che la pagina mostra sotto il grafico e
// conserva sul telefono solo se chi misura lo sceglie. Nessuna immagine viene inviata.
'use strict';

const Orizzonte = (() => {
  const C = typeof Core !== 'undefined' ? Core : require('./core.js');
  const RAD = Math.PI / 180;
  const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
  const wrap360 = a => ((a % 360) + 360) % 360;
  const angDiff = (a, b) => ((((a - b) % 360) + 540) % 360) - 180;   // a − b in [−180, 180)
  const median = a => { const s = [...a].sort((x, y) => x - y), n = s.length; return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : null; };

  // ---------------------------------------------------------------------------
  // ORIENTAMENTO E GEOMETRIA
  // Matrice di rotazione dispositivo → terra (x est, y nord, z in alto) dagli angoli di DeviceOrientation
  // (W3C: R = Rz(alpha)·Rx(beta)·Ry(gamma)). Col telefono in verticale beta ≈ 90° e alpha/gamma sono mal definiti
  // (blocco cardanico), ma la matrice composta resta giusta: si usa sempre la matrice, mai gli angoli da soli.
  function rotazione(alpha, beta, gamma) {
    const a = alpha * RAD, b = beta * RAD, g = gamma * RAD;
    const ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(b), sb = Math.sin(b), cg = Math.cos(g), sg = Math.sin(g);
    return [
      ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
      sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
      -cb * sg, sb, cb * cg,
    ];
  }
  const mul = (R, v) => [R[0] * v[0] + R[1] * v[1] + R[2] * v[2], R[3] * v[0] + R[4] * v[1] + R[5] * v[2], R[6] * v[0] + R[7] * v[1] + R[8] * v[2]];
  const mulT = (R, v) => [R[0] * v[0] + R[3] * v[1] + R[6] * v[2], R[1] * v[0] + R[4] * v[1] + R[7] * v[2], R[2] * v[0] + R[5] * v[1] + R[8] * v[2]];

  // Campo visivo diagonale tipico della fotocamera principale dei telefoni (24–28 mm equivalenti): il valore di
  // partenza, poi tarato durante la misura (stimaFuoco) e ricordato per la volta successiva.
  const FOV_DIAG = 78;
  const fuocoDa = (w, h, fovDiag = FOV_DIAG) => Math.hypot(w, h) / 2 / Math.tan(fovDiag / 2 * RAD);
  const fovDa = (w, h, f) => 2 * Math.atan(Math.hypot(w, h) / 2 / f) / RAD;

  // Fotocamera posteriore: guarda lungo −z del dispositivo. Fotogramma w×h punti (x a destra, y in giù), distanza focale
  // f in punti, rotazione R (dai sensori), angolo dello schermo (screen.orientation.angle: il fotogramma è dritto
  // rispetto allo schermo), corr = gradi da aggiungere all'azimut dei sensori (declinazione magnetica, taratura col sole).
  function camera({ R, w, h, f, schermo = 0, corr = 0 }) {
    const t = schermo * RAD;
    return { R, w, h, f, corr, cx: w / 2, cy: h / 2, right: [Math.cos(t), -Math.sin(t), 0], up: [Math.sin(t), Math.cos(t), 0] };
  }
  // Direzione del punto (px, py) del fotogramma: azimut (da nord, in senso orario) ed elevazione, in gradi.
  function versoCielo(cam, px, py) {
    const u = (px - cam.cx) / cam.f, v = (cam.cy - py) / cam.f;
    const e = mul(cam.R, [cam.right[0] * u + cam.up[0] * v, cam.right[1] * u + cam.up[1] * v, -1]);
    return { az: wrap360(Math.atan2(e[0], e[1]) / RAD + cam.corr), el: Math.asin(e[2] / Math.hypot(e[0], e[1], e[2])) / RAD };
  }
  // Il contrario: dove cade nel fotogramma la direzione (az, el); null se è dietro la fotocamera.
  function versoFoto(cam, az, el) {
    const a = (az - cam.corr) * RAD, e = el * RAD;
    const d = mulT(cam.R, [Math.sin(a) * Math.cos(e), Math.cos(a) * Math.cos(e), Math.sin(e)]);
    if (d[2] > -1e-3) return null;
    const k = -1 / d[2];
    const u = (d[0] * cam.right[0] + d[1] * cam.right[1]) * k, v = (d[0] * cam.up[0] + d[1] * cam.up[1]) * k;
    return { x: cam.cx + cam.f * u, y: cam.cy - cam.f * v };
  }
  // Dove guarda la fotocamera (centro dell'inquadratura) e quanto è inclinata l'immagine (rollio: 0 = dritta).
  function assetto(cam) {
    const c = versoCielo(cam, cam.cx, cam.cy);
    const up = mul(cam.R, cam.up), fw = mul(cam.R, [0, 0, -1]);
    // rollio: angolo tra il "su" dell'immagine e la verticale, nel piano perpendicolare all'asse ottico
    const vz = [-fw[0] * fw[2], -fw[1] * fw[2], 1 - fw[2] * fw[2]];         // verticale proiettata
    const n = Math.hypot(...vz) || 1;
    const cosr = (up[0] * vz[0] + up[1] * vz[1] + up[2] * vz[2]) / n;
    return { az: c.az, el: c.el, rollio: Math.acos(clamp(cosr, -1, 1)) / RAD };
  }
  // Angolo tra gli assi ottici di due orientamenti (gradi), per la velocità di rotazione.
  function angoloTra(R1, R2) {
    const a = mul(R1, [0, 0, -1]), b = mul(R2, [0, 0, -1]);
    return Math.acos(clamp(a[0] * b[0] + a[1] * b[1] + a[2] * b[2], -1, 1)) / RAD;
  }

  // Declinazione magnetica (gradi est): i sensori di Android danno il nord magnetico. Approssimazione lineare del
  // modello WMM2025 per l'Italia settentrionale (Milano 3,1°, Padova 3,8°, Trieste 4,3° nel 2024; +0,12° l'anno):
  // basta, perché la bussola del telefono sbaglia comunque di qualche grado (e la taratura col sole la sostituisce).
  function declinazione(lon, anno = 2027) {
    return clamp(3.05 + 0.28 * (lon - 9.19) + 0.12 * (anno - 2024), 0, 8);
  }

  // ---------------------------------------------------------------------------
  // CIELO O OSTACOLO
  // Per ogni punto la "cielosità" F = 2,5·B − 1,5·R: il cielo è chiaro nel blu, e più blu che rosso quando è sereno;
  // un muro chiaro al sole è luminoso ma non blu, chiome e mattoni sono scuri nel blu. Soglia di Otsu su F a ogni
  // fotogramma, come nelle foto emisferiche usate per misurare l'apertura delle chiome dei boschi, che separano cielo e
  // chioma sul canale blu. Poi la linea del cielo colonna per colonna (programmazione dinamica): sopra è cielo, sotto
  // ostacolo con i buchi tra i rami.
  function otsu(hist) {
    let tot = 0, sum = 0;
    for (let i = 0; i < hist.length; i++) { tot += hist[i]; sum += i * hist[i]; }
    if (!tot) return null;
    const mu = sum / tot;
    let varT = 0;
    for (let i = 0; i < hist.length; i++) varT += hist[i] * (i - mu) ** 2;
    varT /= tot;
    let w0 = 0, s0 = 0, best = -1, r = null;
    for (let i = 0; i < hist.length - 1; i++) {
      w0 += hist[i]; s0 += i * hist[i];
      const w1 = tot - w0;
      if (!w0 || !w1) continue;
      const m0 = s0 / w0, m1 = (sum - s0) / w1, sb = (w0 / tot) * (w1 / tot) * (m0 - m1) ** 2;
      if (sb > best) { best = sb; r = { k: i + 0.5, m0, m1, p1: w1 / tot }; }
    }
    return r && varT > 0 ? { ...r, eta: best / varT } : null;
  }

  const SEG = {
    PASSO_F: 2,          // istogramma di F a passi di 2 (F in [0, 400])
    ETA_MIN: 0.6,        // separabilità di Otsu minima: sotto, il fotogramma è tutto cielo o tutto ostacolo
    DIST_MIN: 30,        // distanza minima tra le medie delle due classi (unità di F)
    CIELO_MIN: 110,      // il cielo è chiaro: media della classe chiara almeno così (scarta i fotogrammi bui)
    KAPPA: 0.4,          // costo di un punto di cielo sotto la linea (buchi tra i rami) rispetto a un ostacolo sopra
    LAMBDA: 0.12,        // costo per riga di salto della linea tra colonne vicine…
    SALTO: 6,            // …fino a tante righe; oltre il costo non cresce (spigoli verticali dei palazzi)
  };

  // rgba: Uint8ClampedArray w×h×4 (ImageData.data). Restituisce { ok, perche?, b: Int16Array(w) righe di cielo
  // sopra la linea in ogni colonna, v: Uint8Array(w·h) cielo 0–255 per punto, eta, soglia }.
  function segmenta(rgba, w, h) {
    const n = w * h, F = new Float32Array(n), Y = new Float32Array(n);
    const hist = new Float64Array(Math.round(400 / SEG.PASSO_F) + 1);
    for (let i = 0; i < n; i++) {
      const r = rgba[4 * i], g = rgba[4 * i + 1], b = rgba[4 * i + 2];
      const f = clamp(2.5 * b - 1.5 * r, 0, 400);
      F[i] = f; Y[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      hist[Math.round(f / SEG.PASSO_F)]++;
    }
    const o = otsu(hist);
    if (!o) return { ok: false, perche: 'contrasto' };
    const m0 = o.m0 * SEG.PASSO_F, m1 = o.m1 * SEG.PASSO_F, soglia = o.k * SEG.PASSO_F;
    if (m1 < SEG.CIELO_MIN) return { ok: false, perche: 'buio', eta: o.eta };
    if (o.eta < SEG.ETA_MIN || m1 - m0 < SEG.DIST_MIN || o.p1 < 0.03 || o.p1 > 0.97) return { ok: false, perche: 'contrasto', eta: o.eta };

    // probabilità di cielo per punto; per la linea anche penalizzata dove c'è tessitura (rami, foglie, finestre).
    // Tessitura = minima differenza da un lato, così un gradino netto (il bordo di un tetto) non conta: conta solo
    // dove l'intensità cambia da entrambi i lati, come tra i rami.
    const sigma = Math.max(6, (m1 - m0) / 8);
    const s = new Float32Array(n), sd = new Float32Array(n);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        s[i] = 1 / (1 + Math.exp(-(F[i] - soglia) / sigma));
        const l = x > 0 ? Math.abs(Y[i] - Y[i - 1]) : 0, rr = x < w - 1 ? Math.abs(Y[i + 1] - Y[i]) : 0;
        const u = y > 0 ? Math.abs(Y[i] - Y[i - w]) : 0, d = y < h - 1 ? Math.abs(Y[i + w] - Y[i]) : 0;
        const tx = Math.min(l, rr) + Math.min(u, d);
        sd[i] = s[i] * Math.exp(-Math.max(0, tx - 8) / 16);
      }
    }
    const b = lineaCielo(sd, w, h);
    const v = new Uint8Array(n);
    let alto = 0, tutto = 0;
    for (let x = 0; x < w; x++) {
      if (b[x] === 0) alto++; else if (b[x] === h) tutto++;
      for (let y = 0; y < h; y++) {
        const i = y * w + x;
        v[i] = y < b[x] ? 255 : Math.round(255 * clamp((s[i] - 0.15) / 0.85, 0, 0.9));   // sotto: buchi tra i rami
      }
    }
    return { ok: true, b, v, w, h, eta: o.eta, soglia, alto: alto / w, tutto: tutto / w };
  }

  // Linea del cielo: per ogni colonna x la riga b(x) (righe 0…b−1 cielo, il resto ostacolo) che rende minimo
  //   Σ_{r<b} (1 − s) + κ·Σ_{r≥b} s + λ·min(|b(x) − b(x−1)|, J)
  // κ < 1: un buco di cielo tra i rami sotto la linea costa meno di un pezzo di chioma sopra, così la linea passa sopra
  // le chiome e i buchi restano sotto, dove diventano la porosità dell'albero.
  function lineaCielo(s, w, h) {
    const H1 = h + 1, { KAPPA, LAMBDA, SALTO } = SEG;
    const cost = new Float32Array(w * H1);
    for (let x = 0; x < w; x++) {
      let tot = 0;
      for (let y = 0; y < h; y++) tot += s[y * w + x];
      let pre = 0;
      for (let bb = 0; bb <= h; bb++) {
        cost[x * H1 + bb] = (bb - pre) + KAPPA * (tot - pre);
        if (bb < h) pre += s[bb * w + x];
      }
    }
    const D = new Float32Array(w * H1), from = new Int16Array(w * H1);
    for (let bb = 0; bb <= h; bb++) D[bb] = cost[bb];
    for (let x = 1; x < w; x++) {
      const p = (x - 1) * H1;
      let gmin = Infinity, garg = 0;
      for (let bb = 0; bb <= h; bb++) if (D[p + bb] < gmin) { gmin = D[p + bb]; garg = bb; }
      for (let bb = 0; bb <= h; bb++) {
        let best = gmin + LAMBDA * SALTO, arg = garg;
        for (let k = Math.max(0, bb - SALTO); k <= Math.min(h, bb + SALTO); k++) {
          const c = D[p + k] + LAMBDA * Math.abs(bb - k);
          if (c < best) { best = c; arg = k; }
        }
        D[x * H1 + bb] = cost[x * H1 + bb] + best;
        from[x * H1 + bb] = arg;
      }
    }
    const b = new Int16Array(w);
    let bb = 0, m = Infinity;
    for (let k = 0; k <= h; k++) if (D[(w - 1) * H1 + k] < m) { m = D[(w - 1) * H1 + k]; bb = k; }
    for (let x = w - 1; x >= 0; x--) { b[x] = bb; bb = from[x * H1 + bb]; }
    return b;
  }

  // Il sole nell'inquadratura: la macchia più grande di punti saturi, compatta e piccola (le nuvole illuminate, i
  // riflessi sui vetri e i muri chiari al sole sono più estesi o irregolari). Centro in punti del fotogramma, o null.
  function trovaSole(rgba, w, h) {
    const n = w * h, sat = new Uint8Array(n);
    for (let i = 0; i < n; i++) sat[i] = rgba[4 * i] >= 250 && rgba[4 * i + 1] >= 250 && rgba[4 * i + 2] >= 245 ? 1 : 0;
    let best = null;
    const stack = [];
    for (let i0 = 0; i0 < n; i0++) {
      if (sat[i0] !== 1) continue;
      sat[i0] = 2; stack.push(i0);
      let area = 0, sx = 0, sy = 0, x0 = w, x1 = 0, y0 = h, y1 = 0;
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i - x) / w;
        area++; sx += x; sy += y;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (const j of [x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, y > 0 ? i - w : -1, y < h - 1 ? i + w : -1]) {
          if (j >= 0 && sat[j] === 1) { sat[j] = 2; stack.push(j); }
        }
      }
      if (!best || area > best.area) best = { area, x: sx / area + 0.5, y: sy / area + 0.5, bw: x1 - x0 + 1, bh: y1 - y0 + 1 };
    }
    if (!best || best.area < 2 || best.area > 0.02 * n) return null;
    if (Math.max(best.bw, best.bh) > 2 * Math.min(best.bw, best.bh) + 1 || best.area < 0.45 * best.bw * best.bh) return null;
    return { x: best.x, y: best.y, area: best.area };
  }
  // Correzione della bussola da un'immagine del sole: azimut previsto (effemeridi) − azimut misurato. Solo col sole
  // nella parte centrale dell'inquadratura (lì l'errore sul campo visivo pesa poco) e vicino all'elevazione prevista;
  // maxDaz limita lo scarto di azimut (con la bussola: 30°; senza bussola: qualunque).
  function confrontoSole(cam, sole, atteso, maxDaz = 30) {
    if (!sole || !atteso || atteso.el < 2) return null;
    if (Math.abs(sole.x - cam.cx) > 0.3 * cam.w || Math.abs(sole.y - cam.cy) > 0.3 * cam.h) return null;
    const m = versoCielo(cam, sole.x, sole.y);
    const dAz = angDiff(atteso.az, m.az), dEl = m.el - atteso.el;
    if (Math.abs(dEl) > 6 || Math.abs(dAz) > maxDaz) return null;
    return { dAz, dEl };
  }
  // Mediana delle correzioni, se sono abbastanza e concordi (scarto mediano assoluto ≤ 2°); null altrimenti.
  function correzioneSole(campioni, min = 4) {
    if (campioni.length < min) return null;
    const m = median(campioni.map(c => c.dAz));
    const mad = median(campioni.map(c => Math.abs(c.dAz - m)));
    return mad <= 2 ? { dAz: m, n: campioni.length, mad } : null;
  }

  // ---------------------------------------------------------------------------
  // TARATURA DEL CAMPO VISIVO
  // Ruotando il telefono l'immagine scorre di circa f·Δψ punti (Δψ = rotazione dai sensori; un po' di più ai bordi,
  // un po' di meno con la fotocamera inclinata). Lo scorrimento si misura sulla linea del cielo di due fotogrammi
  // successivi (correlazione normalizzata) e si confronta con quello previsto dal modello della fotocamera con la f
  // attuale: f vera ≈ f · misurato / previsto (ripetuto due volte, perché la previsione dipende un poco da f).
  // Solo con rotazioni di 3–12°, poca inclinazione e rollio stabile, e una linea del cielo con dei dettagli.
  function scorrimento(b1, b2, maxS) {
    const w = b1.length;
    let best = -2, bs = 0;
    const ncc = sh => {
      let n = 0, s1 = 0, s2 = 0, s11 = 0, s22 = 0, s12 = 0;
      for (let x = Math.max(0, sh); x < Math.min(w, w + sh); x++) {
        const a = b1[x], c = b2[x - sh];
        n++; s1 += a; s2 += c; s11 += a * a; s22 += c * c; s12 += a * c;
      }
      if (n < w / 2) return -2;
      const va = s11 - s1 * s1 / n, vc = s22 - s2 * s2 / n;
      return va > 0 && vc > 0 ? (s12 - s1 * s2 / n) / Math.sqrt(va * vc) : -2;
    };
    const vals = {};
    for (let sh = -maxS; sh <= maxS; sh++) { vals[sh] = ncc(sh); if (vals[sh] > best) { best = vals[sh]; bs = sh; } }
    let frac = 0;
    const a = vals[bs - 1], c = vals[bs + 1];
    if (a > -2 && c > -2) { const den = a - 2 * best + c; if (den < 0) frac = clamp(0.5 * (a - c) / den, -0.5, 0.5); }
    return { s: bs + frac, ncc: best };
  }
  const sdev = a => { let s = 0, q = 0; for (const x of a) { s += x; q += x * x; } const n = a.length; return n ? Math.sqrt(Math.max(0, q / n - (s / n) ** 2)) : 0; };
  // Un campione di f (punti) da due fotogrammi { b, R } con la stessa fotocamera; null se la coppia non è adatta.
  function campioneFuoco(f1, f2, cam) {
    const c1 = assetto(camera({ ...cam, R: f1.R })), c2 = assetto(camera({ ...cam, R: f2.R }));
    const dpsi = angDiff(c2.az, c1.az);
    if (Math.abs(dpsi) < 3 || Math.abs(dpsi) > 12 || Math.abs(c1.el) > 25 || Math.abs(c2.el - c1.el) > 1.5 || Math.abs(c2.rollio - c1.rollio) > 1.5) return null;
    if (sdev(f1.b) < 1.5 || sdev(f2.b) < 1.5) return null;
    const { s, ncc } = scorrimento(f1.b, f2.b, Math.round(cam.w / 3));
    if (ncc < 0.9 || Math.sign(s) !== Math.sign(dpsi) || Math.abs(s) < 1) return null;
    // scorrimento previsto con la focale f: i punti della linea del cielo del primo fotogramma, proiettati nel secondo
    const previsto = f => {
      const k1 = camera({ ...cam, f, R: f1.R }), k2 = camera({ ...cam, f, R: f2.R });
      let sum = 0, n = 0;
      for (let x = 0; x < f1.b.length; x++) {
        if (f1.b[x] <= 0 || f1.b[x] >= cam.h) continue;
        const d = versoCielo(k1, x + 0.5, f1.b[x]), q = versoFoto(k2, d.az, d.el);
        if (q) { sum += x + 0.5 - q.x; n++; }
      }
      return n >= cam.w / 4 ? sum / n : null;
    };
    let f = cam.f;
    for (let it = 0; it < 2; it++) {
      const p = previsto(f);
      if (p == null || Math.abs(p) < 0.5) return null;
      f *= s / p;
    }
    return f;
  }
  // f tarato: mediana dei campioni, se sono almeno 12, concordi (±10%) e plausibili (campo visivo diagonale 55–100°).
  function stimaFuoco(campioni, w, h) {
    if (campioni.length < 12) return null;
    const m = median(campioni), mad = median(campioni.map(x => Math.abs(x - m)));
    const fov = fovDa(w, h, m);
    return mad <= 0.1 * m && fov >= 55 && fov <= 100 ? { f: m, fov, n: campioni.length } : null;
  }

  // ---------------------------------------------------------------------------
  // ACCUMULO NELLA MASCHERA DEL CIELO
  // Griglia fine di 1°×1° (360 azimut × 90 elevazioni): somma pesata del cielo visto in ogni cella da tutti i
  // fotogrammi; i punti vicini al centro dell'inquadratura pesano di più (lì un errore sul campo visivo sposta poco).
  // Copertura: le colonne di azimut in cui si è vista la linea del cielo dentro l'inquadratura, o il cielo libero fino
  // a 2° sull'orizzonte.
  function nuovoAccumulo() {
    return { sw: new Float32Array(360 * 90), sv: new Float32Array(360 * 90), cop: new Uint8Array(360), n: 0 };
  }
  function accumula(acc, cam, seg, passo = 1) {
    const { w, h, v, b } = seg;
    for (let y = 0; y < h; y += passo) {
      for (let x = 0; x < w; x += passo) {
        const px = x + 0.5, py = y + 0.5;
        const { az, el } = versoCielo(cam, px, py);
        if (el < 0 || el >= 90) continue;
        const u = (px - cam.cx) / cam.f, q = (cam.cy - py) / cam.f;
        const wt = 1 / (1 + 3 * (u * u + q * q));
        const k = Math.floor(az) % 360 * 90 + Math.floor(el);
        acc.sw[k] += wt; acc.sv[k] += wt * v[y * w + x] / 255;
      }
    }
    for (let x = 0; x < w; x++) {
      if (b[x] > 0 && b[x] < h) acc.cop[Math.floor(versoCielo(cam, x + 0.5, b[x]).az) % 360] = 1;
      else if (b[x] === h && versoCielo(cam, x + 0.5, h - 0.5).el <= 2) acc.cop[Math.floor(versoCielo(cam, x + 0.5, h - 0.5).az) % 360] = 1;
    }
    acc.n++;
  }
  // Dalla griglia fine alla maschera di Core (Core.HZ_STEP gradi): media pesata, celle viste poco = non misurate.
  // Ogni colonna di azimut si completa: verso il basso col valore misurato più basso (sotto un ostacolo c'è il suo
  // piede, sotto un cielo visto fino a pochi gradi l'orizzonte aperto), verso l'alto col cielo se in alto si è visto cielo.
  function maschera(acc, minPeso = 0.5) {
    const S = C.HZ_STEP, NA = C.HZ_NAZ, NE = C.HZ_NEL, out = new Float32Array(NA * NE).fill(NaN);
    for (let i = 0; i < NA; i++) {
      for (let j = 0; j < NE; j++) {
        let sw = 0, sv = 0;
        for (let a = i * S; a < (i + 1) * S; a++) for (let e = j * S; e < (j + 1) * S; e++) { sw += acc.sw[a * 90 + e]; sv += acc.sv[a * 90 + e]; }
        if (sw >= minPeso) out[i * NE + j] = sv / sw;
      }
      let lo = -1, hi = -1;
      for (let j = 0; j < NE; j++) if (!Number.isNaN(out[i * NE + j])) { if (lo < 0) lo = j; hi = j; }
      if (lo < 0) continue;
      for (let j = 0; j < lo; j++) out[i * NE + j] = out[i * NE + lo];
      if (out[i * NE + hi] >= 0.5) for (let j = hi + 1; j < NE; j++) out[i * NE + j] = 1;
    }
    return out;
  }

  // Gli azimut (360 gradi interi) che il sole percorre nella finestra di stesa durante l'anno (il 21 di ogni mese, ogni
  // 10 minuti), senza quelli dietro la facciata per un balcone di cui si sa l'orientamento: dove gli ostacoli contano.
  function settoreSole({ lat, lon, setup = {}, anno = 2027 }) {
    const sec = new Uint8Array(360);
    const site = C.SITES[setup.site] || C.SITES.aperto, f = site.facade ? C.FACINGS[setup.facing] : null;
    for (let m = 1; m <= 12; m++) {
      const date = `${anno}-${String(m).padStart(2, '0')}-21`;
      const { winStart, end, solarNoon } = C.dayWindow(C.sunDaily([date], lat, lon), date);
      for (let t = winStart; t <= end; t += 1 / 6) {
        const { el, az } = C.solarPos(date, t, lat, solarNoon);
        if (el <= 0) continue;
        if (f != null && Math.cos((az - f) * RAD) <= 0.02) continue;
        sec[Math.floor(az) % 360] = 1;
      }
    }
    // riempie i buchi di un grado tra campioni vicini
    for (let a = 0; a < 360; a++) if (!sec[a] && sec[(a + 359) % 360] && sec[(a + 1) % 360]) sec[a] = 1;
    return sec;
  }
  // Quota del settore del sole coperta dalla misura (0–1), e l'azimut scoperto più vicino a `da` (null se nessuno).
  function copertura(acc, sec, da = null) {
    let tot = 0, ok = 0, vicino = null, dmin = Infinity;
    for (let a = 0; a < 360; a++) {
      if (!sec[a]) continue;
      tot++;
      if (acc.cop[a]) { ok++; continue; }
      if (da != null) { const d = Math.abs(angDiff(a + 0.5, da)); if (d < dmin) { dmin = d; vicino = a + 0.5; } }
    }
    return { quota: tot ? ok / tot : 1, vicino };
  }

  // Correzione a mano: alla colonna di azimut az (± larghezza/2) il bordo degli ostacoli passa a el gradi: sotto
  // ostacolo pieno, sopra cielo. Modifica cells (Float32Array di Core) e la restituisce.
  function correggi(cells, az, el, larghezza = 6) {
    const S = C.HZ_STEP, NE = C.HZ_NEL;
    for (let i = 0; i < C.HZ_NAZ; i++) {
      if (Math.abs(angDiff((i + 0.5) * S, az)) > larghezza / 2) continue;
      for (let j = 0; j < NE; j++) cells[i * NE + j] = (j + 0.5) * S < el ? 0 : 1;
    }
    return cells;
  }
  // Pennello: le celle con il centro entro ±raggio gradi da (az, el) prendono il valore v (quota di cielo: 1 cielo,
  // 0 ostacolo pieno, in mezzo un albero, ALBERO). Modifica cells e la restituisce.
  function dipingi(cells, az, el, v, raggio = 4) {
    const S = C.HZ_STEP, NE = C.HZ_NEL;
    for (let i = 0; i < C.HZ_NAZ; i++) {
      if (Math.abs(angDiff((i + 0.5) * S, az)) > raggio) continue;
      for (let j = 0; j < NE; j++) if (Math.abs((j + 0.5) * S - el) <= raggio) cells[i * NE + j] = v;
    }
    return cells;
  }
  // Quanto sole diretto lascia passare un albero segnato a mano (multipli di 1/9: la precisione della maschera salvata).
  // Rado: chioma leggera o albero spoglio, i rami tolgono circa metà del sole. Fitto: sempreverde o chioma piena di
  // foglie, passa circa un decimo. Caduco: un albero che perde le foglie, rado d'inverno e fitto d'estate (Core.leafCover).
  const ALBERO = { rado: C.HZ_TREE.bare, fitto: C.HZ_TREE.leafy, caduco: C.HZ_DECIDUOUS };

  // ---------------------------------------------------------------------------
  // CAMPO VISIVO SEGNATO
  // Quando lo stendino vede solo una parte attorno (un muro di lato, lo spigolo di un balcone incassato), chi misura
  // segna i due bordi col mirino: fuori dal campo c'è un muro, e non serve inquadrarlo. inizio, fine: { az, giro } con
  // az l'azimut del mirino e giro la rotazione cumulata fin lì (gradi, senza salti a 360°): il campo è quello percorso
  // ruotando da un bordo all'altro, in un verso o nell'altro. { da, amp }: dal bordo da, amp gradi in senso orario;
  // null se è quasi un giro intero (nessun muro).
  function campoDa(inizio, fine) {
    const d = fine.giro - inizio.giro, amp = Math.abs(d);
    if (amp >= 350) return null;
    return { da: wrap360(d >= 0 ? inizio.az : fine.az), amp };
  }
  const nelCampo = (campo, az) => !campo || wrap360(az - campo.da) <= campo.amp;
  // il settore del sole (settoreSole) ristretto al campo visivo
  function settoreNelCampo(sec, campo) {
    const out = new Uint8Array(360);
    for (let a = 0; a < 360; a++) out[a] = sec[a] && nelCampo(campo, a + 0.5) ? 1 : 0;
    return out;
  }
  // Fuori dal campo visivo un muro: le celle, a ogni elevazione, diventano ostacolo pieno. Modifica cells.
  function chiudiCampo(cells, campo) {
    if (!campo) return cells;
    for (let i = 0; i < C.HZ_NAZ; i++) {
      if (nelCampo(campo, (i + 0.5) * C.HZ_STEP)) continue;
      for (let j = 0; j < C.HZ_NEL; j++) cells[i * C.HZ_NEL + j] = 0;
    }
    return cells;
  }

  // ---------------------------------------------------------------------------
  // FOTO PANORAMICA
  // Per controllare e correggere la maschera: i fotogrammi della misura proiettati, con le tarature finali, su una
  // griglia di FOTO.PASSO gradi (azimut × elevazione, da 0 a FOTO.EL_MAX), come il grafico del risultato. Mezzo grado
  // per punto non aggiunge dettagli ai fotogrammi (≈ 0,7° per punto). In ogni punto la media dei fotogrammi che lo
  // vedono, con il centro dell'inquadratura che pesa molto più dei bordi (meno immagini doppie dove i sensori sbagliano
  // di un grado).
  const FOTO = { PASSO: 0.5, EL_MAX: 72 };
  // frames: [{ R, schermo, w, h, rgb: Uint8Array w·h·3 }] → { az0, passo, w, h, rgb: Uint8Array w·h·3 } ritagliata sulla
  // parte vista: colonna x = azimut az0 + (x + ½)·passo, riga y = elevazione (h − y − ½)·passo (riga 0 in alto). I punti
  // non visti sono 0,0,0 (quelli visti almeno 1 in un canale). null se non si è visto nulla.
  function foto(frames, { f, corr = 0 }, passo = FOTO.PASSO) {
    const NA = Math.round(360 / passo), NE = Math.round(FOTO.EL_MAX / passo);
    const acc = new Float32Array(NA * NE * 4);
    const sA = new Float64Array(NA), cA = new Float64Array(NA), sE = new Float64Array(NE), cE = new Float64Array(NE);
    for (let i = 0; i < NA; i++) { const a = ((i + 0.5) * passo - corr) * RAD; sA[i] = Math.sin(a); cA[i] = Math.cos(a); }
    for (let j = 0; j < NE; j++) { const e = (j + 0.5) * passo * RAD; sE[j] = Math.sin(e); cE[j] = Math.cos(e); }
    for (const fr of frames) {
      if (!fr.rgb) continue;
      const { w, h, rgb } = fr, cam = camera({ R: fr.R, w, h, f, schermo: fr.schermo, corr });
      // impronta del fotogramma: elevazioni e distanza in azimut dal centro, dai punti del bordo
      const c = versoCielo(cam, cam.cx, cam.cy);
      let eMin = 90, eMax = -90, dAz = 0;
      const bordo = (x, y) => { const p = versoCielo(cam, x, y); eMin = Math.min(eMin, p.el); eMax = Math.max(eMax, p.el); dAz = Math.max(dAz, Math.abs(angDiff(p.az, c.az))); };
      for (let x = 0; x <= w; x += 4) { bordo(x, 0); bordo(x, h); }
      for (let y = 0; y <= h; y += 4) { bordo(0, y); bordo(w, y); }
      if (eMax < 0) continue;
      const j0 = Math.max(0, Math.floor(eMin / passo)), j1 = Math.min(NE - 1, Math.floor(eMax / passo));
      const di = Math.ceil(Math.min(180, dAz + 1) / passo), ic = Math.floor(c.az / passo);
      const R = cam.R, rt = cam.right, up = cam.up;
      for (let d = -di; d <= di; d++) {
        const i = (((ic + d) % NA) + NA) % NA;
        for (let j = j0; j <= j1; j++) {
          const dx = sA[i] * cE[j], dy = cA[i] * cE[j], dz = sE[j];
          const d0 = R[0] * dx + R[3] * dy + R[6] * dz, d1 = R[1] * dx + R[4] * dy + R[7] * dz, d2 = R[2] * dx + R[5] * dy + R[8] * dz;
          if (d2 > -1e-3) continue;
          const k = -1 / d2, u = (d0 * rt[0] + d1 * rt[1]) * k, v = (d0 * up[0] + d1 * up[1]) * k;
          const x = cam.cx + f * u - 0.5, y = cam.cy - f * v - 0.5;        // coordinate dei centri dei punti
          if (x < 0 || y < 0 || x > w - 1 || y > h - 1) continue;
          const x0 = Math.min(w - 2, Math.floor(x)), y0 = Math.min(h - 2, Math.floor(y)), fx = x - x0, fy = y - y0;
          const p00 = 3 * (y0 * w + x0), p01 = p00 + 3, p10 = p00 + 3 * w, p11 = p10 + 3;
          const w00 = (1 - fx) * (1 - fy), w01 = fx * (1 - fy), w10 = (1 - fx) * fy, w11 = fx * fy;
          const wt = Math.exp(-6 * (u * u + v * v)), q = 4 * (i * NE + j);
          for (let ch = 0; ch < 3; ch++) acc[q + ch] += wt * (w00 * rgb[p00 + ch] + w01 * rgb[p01 + ch] + w10 * rgb[p10 + ch] + w11 * rgb[p11 + ch]);
          acc[q + 3] += wt;
        }
      }
    }
    // ritaglio: le colonne viste (sul cerchio: dopo il tratto vuoto più lungo) e le righe fino alla più alta vista
    const col = new Uint8Array(NA);
    let jTop = -1;
    for (let i = 0; i < NA; i++) for (let j = 0; j < NE; j++) if (acc[4 * (i * NE + j) + 3] > 1e-4) { col[i] = 1; if (j > jTop) jTop = j; }
    if (jTop < 0) return null;
    let start = 0, n = NA;
    if (col.includes(0)) {
      let best = 0;
      for (let i = 0; i < NA; i++) {
        if (col[i] || !col[(i + NA - 1) % NA]) continue;
        let len = 0;
        while (len < NA && !col[(i + len) % NA]) len++;
        if (len > best) { best = len; start = (i + len) % NA; }
      }
      n = NA - best;
    }
    const H = jTop + 1, out = new Uint8Array(n * H * 3);
    for (let x = 0; x < n; x++) {
      const i = (start + x) % NA;
      for (let j = 0; j < H; j++) {
        const q = 4 * (i * NE + j), wt = acc[q + 3];
        if (!(wt > 1e-4)) continue;
        const o = 3 * ((H - 1 - j) * n + x);
        for (let ch = 0; ch < 3; ch++) out[o + ch] = clamp(Math.round(acc[q + ch] / wt), 1, 255);
      }
    }
    return { az0: start * passo, passo, w: n, h: H, rgb: out };
  }
  // Base64, per conservare la foto (byte grezzi) nel localStorage del telefono.
  const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function aBase64(u8) {
    let s = '';
    for (let i = 0; i < u8.length; i += 3) {
      const a = u8[i], b = i + 1 < u8.length ? u8[i + 1] : 0, c = i + 2 < u8.length ? u8[i + 2] : 0, t = (a << 16) | (b << 8) | c;
      s += B64[t >> 18] + B64[(t >> 12) & 63] + (i + 1 < u8.length ? B64[(t >> 6) & 63] : '=') + (i + 2 < u8.length ? B64[t & 63] : '=');
    }
    return s;
  }
  function daBase64(s) {
    if (typeof s !== 'string' || s.length % 4) return null;
    const val = new Int16Array(128).fill(-1);
    for (let i = 0; i < 64; i++) val[B64.charCodeAt(i)] = i;
    const pad = s.endsWith('==') ? 2 : s.endsWith('=') ? 1 : 0, out = new Uint8Array(s.length / 4 * 3 - pad);
    for (let i = 0, o = 0; i < s.length; i += 4) {
      let t = 0;
      for (let k = 0; k < 4; k++) {
        const ch = s.charCodeAt(i + k), v = ch === 61 ? 0 : ch < 128 ? val[ch] : -1;
        if (v < 0) return null;
        t = (t << 6) | v;
      }
      if (o < out.length) out[o++] = t >> 16;
      if (o < out.length) out[o++] = (t >> 8) & 255;
      if (o < out.length) out[o++] = t & 255;
    }
    return out;
  }

  return {
    FOV_DIAG, SEG, FOTO, ALBERO, rotazione, camera, versoCielo, versoFoto, assetto, angoloTra, fuocoDa, fovDa, declinazione, angDiff, wrap360,
    otsu, segmenta, lineaCielo, trovaSole, confrontoSole, correzioneSole, scorrimento, campioneFuoco, stimaFuoco,
    nuovoAccumulo, accumula, maschera, settoreSole, copertura, correggi, dipingi, campoDa, nelCampo, settoreNelCampo, chiudiCampo,
    foto, aBase64, daBase64, median,
  };
})();

if (typeof module !== 'undefined') module.exports = Orizzonte;
