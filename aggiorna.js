// aggiorna.js — aggiornamento dei dati osservati a richiesta: quando i dati delle stazioni ARPAV sul ramo `dati` hanno
// più di 2 ore, la pagina di confronto chiede a GitHub di avviare il workflow dei dati (workflow_dispatch, fascia=app),
// aspetta che finisca e ricarica i dati. Il browser non può scaricare direttamente da meteo.arpa.veneto.it (niente CORS).
// Serve un token personale di GitHub (fine-grained, solo il repository dell'app, permesso Actions), salvato solo sul
// telefono (localStorage): mai nel codice, che è pubblico. Senza token la pagina usa il ramo `dati` come sempre.
// Nessun accesso al DOM: fetch, orologio e attesa si possono sostituire (test/aggiorna.test.js).
'use strict';

const Aggiorna = (() => {
  const C = typeof Core !== 'undefined' ? Core : require('./core.js');
  const REPO = 'JFadanni/meteo', WORKFLOW = 'dati.yml', REF = 'main';
  const API = `https://api.github.com/repos/${REPO}`;
  const MAX_AGE_H = 2;          // dati osservati più vecchi di così → si chiede l'aggiornamento
  const GAP_MIN = 20;           // tra due richieste automatiche (anche se ARPAV stesso è indietro)
  const FORCE_GAP_MIN = 3;      // tra due richieste col tasto ⟳
  const POLL_S = 8, TIMEOUT_MIN = 8;

  // Istante (Date) di una chiave oraria locale 'AAAA-MM-GGTHH:MM' (fine dell'ora, ora italiana).
  function keyToDate(key) {
    return C.localToUTC(key.slice(0, 10), Number(key.slice(11, 13)));
  }
  // Età in ore dell'ultima osservazione (Infinity se non ce n'è).
  function ageHours(lastKey, now = new Date()) {
    return lastKey ? (now - keyToDate(lastKey)) / 3600e3 : Infinity;
  }

  // Serve chiedere l'aggiornamento? lastKey = ultima osservazione della stazione principale; lastDispatch = ms dell'ultima
  // richiesta fatta da questo telefono; force = tasto ⟳. Ritorna { go, why, age }.
  function decide({ lastKey, now = new Date(), lastDispatch = null, force = false, token = null }) {
    const age = ageHours(lastKey, now);
    if (!token) return { go: false, why: 'token', age };
    if (!force && age < MAX_AGE_H) return { go: false, why: 'freschi', age };
    const gap = (force ? FORCE_GAP_MIN : GAP_MIN) * 60e3;
    if (lastDispatch && now - lastDispatch < gap) return { go: false, why: 'appena-chiesto', age };
    return { go: true, why: force ? 'tasto' : 'vecchi', age };
  }

  class GhError extends Error {
    constructor(code, msg) { super(msg); this.code = code; }
  }
  const MESSAGES = {
    token: 'token di GitHub non valido, scaduto o senza il permesso Actions',
    rete: 'GitHub non raggiungibile',
    avvio: 'GitHub non ha avviato il workflow',
    'run-non-trovato': 'avviato, ma non trovo il run su GitHub',
    tempo: 'il workflow non ha finito in tempo',
    fallito: 'il workflow è finito con un errore',
  };

  function client({ token, fetchFn = (...a) => fetch(...a) }) {
    return async (method, path, body) => {
      let r;
      try {
        r = await fetchFn(API + path, {
          method, cache: 'no-store',
          headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
            ...(body ? { 'Content-Type': 'application/json' } : {}) },
          body: body ? JSON.stringify(body) : undefined,
        });
      } catch (e) { throw new GhError('rete', MESSAGES.rete); }
      if (r.status === 401 || r.status === 403 || r.status === 404) throw new GhError('token', MESSAGES.token);
      return r;
    };
  }

  // Avvia il workflow e aspetta che finisca. onStep(fase, dettagli): 'avvio', 'in-coda', 'in-corso', 'finito'.
  // Ritorna { id, url, conclusion }; lancia GhError se qualcosa va storto (la pagina resta coi dati del ramo `dati`).
  async function run({ token, fetchFn, sleep = ms => new Promise(r => setTimeout(r, ms)), now = () => new Date(), onStep = () => {} }) {
    const gh = client({ token, fetchFn });
    const t0 = now();
    onStep('avvio');
    const inputs = { fascia: 'app' };
    let r = await gh('POST', `/actions/workflows/${WORKFLOW}/dispatches`, { ref: REF, inputs, return_run_details: true });
    if (r.status === 422) r = await gh('POST', `/actions/workflows/${WORKFLOW}/dispatches`, { ref: REF, inputs });  // API senza run_details
    if (!r.ok) throw new GhError('avvio', `${MESSAGES.avvio} (HTTP ${r.status})`);
    let id = null, url = null;
    if (r.status === 200) { try { const j = await r.json(); id = j.workflow_run_id ?? null; url = j.html_url ?? null; } catch { /* 204 */ } }
    // senza run_details: il run più recente avviato a mano dopo la richiesta
    for (let i = 0; !id && i < 8; i++) {
      await sleep(4000);
      const l = await gh('GET', `/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=5`);
      if (l.ok) {
        const run = ((await l.json()).workflow_runs || []).find(x => Date.parse(x.created_at) >= t0 - 30e3);
        if (run) { id = run.id; url = run.html_url; }
      }
    }
    if (!id) throw new GhError('run-non-trovato', MESSAGES['run-non-trovato']);
    for (;;) {
      const s = await gh('GET', `/actions/runs/${id}`);
      if (s.ok) {
        const j = await s.json();
        url = j.html_url || url;
        if (j.status === 'completed') {
          onStep('finito', { id, url, conclusion: j.conclusion });
          if (j.conclusion !== 'success') throw new GhError('fallito', `${MESSAGES.fallito} (${j.conclusion})`);
          return { id, url, conclusion: j.conclusion };
        }
        onStep(j.status === 'in_progress' ? 'in-corso' : 'in-coda', { id, url });
      }
      if (now() - t0 > TIMEOUT_MIN * 60e3) throw new GhError('tempo', MESSAGES.tempo);
      await sleep(POLL_S * 1000);
    }
  }

  // Controlla il token senza avviare niente (lettura del workflow: basta il permesso Actions in lettura).
  async function check({ token, fetchFn }) {
    const r = await client({ token, fetchFn })('GET', `/actions/workflows/${WORKFLOW}`);
    if (!r.ok) throw new GhError('token', MESSAGES.token);
    const j = await r.json();
    return { state: j.state };
  }

  // Un file del ramo `dati` letto attraverso l'API (dopo un aggiornamento: niente cache di raw.githubusercontent.com).
  async function getDatiFile(path, { token, fetchFn = (...a) => fetch(...a) }) {
    const r = await fetchFn(`${API}/contents/${path}?ref=dati`, {
      cache: 'no-store', headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github.raw+json', 'X-GitHub-Api-Version': '2022-11-28' },
    });
    if (!r.ok) throw new Error(`${r.status} ${path}`);
    return r.text();
  }

  return { REPO, WORKFLOW, MAX_AGE_H, GAP_MIN, FORCE_GAP_MIN, keyToDate, ageHours, decide, run, check, getDatiFile, GhError, MESSAGES };
})();

if (typeof module !== 'undefined') module.exports = Aggiorna;
