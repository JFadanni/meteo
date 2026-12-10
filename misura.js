// misura.js — pagina "Ostacoli attorno allo stendino" (orizzonte.html): misura con la fotocamera e i sensori di
// orientamento, risultato con i percorsi del sole e la foto panoramica, correzione a mano (profilo, alberi, cielo),
// salvataggio della maschera del cielo e, se chi misura lo sceglie, della foto. La logica è in orizzonte.js.
//
// Riservatezza: la fotocamera è accesa solo durante la misura, a bassa risoluzione, senza audio, e si spegne appena la
// misura finisce o la pagina va in secondo piano. Ogni fotogramma viene ridotto a SMALL punti di lato in una tela mai
// mostrata; durante la misura sullo schermo si disegnano solo linee (la linea del cielo trovata, l'arco del sole).
// I fotogrammi piccoli restano in memoria fino a Fine, poi diventano la foto panoramica (mezzo grado per punto: volti
// e targhe non si distinguono) e vengono scartati. La foto si vede nel risultato; sul telefono si conserva solo se si
// lascia la spunta, in una chiave a parte (LS_FOTO), e si può eliminare da sola. Niente viene inviato.
'use strict';

const O = Orizzonte;
const LS_FOV = 'bucato.fov';          // campo visivo tarato di questo telefono (gradi, diagonale)
const LS_FOTO = 'bucato.orizzonte.foto';   // foto panoramica della misura salvata (solo se scelto): { v, az0, passo, w, h, rgb }
const SMALL = 96;                     // lato lungo dei fotogrammi analizzati, in punti
const MAX_FRAMES = 500;               // fotogrammi tenuti per il calcolo finale (solo la classificazione cielo/ostacolo)
const MAX_SPEED = 12;                 // °/s: oltre, sensori e immagine non sono più allineati
const FRAME_MS = 130;                 // al massimo ~7 fotogrammi al secondo
const LAG_MS = 60;                    // ritardo tipico del video rispetto ai sensori, se il browser non dà l'istante di cattura
const ABS_WAIT_MS = 1000;             // quanto aspettare la bussola prima di accontentarsi dell'orientamento relativo
const NO_SENS_MS = 3000;              // dopo quanto, senza alcun dato dai sensori, spiegare il perché
const GPS_WAIT_MS = 12000;            // quanto aspettare la posizione prima di accendere comunque la fotocamera
const today = Core.todayYMD();
const YEAR = Number(today.slice(0, 4));
const MONTHS = [['21 dic', `${YEAR}-12-21`], ['21 feb', `${YEAR}-02-21`], ['21 mar', `${YEAR}-03-21`], ['21 apr', `${YEAR}-04-21`], ['21 giu', `${YEAR}-06-21`]];
const PATHS = [['21 giu', `${YEAR}-06-21`], ['21 mar', `${YEAR}-03-21`], ['21 dic', `${YEAR}-12-21`]];

let scan = null;          // misura in corso
let draft = null;         // risultato non ancora salvato: { cells, data, bussola, corr, fov, copertura, foto }
let editing = null;       // correzione a mano: { cells, undo: [], brush }
let vediFoto = true;      // grafico con la foto panoramica sotto (se c'è)
let tieniFoto = true;     // salvare anche la foto (spunta nel risultato)

// Foto panoramica conservata (O.foto, rgb in base64), decodificata una volta sola.
let fotoMemo = { s: null, ft: null };
function fotoSalvata() {
  let o = null;
  try { o = JSON.parse(localStorage.getItem(LS_FOTO)); } catch { /* niente */ }
  if (!o || o.v !== 1 || typeof o.rgb !== 'string') return null;
  if (fotoMemo.s !== o.rgb) {
    const rgb = O.daBase64(o.rgb);
    fotoMemo = { s: o.rgb, ft: rgb && rgb.length === o.w * o.h * 3 ? { az0: o.az0, passo: o.passo, w: o.w, h: o.h, rgb } : null };
  }
  return fotoMemo.ft;
}
// true se salvata; false se la memoria del browser è piena (la misura si salva lo stesso, senza foto)
function salvaFoto(ft) {
  try {
    localStorage.setItem(LS_FOTO, JSON.stringify({ v: 1, az0: ft.az0, passo: ft.passo, w: ft.w, h: ft.h, rgb: O.aBase64(ft.rgb) }));
    return true;
  } catch { eliminaFoto(); return false; }
}
function eliminaFoto() { try { localStorage.removeItem(LS_FOTO); } catch { /* niente */ } fotoMemo = { s: null, ft: null }; }
const fotoKB = ft => Math.round(ft.w * ft.h * 3 * 4 / 3 / 1024);   // dimensione in base64 (3 byte per punto)

const dateIt = ymd => { const [y, m, d] = ymd.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString('it-IT', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }); };
const css = v => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function setStatus(msg, warn = false) { const s = $('#status'); s.hidden = !msg; s.textContent = msg || ''; s.classList.toggle('warn', warn); }
const screenAngle = () => { const a = screen.orientation?.angle ?? window.orientation ?? 0; return ((a % 360) + 360) % 360; };
const sunNow = () => {
  const st = Core.sunTimes(today, loc.lat, loc.lon);
  return Core.solarPos(today, Core.nowHourFloat(), loc.lat, st.solarNoon);
};
const savedFov = () => { const v = store.get(LS_FOV); return Number.isFinite(v) && v >= 55 && v <= 100 ? v : O.FOV_DIAG; };

// ---------------------------------------------------------------------------
// MISURA
async function startScan() {
  setStatus('');
  if (!navigator.mediaDevices?.getUserMedia) return setStatus('Questo browser non dà accesso alla fotocamera (serve una pagina https).', true);
  if (!('DeviceOrientationEvent' in window)) return setStatus('Questo browser non dà accesso ai sensori di orientamento del telefono.', true);
  try {   // iOS: il permesso dei sensori va chiesto dentro il tocco sul pulsante
    if (typeof DeviceOrientationEvent.requestPermission === 'function' && await DeviceOrientationEvent.requestPermission() !== 'granted') {
      return setStatus('Senza il permesso per i sensori di orientamento non si può misurare.', true);
    }
  } catch { /* non è iOS */ }
  const sc = scan = {
    W: 0, H: 0, f: 0, fov0: savedFov(), fCamp: [], solCamp: [], frames: [], acc: O.nuovoAccumulo(),
    sec: O.settoreSole({ lat: loc.lat, lon: loc.lon, setup, anno: YEAR }), sens: null, absMode: null,
    decl: O.declinazione(loc.lon, YEAR), prev: null, recent: [], sensHist: [], tLast: 0, sole: null, corrSunUsed: 0, n: { tot: 0, ok: 0 },
    campo: { stato: 0 }, giro: null, lastRaw: null, headRaw: null,
  };
  $('#scanner').hidden = false;
  aggiornaCampo(sc);
  $('#fine').disabled = true;
  document.body.classList.add('hz-scanning');
  // dove sei: i percorsi del sole e la declinazione dipendono dal luogo. Prima della fotocamera, così le due richieste di
  // permesso arrivano una alla volta; se la risposta tarda, la fotocamera parte lo stesso e la posizione vale quando arriva.
  hint('Posizione: consenti a Firefox di sapere dove sei, serve per i percorsi del sole…');
  await Promise.race([gpsPosition().then(applyPosition), new Promise(r => setTimeout(r, GPS_WAIT_MS))]);
  if (scan !== sc) return;
  await startMedia();
}

const gpsPosition = () => new Promise(res => {
  if (!navigator.geolocation) return res(null);
  navigator.geolocation.getCurrentPosition(p => res(p.coords), () => res(null), { enableHighAccuracy: false, timeout: 15000, maximumAge: 600000 });
});
// Se sei a più di 2 km dalla località dell'app, la misura non varrebbe lì: l'app passa alla tua posizione, come con
// "Usa la mia posizione" nella pagina principale. Più vicino non cambia nulla (la misura vale entro 2 km).
function applyPosition(c) {
  if (!c) return;
  const p = { lat: c.latitude, lon: c.longitude };
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lon) || orizzonte.distKm(loc, p) <= HZ_RADIUS_KM) return;
  const prima = loc.name;
  loc = { name: `La mia posizione (${p.lat.toFixed(3)}, ${p.lon.toFixed(3)})`, lat: p.lat, lon: p.lon, zoneId: loc.zoneId };
  store.set(LS_LOC, loc);
  $('#place').textContent = loc.name;
  if (scan) { scan.sec = O.settoreSole({ lat: loc.lat, lon: loc.lon, setup, anno: YEAR }); scan.decl = O.declinazione(loc.lon, YEAR); }
  setStatus(`Sei a più di ${HZ_RADIUS_KM} km da ${prima}: la misura e le previsioni dell’app ora sono per la tua posizione.`);
  if (!scan) showResult();
}

// fotocamera e sensori (anche per riprendere dopo una pausa)
async function startMedia() {
  const sc = scan;
  $('#riprendi').hidden = true;
  $('#campo').hidden = false;
  hint('Avvio della fotocamera…');
  try {
    sc.stream = await navigator.mediaDevices.getUserMedia({ audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 30 } } });
  } catch (e) {
    hint(e?.name === 'NotAllowedError' ? 'Permesso per la fotocamera negato: senza non si può misurare.' : `Fotocamera non disponibile (${e?.name || e}).`);
    return;
  }
  if (scan !== sc) { stopTracks(sc); return; }
  const v = $('#video');
  v.srcObject = sc.stream;
  try { await v.play(); } catch { /* parte comunque coi metadati */ }
  await new Promise(r => (v.videoWidth ? r() : v.addEventListener('loadedmetadata', r, { once: true })));
  sc.canvas = document.createElement('canvas');        // tela di lavoro, mai aggiunta alla pagina
  fitFrame(sc, v);
  if (!sc.f) sc.f = O.fuocoDa(sc.W, sc.H, sc.fov0);
  startSensors(sc);
  sc.running = true;
  loop(sc);
}
// Dimensioni dei fotogrammi analizzati (lato lungo SMALL), anche quando il telefono passa in orizzontale: il video
// segue lo schermo. La focale in punti non cambia (stessa diagonale); ogni fotogramma tenuto ha le sue dimensioni.
function fitFrame(sc, v) {
  const k = SMALL / Math.max(v.videoWidth, v.videoHeight);
  const W = Math.max(8, Math.round(v.videoWidth * k)), H = Math.max(8, Math.round(v.videoHeight * k));
  if (W === sc.W && H === sc.H && sc.ctx) return;
  sc.W = W; sc.H = H;
  sc.canvas.width = W; sc.canvas.height = H;
  sc.ctx = sc.canvas.getContext('2d', { willReadFrequently: true });
  sc.recent = [];
  layoutOverlay();
}

// I browser mandano due flussi. 'deviceorientationabsolute': rispetto al nord magnetico (bussola). 'deviceorientation':
// su Android (Firefox e Chrome) di solito relativo, dal giroscopio, con un nord arbitrario (absolute = false); Firefox lo
// manda assoluto (absolute = true) solo finché non ha un sensore relativo. Il primo evento può essere dell'uno o
// dell'altro: si usa la bussola appena arriva, e il relativo (orientato poi col sole) solo se la bussola non arriva entro
// ABS_WAIT_MS. Mai i due insieme: hanno nord diversi. Nessun browser Android chiede un permesso per questi sensori.
function startSensors(sc) {
  sc.tSens ??= performance.now();
  const take = (e, abs) => {
    if (e.alpha == null || e.beta == null || e.gamma == null) return;
    const t = performance.now();
    sc.tFirst ??= t;
    if (sc.absMode == null) {
      if (abs) sc.absMode = true;
      else if (t - sc.tFirst >= ABS_WAIT_MS) sc.absMode = false;
      else return;                                     // ancora in attesa della bussola
    }
    if (abs !== sc.absMode) return;                    // un solo riferimento per tutta la misura
    sc.sens = { R: O.rotazione(e.alpha, e.beta, e.gamma), t };
    sc.sensHist.push(sc.sens);
    if (sc.sensHist.length > 60) sc.sensHist.shift();
  };
  sc.onAbs = e => take(e, true);
  sc.onRel = e => take(e, e.absolute === true);
  addEventListener('deviceorientationabsolute', sc.onAbs);
  addEventListener('deviceorientation', sc.onRel);
}
function stopTracks(sc) {
  if (!sc) return;
  sc.running = false;
  sc.stream?.getTracks().forEach(t => t.stop());
  sc.stream = null;
  if (sc.onAbs) removeEventListener('deviceorientationabsolute', sc.onAbs);
  if (sc.onRel) removeEventListener('deviceorientation', sc.onRel);
  const v = $('#video');
  v.pause(); v.srcObject = null;
  if (sc.ctx) sc.ctx.clearRect(0, 0, sc.W, sc.H);
}
function closeScanner() {
  stopTracks(scan);
  $('#scanner').hidden = true;
  document.body.classList.remove('hz-scanning');
}

// correzione della bussola in uso: declinazione (bussola vera) + taratura col sole
const corrBase = sc => (sc.absMode ? sc.decl : 0);
const corrSun = sc => O.correzioneSole(sc.solCamp)?.dAz ?? null;
const corrNow = sc => corrBase(sc) + (corrSun(sc) ?? 0);

// ---------- campo visivo segnato col pulsante centrale ----------
// Primo tocco: il bordo da cui parti (dove punta il mirino); secondo: il bordo opposto, dopo aver ruotato. Fuori dal
// campo l'app mette un muro e non chiede di inquadrarlo. I bordi si tengono nella direzione dei soli sensori, così una
// taratura col sole arrivata dopo li sposta insieme a tutto il resto.
function campoOra(sc, corr) {
  if (sc.campo.stato !== 2) return null;
  const c = O.campoDa(sc.campo.inizio, sc.campo.fine);
  return c && { da: O.wrap360(c.da + corr), amp: c.amp };
}
function segnaCampo() {
  const sc = scan;
  if (!sc?.running || sc.headRaw == null) return;
  const qui = { az: sc.headRaw, giro: sc.giro };
  if (sc.campo.stato !== 1) sc.campo = { stato: 1, inizio: qui };
  else if (Math.abs(qui.giro - sc.campo.inizio.giro) < 15) { hint('Il campo è troppo stretto: ruota fino al bordo opposto e premi di nuovo.'); return; }
  else {
    sc.campo = { ...sc.campo, stato: 2, fine: qui };
    if (!O.campoDa(sc.campo.inizio, qui)) { sc.campo = { stato: 0 }; hint('Hai fatto quasi un giro intero: nessun muro, si misura tutto attorno.'); }
  }
  aggiornaCampo(sc);
}
function aggiornaCampo(sc) {
  const b = $('#campo');
  b.textContent = ['Inizio campo', 'Fine campo', '↺ Nuovo inizio'][sc.campo.stato];
  b.classList.toggle('on', sc.campo.stato === 1);
}

function loop(sc) {
  if (!sc.running || scan !== sc) return;
  const v = $('#video');
  if (v.requestVideoFrameCallback) v.requestVideoFrameCallback((t, meta) => { loop(sc); frame(sc, v, meta); });
  else requestAnimationFrame(() => { loop(sc); frame(sc, v, null); });
}
function frame(sc, v, meta) {
  if (!sc.running || scan !== sc) return;
  const now = performance.now();
  if (now - sc.tLast < FRAME_MS || v.readyState < 2) return;
  sc.tLast = now;
  processFrame(sc, v, now, meta?.captureTime ?? now - LAG_MS);
}
// La lettura dei sensori più vicina all'istante in cui il fotogramma è stato catturato: il video arriva in ritardo
// rispetto ai sensori, e ruotando anche 0,1 s di differenza spostano tutto di un grado.
function sensAt(sc, t) {
  let best = null;
  for (const x of sc.sensHist) if (!best || Math.abs(x.t - t) < Math.abs(best.t - t)) best = x;
  return best;
}

function processFrame(sc, v, now, tCap) {
  fitFrame(sc, v);
  const { W, H } = sc;
  if (!sc.sens || now - sc.sens.t > 400) {
    drawOverlay(sc, null, null);
    hint(sc.tFirst == null && now - sc.tSens > NO_SENS_MS
      ? 'Nessun dato dai sensori di orientamento. Firefox non chiede un permesso per i sensori: li dà senza chiedere. Se non arrivano, '
        + 'questo telefono non li passa al browser: chiudi del tutto Firefox, riaprilo e riprova.'
      : 'Aspetto i sensori di orientamento…');
    return;
  }
  const R = sensAt(sc, tCap).R, schermo = screenAngle();
  sc.ctx.drawImage(v, 0, 0, W, H);
  let px = sc.ctx.getImageData(0, 0, W, H).data;
  sc.ctx.clearRect(0, 0, W, H);
  const cam = O.camera({ R, w: W, h: H, f: sc.f, schermo, corr: corrNow(sc) });
  const pose = O.assetto(cam);
  // direzione del mirino dai soli sensori (senza correzioni, che possono cambiare) e rotazione cumulata, per il campo visivo
  const raw = O.wrap360(pose.az - corrNow(sc));
  sc.giro = sc.lastRaw == null ? raw : sc.giro + O.angDiff(raw, sc.lastRaw);
  sc.lastRaw = sc.headRaw = raw;
  const speed = sc.prev ? O.angoloTra(sc.prev.R, R) / Math.max(0.03, (tCap - sc.prev.t) / 1000) : 0;
  sc.prev = { R, t: tCap };

  // il sole, per tarare la bussola (rispetto alla sola declinazione)
  const s = O.trovaSole(px, W, H);
  sc.sole = s;
  if (s && speed < MAX_SPEED) {
    const c = O.confrontoSole(O.camera({ R, w: W, h: H, f: sc.f, schermo, corr: corrBase(sc) }), s, sunNow(), sc.absMode ? 30 : 180);
    if (c) {
      sc.solCamp.push(c);
      if (sc.solCamp.length > 60) sc.solCamp.shift();
      const cs = corrSun(sc);
      if (cs != null && Math.abs(cs - sc.corrSunUsed) > 1.5) rebuildLive(sc, cs);
    }
  }
  const seg = O.segmenta(px, W, H);
  sc.n.tot++;
  drawOverlay(sc, cam, seg.ok ? seg : null);

  let why = null;
  if (speed > MAX_SPEED) why = 'Più piano: ruota lentamente.';
  else if (Math.abs(pose.el) > 55) why = 'Tieni il telefono in verticale, non verso il cielo o il pavimento.';
  else if (pose.rollio > 25) why = 'Tieni il telefono dritto, non di traverso.';
  else if (!seg.ok) why = seg.perche === 'buio' ? 'Troppo buio per distinguere il cielo.' : 'Inquadra il bordo tra il cielo e gli ostacoli.';
  if (!why) {
    sc.n.ok++;
    const rgb = new Uint8Array(W * H * 3);              // il fotogramma piccolo, per la foto panoramica di fine misura
    for (let i = 0, j = 0; i < px.length; i += 4) { rgb[j++] = px[i]; rgb[j++] = px[i + 1]; rgb[j++] = px[i + 2]; }
    const fr = { R, schermo, w: W, h: H, b: seg.b, v: seg.v, rgb };
    if (sc.frames.length < MAX_FRAMES) sc.frames.push(fr);
    else sc.frames[Math.floor(Math.random() * MAX_FRAMES)] = fr;
    O.accumula(sc.acc, cam, seg, 2);
    // taratura del campo visivo: con il fotogramma buono più recente ruotato di 4–12° rispetto a questo. Con fotogrammi
    // più vicini la rotazione è dell'ordine del rumore e scegliere le coppie per rotazione falserebbe la stima.
    const old = [...sc.recent].reverse().find(x => tCap - x.t < 2500 && Math.abs(O.angDiff(pose.az, x.az)) >= 4 && Math.abs(O.angDiff(pose.az, x.az)) <= 12);
    if (old) {
      const f = O.campioneFuoco(old, fr, { w: W, h: H, f: sc.f, schermo });
      if (f) {
        sc.fCamp.push(f);
        if (sc.fCamp.length > 200) sc.fCamp.shift();
        const est = O.stimaFuoco(sc.fCamp, W, H);
        if (est) { sc.fEst = est; sc.f = est.f; }
      }
    }
    sc.recent.push({ ...fr, t: tCap, az: pose.az });
    if (sc.recent.length > 30) sc.recent.shift();
    if (seg.alto > 0.5) why = 'Inclina un po’ in su: gli ostacoli escono dall’inquadratura.';
  }
  px = null;
  const campo = campoOra(sc, corrNow(sc)), sec = campo ? O.settoreNelCampo(sc.sec, campo) : sc.sec;
  drawCoverage(sc, pose.az, sec, campo);
  const cov = O.copertura(sc.acc, sec, pose.az);
  if (!why) {
    if (!sc.absMode && corrSun(sc) == null) why = 'Questo browser non dà la bussola: inquadra il sole per un attimo per orientare la misura.';
    else if (sc.campo.stato === 0 && sc.n.ok < 25) why = 'Ruota lentamente. Se un muro chiude la vista, punta il mirino sul suo bordo e premi «Inizio campo».';
    else if (sc.campo.stato === 1) {
      why = `Inizio del campo segnato (${Math.round(Math.abs(sc.giro - sc.campo.inizio.giro))}° fa). Ruota fino all’altro bordo e lì premi «Fine campo».`;
    } else if (cov.quota >= 0.97) why = campo ? 'Fatto: il percorso del sole nel campo visivo è coperto. Premi Fine.' : 'Fatto: il percorso del sole è coperto. Premi Fine.';
    else if (cov.vicino != null) {
      const d = O.angDiff(cov.vicino, pose.az);
      why = `Bene. Ruota ${d > 0 ? 'verso destra →' : '← verso sinistra'}: manca ancora il ${Math.round((1 - cov.quota) * 100)}% del percorso del sole${campo ? ' nel campo' : ''}.`;
    }
  }
  hint(why || 'Ruota lentamente su te stesso.');
  const fine = $('#fine');
  fine.disabled = sc.frames.length < 10;
  fine.classList.toggle('primary', cov.quota >= 0.9);
}

// Dopo una taratura col sole: l'accumulo per la barra di copertura si rifà con la nuova correzione (veloce, a punti radi).
function rebuildLive(sc, cs) {
  sc.corrSunUsed = cs;
  sc.acc = O.nuovoAccumulo();
  const corr = corrBase(sc) + cs;
  for (const fr of sc.frames) O.accumula(sc.acc, O.camera({ R: fr.R, w: fr.w, h: fr.h, f: sc.f, schermo: fr.schermo, corr }), fr, 4);
}

let lastHint = '';
function hint(t) { if (t !== lastHint) { $('#hint').textContent = t; lastHint = t; } }

// ---------- disegno sopra il video: solo linee, mai pixel della fotocamera ----------
function layoutOverlay() {
  const v = $('#video'), c = $('#overlay'), box = $('#view').getBoundingClientRect();
  if (!v.videoWidth || !box.width) return;
  const k = Math.min(box.width / v.videoWidth, box.height / v.videoHeight);
  const w = v.videoWidth * k, h = v.videoHeight * k;
  Object.assign(c.style, { left: `${(box.width - w) / 2}px`, top: `${(box.height - h) / 2}px`, width: `${w}px`, height: `${h}px` });
  const dpr = window.devicePixelRatio || 1;
  c.width = Math.round(w * dpr); c.height = Math.round(h * dpr);
}
addEventListener('resize', () => { if (scan?.running) layoutOverlay(); });

function drawOverlay(sc, cam, seg) {
  const c = $('#overlay'), g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  if (!cam || !sc.W) return;
  const k = c.width / sc.W, dpr = window.devicePixelRatio || 1;
  g.lineJoin = 'round'; g.lineCap = 'round';
  // ostacoli e linea del cielo trovati in questo fotogramma
  if (seg) {
    g.fillStyle = 'rgba(15, 23, 42, 0.35)';
    for (let x = 0; x < sc.W; x++) if (seg.b[x] < sc.H) g.fillRect(x * k, seg.b[x] * k, k + 0.5, (sc.H - seg.b[x]) * k);
    g.strokeStyle = '#22d3ee'; g.lineWidth = 2.5 * dpr;
    g.beginPath();
    for (let x = 0; x < sc.W; x++) { const y = seg.b[x] * k; if (x) g.lineTo((x + 0.5) * k, y); else g.moveTo(0.5 * k, y); }
    g.stroke();
  }
  // orizzonte vero (elevazione 0)
  const pose = O.assetto(cam);
  g.setLineDash([6 * dpr, 6 * dpr]); g.strokeStyle = 'rgba(255,255,255,0.7)'; g.lineWidth = 1.5 * dpr;
  polyline(g, cam, k, Array.from({ length: 25 }, (_, i) => ({ az: pose.az - 60 + 5 * i, el: 0 })));
  g.setLineDash([]);
  // percorsi del sole: giugno, marzo/settembre, dicembre sottili; oggi spesso con le ore della finestra
  for (const [label, date] of PATHS) {
    const pts = sunPath(date);
    g.strokeStyle = 'rgba(253, 186, 116, 0.85)'; g.lineWidth = 1.5 * dpr; g.setLineDash([4 * dpr, 5 * dpr]);
    const end = polyline(g, cam, k, pts);
    g.setLineDash([]);
    if (end) { g.fillStyle = '#fdba74'; g.font = `${11 * dpr}px system-ui, sans-serif`; g.fillText(label, end.x + 4 * dpr, end.y); }
  }
  const tp = sunPath(today);
  g.strokeStyle = '#facc15'; g.lineWidth = 3 * dpr;
  polyline(g, cam, k, tp);
  const win = Core.dayWindow(Core.sunDaily([today], loc.lat, loc.lon), today);
  g.font = `bold ${12 * dpr}px system-ui, sans-serif`;
  for (let hh = Math.ceil(win.sunrise); hh <= win.sunset; hh++) {
    const p = Core.solarPos(today, hh, loc.lat, win.solarNoon);
    const q = p.el > 0 ? O.versoFoto(cam, p.az, p.el) : null;
    if (!q || q.x < 0 || q.x > sc.W || q.y < 0 || q.y > sc.H) continue;
    const inWin = hh >= win.winStart && hh <= win.end;
    g.fillStyle = inWin ? '#facc15' : 'rgba(250, 204, 21, 0.5)';
    g.beginPath(); g.arc(q.x * k, q.y * k, 4 * dpr, 0, 2 * Math.PI); g.fill();
    g.fillStyle = '#fff'; g.strokeStyle = 'rgba(0,0,0,0.6)'; g.lineWidth = 3 * dpr;
    g.strokeText(String(hh), q.x * k + 6 * dpr, q.y * k - 6 * dpr); g.fillText(String(hh), q.x * k + 6 * dpr, q.y * k - 6 * dpr);
  }
  // sole trovato nell'immagine
  if (sc.sole) {
    g.strokeStyle = '#facc15'; g.lineWidth = 2 * dpr;
    g.beginPath(); g.arc(sc.sole.x * k, sc.sole.y * k, 12 * dpr, 0, 2 * Math.PI); g.stroke();
  }
  // bordi del campo visivo segnati
  for (const [k2, label] of [['inizio', 'inizio campo'], ['fine', 'fine campo']]) {
    const b = sc.campo[k2];
    if (!b) continue;
    const az = b.az + corrNow(sc);
    g.strokeStyle = '#f472b6'; g.lineWidth = 2.5 * dpr; g.setLineDash([8 * dpr, 5 * dpr]);
    const end = polyline(g, cam, k, Array.from({ length: 19 }, (_, i) => ({ az, el: 85 - 5 * i })));
    g.setLineDash([]);
    if (end) { g.fillStyle = '#f472b6'; g.font = `bold ${12 * dpr}px system-ui, sans-serif`; g.fillText(label, end.x + 5 * dpr, end.y - 8 * dpr); }
  }
  // mirino
  g.strokeStyle = 'rgba(255,255,255,0.9)'; g.lineWidth = 1.5 * dpr;
  const cx = c.width / 2, cy = c.height / 2, r = 10 * dpr;
  g.beginPath(); g.moveTo(cx - r, cy); g.lineTo(cx + r, cy); g.moveTo(cx, cy - r); g.lineTo(cx, cy + r); g.stroke();
}
// Polilinea delle direzioni pts ({az, el}) nel fotogramma; restituisce l'ultimo punto disegnato (per l'etichetta).
function polyline(g, cam, k, pts) {
  let open = false, last = null;
  g.beginPath();
  for (const p of pts) {
    const q = p.el > -2 ? O.versoFoto(cam, p.az, p.el) : null;
    const ok = q && q.x > -cam.w && q.x < 2 * cam.w && q.y > -cam.h && q.y < 2 * cam.h;
    if (!ok) { open = false; continue; }
    if (open) g.lineTo(q.x * k, q.y * k); else g.moveTo(q.x * k, q.y * k);
    open = true;
    if (q.x >= 0 && q.x <= cam.w && q.y >= 0 && q.y <= cam.h) last = { x: q.x * k, y: q.y * k };
  }
  g.stroke();
  return last;
}
const pathCache = {};
function sunPath(date) {
  if (pathCache[date]) return pathCache[date];
  const st = Core.sunTimes(date, loc.lat, loc.lon), pts = [];
  for (let t = st.sunrise; t <= st.sunset; t += 1 / 6) pts.push(Core.solarPos(date, t, loc.lat, st.solarNoon));
  return (pathCache[date] = pts);
}

// barra di copertura: 360° da nord a nord (sud al centro), percorso del sole in giallo, misurato in verde; fuori dal
// campo visivo segnato, grigio (muro)
function drawCoverage(sc, heading, sec = sc.sec, campo = null) {
  const c = $('#cov'), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d'), X = a => (a / 360) * c.width;
  g.clearRect(0, 0, c.width, c.height);
  g.fillStyle = 'rgba(255,255,255,0.12)'; g.fillRect(0, 0, c.width, c.height);
  for (let a = 0; a < 360; a++) {
    if (campo && !O.nelCampo(campo, a + 0.5)) { g.fillStyle = 'rgba(100, 116, 139, 0.75)'; g.fillRect(X(a), 0, X(1) + 0.5, c.height); }
    else if (sec[a]) { g.fillStyle = sc.acc.cop[a] ? '#22c55e' : 'rgba(250, 204, 21, 0.55)'; g.fillRect(X(a), 0, X(1) + 0.5, c.height); }
    else if (sc.acc.cop[a]) { g.fillStyle = 'rgba(34, 197, 94, 0.35)'; g.fillRect(X(a), c.height * 0.5, X(1) + 0.5, c.height * 0.5); }
  }
  g.fillStyle = '#f472b6';
  for (const k2 of ['inizio', 'fine']) if (sc.campo[k2]) g.fillRect(X(O.wrap360(sc.campo[k2].az + corrNow(sc))) - 1.5 * dpr, 0, 3 * dpr, c.height);
  g.fillStyle = '#fff'; g.font = `bold ${11 * dpr}px system-ui, sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const [a, t] of [[0, 'N'], [90, 'E'], [180, 'S'], [270, 'O'], [360, 'N']]) g.fillText(t, Math.min(c.width - 6 * dpr, Math.max(6 * dpr, X(a))), c.height / 2);
  if (heading != null) {
    const x = X(O.wrap360(heading));
    g.fillStyle = '#fff';
    g.beginPath(); g.moveTo(x - 6 * dpr, 0); g.lineTo(x + 6 * dpr, 0); g.lineTo(x, 9 * dpr); g.fill();
    g.fillRect(x - 1 * dpr, 0, 2 * dpr, c.height);
  }
}

// pausa quando la pagina va in secondo piano: la fotocamera si spegne subito
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && scan?.running) {
    stopTracks(scan);
    $('#riprendi').hidden = false;
    $('#campo').hidden = true;
    hint('Misura in pausa: la fotocamera è spenta. Riprendi o premi Fine.');
  }
});
addEventListener('pagehide', () => { if (scan) stopTracks(scan); });

// ---------- fine della misura: calcolo con le tarature finali ----------
async function finishScan() {
  const sc = scan;
  if (!sc || sc.finishing) return;
  stopTracks(sc);
  const cs = corrSun(sc);
  if (!sc.absMode && cs == null) {
    closeScanner(); scan = null;
    setStatus('Questo browser non fornisce la bussola e il sole non è stato inquadrato: senza un riferimento non so orientare la misura. Rifalla quando il sole è in vista.', true);
    return showIntro();
  }
  if (sc.frames.length < 10) {
    closeScanner(); scan = null;
    setStatus('Troppo pochi fotogrammi utili: rifai la misura inquadrando il bordo tra cielo e ostacoli.', true);
    return showIntro();
  }
  sc.finishing = true;
  hint('Calcolo…');
  await new Promise(r => setTimeout(r, 50));             // il tempo di mostrare "Calcolo…" prima del conto (qualche secondo)
  if (scan !== sc) return;
  const f = sc.fEst?.f ?? sc.f, corr = corrBase(sc) + (cs ?? 0);
  const acc = O.nuovoAccumulo();
  for (const fr of sc.frames) O.accumula(acc, O.camera({ R: fr.R, w: fr.w, h: fr.h, f, schermo: fr.schermo, corr }), fr, 1);
  if (sc.fEst) store.set(LS_FOV, Math.round(sc.fEst.fov * 10) / 10);
  // campo visivo: se c'è solo l'inizio, la fine è dove punta il mirino premendo Fine
  if (sc.campo.stato === 1 && sc.headRaw != null && Math.abs(sc.giro - sc.campo.inizio.giro) >= 15) sc.campo = { ...sc.campo, stato: 2, fine: { az: sc.headRaw, giro: sc.giro } };
  const campo = campoOra(sc, corr);
  draft = {
    cells: O.chiudiCampo(O.maschera(acc), campo), data: today, corr: Math.round(corr * 10) / 10, fov: Math.round(O.fovDa(sc.W, sc.H, f) * 10) / 10,
    bussola: sc.absMode ? (cs != null ? 'bussola+sole' : 'bussola') : 'sole', sole: cs != null ? Math.round(cs * 10) / 10 : null,
    copertura: Math.round(O.copertura(acc, campo ? O.settoreNelCampo(sc.sec, campo) : sc.sec).quota * 100) / 100, fovTarato: !!sc.fEst,
    campo: campo && { da: Math.round(campo.da), amp: Math.round(campo.amp) },
    foto: O.foto(sc.frames, { f, corr }),
  };
  sc.frames = null;                                      // i fotogrammi piccoli non servono più
  tieniFoto = true;
  closeScanner(); scan = null;
  editing = null;
  showResult();
}

// ---------------------------------------------------------------------------
// RISULTATO (bozza da salvare, o misura salvata)
function current() {
  if (draft) return { ...draft, saved: false };
  const o = orizzonte.get();
  return o ? { cells: Float32Array.from(o.hz.cells), data: o.data, corr: o.corr, fov: o.fov, bussola: o.bussola, sole: o.sole ?? null,
    copertura: o.copertura, attivo: o.attivo !== false, nome: o.nome, lat: o.lat, lon: o.lon, saved: true, foto: fotoSalvata(), campo: o.campo || null } : null;
}

function showIntro() {
  $('#result').hidden = true;
  $('#intro').hidden = false;
  const o = orizzonte.get();
  $('#intro-where').textContent = `La misura vale per ${loc.name} e per ${HZ_RADIUS_KM} km attorno. All’inizio l’app chiede la posizione: ` +
    `se sei più lontano, la misura e le previsioni passano al punto dove sei.` +
    (o && orizzonte.distKm(o, loc) > HZ_RADIUS_KM ? ` Quella salvata (${o.nome}) verrà sostituita.` : '');
}

function showResult() {
  const r = current();
  if (!r) return showIntro();
  $('#intro').hidden = true;
  const box = $('#result');
  box.hidden = false;
  const hz = Core.decodeHorizon(Core.encodeHorizon(editing ? editing.cells : r.cells));   // la stessa precisione del salvato
  const where = r.saved ? r.nome : loc.name;
  const far = r.saved && orizzonte.distKm(r, loc) > HZ_RADIUS_KM;
  const bussola = { bussola: `bussola del telefono, declinazione ${fmt1(O.declinazione(loc.lon, YEAR))}°`,
    'bussola+sole': `bussola corretta col sole (${r.sole >= 0 ? '+' : ''}${fmt1(r.sole)}°)`, sole: 'orientata col sole' }[r.bussola] || '';

  const ft = r.foto && vediFoto ? r.foto : null;
  const chart = el('canvas', { class: 'hz-chart', 'aria-label': 'Sagoma degli ostacoli e percorsi del sole' });
  const fotoBox = r.foto ? el('input', { type: 'checkbox', onchange: e => { vediFoto = e.target.checked; showResult(); } }) : null;
  if (fotoBox) fotoBox.checked = vediFoto;
  const brush = editing ? BRUSHES.find(b => b[0] === editing.brush) || BRUSHES[0] : null;
  const summary = el('div', { class: 'hz-summary' });
  const actions = el('div', { class: 'hz-actions' });
  box.replaceChildren(...kids(
    el('h2', {}, r.saved ? 'Ostacoli misurati' : 'Risultato della misura'),
    el('p', { class: 'muted small' }, `${r.saved ? 'Misurati il' : 'Misura del'} ${dateIt(r.data)} a ${where} · ${bussola}` +
      (r.fov ? ` · angolo della fotocamera ${fmt1(r.fov)}°` : '') +
      (r.campo ? ` · campo visivo da ${dirName(r.campo.da)} a ${dirName(r.campo.da + r.campo.amp)} (${r.campo.amp}°), fuori un muro` : '')),
    far ? el('p', { class: 'ev-note' }, `⚠ Questa misura è di ${r.nome}, a ${Math.round(orizzonte.distKm(r, loc))} km dalla località dell’app (${loc.name}): qui non viene usata.`) : null,
    r.saved && !r.attivo ? el('p', { class: 'ev-note' }, 'Non usata nei calcoli (l’hai disattivata).') : null,
    fotoBox ? el('label', { class: 'hz-toggle hz-foto-toggle' }, fotoBox, ' 📷 Mostra la foto di quello che ha visto la fotocamera') : null,
    editing ? el('div', { class: 'hz-brushes', role: 'group', 'aria-label': 'Pennello' }, ...BRUSHES.map(([k, label]) =>
      el('button', { type: 'button', class: `hz-brush${k === brush[0] ? ' on' : ''}`, 'aria-pressed': String(k === brush[0]),
        onclick: () => { editing.brush = k; showResult(); } }, label))) : null,
    editing ? el('p', { class: 'ev-note' }, brush[2]) : null,
    el('div', { class: 'hz-chart-wrap' }, chart),
    el('div', { class: 'hz-legend2 small muted' },
      el('span', {}, el('i', { class: 'lg-obst' }), 'ostacoli'), el('span', {}, el('i', { class: 'lg-tree' }), 'in parte (alberi, bordi)'),
      hz.deciduous ? el('span', {}, el('i', { class: 'lg-cad' }), 'perde le foglie (com’è oggi)') : null,
      ft ? el('span', {}, el('i', { class: 'lg-line' }), 'profilo') : null,
      el('span', {}, el('i', { class: 'lg-unk' }), 'non misurato'), el('span', {}, el('i', { class: 'lg-sun' }), 'sole oggi (ore)'),
      el('span', {}, el('i', { class: 'lg-sun2' }), '21 giu, mar, dic')),
    summary,
    r.copertura != null && r.copertura < 0.9 ? el('p', { class: 'ev-note' },
      `Parte del percorso del sole non è stata inquadrata (${Math.round((1 - r.copertura) * 100)}%, tratteggio): lì l’app non mette ostacoli.`) : null,
    actions,
    el('p', { class: 'muted small' }, !r.foto ? '🔒 Nessuna immagine è stata salvata: resta solo questa mappa del cielo, su questo telefono.'
      : r.saved ? `🔒 Su questo telefono ci sono la mappa del cielo e la foto panoramica a bassa risoluzione (mezzo grado per punto). Non vengono inviate a nessuno.`
        : '🔒 La foto è solo in memoria e sparisce chiudendo la pagina, a meno che tu non la conservi. Non viene inviata a nessuno.'),
  ));
  drawChart(chart, hz, ft);
  renderSummary(summary, hz);

  if (editing) {
    bindEditing(chart, ft);
    actions.append(
      el('button', { type: 'button', class: 'primary', onclick: () => {
        if (draft) draft.cells = editing.cells;
        else { const o = orizzonte.get(); orizzonte.set({ ...strip(o), cielo: Core.encodeHorizon(editing.cells), corretto: true }); }
        editing = null; showResult();
      } }, 'Fatto'),
      el('button', { type: 'button', class: 'hz-sec', disabled: editing.undo.length ? null : '', onclick: () => {
        if (editing.undo.length) editing.cells = editing.undo.pop();
        showResult();
      } }, '↶ Annulla l’ultimo tocco'),
      el('button', { type: 'button', class: 'linkish', onclick: () => { editing = null; showResult(); } }, 'Lascia com’era'));
    return;
  }
  if (!r.saved) {
    const keep = r.foto ? el('input', { type: 'checkbox', onchange: e => { tieniFoto = e.target.checked; } }) : null;
    if (keep) keep.checked = tieniFoto;
    actions.append(
      keep ? el('label', { class: 'hz-toggle hz-keep' }, keep, ` Conserva anche la foto su questo telefono (circa ${fotoKB(r.foto)} kB), per rivederla e correggere in seguito`) : '',
      el('button', { type: 'button', class: 'primary', onclick: save }, 'Salva e usa nel calcolo'),
      el('button', { type: 'button', class: 'hz-sec', onclick: () => { editing = { cells: Float32Array.from(r.cells), undo: [] }; showResult(); } }, '✏️ Correggi a mano'),
      el('button', { type: 'button', class: 'hz-sec', onclick: () => { draft = null; startScan(); } }, 'Rifai la misura'),
      el('button', { type: 'button', class: 'linkish', onclick: () => { draft = null; setStatus(''); showResult(); } }, 'Scarta'));
  } else {
    const toggle = el('input', { type: 'checkbox', onchange: e => { const o = orizzonte.get(); orizzonte.set({ ...strip(o), attivo: e.target.checked }); showResult(); } });
    toggle.checked = r.attivo;
    actions.append(
      el('label', { class: 'hz-toggle' }, toggle, ' Usa gli ostacoli nel calcolo dell’asciugatura'),
      el('a', { href: './', class: 'primary hz-link' }, 'Torna alle previsioni'),
      el('button', { type: 'button', class: 'hz-sec', onclick: () => { editing = { cells: Float32Array.from(r.cells), undo: [] }; showResult(); } }, '✏️ Correggi a mano'),
      el('button', { type: 'button', class: 'hz-sec', onclick: () => startScan() }, 'Rifai la misura'),
      r.foto ? el('button', { type: 'button', class: 'linkish danger', onclick: () => {
        eliminaFoto(); setStatus('Foto eliminata: resta la mappa del cielo.'); showResult();
      } }, 'Elimina la foto (la misura resta)') : '',
      el('button', { type: 'button', class: 'linkish danger', onclick: e => {
        if (e.target.dataset.sure) { orizzonte.remove(); eliminaFoto(); setStatus('Misura eliminata.'); showIntro(); return; }
        e.target.dataset.sure = '1'; e.target.textContent = 'Tocca di nuovo per eliminare la misura';
      } }, 'Elimina la misura'));
  }
}
const fmt1 = x => (Number.isFinite(x) ? x.toFixed(1).replace('.', ',').replace('-', '−') : '–');
const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSO', 'SO', 'OSO', 'O', 'ONO', 'NO', 'NNO'];
const dirName = az => `${DIRS[Math.round(O.wrap360(az) / 22.5) % 16]} ${Math.round(O.wrap360(az))}°`;
const strip = o => { const { hz, ...rest } = o; return rest; };

function save() {
  orizzonte.set({ v: 1, data: draft.data, lat: loc.lat, lon: loc.lon, nome: loc.name, cielo: Core.encodeHorizon(draft.cells), attivo: true,
    bussola: draft.bussola, sole: draft.sole, corr: draft.corr, fov: draft.fov, copertura: draft.copertura, campo: draft.campo || null });
  let msg = 'Salvato: le previsioni ora tengono conto degli ostacoli.';
  if (draft.foto && tieniFoto) { if (!salvaFoto(draft.foto)) msg += ' La foto non è stata conservata: la memoria del browser è piena.'; }
  else eliminaFoto();                                   // quella vecchia era di un'altra misura
  draft = null;
  setStatus(msg);
  showResult();
}

// Pennelli della correzione a mano: [chiave, etichetta, spiegazione]
const BRUSHES = [
  ['profilo', '✏️ Profilo', 'Tocca dove finisce l’ostacolo: lì (±3°) sotto diventa ostacolo pieno e sopra cielo. Trascina per ridisegnare un tratto. ' +
    'Fai prima il profilo e poi gli alberi: il profilo cancella quello che c’è sopra.'],
  ['rado', '🌳 Albero rado', 'Passa il dito sopra la chioma: lascia passare circa metà del sole (albero spoglio d’inverno, chioma leggera).'],
  ['fitto', '🌲 Albero fitto', 'Passa il dito sopra la chioma: lascia passare poco sole (sempreverde, chioma piena di foglie).'],
  ['caduco', '🍂 Perde le foglie', 'Passa il dito sopra la chioma di un albero che d’inverno resta spoglio: da dicembre a marzo lascia passare circa metà ' +
    'del sole, da maggio a ottobre poco; ad aprile e a novembre cambia poco a poco.'],
  ['cielo', '☁️ Cielo', 'Passa il dito dove in realtà c’è cielo: una nuvola presa per un ostacolo, un buco tra due palazzi.'],
];

// ---------- grafico: azimut in orizzontale, elevazione in verticale ----------
// Intervallo di azimut mostrato: il percorso del sole nell'anno (per il balcone: davanti alla facciata) ± 20°.
function azRange() {
  const sec = O.settoreSole({ lat: loc.lat, lon: loc.lon, setup, anno: YEAR });
  let best = { len: 0, start: 0 };
  for (let a = 0; a < 360; a++) {                       // il tratto vuoto più lungo, sul cerchio
    if (sec[a] || !sec[(a + 359) % 360]) continue;
    let len = 0;
    while (len < 360 && !sec[(a + len) % 360]) len++;
    if (len > best.len) best = { len, start: a };
  }
  if (best.len < 40) return { a0: 0, a1: 360 };
  const S = Core.HZ_STEP;                               // bordi sulle celle della maschera, così celle e archi combaciano
  return { a0: Math.floor((best.start + best.len - 20) / S) * S, a1: Math.ceil((best.start + 360 + 20) / S) * S };
}
const EL_MAX = 72;
function chartGeom(canvas) {
  const { a0, a1 } = azRange(), dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 340;
  const padL = 26, padB = 18, padT = 6, padR = 8;
  const plotW = w - padL - padR, scale = plotW / (a1 - a0), plotH = Math.max(110, Math.min(260, EL_MAX * scale * 1.3));
  const h = plotH + padT + padB;
  return { a0, a1, dpr, w, h, padL, padB, padT, padR, plotW, plotH,
    X: az => padL + (O.angDiff(az, (a0 + a1) / 2) + (a1 - a0) / 2) * plotW / (a1 - a0),
    Y: e => padT + plotH * (1 - e / EL_MAX),
    inv: (x, y) => ({ az: O.wrap360(a0 + (x - padL) * (a1 - a0) / plotW), el: (1 - (y - padT) / plotH) * EL_MAX }) };
}
function drawChart(canvas, hz, ft = null) {
  const G = chartGeom(canvas), { dpr } = G;
  canvas.style.height = `${G.h}px`;
  canvas.width = Math.round(G.w * dpr); canvas.height = Math.round(G.h * dpr);
  const g = canvas.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const fg = css('--fg') || '#15202b', muted = css('--muted') || '#5b6876', line = css('--line') || '#e2e7ee';
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  // cielo
  const grad = g.createLinearGradient(0, G.Y(EL_MAX), 0, G.Y(0));
  grad.addColorStop(0, dark ? '#2f5f96' : '#bfdbfe'); grad.addColorStop(1, dark ? '#4a7bb5' : '#eff6ff');
  g.fillStyle = grad; g.fillRect(G.padL, G.padT, G.plotW, G.plotH);
  const S = Core.HZ_STEP, NE = Core.HZ_NEL, span = G.a1 - G.a0;
  // la foto panoramica sotto (stessi assi), ripetuta ogni 360° perché l'intervallo del grafico può scavalcare il nord
  if (ft) {
    const img = fotoImmagine(ft), k = G.plotW / span, top = ft.h * ft.passo;
    g.save(); g.beginPath(); g.rect(G.padL, G.padT, G.plotW, G.plotH); g.clip();
    g.imageSmoothingEnabled = true;
    for (let a = ft.az0 + 360 * Math.floor((G.a0 - ft.az0) / 360) - 360; a < G.a1; a += 360) {
      g.drawImage(img, G.padL + (a - G.a0) * k, G.Y(top), ft.w * ft.passo * k, G.Y(0) - G.Y(top));
    }
    g.restore();
  }
  // celle: ostacoli (opachi in proporzione; sopra la foto solo velati), non misurate tratteggiate
  const hatch = g.createPattern(hatchTile(dark), 'repeat');
  for (let k = 0; k < Math.ceil(span / S); k++) {
    const az = G.a0 + k * S, i = Math.floor(O.wrap360(az) / S) % Core.HZ_NAZ;
    const x = G.padL + k * S * G.plotW / span, w = S * G.plotW / span + 0.6;
    for (let j = 0; j < NE && j * S < EL_MAX; j++) {
      const v0 = hz.cells[i * NE + j], y = G.Y(Math.min(EL_MAX, (j + 1) * S)), hh = G.Y(j * S) - y + 0.6;
      if (Number.isNaN(v0)) { g.fillStyle = hatch; g.fillRect(x, y, w, hh); continue; }
      const cad = v0 === Core.HZ_DECIDUOUS, v = cad ? Core.deciduousValue(today) : v0;   // albero che perde le foglie: com'è oggi
      if (v >= 0.97) continue;
      const a = ft ? 0.45 * (1 - v) : Math.min(1, (1 - v) * 1.1), o = a >= 0.95 ? 0 : 0.6;   // semitrasparenti senza sovrapporsi (niente griglia)
      g.fillStyle = cad ? `rgba(161, 98, 7, ${Math.max(a, 0.35)})` : dark ? `rgba(2, 6, 23, ${a})` : `rgba(51, 65, 85, ${a})`;
      g.fillRect(x, y, w - o, hh - o);
    }
  }
  // sopra la foto, il profilo: il bordo superiore di ciò che non è cielo (ostacoli e alberi), colonna per colonna
  if (ft) {
    g.save(); g.beginPath(); g.rect(G.padL, G.padT, G.plotW, G.plotH); g.clip();
    g.beginPath();
    let on = false;
    for (let c = 0; c < Math.ceil(span / S); c++) {
      const i = Math.floor(O.wrap360(G.a0 + c * S) / S) % Core.HZ_NAZ;
      let top = null;
      for (let j = NE - 1; j >= 0; j--) {
        const v = hz.cells[i * NE + j];
        if (!Number.isNaN(v) && (v <= 0.7 || v === Core.HZ_DECIDUOUS)) { top = (j + 1) * S; break; }
        if (!Number.isNaN(v)) top = 0;
      }
      if (top == null) { on = false; continue; }                       // colonna non misurata
      const x0 = G.padL + c * S * G.plotW / span, x1 = x0 + S * G.plotW / span, y = G.Y(Math.min(EL_MAX, top));
      if (on) g.lineTo(x0, y); else g.moveTo(x0, y);
      g.lineTo(x1, y); on = true;
    }
    g.lineJoin = 'round';
    g.strokeStyle = 'rgba(0, 0, 0, 0.55)'; g.lineWidth = 3.5; g.stroke();
    g.strokeStyle = '#22d3ee'; g.lineWidth = 1.6; g.stroke();
    g.restore();
  }
  // assi
  g.strokeStyle = line; g.lineWidth = 1; g.strokeRect(G.padL, G.padT, G.plotW, G.plotH);
  g.fillStyle = muted; g.font = '11px system-ui, sans-serif'; g.textAlign = 'right'; g.textBaseline = 'middle';
  for (let e = 0; e <= 60; e += 20) { g.fillText(`${e}°`, G.padL - 3, G.Y(e)); }
  g.textAlign = 'center'; g.textBaseline = 'top';
  const NAMES = { 0: 'N', 45: 'NE', 90: 'E', 135: 'SE', 180: 'S', 225: 'SO', 270: 'O', 315: 'NO', 360: 'N' };
  for (let a = Math.ceil(G.a0 / 45) * 45; a <= G.a1; a += 45) {
    g.fillStyle = muted; g.fillText(NAMES[O.wrap360(a)], G.padL + (a - G.a0) * G.plotW / span, G.padT + G.plotH + 3);
  }
  // percorsi del sole: sottili per giugno, marzo, dicembre; oggi spesso, colorato dove la maschera lascia passare il sole
  g.save(); g.beginPath(); g.rect(G.padL, 0, G.plotW, G.padT + G.plotH); g.clip();
  const todayTop = Math.max(...sunPath(today).map(p => p.el));
  for (const [label, date] of PATHS) {
    const pts = sunPath(date).filter(p => p.el > 0);
    if (Math.abs(Math.max(...pts.map(p => p.el)) - todayTop) < 3) continue;   // quasi uguale a oggi: basta quello di oggi
    g.setLineDash([4, 4]); g.strokeStyle = dark ? '#fdba74' : '#ea580c'; g.lineWidth = 1.2;
    drawPath(g, G, pts);
    g.setLineDash([]);
    const top = pts.reduce((a, p) => (p.el > a.el ? p : a), { el: -1 });
    if (top.el > 0 && top.el < EL_MAX - 3) { g.fillStyle = dark ? '#fdba74' : '#c2410c'; g.textAlign = 'center'; g.textBaseline = 'bottom'; g.fillText(label, G.X(top.az), G.Y(top.el) - 2); }
  }
  const win = Core.dayWindow(Core.sunDaily([today], loc.lat, loc.lon), today);
  const tp = sunPath(today).filter(p => p.el > 0);
  for (let k = 1; k < tp.length; k++) {
    const a = tp[k - 1], b = tp[k];
    const v = Core.horizonAt(hz, (a.el + b.el) / 2, (a.az + b.az) / 2, today) ?? 1;
    g.strokeStyle = v >= 0.7 ? '#eab308' : v >= 0.15 ? '#a3a3a3' : '#737373';
    g.lineWidth = v >= 0.7 ? 3.5 : 2.5;
    g.setLineDash(v >= 0.7 ? [] : v >= 0.15 ? [5, 3] : [2, 4]);
    g.beginPath(); g.moveTo(G.X(a.az), G.Y(a.el)); g.lineTo(G.X(b.az), G.Y(b.el)); g.stroke();
  }
  g.setLineDash([]);
  g.font = 'bold 11px system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'bottom';
  for (let hh = Math.ceil(win.sunrise); hh <= win.sunset; hh++) {
    const p = Core.solarPos(today, hh, loc.lat, win.solarNoon);
    if (p.el <= 0 || p.el > EL_MAX) continue;
    g.fillStyle = '#eab308'; g.beginPath(); g.arc(G.X(p.az), G.Y(p.el), 3, 0, 2 * Math.PI); g.fill();
    g.fillStyle = fg; g.fillText(String(hh), G.X(p.az), G.Y(p.el) - 4);
  }
  g.restore();
}
// la foto panoramica come immagine (i punti non visti trasparenti), costruita una volta per foto
let fotoCache = { ft: null, c: null };
function fotoImmagine(ft) {
  if (fotoCache.ft === ft) return fotoCache.c;
  const c = document.createElement('canvas'); c.width = ft.w; c.height = ft.h;
  const g = c.getContext('2d'), img = g.createImageData(ft.w, ft.h), d = img.data, s = ft.rgb;
  for (let p = 0, q = 0; p < s.length; p += 3, q += 4) {
    d[q] = s[p]; d[q + 1] = s[p + 1]; d[q + 2] = s[p + 2]; d[q + 3] = s[p] || s[p + 1] || s[p + 2] ? 255 : 0;
  }
  g.putImageData(img, 0, 0);
  fotoCache = { ft, c };
  return c;
}
function drawPath(g, G, pts) {
  g.beginPath();
  pts.forEach((p, k) => { const x = G.X(p.az), y = G.Y(Math.min(p.el, EL_MAX)); if (k) g.lineTo(x, y); else g.moveTo(x, y); });
  g.stroke();
}
function hatchTile(dark) {
  const t = document.createElement('canvas'); t.width = t.height = 8;
  const g = t.getContext('2d');
  g.fillStyle = dark ? 'rgba(148,163,184,0.18)' : 'rgba(100,116,139,0.15)'; g.fillRect(0, 0, 8, 8);
  g.strokeStyle = dark ? 'rgba(148,163,184,0.5)' : 'rgba(100,116,139,0.45)'; g.lineWidth = 1;
  g.beginPath(); g.moveTo(0, 8); g.lineTo(8, 0); g.stroke();
  return t;
}

// correzione a mano sul grafico: tocco o trascinamento, col pennello scelto
function bindEditing(canvas, ft) {
  canvas.classList.add('editing');
  let down = false;
  const apply = e => {
    const r = canvas.getBoundingClientRect(), G = chartGeom(canvas);
    const p = G.inv(e.clientX - r.left, e.clientY - r.top);
    if (p.el < -2 || p.el > EL_MAX + 2) return;
    const el = Math.max(0, Math.min(EL_MAX, p.el)), b = editing.brush || 'profilo';
    if (b === 'profilo') O.correggi(editing.cells, p.az, el, 6);
    else O.dipingi(editing.cells, p.az, el, b === 'cielo' ? 1 : O.ALBERO[b], 4);
    drawChart(canvas, Core.decodeHorizon(Core.encodeHorizon(editing.cells)), ft);
  };
  canvas.addEventListener('pointerdown', e => {
    down = true;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* puntatore già rilasciato */ }
    editing.undo.push(Float32Array.from(editing.cells));
    if (editing.undo.length > 30) editing.undo.shift();
    apply(e);
  });
  canvas.addEventListener('pointermove', e => { if (down) apply(e); });
  const up = () => { if (down) { down = false; showResult(); } };
  canvas.addEventListener('pointerup', up);
  canvas.addEventListener('pointercancel', up);
}

// ---------- riepilogo: sole diretto con il cielo sereno, oggi e nell'anno ----------
function renderSummary(box, hz) {
  const spansOf = (date, h) => {
    const w = Core.dayWindow(Core.sunDaily([date], loc.lat, loc.lon), date);
    return { w, ...Core.directSunSpans({ hz: h, date, lat: loc.lat, solarNoon: w.solarNoon, start: w.winStart, end: w.end, setup }) };
  };
  const t = spansOf(today, hz), t0 = spansOf(today, null);
  const list = t.spans.map(s => `${s.kind === 'sole' ? '☀' : '◐'} ${fmtHM(s.from)}–${fmtHM(s.to)}`).join(', ');
  const sky = Core.horizonSky(Core.horizonForDate(hz, today), setup.site, setup.facing);
  const site = Core.SITES[setup.site];
  box.replaceChildren(
    el('p', {}, el('b', {}, 'Oggi, se è sereno: '),
      t.sole + t.filtrato > 0 ? `${list}. ` : 'il sole diretto non arriva mai allo stendino. ',
      el('span', { class: 'muted' }, `Sole pieno ${fmtDur(t.sole)}${t.filtrato ? `, in parte (◐, tra i rami o sul bordo di un ostacolo) ${fmtDur(t.filtrato)}` : ''} su ${fmtDur(t.w.end - t.w.winStart)} di finestra (${fmtHM(t.w.winStart)}–${fmtHM(t.w.end)}); senza ostacoli ${fmtDur(t0.sole)}.`)),
    el('p', { class: 'small' }, el('b', {}, 'Ore di sole diretto in una giornata serena'), ' nella finestra di stesa:'),
    el('div', { class: 'tbl-wrap' }, el('table', { class: 'hz-table' },
      el('thead', {}, el('tr', {}, el('th', {}, ''), ...MONTHS.map(([l]) => el('th', {}, l)))),
      el('tbody', {},
        el('tr', {}, el('td', {}, 'con ostacoli'), ...MONTHS.map(([, d]) => { const s = spansOf(d, hz); return el('td', {}, fmtDur(s.sole + 0.5 * s.filtrato)); })),
        el('tr', { class: 'muted' }, el('td', {}, 'senza'), ...MONTHS.map(([, d]) => el('td', {}, fmtDur(spansOf(d, null).sole))))))),
    el('p', { class: 'muted small' }, `Le ore di sole in parte contano per metà. Cielo visibile: ${Math.round(sky * 100)}% di quello che vedrebbe lo stendino ` +
      `(${site.label.toLowerCase()}${setup.facing ? `, ${setup.facing}` : ''}) senza ostacoli attorno. Gli orari tengono conto anche di come stendi (pagina principale, “Come stendi”).`),
  );
}

// ---------------------------------------------------------------------------
$('#place').textContent = loc.name;
$('#start').addEventListener('click', () => startScan());
$('#annulla').addEventListener('click', () => { closeScanner(); scan = null; hint(''); showResult(); });
$('#fine').addEventListener('click', () => finishScan());
$('#riprendi').addEventListener('click', () => { if (scan) startMedia(); });
$('#campo').addEventListener('click', () => segnaCampo());
showResult();
