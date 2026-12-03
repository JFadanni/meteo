// Tests for the ARPAV bulletin parser (Core.parseArpav, used by the app and by the server's evening check) and the
// server-side evening check. Run with: node test/verifica_serale.test.js
'use strict';
const V = require('../tools/verifica_serale.js');
const Core = require('../core.js');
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
const a = Core.parseArpav(widget, bot, 10, '2026-11-30');
check('only the zone asked for', a.days.length === 2);
check('rain probability and sky text (entities decoded)', a.days[0].rainPerc === 10 && a.days[1].sky === 'Perlopiù sereno', a.days[1].sky);
check('reliability matched to the morning and afternoon slots', a.days[0].att === 'Ottima' && a.days[1].att === 'Discreta');
check('date across new year', Core.italianDateToYMD('gio 1 gennaio notte/mattina', '2026-12-31') === '2027-01-01');
check('dicembre in un bollettino di gennaio: anno prima', Core.italianDateToYMD('gio 31 dicembre pomeriggio/sera', '2027-01-01') === '2026-12-31');
check('temperature: quelle senza quota', a.days[0].tmin === '-2/0' && a.days[0].tmax === '6/8' && a.days[0].tLabel === '' && a.days[1].tmin === '', JSON.stringify(a.days[0]));
check('icona e zona', a.days[0].img === 'a2.png' && a.zoneName === 'Padova');
const mount = Core.parseArpav(`<bulletin date="2026-12-31" time="13:00"><meteograms><meteogram zoneid="1" name="Dolomiti"><days>
  <day date="2027-01-01" time="am"><temp meters="2000" min="0" max="4" /><temp meters="3000" min="-3" max="-1" /><sky img="a1.png"/><rain perc="0%">Assenti</rain></day>
  </days></meteogram></meteograms></bulletin>`, `<meteogramma zoneid="1"><scadenza data="ven  1 gennaio notte/mattina"><ATTENDIBILITA>Buona</ATTENDIBILITA></scadenza></meteogramma>`, 1, '2026-01-01');
check('montagna: temperatura a 2000 m, cielo senza testo, attendibilità a cavallo d’anno (data del bollettino)', mount.days[0].tLabel === '2000 m' && mount.days[0].tmax === '4' &&
  mount.days[0].sky === '' && mount.days[0].img === 'a1.png' && mount.days[0].att === 'Buona' && mount.issued === '2026-12-31 13:00', JSON.stringify(mount.days[0]));

console.log(failed ? `\n${failed} test falliti` : '\nall tests passed');
if (failed && typeof process !== 'undefined') process.exit(1);
