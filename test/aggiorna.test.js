// Test dell'aggiornamento dei dati osservati a richiesta (aggiorna.js), con orologio simulato e una fetch finta
// che imita l'API di GitHub. Run with: node test/aggiorna.test.js
'use strict';
const A = require('../aggiorna.js');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };

// ---- età dei dati: chiavi locali (fine dell'ora, ora italiana) ----
const NOW = new Date('2026-12-03T09:30:00Z');                      // 10:30 in Italia (inverno)
check('chiave locale → istante: 10:00 d’inverno = 09:00 UTC', A.keyToDate('2026-12-03T10:00').toISOString() === '2026-12-03T09:00:00.000Z');
check('chiave locale → istante: 10:00 d’estate = 08:00 UTC', A.keyToDate('2027-07-03T10:00').toISOString() === '2027-07-03T08:00:00.000Z');
check('età di un’osservazione delle 10:00 alle 10:30 = 0,5 h', Math.abs(A.ageHours('2026-12-03T10:00', NOW) - 0.5) < 1e-9);
check('nessuna osservazione → età infinita', A.ageHours(null, NOW) === Infinity);

// ---- regola delle 2 ore ----
const T = 'github_pat_x';
const dec = o => A.decide({ now: NOW, token: T, ...o });
check('dati freschi (1 h) → nessuna richiesta', !dec({ lastKey: '2026-12-03T09:30' }).go && dec({ lastKey: '2026-12-03T09:30' }).why === 'freschi');
check('dati di 1 h 59 → nessuna richiesta', !dec({ lastKey: '2026-12-03T09:00', now: new Date('2026-12-03T09:59:00Z') }).go);
check('dati di 2 h → richiesta', dec({ lastKey: '2026-12-03T09:00', now: new Date('2026-12-03T10:00:00Z') }).go);
check('dati di ieri → richiesta', dec({ lastKey: '2026-12-02T10:00' }).go);
check('nessuna osservazione → richiesta', dec({ lastKey: null }).go);
check('senza token → mai', !dec({ lastKey: '2026-12-02T10:00', token: null }).go && dec({ lastKey: null, token: null }).why === 'token');
const minAgo = m => NOW.getTime() - m * 60e3;
check('dati vecchi ma richiesta 10 min fa → aspetta', !dec({ lastKey: '2026-12-02T10:00', lastDispatch: minAgo(10) }).go);
check('dati vecchi e richiesta 25 min fa → richiesta', dec({ lastKey: '2026-12-02T10:00', lastDispatch: minAgo(25) }).go);
check('tasto ⟳ con dati freschi → richiesta', dec({ lastKey: '2026-12-03T10:00', force: true }).go);
check('tasto ⟳ 1 min dopo l’ultima richiesta → aspetta', !dec({ lastKey: '2026-12-03T10:00', force: true, lastDispatch: minAgo(1) }).go);
check('tasto ⟳ 5 min dopo l’ultima richiesta → richiesta', dec({ lastKey: '2026-12-03T10:00', force: true, lastDispatch: minAgo(5) }).go);

// ---- avvio del workflow con una finta API di GitHub ----
function fakeGitHub({ dispatchStatus = 200, runDetails = true, statuses = ['queued', 'in_progress', 'completed'], conclusion = 'success', down = false } = {}) {
  const calls = [];
  let i = 0;
  const res = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body, text: async () => JSON.stringify(body) });
  const fetchFn = async (url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null, auth: opts.headers?.Authorization });
    if (down) throw new TypeError('NetworkError');
    if (url.endsWith('/dispatches')) {
      const b = JSON.parse(opts.body);
      if (!runDetails && 'return_run_details' in b) return res(422, { message: 'not a permitted key' });
      if (dispatchStatus !== 200) return res(dispatchStatus, {});
      return runDetails ? res(200, { workflow_run_id: 42, html_url: 'https://github.com/x/runs/42' }) : res(204, null);
    }
    if (url.includes('/runs?')) return res(200, { workflow_runs: [{ id: 42, created_at: NOW.toISOString(), html_url: 'https://github.com/x/runs/42' }] });
    if (url.endsWith('/runs/42')) {
      const status = statuses[Math.min(i++, statuses.length - 1)];
      return res(200, { status, conclusion: status === 'completed' ? conclusion : null, html_url: 'https://github.com/x/runs/42' });
    }
    return res(404, {});
  };
  return { fetchFn, calls };
}
let clock = NOW.getTime();
const opts = extra => ({ token: T, sleep: async ms => { clock += ms; }, now: () => new Date(clock), ...extra });

(async () => {
  // riuscito, con l'id del run restituito subito
  clock = NOW.getTime();
  let g = fakeGitHub(), steps = [];
  let r = await A.run(opts({ fetchFn: g.fetchFn, onStep: s => steps.push(s) }));
  const d0 = g.calls[0];
  check('avvio: workflow_dispatch su main con fascia=app e il token', d0.method === 'POST' && /actions\/workflows\/dati\.yml\/dispatches$/.test(d0.url) &&
    d0.body.ref === 'main' && d0.body.inputs.fascia === 'app' && d0.auth === `Bearer ${T}`);
  check('avvio: aspetta la fine e la riporta', r.conclusion === 'success' && r.id === 42 && steps.join(',') === 'avvio,in-coda,in-corso,finito', steps.join(','));

  // API che non conosce return_run_details (422) e risponde 204: riprova senza e cerca il run nell'elenco
  clock = NOW.getTime();
  g = fakeGitHub({ runDetails: false });
  r = await A.run(opts({ fetchFn: g.fetchFn }));
  check('senza run_details: riprova e trova il run nell’elenco', r.id === 42 && g.calls.some(c => c.url.includes('/runs?event=workflow_dispatch')),
    g.calls.map(c => c.method + ' ' + c.url.replace(/.*meteo/, '')).join(' | '));

  // errori: la pagina resta coi dati del ramo `dati` (la richiesta fallisce con un codice, niente eccezioni strane)
  const fails = async (name, extra, code) => {
    clock = NOW.getTime();
    try { await A.run(opts(extra)); check(name, false, 'nessun errore'); }
    catch (e) { check(name, e instanceof A.GhError && e.code === code, `${e.code}: ${e.message}`); }
  };
  await fails('token non valido (401) → errore “token”', { fetchFn: fakeGitHub({ dispatchStatus: 401 }).fetchFn }, 'token');
  await fails('token senza permesso (403) → errore “token”', { fetchFn: fakeGitHub({ dispatchStatus: 403 }).fetchFn }, 'token');
  await fails('rete giù → errore “rete”', { fetchFn: fakeGitHub({ down: true }).fetchFn }, 'rete');
  await fails('workflow fallito → errore “fallito”', { fetchFn: fakeGitHub({ conclusion: 'failure' }).fetchFn }, 'fallito');
  await fails('workflow che non finisce → errore “tempo”', { fetchFn: fakeGitHub({ statuses: ['queued'] }).fetchFn }, 'tempo');

  // lettura del ramo dati attraverso l'API (dopo un aggiornamento)
  g = fakeGitHub();
  const calls = [];
  await A.getDatiFile('obs/stazioni.json', { token: T, fetchFn: async (url, o) => { calls.push({ url, o }); return { ok: true, text: async () => '{}' }; } });
  check('ramo dati via API: contents?ref=dati, formato raw, col token', /\/contents\/obs\/stazioni\.json\?ref=dati$/.test(calls[0].url) &&
    calls[0].o.headers.Accept === 'application/vnd.github.raw+json' && calls[0].o.headers.Authorization === `Bearer ${T}`);

  console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
  if (typeof process !== 'undefined') process.exitCode = failed ? 1 : 0;
})();
