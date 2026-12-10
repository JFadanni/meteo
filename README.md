# Bucato — best day for laundry (Veneto)

A Progressive Web App that recommends the best day in the next 5 days to dry laundry outdoors. It combines:

- **ARPAV** (official Veneto forecast): zone meteograms (`bollettino_widget.xml`), the forecaster's reliability for each slot (`bollettino_bot.xml`) and the bulletin text (`bollettino_utenti.xml`). Open data under CC BY 4.0.
- **11 deterministic models** via Open-Meteo, weighted by lead time:
  - Kilometre-scale limited-area models, which carry most of the weight today and tomorrow: MeteoSwiss ICON-CH1 (1 km) and ICON-CH2 (2.1 km), ItaliaMeteo ICON-2I (2.2 km), DWD ICON-D2 (2.2 km), Météo-France AROME (2.5 km).
  - Global models, which carry most of the weight from day 3: ECMWF IFS HRES (9 km), ECMWF AIFS (AI model), ICON-EU, ARPEGE, UK Met Office, GFS.
- **5 ensemble systems, 143 members in total**: ICON-D2-EPS (20), ICON-CH1-EPS (11), ICON-CH2-EPS (21), ECMWF ENS (51), ICON-EU-EPS (40). The rain probability is computed for each system, then blended with lead-dependent weights.
- **Run-to-run consistency** via the Open-Meteo previous-runs API: today's forecast for D0–D2 is compared with the one issued 24 h earlier.

All of these sources send `Access-Control-Allow-Origin: *`, so the app is fully static.

## Run it on Android

### Option A: GitHub Pages (recommended)
1. On github.com, create a **public** repository, e.g. `bucato`.
2. Upload the *contents* of this folder (`index.html` must be at the top level, along with the `icons/` folder), either through *Add file → Upload files* or with `git push`.
3. Go to **Settings → Pages → Build and deployment**, set *Source: Deploy from a branch*, choose *Branch: main* and */ (root)*, then **Save**.
4. After about a minute the app is live at `https://<your-username>.github.io/bucato/`.
5. To update it, push or upload the changed files. Pages redeploys automatically, and the service worker fetches the new version when the app is next opened online.

### Install on the phone (Firefox for Android)
1. Open the GitHub Pages URL in Firefox.
2. Tap ⋮ → **Add to Home screen** (on newer versions it may say **Install**).
3. For GPS, allow location when Firefox asks. Also check that Android grants Firefox location access (*Settings → Apps → Firefox → Permissions*).

Chrome works too: ⋮ → *Install app*.

### Option B: on the phone itself with Termux
```sh
pkg install python
cd /sdcard/Download/bucato        # wherever you copied the folder
python -m http.server 8080
```
Open `http://localhost:8080` in Firefox and install it as above. `localhost` counts as a secure origin, so GPS works.

> Opening `index.html` directly as a `file://` URL also shows forecasts, but GPS and offline install won't work.

## How the score works
- **Drying window:** from about 1.5 h after sunrise to just before sunset. Today too: the score assumes the laundry was hung at the start of the window, so it doesn't drop as the hours pass and it can be compared with the previous evening's check. A different hang time is used only when chosen in today's card ("Calcolato con stesa": any hour of the window, also one already past, i.e. when you actually hung it; valid for that day only); the card then shows the score with that hour next to the one with the laundry hung at the start. Today's ring is double: outside the score, inside how dry the laundry hung at that hour is now (`Core.dryingNow`: the hours already observed at the nearest station, then the current forecast; it stops at the end of the window). Once today's hang time is more than half an hour in the past, today is no longer a candidate for the best day.
- **Drying rate:** the Penman combination equation for a saturated surface, per m² of hung laundry with both faces evaporating: `λE = (Δ·Rn + 2·h·VPD)/(Δ+γ)`.
  - *Where and how you hang it* (the "Come stendi" panel, saved on the phone). Garden, balcony or covered balcony set the wind at the laundry (0.5 / 0.3 / 0.2 × the 10 m wind) and how much of the sky it sees. The rack (crowded, normal, well spaced) scales convection (0.45 / 0.6 / 0.8) and the share of laundry reached by sun and sky (0.2 / 0.35 / 0.6), because inner rows are shaded by outer ones.
  - *Wind:* `h = (2.8 + 3.0·u)·conv` W m⁻² K⁻¹ (Watmuff et al. 1977), with a minimum of 0.3 m/s for free convection.
  - *Wind direction:* when the side of the building is set, a balcony facing into the wind gets ×1.5 the site's wind and one on the lee side ×0.5. In a garden, the house shelters the rack (×0.6) when the wind blows over it. The correction fades out between 10 and 5 km/h, because forecast directions in light wind are close to random.
  - *Sun:* the sun's position comes from latitude and solar noon. In a garden, direct light falls on sheets of random orientation (`DNI·cos(elev)·2/π`). If you say which side of the house the rack is on, the house shades it whenever the sun is behind the house and below about 45°, and hides 15% of the sky. On a balcony, the laundry hangs parallel to the façade: it gets direct sun only while the sun is in front of the façade and low enough to pass under the balcony above (when the orientation is unknown, an average is used). Diffuse light, ground reflection (0.2·GHI) and longwave loss `0.95σT⁴(ε_sky−1)` (Brutsaert 1975) are scaled by sky view. Absorptance is 0.6.
  - *Measured obstacles:* when buildings and trees around the rack have been measured with the camera (next section), the direct beam of each hour is multiplied by the sky share along the sun's path, sampled every 10 minutes (`Core.sunAt` → `vis`). Diffuse light and the longwave loss are scaled by the sky seen relative to the same site with nothing around (`Core.horizonSky`: cos²(elevation) weights for vertical sheets; on a balcony of known orientation only the half in front of the façade and below the balcony above). Obstacles send back 10% of the diffuse light they hide (wall albedo ≈ 0.2, SOLWEIG-style). In a garden the measurement replaces the "house behind" rule; on a balcony the façade and balcony-above rules stay. With global radiation only (stations, previous runs) GHI is split into direct and diffuse with Erbs et al. (1982) for the same corrections.
  - *Frost:* below 0 °C, vapour pressure, its slope and latent heat are taken over ice (Buck 1981). Because model RH is over water, sublimation stops at RH = es_ice/es_water (≈ 91% at −10 °C).
- **Two drying stages:** laundry is tracked as moisture content M (kg of water per kg of fabric).
  - It starts at the residual moisture after the spin: 0.70 / 0.62 / 0.53 / 0.44 / 0.40 at 800–1600 rpm for cotton, and half that for synthetics.
  - Free water evaporates at the Penman rate down to a critical content Mc (0.27–0.35 for cotton, higher for thick items).
  - Below Mc the rate falls as `(M − Meq)/(Mc − Meq)`, where Meq is the cotton sorption equilibrium (Oswin fit) at the humidity seen by the fabric surface. The sun warms nearly dry fabric and lowers that humidity; a clear sky cools it.
  - Laundry counts as dry at M = 0.11 for cotton and 0.04 for synthetics. On grey days above roughly 75% RH, cotton never gets there.
  - Water to remove per m² at 1200 rpm: light 0.14, mixed 0.24, heavy 0.38, synthetics 0.07 kg.
- **Rain chance:** the probability of ≥ 0.3 mm in the window.
  - The blend gives ARPAV a weight of 0.55, 0.45, 0.35 or 0.25 according to its *attendibilità* (ottima, buona, discreta, scarsa), plus 0.4 for the ensembles and 0.2 for the share of deterministic models showing rain.
  - Ensemble weights by lead time:
    - Today and tomorrow: D2 0.30, CH1 0.25, CH2 0.20, ECMWF 0.15, ICON-EU 0.10.
    - From day 3: ECMWF 0.50, CH2 0.25, ICON-EU 0.25.
- **Score:** `100 × dryFraction² × (1 − P)^1.3`, multiplied by 0.8 for gusts over 60 km/h and by 0.85 for fog or low stratus.
- **Verdict:** the score sets the severity (≥70 great, 50–69 good, 30–49 uncertain, <30 dry indoors). The wording names what holds the day back, by comparing the rain factor `(1−P)^1.3` with the drying factor `dryFraction²`. The causes are 🌧 rain, 💧 humid air (even the driest hour leaves cotton above its "dry" moisture), ⏳ slow drying (sun and wind too weak for this load), or both. When the chosen load won't dry but a lighter one would before any rain, the app suggests the lighter one.
- **Confidence:** depends on how certain the rain signal is, the spread between models' drying estimates, the lead time, the forecast's change since 24 h earlier, and ARPAV's reliability.
- **Best day:** the highest score. An earlier day wins if two days are within 3 points.

## Obstacles around the rack (`orizzonte.html`)
A balcony facing south is not always in the sun: a building or a tree in the sun's direction can shade it for hours, above all in winter, when the sun stays below 22°. The page *Palazzi e alberi attorno* (link in the "Come stendi" panel) measures the obstacles with the phone's camera and orientation sensors. The user stands at the rack, holds the phone upright and turns slowly, framing the edge between sky and obstacles. The live view shows the skyline found, the real horizon, today's sun path with its hours, and the paths of 21 June, March and December. A bar shows how much of the sun's yearly path (inside the drying window; for an oriented balcony only in front of the façade) has been covered. The work is in `orizzonte.js` (no DOM, tested) and `misura.js` (page).

- **Geometry.** Each frame gets the rotation matrix from `DeviceOrientation` (W3C Z-X'-Y'': the matrix, never the Euler angles alone, which are degenerate with the phone upright). Every pixel becomes an azimuth and elevation through a pinhole model. The compass is `deviceorientationabsolute`. On Android both Firefox and Chrome also send a relative `deviceorientation` (gyroscope, arbitrary north; Firefox sends it with `absolute: true` only on phones without a relative sensor), and either stream can arrive first: the page takes the compass as soon as it arrives and falls back to the relative stream (oriented with the sun) only if no compass event comes within 1 s, never mixing the two. No Android browser asks permission for these sensors; the page asks for the GPS position at the start (if it is more than 2 km from the app's place, the app switches to it). The compass points to magnetic north, so the declination is added (linear fit of WMM2025 for northern Italy, about 4° E in Veneto). Each frame is paired with the sensor reading closest to its capture time (`requestVideoFrameCallback` metadata, else 60 ms earlier), and frames taken while turning faster than 12°/s are dropped.
- **Field of view.** It starts at a typical 78° diagonal and calibrates itself while the user turns: the skyline of a frame is compared with that of a frame 4–12° earlier (normalised cross-correlation), and the measured shift is compared with the shift the camera model predicts. The median of the samples gives the focal length; the result is remembered on the phone (`bucato.fov`).
- **Compass from the sun.** When the sun is in the frame (the largest compact saturated blob, near the centre), its measured direction is compared with its real position from the time and the place. The median correction replaces the compass's own error, often several degrees near iron railings or reinforced concrete. A browser without an absolute compass can still measure, provided the sun is framed at least once.
- **Sky or obstacle.** Each frame is shrunk to about 72×96 pixels (≈ 1° each). Skyness `F = 2.5·B − 1.5·R`: the sky is bright in blue, and bluer than red when clear; sunlit pale walls are bright but not blue; crowns and bricks are dark in blue. An Otsu threshold per frame separates the two classes, as in hemispherical canopy photography. Frames that are not bimodal enough (all sky, all wall, too dark) are skipped. Then dynamic programming finds, column by column, the skyline that best splits sky above from obstacles below: cost `Σ(1−s)` above + `0.4·Σs` below + `0.12` per row of jump between columns, up to 6 rows (building corners can jump freely). Pixel texture (the smaller of the two one-sided differences, so a sharp roof edge does not count) lowers the sky probability used for the line, so the line goes over tree crowns. Under the line, sky-like pixels stay as gaps: the porosity of bare trees.
- **Sky mask.** All frames are accumulated on a 1°×1° grid, with pixels near the centre of the frame weighted more. The final mask is on Core's 2°×2° grid (`Core.HZ_STEP`): sky share 0–1 per cell, or not measured. Each azimuth column is completed downward with its lowest measured value and upward with sky if sky was seen at the top. Final pass with the calibrated focal length and compass.
- **Result.** A chart of the obstacles with the sun paths; clear-sky direct sun today (`Core.directSunSpans`: every 5 minutes, the site's façade rules and the mask; ≥ 0.7 sun, 0.15–0.7 partly) and on the 21st of December, February, March, April and June, with and without obstacles; the sky seen. Wrong parts can be redrawn by touch (`Orizzonte.correggi`: the obstacle edge at the touched elevation, ±3°).
- **Where it applies.** Within 2 km of where it was measured (`orizzonte.at`), like the local history. It can be switched off without deleting it.

**Privacy.** The camera is on only during the measurement, at low resolution (640×480 requested), without audio, and is stopped when the measurement ends or the page goes to the background. Each frame is drawn into an off-screen 72×96 canvas (about 0.7° per pixel) and classified; during the scan the screen shows only lines drawn over the live preview. The small frames that pass the checks stay in memory until *Fine*, are then projected with the final calibrations into a blurred panorama (`Orizzonte.foto`: 0.5° per pixel, azimuth × elevation 0–72°, cropped to what was seen, the centre of each frame weighted far more than its edges) and discarded. The result shows the panorama under the chart, with the measured profile as a cyan line. Saved in `localStorage`: the sky mask (`bucato.orizzonte`: `{ v: 1, data, lat, lon, nome, cielo, attivo, bussola, sole, corr, fov, copertura }`, `cielo` = 8100 characters, `'0'`–`'9'` sky share × 9, `'.'` not measured, `'f'` deciduous tree; `campo` when marked) and, only if the user leaves the box ticked, the panorama in its own key (`bucato.orizzonte.foto`: `{ v: 1, az0, passo, w, h, rgb }`, raw RGB in base64, a few hundred kB), which can be deleted on its own and goes away with the mask. Neither is part of `bucato.setup`, so they never enter the locality configuration copied for GitHub, and the history export says only whether obstacles were used, not where: a skyline is enough to recognise a place, and the repository is public. `test/orizzonte.test.js` also checks that `orizzonte.js` and `misura.js` contain no way to turn images into files or send them (`toDataURL`, `toBlob`, `MediaRecorder`, `fetch`, …) and that frames and panorama stay at low resolution.

**Hand correction.** Brushes on the chart: *Profilo* sets the top of the obstacles in a ±3° column (full below, sky above; `Orizzonte.correggi`), *Albero rado* / *Albero fitto* paint an 8°×8° patch with sky share 5/9 or 1/9 (`Orizzonte.ALBERO`, `dipingi`), *Cielo* paints sky, *Perde le foglie* paints a deciduous tree (`'f'` in the mask, `Core.HZ_DECIDUOUS` decoded): sky share 5/9 from December to March, 1/9 from May to October, linear through April and November (`Core.leafCover`). The direct beam takes each day's leaves (`horizonAt(hz, el, az, ymd)`); the app's calculations take today's (`Core.horizonForDate` in `calcSetup`), diffuse light included. The profile clears what is above it, so trees go on after the profile.

**What the rack sees (central button).** When the rack sees only part of the surroundings (a side wall, the corner of a recessed balcony), the central button marks its two edges with the crosshair: *Inizio campo*, turn to the opposite edge, *Fine campo* (pressing *Fine* without it takes the current direction). The field is the arc swept between the two presses, either way round (cumulative sensor heading, so it may exceed 180°; `Orizzonte.campoDa`), kept in sensor azimuth so a later sun calibration moves it too. Outside it every cell becomes a solid obstacle (`chiudiCampo`), the coverage bar shows it grey and only the sun's path inside the field has to be framed (`settoreNelCampo`). Saved as `campo: { da, amp }`.

**Server check and history.** The 20:00 server check does not know the obstacles measured on the phone. Checks and outcomes computed with them carry `oriz: true`. The morning comparison on the main page and the history table of the comparison page use only a check made with the same obstacles as now (otherwise the phone's own); the server's line in the evening card says it was computed without them.

## Forecast vs observed, evening check, archive

### Comparison page (`confronto.html`)
For today, hour by hour, the page shows three things side by side:
- **Observed:** for archived localities, the nearest ARPAV station that measures temperature and humidity. The distance counts 10 m of height difference as 1 km. If that station doesn't measure sun or wind, those come from another station within 30 km. Wind is reduced to 10 m with a log profile (z0 = 0.1 m).
- **Current forecast:** the weighted multimodel mean, with the same weights as the main page.
- **Forecast issued at 20:00 the evening before:** for each model, the latest run that was already available at 20:00. The runs come from the Open-Meteo single-runs API, with the availability lags in `Core.RUN_SCHEDULE`. The page also shows the evening ARPAV bulletin as archived that day: issued at 13:00 and updated at 16:00, the last one ARPAV publishes before the next morning.

The page also shows:
- forecast error over the hours observed so far;
- the drying of the chosen load computed from observed weather. All three columns use global radiation only, because that is what stations measure, so the comparison is fair;
- how the forecast for today changed: only the forecast issued at 20:00 the evening before, and, once the station data cover the whole drying window (in practice in the evening), also the forecast with the runs available at 09:00 that morning and the outcome computed from the observations (`Core.observedDay`: the same score formula, `Core.scoreOf`, with P = 1 if ≥ 0.3 mm of rain fell in the window, else 0). All rows use the same hang time: the start of the window, or the hour chosen in today's card on the main page (the comparison and "Il bucato oggi" use it too; the local history keeps the start of the window);
- the history of evening checks next to what actually happened, exportable as JSON. The phone keeps one history per place (`bucato.storico` version 2: places within 2 km are the same place, 60 days each, the 10 most recently used places, always including the app's own); the table shows the place being viewed, the export contains all of them. A history saved before v17, which had no place, is moved to the app's place.

**Yesterday, until 12:00.** In the morning, until 12:00 Italian time (`Core.YESTERDAY_UNTIL`), the page also shows the whole of yesterday with the same sections: summary and errors, drying, hour-by-hour charts and table. It compares the observations with the forecast issued at 20:00 the day before yesterday and with the most recent forecast for yesterday (Open-Meteo `past_days=1`, close to an analysis). It also shows the ARPAV bulletin archived for yesterday. Missing pieces are listed and the rest is shown. The station files cover about 60 hours, so yesterday is complete once the morning data have been downloaded. The full day also replaces the partial outcome saved for yesterday in the local history (`esito`).

### Evening check (main page)
From 17:00, when tomorrow is the best day, the app checks how likely the verdict is to hold until the morning. It also runs on demand with the button in tomorrow's card. Each signal lowers a reliability index R. The result is *alta* if R ≥ 0.7, *media* if R ≥ 0.45, *bassa* otherwise.
1. **Ensemble:** the full drying and rain calculation is redone for each member that has humidity and radiation (up to 103 members). The check counts the weighted share of members whose score stays in the same band (<30, 30–49, 50–69, ≥70). R drops by 1.2 × (1 − that share).
2. **Drift:** the same calculation on the deterministic runs issued 24 h and 48 h earlier (previous-runs API). A large change, or two changes in the same direction, lowers R.
3. **Morning fog or low stratus:** if 20–80% of the models (by weight) give RH ≥ 95% in the first two hours of the window, they disagree on fog. That is the most common cause of morning surprises in the plain.
4. **Rain timing:** an hourly rain probability of 20–60% anywhere in the window.
5. **Today's errors at the station:** temperature bias ≥ 2.5°, humidity bias ≥ 10 points, or unforecast rain ≥ 1 mm.
6. **Other signals:** ARPAV reliability *discreta* or worse, a large model spread, or a score within 4 points of a band edge.

When reliability is low, the app says so and suggests the best alternative day.

**From 20:00 the check always runs for tomorrow.** A check made earlier in the evening is provisional. After 20:00, when the 12 UTC runs are out, the app redoes it automatically and shows what changed. If the app is open at 20:00 it reloads by itself (again at 20:20), and it also reloads when brought back to the foreground with data from before 20:00 or older than 30 minutes. All the app's checks are kept on the phone (`serali`). The reference check is the latest one made after 20:00.

**Updating the observations from the app.** The browser can't download the ARPAV station files itself, because `meteo.arpa.veneto.it` sends no CORS headers. And GitHub's cron often skips runs. So the comparison page can ask GitHub to run the data job (`aggiorna.js`):
- **When:** on opening the page, if the main station's last observation is more than 2 hours old. The ⟳ button asks anyway.
- **Limits:** at most one automatic request every 20 minutes and one manual request every 3 minutes, counted from this phone (`localStorage`).
- **What runs:** `workflow_dispatch` with `fascia=app`. `tools/archivia.py` runs the due slot if the cron missed it (exactly what the cron would have done, including the 20:00 evening check), otherwise it downloads observations only and leaves `stato.json` alone. If the due slot is 20, it downloads observations too.
- **After the run:** the page follows the run (about a minute), then re-reads the `dati` branch through the GitHub API, which avoids the 5-minute cache of `raw.githubusercontent.com`. If anything fails, the page keeps the data it already has and says so.
- **Token:** the request needs a personal GitHub token, pasted once on the page (*Aggiornamento dei dati osservati*) and kept only in that browser's `localStorage`, never in the code. Create it at <https://github.com/settings/personal-access-tokens/new> as a fine-grained token, owner `JFadanni`, *Only select repositories* → `meteo`, with repository permissions **Actions: Read and write** and **Contents: Read-only** (Metadata read-only is added automatically). With it, someone can only start, cancel and read this repository's workflow runs and read its public files. Revoke it at <https://github.com/settings/personal-access-tokens> when needed.
- **Same-origin caveat:** every GitHub Pages site of the same account shares the origin `jfadanni.github.io`, so they can read each other's `localStorage`.

**Server check at 20:00.** The 20:00 slot of the data job runs `tools/verifica_serale.js` (Node, with the same `core.js`) on the forecast it has just archived. It covers every locality, with the load and setup set for it, and runs even if the app is never opened.
- The full result goes to the archive (`sera/verifica_<locality>.json`).
- A summary goes to the public branch (`verifica/<day>.json`, last 7 days), and the app shows it next to its own check.
- The next morning, today's card compares the current forecast with the 20:00 check (the server's one, or else the app's), and the comparison page lists all of them. The comparison page downloads the server check itself, so it shows it even if the main page was not opened.
- If the 20:00 slot is missed, the first run after 22:00 does it (evening forecast and check), and the next one does the 22:00 observations.

### Data job and archive (for calibration)
`tools/archivia.py` uses only the Python standard library. A GitHub Action (`.github/workflows/dati.yml`) runs it in four time slots (Italian time). Each slot runs once a day, at the first run inside its window (a slot lasts until the next one starts):

| Slot | What it does |
|---|---|
| 09 | ARPAV observations, plus the morning forecast for today (with the bulletin as updated at 09:00) |
| 13 | ARPAV observations, plus the ARPAV bulletin issued at 13:00 |
| 16 | ARPAV observations, plus the bulletin updated at 16:00: the last one of the day, used as the evening bulletin |
| 20 | Evening forecast for tomorrow and the automatic evening check (no station download) |
| 22 | Last download of the day's ARPAV observations only: no forecast, no bulletin, no calculation |

The morning and evening forecasts include the deterministic models, ensemble members (daylight hours), previous runs and the model runs that were available. ARPAV issues its bulletin at 13:00, updates it at 16:00 and again at 09:00 the next day, and publishes nothing at 20:00. So the evening forecast uses the 16:00 bulletin. If the 16:00 slot was missed, the 20:00 slot downloads the bulletin, which is still the 16:00 one. The 13 and 16 slots stay open while ARPAV has not yet published the expected bulletin, and the next run in the window tries again.

**Schedule.** The workflow is triggered only at 09, 13, 16, 20 and 22 Italian time, at minutes :17 and :47 (the second is a spare for the first; minutes near the start of the hour are avoided because GitHub drops more runs there), and at no other time. The cron is in UTC and ignores summer time: it currently lists the winter hours (08, 12, 15, 19, 21 UTC). When summer time starts (28 Mar 2027) replace them with 07, 11, 14, 18, 20 UTC, and switch back on 31 Oct 2027; if you forget, the triggers just run one hour late, still inside their slot windows. `tools/archivia.py` runs each slot once a day, at the first run inside its window (09 → 09:00–12:59, 13 → 13:00–15:59, 16 → 16:00–19:59, 20 → 20:00–21:59, 22 → from 22:00; if the 20 slot was missed, the first run after 22:00 does that one and the next run does the 22 slot): if a trigger is skipped, or ARPAV has not yet published the expected bulletin, the next one picks it up. A run with no slot due stops after a check of a few seconds, before downloading the private archive. To catch up by hand, run the workflow from the Actions tab (*Run workflow*, optionally with a slot).

GitHub runs scheduled workflows late and skips many of them, above all those at the start of the hour: from 30 Nov to 2 Dec 2026 only 1 of 16 started, so the 13 and 20 slots never ran. If slots keep being missed, an outside scheduler such as cron-job.org can call the workflow at the same times: `POST https://api.github.com/repos/JFadanni/meteo/actions/workflows/dati.yml/dispatches` with the headers `Authorization: Bearer <token>`, `Accept: application/vnd.github+json` and the body `{"ref":"main"}`, using a fine-grained token limited to this repository with *Actions: Read and write*. With no `fascia` input the run uses the current slot and does nothing if it is already done.

**Where the data go**
- **Private repository** `JFadanni/meteo-archivio` (branch `main`, normal commits): the complete archive. Only the owner can see it. The job writes to it with an SSH deploy key that grants write access to that repository only, stored in the secret `ARCHIVIO_SSH_KEY`. `vars.ARCHIVIO_REPO` can point to another repository. Work on it locally with `git clone git@github.com:JFadanni/meteo-archivio.git` and then `git pull`.
- **Public branch `dati`** of this repository (a single commit, overwritten on each run): only what the app reads. That is the recent observations of the stations in use (`obs/`) and the evening ARPAV bulletins from two days ago to tomorrow, all of it public ARPAV data.

Without the secret, the whole archive stays in the public branch, as before. On the first run with the secret, it moves to the private repository and is removed from the public branch.

**Archive layout** (in the private repository):
- `archivio/AAAA/AAAA-MM-GG/osservazioni.json.gz`: the day's hourly observations.
- `archivio/AAAA/AAAA-MM-GG/sera/`: the forecast **for** that day, issued the day before. It holds the models at 20:00, the ARPAV bulletin updated at 16:00 (`bollettino_widget.xml`, `bollettino_bot.xml`, `bollettino_utenti.xml.gz`), the one issued at 13:00 (`bollettino_*_13.xml.gz`), and the automatic evening check (`verifica_<locality>.json`). `bollettini.json` records when each bulletin was issued and updated.
- `archivio/AAAA/AAAA-MM-GG/mattina/`: the forecast for that day, issued at 09:00 the same day.

A day's folder therefore holds everything needed to compare forecast and outcome. Read the files with `json.load(gzip.open(path))`. Observations for a day are complete only after the next day's 09:00 run, because ARPAV publishes the last ~60 hours.

**Safeguards**
- A branch or repository is created from scratch only if it really doesn't exist. If it exists but can't be downloaded, the job stops.
- No file may disappear from the archive. A file can leave the public branch only once it is in the private repository.
- The private repository is saved before the public branch. The public branch is overwritten with `--force-with-lease`.
- When the default branch has had no commit for 45 days, the run shows a warning: after 60 days without repository activity GitHub suspends scheduled runs (it sends an email), and the workflow has to be re-enabled from the Actions tab. The workflow no longer re-enables itself through the API with its own token: on 1 Dec 2026 that call coincided with the stop of every scheduled run.
- **Who scheduled runs belong to.** GitHub runs scheduled workflows on behalf of the account that last changed the `cron` lines. That commit must come from an account with write access to the repository, with an author email linked to it (e.g. the account's `ID+user@users.noreply.github.com` address). Commits with an unknown author, or by an account without access, can stop the scheduled runs silently. Keep this in mind when changing the hours for summer time.

**Localities.** The archive covers up to **5 localities of interest**, not the whole sensor network. Set them up on the comparison page (*Località archiviate*): the page copies the configuration, which you paste either into `tools/localita.json` or into the repository variable `BUCATO_LOCALITA`. The variable keeps the coordinates out of the public repository. For each locality, the job picks the stations with the same rule as the app: the nearest station with temperature and humidity, plus sun and wind from another station within 30 km if needed. It downloads only those stations. The public branch shows localities only by name, station and a position rounded to about 5 km. The app shows observations for any location within 10 km of an archived locality.

**Local run:** `python3 tools/archivia.py --out dati [--privato ARCHIVE_FOLDER] --fascia 9 --forza`, then serve the app folder (`python3 -m http.server`). The app reads `dati/` from the same origin first. GitHub runs scheduled workflows only from the default branch.

## Files
| File | Purpose |
|---|---|
| `core.js` | All meteorology and scoring: sources and weights, drying window, drying physics, blending, score (`scoreOf`), comparison with observations, evening check, ARPAV bulletin parsing used by both the app and the server (pure functions, no DOM) |
| `test/core.test.js` | Drying-physics tests: `node test/core.test.js` |
| `test/verifica.test.js` | Comparison and evening-check tests: `node test/verifica.test.js` |
| `test/verifica_serale.test.js` | ARPAV bulletin parsing (`Core.parseArpav`, also across the new year): `node test/verifica_serale.test.js` |
| `aggiorna.js` | On-demand update of the observations: when to ask, `workflow_dispatch` and following the run (no DOM) |
| `test/aggiorna.test.js` | 2-hour rule, dispatch and errors with a fake GitHub API: `node test/aggiorna.test.js` |
| `test/versione.test.js` | Same version in `sw.js` and `shared.js`, every page script in the service-worker shell: `node test/versione.test.js` |
| `shared.js` | State, fetching (ARPAV, Open-Meteo, station data), the forecaster's text bulletin, local history, formatting, hang time of today, measured obstacles (`orizzonte`, `calcSetup`) |
| `orizzonte.html`, `misura.js` | Obstacles around the rack: measurement with camera and sensors, result, hand correction |
| `orizzonte.js` | Camera geometry, sky/obstacle segmentation, sky mask, field-of-view and compass calibration (no DOM) |
| `test/orizzonte.test.js` | Geometry, segmentation and calibrations on synthetic frames, effect on drying, privacy check of the measuring code: `node test/orizzonte.test.js` |
| `app.js` | Main page UI and the evening check card |
| `confronto.html`, `confronto.js` | Forecast vs observed page |
| `tools/archivia.py`, `tools/verifica_serale.js`, `tools/localita.json`, `.github/workflows/dati.yml` | Station data and forecast archive (branch `dati`) |
| `index.html`, `style.css` | Page (mobile-first, light and dark mode) |
| `manifest.webmanifest`, `sw.js`, `icons/` | PWA install and offline shell. The service worker is network-first and revalidates every file with the server (`cache: 'no-cache'`), so a deploy reaches the phone at the next opening despite GitHub Pages' `max-age=600`. When app files change, bump `CACHE` in `sw.js` and `VERSIONE` in `shared.js` (shown at the bottom of each page) |
