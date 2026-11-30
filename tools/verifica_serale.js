#!/usr/bin/env node
// Verifica serale automatica: alle 20, dopo che tools/archivia.py ha salvato la previsione per domani, rifà per ogni
// località la stessa verifica dell'app (Core.analyse + Core.eveningCheck) sui dati appena archiviati.
//
//   node tools/verifica_serale.js --archivio DIR --pubblico DIR [--giorno AAAA-MM-GG]
//
// --archivio  cartella che contiene archivio/ (il repository privato, o il ramo dati senza archivio privato)
// --pubblico  cartella del ramo dati: vi scrive verifica/<giorno>.json (riassunto per l'app, ultimi 7 giorni)
// --giorno    giorno verificato (default: domani)
//
// Scrive archivio/AAAA/<giorno>/sera/verifica_<località>.json con il risultato completo (per la taratura).
// Il carico e il modo di stendere sono quelli della località in tools/localita.json (default: misto, DEFAULT_SETUP).
'use strict';
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const Core = require('../core.js');

// ---------------- ARPAV XML (in Node non c'è DOMParser: bastano poche espressioni regolari) ----------------
const decode = s => String(s || '').replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').trim();
const MESI = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
function italianDateToYMD(s, refYMD) {
  const m = /(\d{1,2})\s+([a-zà]+)/i.exec(s || ''); if (!m) return null;
  const mon = MESI.indexOf(m[2].toLowerCase()); if (mon < 0) return null;
  let y = Number(refYMD.slice(0, 4));
  if (mon === 0 && refYMD.slice(5, 7) === '12') y++;          // bollettino a cavallo del capodanno
  return `${y}-${String(mon + 1).padStart(2, '0')}-${String(m[1]).padStart(2, '0')}`;
}
// Stessa struttura di fetchArpav() in shared.js, per la sola zona: giorni con cielo, probabilità di pioggia, attendibilità.
function parseArpav(widget, bot, zoneId, refYMD) {
  const days = [];
  const mg = new RegExp(`<meteogram[^>]*zoneid="${zoneId}"[^>]*>([\\s\\S]*?)</meteogram>`).exec(widget || '');
  if (mg) {
    for (const m of mg[1].matchAll(/<day\s+date="([^"]*)"\s+time="([^"]*)"\s*>([\s\S]*?)<\/day>/g)) {
      const sky = /<sky([^>]*)>([\s\S]*?)<\/sky>/.exec(m[3]);
      const rain = /<rain([^>]*)>([\s\S]*?)<\/rain>/.exec(m[3]);
      days.push({
        date: m[1], time: m[2], sky: sky ? decode(sky[2]) : '', img: sky ? (/img="([^"]*)"/.exec(sky[1]) || [])[1] || '' : '',
        rainPerc: parseInt((rain && (/perc="([^"]*)"/.exec(rain[1]) || [])[1]) || '0', 10) || 0, rain: rain ? decode(rain[2]) : '',
      });
    }
  }
  const mz = new RegExp(`<meteogramma[^>]*zoneid="${zoneId}"[^>]*>([\\s\\S]*?)</meteogramma>`).exec(bot || '');
  if (mz) {
    for (const m of mz[1].matchAll(/<scadenza\s+data="([^"]*)"[^>]*>([\s\S]*?)<\/scadenza>/g)) {
      const lab = m[1], date = italianDateToYMD(lab, refYMD);
      const time = /notte|mattin/i.test(lab) ? 'am' : /pomerig|sera/i.test(lab) ? 'pm' : 'all';
      const att = decode((/<ATTENDIBILITA[^>]*>([\s\S]*?)<\/ATTENDIBILITA>/.exec(m[2]) || [])[1]);
      const e = days.find(x => x.date === date && x.time === time);
      if (e && att) e.att = att;
    }
  }
  return { days };
}

// ---------------- la verifica di una località (pura: nessun accesso ai file) ----------------
// inp: { loc, giorno, emessa (ISO), det, ens, prev, sun, widget, bot, obsToday, detToday, stazioniMeta }
function verificaLocalita(inp) {
  const { loc, giorno } = inp;
  const now = new Date(inp.emessa);
  const load = Core.LOADS[loc.carico] ? loc.carico : 'misto';
  const setup = { ...Core.DEFAULT_SETUP, ...(loc.setup || {}) };
  const zone = Core.nearestZone(loc.lat, loc.lon);
  const arpav = inp.widget && zone.distKm < 70 ? parseArpav(inp.widget, inp.bot, zone.zone.id, Core.todayYMD(now)) : null;
  const det = inp.det ? Core.parseDeterministic(inp.det) : null;
  const ens = inp.ens ? Core.parseEnsemble(inp.ens) : null;
  const prev = inp.prev ? Core.parsePrevious(inp.prev) : null;
  const res = Core.analyse({ det, ens, prev, sun: inp.sun, arpav, load, setup, lat: loc.lat, now });
  const day = res.days.find(d => d.date === giorno);
  if (!day || day.score == null) return { giorno, slug: loc.slug, nome: loc.nome, errore: 'dati insufficienti' };

  // errori dei modelli oggi alla stazione: previsione delle 9 di oggi contro le osservazioni archiviate
  let compare = null;
  if (inp.obsToday && inp.detToday && loc.stazioni?.main) {
    const series = id => {
      const s = inp.obsToday.stazioni?.[String(id)];
      return s ? { id, hW: inp.stazioniMeta?.[id]?.hW ?? null, time: inp.obsToday.time, ...s } : null;
    };
    const st = { main: series(loc.stazioni.main), sun: series(loc.stazioni.sun), wind: series(loc.stazioni.wind) };
    if (st.main) {
      compare = Core.compareToday({ obs: Core.obsByHour(st), det: Core.parseDeterministic(inp.detToday), sun: inp.sun,
        lat: loc.lat, load, setup, now });
    }
  }
  const ensFull = inp.ens ? Core.parseEnsembleFull(inp.ens) : null;
  const chk = Core.eveningCheck({ day, ensFull, prev, compare, setup, lat: loc.lat });
  const v = Core.verdict(day);
  const r2 = x => (x == null ? null : Math.round(x * 100) / 100);
  return {
    giorno, emessa: inp.emessa, slug: loc.slug, nome: loc.nome, carico: load, setup,
    score: day.score, verdetto: v.label, P: r2(day.P), dryFrac: r2(day.dryFrac), dryAt: r2(day.dryAt),
    rel: chk.rel, R: r2(chk.R), arpavAtt: day.arpavAtt || null,
    ens: chk.ens ? { n: chk.ens.n, pSame: r2(chk.ens.pSame), pGood: r2(chk.ens.pGood), pBad: r2(chk.ens.pBad), q10: chk.ens.q10, q50: chk.ens.q50, q90: chk.ens.q90 } : null,
    trend: chk.trend ? { d1: r2(chk.trend.d1), d2: r2(chk.trend.d2) } : null,
    fog: chk.fog ? { share: r2(chk.fog.share) } : null,
    oggi: compare ? { T: r2(compare.stats.T?.now?.bias), RH: r2(compare.stats.RH?.now?.bias), pioggia: r2(compare.rain?.obs), pioggiaPrevista: r2(compare.rain?.now) } : null,
    motivi: chk.reasons,
  };
}

// ---------------- file ----------------
function readJson(p) {
  if (!fs.existsSync(p)) return null;
  const buf = fs.readFileSync(p);
  return JSON.parse((p.endsWith('.gz') ? zlib.gunzipSync(buf) : buf).toString('utf8'));
}
const readText = p => (fs.existsSync(p) ? fs.readFileSync(p).toString('utf8') : null);
function writeJson(p, obj) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(obj));
}
const round05 = x => Math.round(Math.round(x / 0.05) * 0.05 * 100) / 100;

function main(argv) {
  const arg = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
  const archivio = arg('--archivio'), pubblico = arg('--pubblico');
  if (!archivio || !pubblico) { console.error('uso: node tools/verifica_serale.js --archivio DIR --pubblico DIR [--giorno AAAA-MM-GG]'); return 2; }
  const giorno = arg('--giorno') || Core.addDays(Core.todayYMD(), 1);
  const oggi = Core.addDays(giorno, -1);
  const dayDir = d => path.join(archivio, 'archivio', d.slice(0, 4), d);
  const sera = path.join(dayDir(giorno), 'sera');
  const meta = readJson(path.join(sera, 'meta.json'));
  if (!meta) { console.error(`nessuna previsione della sera archiviata per ${giorno}`); return 1; }
  const obsToday = readJson(path.join(dayDir(oggi), 'osservazioni.json.gz'));
  const stazioniMeta = Object.fromEntries((readJson(path.join(pubblico, 'obs', 'stazioni.json'))?.stazioni || []).map(s => [s.id, s]));
  const widget = readText(path.join(sera, 'bollettino_widget.xml')), bot = readText(path.join(sera, 'bollettino_bot.xml'));

  const out = [];
  for (const loc of meta.localita || []) {
    const f = n => path.join(sera, `${n}_${loc.slug}.json${n === 'sole' ? '' : '.gz'}`);
    try {
      const r = verificaLocalita({
        loc, giorno, emessa: meta.emessa, det: readJson(f('modelli')), ens: readJson(f('ensemble')), prev: readJson(f('precedenti')),
        sun: readJson(f('sole')), widget, bot, obsToday, stazioniMeta,
        detToday: readJson(path.join(dayDir(oggi), 'mattina', `modelli_${loc.slug}.json.gz`)),
      });
      writeJson(path.join(sera, `verifica_${loc.slug}.json`), r);
      out.push(r);
      console.log(`  ${loc.nome}: ${r.errore || `punteggio ${r.score}, affidabilità ${r.rel} (R ${r.R})`}`);
    } catch (e) {
      console.error(`  ! ${loc.nome}: ${e.stack || e}`);
    }
  }
  // riassunto pubblico per l'app: niente coordinate precise, niente carico/setup
  writeJson(path.join(pubblico, 'verifica', `${giorno}.json`), {
    giorno, emessa: meta.emessa,
    localita: out.map((r, i) => {
      const loc = meta.localita[i] || {};
      return { slug: r.slug, nome: r.nome, lat: round05(loc.lat), lon: round05(loc.lon), carico: r.carico, score: r.score ?? null,
        verdetto: r.verdetto ?? null, rel: r.rel ?? null, R: r.R ?? null, ens: r.ens ?? null, trend: r.trend ?? null,
        motivi: (r.motivi || []).map(m => ({ k: m.k, sev: m.sev, t: m.t })), errore: r.errore };
    }),
  });
  // tieni solo gli ultimi 7 giorni
  const vdir = path.join(pubblico, 'verifica');
  for (const f of fs.readdirSync(vdir)) {
    const d = f.replace(/\.json$/, '');
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d < Core.addDays(giorno, -7)) fs.unlinkSync(path.join(vdir, f));
  }
  return out.length ? 0 : 1;
}

module.exports = { parseArpav, italianDateToYMD, verificaLocalita, main };
if (typeof require !== 'undefined' && require.main === module) process.exit(main(process.argv.slice(2)));
