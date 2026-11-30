// Tests for the server-side evening check helpers. Run with: node test/verifica_serale.test.js
'use strict';
const V = require('../tools/verifica_serale.js');
let failed = 0;
const check = (name, ok, detail) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? ` — ${detail}` : ''}`); if (!ok) failed++; };

const widget = `<bulletin><meteograms><meteogram zoneid="10" name="Padova">
 <days><day date="2026-12-01" time="am"><temp meters="" min="-2/0" max="6/8" />
   <sky img="a2.png">Poco nuvoloso con foschie/nebbie</sky><rain perc="10%">Assenti</rain></day>
 <day date="2026-12-01" time="pm"><sky img="a1.png">Perlopi&#249; sereno</sky><rain perc="0%">Assenti</rain></day>
 </days></meteogram><meteogram zoneid="11" name="Venezia"><days><day date="2026-12-01" time="am"><sky img="x">Pioggia</sky><rain perc="90%">x</rain></day></days></meteogram></meteograms></bulletin>`;
const bot = `<meteogramma zoneid="10" name="Padova">
 <scadenza data="mar  1 dicembre notte/mattina"><ATTENDIBILITA title="x" type="text">Ottima</ATTENDIBILITA></scadenza>
 <scadenza data="mar  1 dicembre pomeriggio/sera"><ATTENDIBILITA title="x" type="text">Discreta</ATTENDIBILITA></scadenza>
</meteogramma>`;
const a = V.parseArpav(widget, bot, 10, '2026-11-30');
check('only the zone asked for', a.days.length === 2);
check('rain probability and sky text (entities decoded)', a.days[0].rainPerc === 10 && a.days[1].sky === 'Perlopiù sereno', a.days[1].sky);
check('reliability matched to the morning and afternoon slots', a.days[0].att === 'Ottima' && a.days[1].att === 'Discreta');
check('date across new year', V.italianDateToYMD('gio 1 gennaio notte/mattina', '2026-12-31') === '2027-01-01');

console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
if (failed && typeof process !== 'undefined') process.exit(1);
