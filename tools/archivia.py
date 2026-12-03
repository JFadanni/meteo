#!/usr/bin/env python3
"""Bucato — raccolta e archivio dei dati per il confronto previsto/osservato e la taratura futura.

Gira in una GitHub Action (vedi .github/workflows/dati.yml) e pubblica la cartella --out nel ramo `dati`.
Solo libreria standard di Python (>= 3.9).

Fasce orarie (ora italiana); ognuna viene eseguita una sola volta al giorno, alla prima esecuzione utile della sua
finestra (9 → 9:00–12:59, 13 → 13:00–15:59, 16 → 16:00–19:59, 20 → 20:00–21:59, 22 → dalle 22:00):
  09  osservazioni ARPAV + previsione "del mattino" per oggi (modelli, ensemble, run precedenti, bollettino ARPAV
      aggiornato alle 9)
  13  osservazioni ARPAV + bollettino ARPAV emesso alle 13 (per domani: sera/bollettino_*_13.xml.gz)
  16  osservazioni ARPAV + bollettino ARPAV aggiornato alle 16, l'ultimo del giorno: è il bollettino "della sera"
      (sera/bollettino_widget.xml, bollettino_bot.xml, bollettino_utenti.xml.gz) letto dall'app e dalla verifica serale
  20  previsione "della sera" per domani (modelli, ensemble, run precedenti) — niente stazioni; il bollettino ARPAV resta
      quello delle 16 (ARPAV non pubblica niente tra le 16 e le 9 del giorno dopo): si scarica qui solo se manca
  22  solo osservazioni ARPAV (ultimo scarico del giorno): nessuna previsione, nessun bollettino, nessun calcolo.
      Se la fascia 20 è stata saltata, il primo giro dopo le 22 fa quella, e il successivo la 22
Fuori dal cron: --fascia oss scarica solo le osservazioni, a qualsiasi ora, senza segnare fasce; --fascia app (avvio
dall'app quando i dati osservati hanno più di 2 ore) esegue la fascia dovuta se non è ancora stata fatta, come il cron,
se no solo le osservazioni; se la fascia dovuta è la 20 scarica anche le osservazioni.
Le fasce 13 e 16 restano da fare finché ARPAV non ha pubblicato il bollettino atteso: il giro successivo della stessa
finestra riprova (ogni fascia ha un avvio di riserva 10 minuti dopo, anche perché GitHub salta molti avvii programmati).

Struttura dell'output:
  obs/stazioni.json                 località archiviate, con le stazioni scelte per ognuna, e anagrafica di quelle stazioni
  obs/<id>.json                     dati orari delle ultime ~60 h di ogni stazione usata (ora locale, come Open-Meteo)
  obs/corse.json                    ultime corse disponibili dei modelli (Open-Meteo meta.json)
  archivio/AAAA/AAAA-MM-GG/osservazioni.json.gz       dati orari del giorno delle stazioni usate
  archivio/AAAA/AAAA-MM-GG/sera/…   previsione per quel giorno emessa il giorno prima: bollettini ARPAV delle 13 e delle 16
                                    (bollettini.json dice quali sono), modelli delle 20
  archivio/AAAA/AAAA-MM-GG/mattina/… previsione per quel giorno emessa alle 9
  stato.json                        fasce già eseguite

Orari: ARPAV usa sempre l'ora solare (UTC+1). Qui tutto viene convertito in ora locale Europe/Rome con chiavi
"AAAA-MM-GGTHH:00" (fine dell'ora: la pioggia delle 14 è quella caduta tra le 13 e le 14), come Open-Meteo.

Località: al massimo 5, in tools/localita.json o nella variabile d'ambiente BUCATO_LOCALITA (stesso formato):
  {"localita": [{"nome": "Padova", "lat": 45.41, "lon": 11.88}, ...]}
Per ognuna si archiviano le osservazioni delle stazioni ARPAV più vicine e le previsioni nel punto (coordinate a 0,01°).

Uso:  python3 tools/archivia.py --out dati [--fascia 9|13|16|20|22|oss|app] [--forza] [--localita FILE] [--segnala FILE] [--controlla]
"""
import argparse
import concurrent.futures as cf
import datetime as dt
import gzip
import json
import math
import os
import re
import sys
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from zoneinfo import ZoneInfo

ROME = ZoneInfo('Europe/Rome')
UTC = dt.timezone.utc
SOLARE = dt.timezone(dt.timedelta(hours=1))      # ora solare ARPAV
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)

ARPAV_STAZ = 'https://meteo.arpa.veneto.it/meteo/dati_meteo/xml/'
ARPAV_BOLL = 'https://www.arpa.veneto.it/risorse/data-bollettini/meteo/bollettini/it/xml/'
OM = 'https://api.open-meteo.com/v1/forecast'
OM_ENS = 'https://ensemble-api.open-meteo.com/v1/ensemble'
OM_PREV = 'https://previous-runs-api.open-meteo.com/v1/forecast'
UA = {'User-Agent': 'bucato-archivio/1.0 (+https://github.com/JFadanni/meteo)'}

# Insiemi di dati Open-Meteo di cui registrare l'ultima corsa disponibile (per sapere quale run stiamo archiviando).
CORSE = {
    'italia_meteo_arpae_icon_2i': 'italia_meteo_arpae_icon_2i', 'icon_d2': 'dwd_icon_d2',
    'meteoswiss_icon_ch1': 'meteoswiss_icon_ch1', 'meteoswiss_icon_ch2': 'meteoswiss_icon_ch2',
    'meteofrance_arome_france': 'meteofrance_arome_france0025', 'ecmwf_ifs': 'ecmwf_ifs',
    'ecmwf_ifs025_ensemble': 'ecmwf_ifs025_ensemble',
}
ENS_VARS = ['temperature_2m', 'relative_humidity_2m', 'precipitation', 'wind_speed_10m', 'wind_direction_10m',
            'shortwave_radiation', 'direct_normal_irradiance', 'diffuse_radiation', 'cloud_cover']
PREV_VARS = ['temperature_2m', 'relative_humidity_2m', 'precipitation', 'shortwave_radiation', 'wind_speed_10m', 'cloud_cover']
ORE_LUCE = range(6, 21)   # ore archiviate per l'ensemble (fine ora 06..20): la finestra di stesa sta sempre qui

SENSORI = {'TEMP': 'T', 'UMID': 'RH', 'PREC': 'P', 'RADSOL': 'SW', 'VVENTO': 'W', 'DVENTO': 'WD', 'VISIB': 'VIS'}


# ---------------------------------------------------------------- utilità
def get(url, timeout=60, tries=3):
    import time
    for i in range(tries):
        try:
            req = urllib.request.Request(url, headers=UA)
            with urllib.request.urlopen(req, timeout=timeout) as r:
                data = r.read()
            if not data:
                raise ValueError('risposta vuota')
            return data
        except Exception:
            if i == tries - 1:
                raise
            time.sleep(3 * (i + 1))


def get_json(url, params=None):
    if params:
        url += '?' + urllib.parse.urlencode(params)
    return json.loads(get(url))


def write_json(path, obj, gz=False):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    data = json.dumps(obj, ensure_ascii=False, separators=(',', ':')).encode()
    if gz:
        with open(path, 'wb') as f, gzip.GzipFile(fileobj=f, mode='wb', mtime=0) as g:
            g.write(data)
    else:
        with open(path, 'wb') as f:
            f.write(data)


def read_json(path, default=None):
    try:
        if path.endswith('.gz'):
            with gzip.open(path, 'rb') as f:
                return json.loads(f.read())
        with open(path, 'rb') as f:
            return json.loads(f.read())
    except (OSError, ValueError):
        return default


def write_bytes(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, 'wb') as f:
        f.write(data)


def key_local(t_utc):
    return t_utc.astimezone(ROME).strftime('%Y-%m-%dT%H:00')


def num(s):
    try:
        v = float(s)
        return v if math.isfinite(v) else None
    except (TypeError, ValueError):
        return None


def r1(v, nd=1):
    return None if v is None else round(v, nd)


def core_ids():
    """Modelli, ensemble e variabili orarie letti da core.js, così l'archivio usa le stesse fonti dell'app."""
    src = open(os.path.join(ROOT, 'core.js'), encoding='utf-8').read()
    blk = lambda name: re.search(rf'const {name} = \[(.*?)\];', src, re.S).group(1)
    models = re.findall(r"id: '([^']+)'", blk('MODELS'))
    ens = re.findall(r"id: '([^']+)'", blk('ENSEMBLES'))
    hv = re.findall(r"'([a-z0-9_]+)'", blk('HOURLY_VARS'))
    prev = re.findall(r"'([a-z0-9_]+)'", blk('PREV_MODELS'))
    if not models or not ens or not hv:
        raise RuntimeError('impossibile leggere MODELS/ENSEMBLES/HOURLY_VARS da core.js')
    return models, ens, hv, prev


# ---------------------------------------------------------------- stazioni ARPAV
def parse_stazioni(xml_bytes):
    root = ET.fromstring(xml_bytes)
    out = []
    for s in root.iter('STAZIONE'):
        g = lambda t: (s.findtext(t) or '').strip()
        if g('TIPOSTAZ') not in ('METEO', 'AGRO'):
            continue
        out.append({'id': int(g('IDSTAZ')), 'nome': g('NOME'), 'lat': float(g('Y')), 'lon': float(g('X')),
                    'z': num(g('QUOTA')), 'tipo': g('TIPOSTAZ'), 'comune': g('COMUNE').title(), 'prov': g('PROVINCIA'),
                    'file': g('LINKSTAZ')})
    return out


def parse_stazione(xml_bytes):
    """Dati semi-orari → orari in ora locale. Ritorna {var: {chiave: valore}}, quota anemometro."""
    root = ET.fromstring(xml_bytes)
    half = {}          # var -> {istante UTC: valore}
    h_wind = None
    for sen in root.iter('SENSORE'):
        typ = (sen.findtext('TYPE') or '').strip()
        var = SENSORI.get(typ)
        if not var:
            continue
        if var in ('W', 'WD'):
            m = re.search(r'(\d+)\s*m', sen.findtext('PARAMNM') or '')
            hz = int(m.group(1)) if m else 10
            if var == 'W':
                if h_wind is not None and abs(hz - 10) >= abs(h_wind - 10):
                    continue             # più anemometri: tieni quello più vicino ai 10 m
                h_wind = hz
                half['W'] = {}; half.pop('WD', None)
            elif hz != h_wind and h_wind is not None:
                continue
        d = half.setdefault(var, {})
        for x in sen.iter('DATI'):
            ist = x.get('ISTANTE')
            v = num(x.findtext('VM'))
            if not ist or v is None or v <= -999:
                continue
            t = dt.datetime.strptime(ist, '%Y%m%d%H%M').replace(tzinfo=SOLARE).astimezone(UTC)
            d[t] = v
    hourly = {}
    for var, d in half.items():
        out = {}
        hours = sorted({t.replace(minute=0) if t.minute == 0 else (t.replace(minute=0) + dt.timedelta(hours=1)) for t in d})
        for H in hours:
            a, b = d.get(H - dt.timedelta(minutes=30)), d.get(H)       # semiore che terminano a H-0:30 e H
            if var == 'P':
                if a is None and b is None: continue
                v = (a or 0) + (b or 0) if (a is not None and b is not None) else None   # serve l'ora completa
                if v is None: continue
            elif var in ('SW', 'W'):            # media dell'ora: servono entrambe le semiore
                if a is None or b is None: continue
                v = (a + b) / 2
            elif var == 'WD':
                continue                   # direzione: media vettoriale sotto, pesata con la velocità
            elif var == 'VIS':
                vals = [x for x in (a, b) if x is not None]
                if not vals: continue
                v = min(vals)
            else:                          # T, RH: valore all'ora piena (come Open-Meteo)
                v = b
                if v is None: continue
            out[key_local(H)] = v
        if var == 'WD' and 'W' in half:
            sp = half['W']
            for H in hours:
                u = vv = 0.0; n = 0
                if H not in d or H - dt.timedelta(minutes=30) not in d:
                    continue
                for t in (H - dt.timedelta(minutes=30), H):
                    if t in d and t in sp:
                        u += sp[t] * math.sin(math.radians(d[t])); vv += sp[t] * math.cos(math.radians(d[t])); n += 1
                if n and (u or vv):
                    out[key_local(H)] = (math.degrees(math.atan2(u, vv)) + 360) % 360
        hourly[var] = out
    return hourly, h_wind


def series(hourly, keys):
    """{var: {key: v}} → {var: [v per key]} con arrotondamenti compatti."""
    nd = {'T': 1, 'RH': 0, 'P': 1, 'SW': 0, 'W': 1, 'WD': 0, 'VIS': 0}
    out = {}
    for var, d in hourly.items():
        vals = [d.get(k) for k in keys]
        if any(v is not None for v in vals):
            out[var] = [None if v is None else (round(v) if nd[var] == 0 else round(v, nd[var])) for v in vals]
    return out


MAX_LOCALITA = 5


def slug(nome):
    s = re.sub(r'[^a-z0-9]+', '-', nome.lower().translate(str.maketrans('àèéìòù', 'aeeiou'))).strip('-')
    return s or 'localita'


def leggi_localita(path):
    """Località di interesse: variabile d'ambiente BUCATO_LOCALITA (JSON, es. da una variabile del repository,
    per non scrivere le coordinate in un file pubblico) oppure il file tools/localita.json.
    Le coordinate vengono arrotondate a 0,01° (≈ 1 km): bastano per modelli a 1–2 km e per la stazione più vicina."""
    raw = os.environ.get('BUCATO_LOCALITA')
    cfg = json.loads(raw) if raw else read_json(path, {})
    out, seen = [], set()
    for x in (cfg.get('localita') or [])[:MAX_LOCALITA]:
        try:
            lat, lon = round(float(x['lat']), 2), round(float(x['lon']), 2)
        except (KeyError, TypeError, ValueError):
            continue
        sl = slug(x.get('nome') or f'{lat},{lon}')
        while sl in seen: sl += '-2'
        seen.add(sl)
        l = {'slug': sl, 'nome': (x.get('nome') or sl)[:40], 'lat': lat, 'lon': lon}
        # facoltativi, per la verifica serale automatica: tipo di carico e come si stende (vedi Core.DEFAULT_SETUP)
        if isinstance(x.get('carico'), str): l['carico'] = x['carico'][:20]
        if isinstance(x.get('setup'), dict): l['setup'] = {k: v for k, v in x['setup'].items() if k in ('site', 'spacing', 'facing', 'rpm')}
        out.append(l)
    if len(cfg.get('localita') or []) > MAX_LOCALITA:
        print(f'  ! più di {MAX_LOCALITA} località: uso le prime {MAX_LOCALITA}', file=sys.stderr)
    return out


def quote(locs):
    """Quota del terreno nei punti (Open-Meteo elevation API, DEM 90 m)."""
    try:
        r = get_json('https://api.open-meteo.com/v1/elevation', {'latitude': ','.join(str(l['lat']) for l in locs),
                                                                 'longitude': ','.join(str(l['lon']) for l in locs)})
        return r.get('elevation') or [None] * len(locs)
    except Exception:
        return [None] * len(locs)


def pubblica(l):
    """Una località come compare nei file pubblici: coordinate a 0,05° (≈ 5 km), abbastanza per riconoscerla nell'app."""
    out = {k: l.get(k) for k in ('slug', 'nome', 'z', 'stazioni', 'carico', 'setup') if k in l}
    out.update({'lat': round(round(l['lat'] / 0.05) * 0.05, 2), 'lon': round(round(l['lon'] / 0.05) * 0.05, 2)})
    return out


def distanza(s, lat, lon, z):
    """Come Core.stationDistance: km in orizzontale, più 1 km ogni 10 m di dislivello."""
    k = math.cos(math.radians(lat))
    dkm = math.hypot((s['lat'] - lat) * 111.2, (s['lon'] - lon) * 111.2 * k)
    dz = abs(s['z'] - z) if (z is not None and s.get('z') is not None) else 0
    return dkm, math.hypot(dkm, dz / 10)


def raccogli_osservazioni(out, now, localita, arch=None):
    """Per ogni località sceglie le stazioni come fa l'app (Core.pickStations): la più vicina con temperatura e umidità
    entro 40 km (distanza efficace); sole e vento, se lì mancano, dalla più vicina che li misura entro 30 km.
    Scarica e archivia solo quelle stazioni."""
    anagrafica = parse_stazioni(get(ARPAV_STAZ + 'stazioni.xml'))
    cache = {}

    def dati(s):
        if s['id'] not in cache:
            try:
                cache[s['id']] = parse_stazione(get(ARPAV_STAZ + s['file']))
            except Exception as e:       # una stazione che non risponde non deve fermare le altre
                print(f"  ! {s['id']} {s['nome']}: {e}", file=sys.stderr)
                cache[s['id']] = None
        return cache[s['id']]

    def fresca(hourly):
        last = max((k for d in hourly.values() for k in d), default=None)
        return last and (now.astimezone(ROME).replace(tzinfo=None) - dt.datetime.strptime(last, '%Y-%m-%dT%H:%M')) < dt.timedelta(hours=36)

    for l, z in zip(localita, quote(localita)):
        l['z'] = z
        cands = sorted(((distanza(s, l['lat'], l['lon'], z), s) for s in anagrafica), key=lambda x: x[0][1])
        scelte = {}
        for (dkm, eff), s in cands:
            if eff > 40 or len(scelte) == 3:
                break
            r = dati(s)
            if not r or not fresca(r[0]):
                continue
            h = r[0]
            if 'main' not in scelte and 'T' in h and 'RH' in h:
                scelte['main'] = s['id']
            if 'sun' not in scelte and 'SW' in h and eff <= 30:
                scelte['sun'] = s['id']
            if 'wind' not in scelte and 'W' in h and eff <= 30:
                scelte['wind'] = s['id']
        if 'main' not in scelte:
            print(f"  ! {l['nome']}: nessuna stazione ARPAV con temperatura e umidità entro 40 km", file=sys.stderr)
            scelte = {}
        l['stazioni'] = scelte
        print(f"  {l['nome']}: stazioni {scelte}")

    usate = {sid for l in localita for sid in l['stazioni'].values()}
    anag, per_giorno = [], {}
    for s in anagrafica:
        if s['id'] not in usate or not cache.get(s['id']):
            continue
        hourly, h_wind = cache[s['id']]
        keys = sorted({k for d in hourly.values() for k in d})
        if not keys:
            continue
        meta = {k: s[k] for k in ('id', 'nome', 'lat', 'lon', 'z', 'tipo', 'comune', 'prov')}
        meta.update({'sens': sorted(hourly.keys()), 'hW': h_wind, 'ultimo': keys[-1]})
        anag.append(meta)
        # serie continua ora per ora dalla prima all'ultima chiave
        t0 = dt.datetime.strptime(keys[0], '%Y-%m-%dT%H:%M').replace(tzinfo=ROME)
        t1 = dt.datetime.strptime(keys[-1], '%Y-%m-%dT%H:%M').replace(tzinfo=ROME)
        full, t = [], t0.astimezone(UTC)
        while t <= t1.astimezone(UTC):
            full.append(key_local(t)); t += dt.timedelta(hours=1)
        write_json(os.path.join(out, 'obs', f"{s['id']}.json"), {**meta, 'time': full, **series(hourly, full)})
        # archivio per giorno locale (le 24 chiavi del giorno: 01:00 … 24:00 = 00:00 del giorno dopo)
        for k in keys:
            day = (dt.datetime.strptime(k, '%Y-%m-%dT%H:%M') - dt.timedelta(minutes=1)).strftime('%Y-%m-%d')
            per_giorno.setdefault(day, {}).setdefault(s['id'], {})
            for var, d in hourly.items():
                if k in d:
                    per_giorno[day][s['id']].setdefault(var, {})[k] = d[k]

    anag.sort(key=lambda x: x['id'])
    write_json(os.path.join(out, 'obs', 'stazioni.json'), {
        'aggiornato': now.astimezone(UTC).isoformat(timespec='minutes'),
        'fonte': 'ARPAV — rete meteorologica regionale, dati non validati', 'licenza': 'CC BY 4.0',
        'note': 'Solo le stazioni delle località archiviate. Ore locali Europe/Rome, chiave = fine dell’ora. '
                'W = vento medio in m/s alla quota hW (m).',
        'localita': [pubblica(l) for l in localita], 'stazioni': anag})

    for day, by_st in per_giorno.items():
        path = os.path.join(arch or out, 'archivio', day[:4], day, 'osservazioni.json.gz')
        old = read_json(path, {'stazioni': {}})
        keys = [(dt.datetime.strptime(day, '%Y-%m-%d') + dt.timedelta(hours=h)).strftime('%Y-%m-%dT%H:00') for h in range(1, 25)]
        for sid, hourly in by_st.items():
            prev = old['stazioni'].get(str(sid), {})
            merged = {}
            for var in set(prev) | set(hourly):
                d = {k: v for k, v in zip(keys, prev.get(var, [None] * 24)) if v is not None}
                d.update(hourly.get(var, {}))
                merged[var] = d
            old['stazioni'][str(sid)] = series(merged, keys)
        old.update({'giorno': day, 'time': keys, 'aggiornato': now.astimezone(UTC).isoformat(timespec='minutes'),
                    'localita': [{k: l[k] for k in ('slug', 'nome', 'stazioni')} for l in localita]})
        write_json(path, old, gz=True)
    print(f'  osservazioni: {len(anag)} stazioni per {len(localita)} località, giorni {sorted(per_giorno)}')
    return localita


# ---------------------------------------------------------------- previsioni
def trim(js, day, hours=None):
    """Tiene solo le ore del giorno `day` (chiavi locali) di una risposta Open-Meteo."""
    h = js.get('hourly') or {}
    t = h.get('time') or []
    idx = [i for i, k in enumerate(t) if k.startswith(day) and (hours is None or int(k[11:13]) in hours)]
    js['hourly'] = {k: [v[i] for i in idx] for k, v in h.items()}
    js.pop('latitude', None); js.pop('longitude', None)       # punto di griglia: non serve e rivelerebbe il luogo
    return js


def corse_disponibili():
    out = {}
    for model, ds in CORSE.items():
        try:
            m = get_json(f'https://api.open-meteo.com/data/{ds}/static/meta.json')
            out[model] = {'init': dt.datetime.fromtimestamp(m['last_run_initialisation_time'], UTC).isoformat(timespec='minutes'),
                          'disponibile': dt.datetime.fromtimestamp(m['last_run_availability_time'], UTC).isoformat(timespec='minutes')}
        except Exception as e:
            out[model] = {'errore': str(e)[:120]}
    return out


def archivia_previsione(out, momento, day, localita, now, arch=None):
    """Salva, per ogni località, previsione deterministica, ensemble e run precedenti per il giorno `day`."""
    models, ens, hv, prev = core_ids()
    base = os.path.join(arch or out, 'archivio', day[:4], day, momento)
    corse = corse_disponibili()
    write_json(os.path.join(out, 'obs', 'corse.json'), {'aggiornato': now.astimezone(UTC).isoformat(timespec='minutes'), 'corse': corse})
    meta = {'momento': momento, 'giorno': day, 'emessa': now.astimezone(ROME).isoformat(timespec='minutes'),
            'corse': corse, 'localita': [], 'modelli': models, 'ensemble': ens}
    for l in localita:
        sl = l['slug']
        common = {'latitude': l['lat'], 'longitude': l['lon'], 'timezone': 'Europe/Rome', 'forecast_days': 3}
        files = {}
        try:
            det = get_json(OM, {**common, 'hourly': ','.join(hv), 'models': ','.join(models)})
            write_json(os.path.join(base, f'modelli_{sl}.json.gz'), trim(det, day), gz=True); files['modelli'] = True
        except Exception as e:
            print(f'  ! modelli {sl}: {e}', file=sys.stderr)
        try:
            en = get_json(OM_ENS, {**common, 'hourly': ','.join(ENS_VARS), 'models': ','.join(ens)})
            write_json(os.path.join(base, f'ensemble_{sl}.json.gz'), trim(en, day, ORE_LUCE), gz=True); files['ensemble'] = True
        except Exception as e:
            print(f'  ! ensemble {sl}: {e}', file=sys.stderr)
        try:
            pv = [f'{v}_previous_day{n}' for v in PREV_VARS for n in (1, 2)]
            pr = get_json(OM_PREV, {**common, 'hourly': ','.join(pv), 'models': ','.join(prev)})
            write_json(os.path.join(base, f'precedenti_{sl}.json.gz'), trim(pr, day), gz=True); files['precedenti'] = True
        except Exception as e:
            print(f'  ! run precedenti {sl}: {e}', file=sys.stderr)
        try:
            sole = get_json(OM, {**common, 'daily': 'sunrise,sunset'})
            sole.pop('latitude', None); sole.pop('longitude', None)
            write_json(os.path.join(base, f'sole_{sl}.json'), sole); files['sole'] = True
        except Exception as e:
            print(f'  ! alba/tramonto {sl}: {e}', file=sys.stderr)
        # nell'archivio privato le coordinate restano quelle della configurazione (0,01°), servono alla verifica serale
        meta['localita'].append({**pubblica(l), **({'lat': l['lat'], 'lon': l['lon']} if arch else {}), **files})
    if momento == 'mattina':
        # bollettino ARPAV com'era alle 9 (aggiornamento del mattino), compresso: l'app non lo legge
        info = archivia_bollettino(base, '', now, gz=True)
        meta.update({f: True for f in info.get('file', [])})
        meta['bollettino'] = info
    else:
        # sera: il bollettino è quello delle 16, salvato dalla fascia delle 16; qui solo se manca o non è ancora quello
        info = bollettino_sera(base, now)
        meta.update({f'bollettino_{f}': os.path.exists(os.path.join(base, f'bollettino_{f}.xml' + ('.gz' if f == 'utenti' else '')))
                     for f in ('widget', 'bot', 'utenti')})
        meta['bollettino'] = info
    write_json(os.path.join(base, 'meta.json'), meta)
    print(f'  previsione "{momento}" per {day}: {[l["nome"] for l in meta["localita"]]}')


# ---------------------------------------------------------------- bollettino ARPAV
# ARPAV emette il bollettino alle 13, lo aggiorna alle 16 e poi alle 9 del giorno dopo (niente alle 20).
# Le tre versioni XML (widget e bot per l'app, utenti per il testo) hanno in testa data di emissione e di aggiornamento.
BOLL_FILE = ('widget', 'bot', 'utenti')


def testata_bollettino(xml_bytes):
    """Emissione e aggiornamento dal widget: <bulletin date="2026-12-01" time="13:00">, <data_aggiornamento date="01/12 alle 16.00"/>.
    Ritorna {'emissione': 'AAAA-MM-GGTHH:MM', 'aggiornamento': 'AAAA-MM-GGTHH:MM' o None}."""
    txt = xml_bytes.decode('utf-8', 'replace')
    m = re.search(r'<bulletin\s+date="(\d{4})-(\d{2})-(\d{2})"\s+time="(\d{1,2})[:.](\d{2})"', txt)
    if not m:
        return {'emissione': None, 'aggiornamento': None}
    y, mo, d, hh, mm = m.groups()
    em = f'{y}-{mo}-{d}T{int(hh):02d}:{mm}'
    agg = None
    a = re.search(r'<data_aggiornamento\s+date="(\d{1,2})/(\d{1,2})\s+alle\s+(\d{1,2})[.:](\d{2})"', txt)
    if a:
        ad, am, ah, amin = (int(x) for x in a.groups())
        ay = int(y) + (1 if am < int(mo) else 0)               # aggiornamento a cavallo del capodanno
        agg = f'{ay}-{am:02d}-{ad:02d}T{ah:02d}:{amin:02d}'
    return {'emissione': em, 'aggiornamento': agg}


def ultima_versione(t):
    """Istante dell'ultima versione del bollettino (aggiornamento se c'è, se no emissione), per confrontarle."""
    return max(x for x in (t.get('emissione'), t.get('aggiornamento'), '') if x is not None)


def bollettino_atteso(t, fascia, oggi):
    """True se il bollettino scaricato è quello che ARPAV pubblica in quella fascia di oggi."""
    if fascia == 13:
        return (t.get('emissione') or '').startswith(oggi)
    if fascia == 16:
        agg = t.get('aggiornamento') or ''
        return (t.get('emissione') or '').startswith(oggi) and agg.startswith(oggi) and agg[11:13] >= '16'
    return True


def archivia_bollettino(base, suffisso, now, gz):
    """Scarica widget, bot e utenti e li salva in `base` come bollettino_<f><suffisso>.xml[.gz].
    widget e bot della sera restano non compressi perché li legge l'app; utenti sempre compresso."""
    info = {'scaricato': now.astimezone(ROME).isoformat(timespec='minutes'), 'file': []}
    for f in BOLL_FILE:
        nome = f'bollettino_{f}{suffisso}.xml'
        try:
            data = get(ARPAV_BOLL + f'bollettino_{f}.xml')
            if f == 'widget':
                info.update(testata_bollettino(data))
            if gz or f == 'utenti':
                os.makedirs(base, exist_ok=True)
                with open(os.path.join(base, nome + '.gz'), 'wb') as fh, gzip.GzipFile(fileobj=fh, mode='wb', mtime=0) as g:
                    g.write(data)
            else:
                write_bytes(os.path.join(base, nome), data)
            info['file'].append(f'bollettino_{f}')
        except Exception as e:
            print(f'  ! bollettino {f}: {e}', file=sys.stderr)
    return info


def bollettino_pomeriggio(arch_root, fascia, now):
    """Fasce 13 e 16: bollettino per domani, nella cartella sera/ di domani. Ritorna True se è quello atteso."""
    loc = now.astimezone(ROME)
    oggi, domani = loc.strftime('%Y-%m-%d'), (loc + dt.timedelta(days=1)).strftime('%Y-%m-%d')
    base = os.path.join(arch_root, 'archivio', domani[:4], domani, 'sera')
    info = archivia_bollettino(base, '_13' if fascia == 13 else '', now, gz=fascia == 13)
    info['atteso'] = bool(info.get('emissione')) and bollettino_atteso(info, fascia, oggi)
    elenco = read_json(os.path.join(base, 'bollettini.json'), {})
    elenco[str(fascia)] = info
    write_json(os.path.join(base, 'bollettini.json'), elenco)
    print(f"  bollettino ARPAV delle {fascia} per {domani}: emesso {info.get('emissione')}, "
          f"aggiornato {info.get('aggiornamento')}{'' if info['atteso'] else ' — non ancora quello atteso'}")
    return info['atteso'] and len(info['file']) == len(BOLL_FILE)


def bollettino_sera(base, now):
    """Fascia 20: il bollettino della sera è quello delle 16. Se la fascia delle 16 non l'ha salvato (giro saltato,
    ARPAV in ritardo) si scarica adesso: tra le 16 e le 9 del giorno dopo ARPAV non pubblica niente di nuovo."""
    elenco = read_json(os.path.join(base, 'bollettini.json'), {})
    sedici = elenco.get('16') or {}
    oggi = now.astimezone(ROME).strftime('%Y-%m-%d')
    presente = all(os.path.exists(os.path.join(base, n)) for n in ('bollettino_widget.xml', 'bollettino_bot.xml'))
    if presente and sedici.get('atteso'):
        return sedici
    try:
        nuovo_widget = get(ARPAV_BOLL + 'bollettino_widget.xml')
    except Exception as e:
        print(f'  ! bollettino widget: {e}', file=sys.stderr)
        return sedici
    t = testata_bollettino(nuovo_widget)
    if presente and ultima_versione(t) <= ultima_versione(sedici):
        return sedici                                   # quello salvato è già il più recente
    info = archivia_bollettino(base, '', now, gz=False)
    info['atteso'] = bool(info.get('emissione')) and bollettino_atteso(info, 16, oggi)
    info['nota'] = 'scaricato alla fascia delle 20 perché mancava quello delle 16'
    elenco['16'] = info
    write_json(os.path.join(base, 'bollettini.json'), elenco)
    print(f"  bollettino ARPAV della sera recuperato alle 20: emesso {info.get('emissione')}, aggiornato {info.get('aggiornamento')}")
    return info


# ---------------------------------------------------------------- archivio privato
# Con --privato l'archivio completo sta in una cartella a parte (nella GitHub Action: un clone del repository privato).
# Nella cartella pubblica --out restano solo le osservazioni recenti (obs/) e i bollettini ARPAV della sera degli
# ultimi giorni, che l'app legge per il confronto: sono già dati pubblici ARPAV.
VETRINA_FILE = ('bollettino_widget.xml', 'bollettino_bot.xml')
LEGGIMI = '''# Archivio Bucato (privato)

Scritto automaticamente dalla GitHub Action del repository dell'app (tools/archivia.py), alle 9, 13, 16, 20 e 22 ora italiana.

- `archivio/AAAA/AAAA-MM-GG/osservazioni.json.gz`: dati orari del giorno delle stazioni ARPAV usate dalle località,
  aggiornati alle fasce 9, 13, 16 e 22 (ora locale, chiave = fine dell'ora; W = vento in m/s alla quota hW).
- `archivio/AAAA/AAAA-MM-GG/sera/`: previsione PER quel giorno emessa il giorno prima: modelli delle 20
  (`meta.json`, `modelli_<località>.json.gz`, `ensemble_<località>.json.gz`, `precedenti_<località>.json.gz`),
  bollettino ARPAV aggiornato alle 16 (`bollettino_widget.xml`, `bollettino_bot.xml`, `bollettino_utenti.xml.gz`),
  bollettino emesso alle 13 (`bollettino_*_13.xml.gz`), con emissione e aggiornamento di ognuno in `bollettini.json`,
  e la verifica serale automatica (`verifica_<località>.json`).
- `archivio/AAAA/AAAA-MM-GG/mattina/`: la stessa previsione emessa alle 9 del giorno (con il bollettino aggiornato alle 9).

Lettura in Python: `json.load(gzip.open(percorso))`. Dati ARPAV e Open-Meteo con licenza CC BY 4.0.
'''


def _files(root):
    for d, _, fs in os.walk(root):
        for f in fs:
            p = os.path.join(d, f)
            yield os.path.relpath(p, root), p


def trasferisci(out, privato):
    """Prima della raccolta: porta nell'archivio privato i file che finora stavano solo in quello pubblico."""
    import shutil
    pub, priv = os.path.join(out, 'archivio'), os.path.join(privato, 'archivio')
    n = 0
    for rel, p in _files(pub):
        dst = os.path.join(priv, rel)
        if not os.path.exists(dst):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(p, dst); n += 1
    leggimi = os.path.join(privato, 'LEGGIMI.md')
    if not os.path.exists(leggimi) or open(leggimi, encoding='utf-8').read() != LEGGIMI:
        os.makedirs(privato, exist_ok=True)
        open(leggimi, 'w', encoding='utf-8').write(LEGGIMI)
    if n:
        print(f'  archivio privato: trasferiti {n} file dalla cartella pubblica')


def vetrina(out, privato, oggi):
    """Dopo la raccolta: la cartella pubblica tiene solo i bollettini della sera da ieri l'altro a domani."""
    import shutil
    pub, priv = os.path.join(out, 'archivio'), os.path.join(privato, 'archivio')
    giorno = dt.datetime.strptime(oggi, '%Y-%m-%d')
    keep = {os.path.join(d[:4], d, 'sera', f) for d in ((giorno + dt.timedelta(days=k)).strftime('%Y-%m-%d') for k in (-2, -1, 0, 1))
            for f in VETRINA_FILE}
    for rel, p in list(_files(pub)):
        if rel not in keep:
            if not os.path.exists(os.path.join(priv, rel)):      # mai togliere qualcosa che non è nel privato
                raise RuntimeError(f'{rel} non è nell’archivio privato: non lo tolgo da quello pubblico')
            os.remove(p)
    for rel in keep:
        src = os.path.join(priv, rel)
        if os.path.exists(src):
            os.makedirs(os.path.dirname(os.path.join(pub, rel)), exist_ok=True)
            shutil.copy2(src, os.path.join(pub, rel))
    for d, _, _ in sorted(os.walk(pub), key=lambda x: -len(x[0])):  # cartelle rimaste vuote
        if d != pub and not os.listdir(d):
            os.rmdir(d)


# ---------------------------------------------------------------- main
FASCE = (9, 13, 16, 20, 22)


def fascia_corrente(now_local):
    """La fascia della cui finestra fa parte l'ora: 9 → 9:00–12:59, 13 → 13:00–15:59, 16 → 16:00–19:59,
    20 → 20:00–21:59, 22 → dalle 22."""
    return max((f for f in FASCE if now_local.hour >= f), default=None)


def fascia_da_eseguire(now_local, fatto):
    """Come fascia_corrente, ma dopo le 22 la fascia 20 non ancora eseguita ha la precedenza (la previsione della sera
    non va persa): la 22, che scarica solo le osservazioni, farà il giro successivo."""
    f = fascia_corrente(now_local)
    return 20 if f == 22 and 20 not in fatto else f


def scegli_fascia(richiesta, now_local, fatto):
    """Cosa eseguire. richiesta: None (cron: la fascia dell'ora), '9'…'22' (a mano), 'oss' (solo osservazioni, a
    qualsiasi ora, senza segnare fasce) o 'app' (avvio dall'app quando i dati osservati sono vecchi: la fascia dovuta se
    non è ancora stata fatta, come avrebbe fatto il cron, se no solo le osservazioni)."""
    if richiesta is None:
        return fascia_da_eseguire(now_local, fatto)
    if richiesta == 'app':
        f = fascia_da_eseguire(now_local, fatto)
        return f if f is not None and f not in fatto else 'oss'
    return richiesta if richiesta == 'oss' else int(richiesta)


def da_fare(stato, oggi, fascia, forza):
    if fascia == 'oss':
        return True
    return fascia is not None and (forza or fascia not in stato.get(oggi, []))


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--out', default='dati')
    ap.add_argument('--fascia', choices=[str(f) for f in FASCE] + ['oss', 'app'],
                    help='forza una fascia (default: dall’ora attuale); oss = solo osservazioni; '
                    'app = la fascia dovuta se non ancora fatta, se no solo osservazioni (avvio dall’app)')
    ap.add_argument('--forza', action='store_true', help='esegui anche se la fascia è già stata fatta oggi')
    ap.add_argument('--localita', default=os.path.join(HERE, 'localita.json'),
                    help='file JSON delle località di interesse (max 5); la variabile BUCATO_LOCALITA ha la precedenza')
    ap.add_argument('--privato', help='cartella dell’archivio privato (es. un clone del repository privato): '
                    'l’archivio va lì, e in --out restano solo i dati che servono all’app')
    ap.add_argument('--segnala', help='file da creare se è stata eseguita una fascia (per la GitHub Action)')
    ap.add_argument('--controlla', action='store_true', help='dice solo se c’è una fascia da eseguire (da_fare=true|false, '
                    'anche in $GITHUB_OUTPUT): la GitHub Action gira ogni 30 minuti e così i giri a vuoto durano pochi secondi')
    a = ap.parse_args()

    now = dt.datetime.now(UTC)
    loc = now.astimezone(ROME)
    oggi = loc.strftime('%Y-%m-%d')
    stato_p = os.path.join(a.out, 'stato.json')
    stato = read_json(stato_p, {})
    fatto = stato.get(oggi, [])
    fascia = scegli_fascia(a.fascia, loc, fatto)
    if a.controlla:
        si = da_fare(stato, oggi, fascia, a.forza)
        print(f'{loc:%Y-%m-%d %H:%M} — fascia {fascia}: ' + ('da eseguire' if si else 'niente da fare' if fascia else 'prima delle 9'))
        if os.environ.get('GITHUB_OUTPUT'):
            with open(os.environ['GITHUB_OUTPUT'], 'a') as f:
                f.write(f"da_fare={'true' if si else 'false'}\nfascia={fascia or ''}\n")
        return
    if fascia is None:
        print('nessuna fascia prima delle 9: niente da fare'); return
    if not da_fare(stato, oggi, fascia, a.forza):
        print(f'fascia {fascia} già eseguita oggi ({oggi})'); return
    localita = leggi_localita(a.localita)
    if not localita:
        print('nessuna località configurata (tools/localita.json o BUCATO_LOCALITA)', file=sys.stderr); sys.exit(1)

    print(f'{loc:%Y-%m-%d %H:%M} — fascia {fascia}')
    completa = True        # False = dati salvati, ma la fascia va ripetuta al prossimo giro della sua finestra
    if a.privato:
        trasferisci(a.out, a.privato)
    if fascia == 'oss':
        raccogli_osservazioni(a.out, now, localita, a.privato)
    elif fascia == 20:
        if a.fascia == 'app':
            # avviata dall'app perché i dati osservati erano vecchi: anche le stazioni, prima della previsione
            localita = raccogli_osservazioni(a.out, now, localita, a.privato)
        else:
            # niente stazioni alle 20: le stazioni di ogni località sono quelle scelte nell'ultima raccolta
            pub = {l['slug']: l for l in read_json(os.path.join(a.out, 'obs', 'stazioni.json'), {}).get('localita', [])}
            for l in localita:
                l.update({k: pub[l['slug']][k] for k in ('z', 'stazioni') if l['slug'] in pub})
        domani = (loc + dt.timedelta(days=1)).strftime('%Y-%m-%d')
        archivia_previsione(a.out, 'sera', domani, localita, now, a.privato)
    else:
        localita = raccogli_osservazioni(a.out, now, localita, a.privato)
        if fascia == 9:
            archivia_previsione(a.out, 'mattina', oggi, localita, now, a.privato)
        elif fascia in (13, 16):
            completa = bollettino_pomeriggio(a.privato or a.out, fascia, now)
        # fascia 22: solo le osservazioni appena scaricate, niente altro

    if a.privato:
        vetrina(a.out, a.privato, oggi)
    if fascia == 'oss':
        pass                                    # solo osservazioni: nessuna fascia da segnare
    elif completa:
        stato[oggi] = sorted(set(fatto) | {fascia})
    else:
        print(f'  fascia {fascia} da ripetere: ARPAV non ha ancora pubblicato il bollettino atteso')
    stato = {k: v for k, v in sorted(stato.items())[-10:]}
    write_json(stato_p, stato)
    if a.segnala:
        open(a.segnala, 'w').write(f'{oggi} {fascia}\n')


if __name__ == '__main__':
    main()
