// Coerenza tra le pagine e il service worker: stessa versione in sw.js e shared.js, e ogni file usato dalle pagine
// nella shell del service worker (se manca, offline o subito dopo un aggiornamento il telefono resta senza quel file).
// Run with: node test/versione.test.js
'use strict';
const fs = require('fs');
const path = require('path');

let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };
const root = path.join(typeof __dirname !== 'undefined' ? __dirname : 'test', '..');
const read = f => fs.readFileSync(path.join(root, f)).toString('utf8');

const sw = read('sw.js'), shared = read('shared.js');
const cache = /const CACHE = '([^']+)'/.exec(sw)?.[1];
const versione = /const VERSIONE = '([^']+)'/.exec(shared)?.[1];
check('CACHE in sw.js = "bucato-" + VERSIONE in shared.js', cache && versione && cache === `bucato-${versione}`, `${cache} / ${versione}`);

const shell = JSON.parse(/const SHELL = (\[[^\]]*\])/.exec(sw)[1].replace(/'/g, '"'));
for (const f of shell.filter(f => f !== './')) check(`file della shell esistente: ${f}`, fs.existsSync(path.join(root, f)));
for (const page of ['index.html', 'confronto.html', 'orizzonte.html']) {
  const html = read(page);
  const used = [...html.matchAll(/<script src="([^"]+)"/g), ...html.matchAll(/<link rel="stylesheet" href="([^"]+)"/g)].map(m => m[1]);
  const missing = used.filter(f => !shell.includes(f));
  check(`${page}: script e fogli di stile tutti nella shell`, used.length > 0 && !missing.length, missing.join(', '));
}

console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
if (failed && typeof process !== 'undefined') process.exit(1);
