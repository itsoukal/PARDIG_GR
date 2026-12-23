# PARDIG rainfall for Greece

**Open the app: https://itsoukal.github.io/PARDIG_GR/**

Pick 0.1° cells on a map of Greece and save their rainfall series, every 15 minutes, hourly or daily, as NetCDF or CSV. Time stamps, days and years are in Athens winter time (UTC+2 all year) or in UTC, as you choose. A table of annual maxima, from 15 min to 48 h, can be added; they are [sliding-window maxima](#annual-maxima). Cells can also be chosen by coordinates or with a basin outline (shapefile, GeoJSON or KML). Everything runs in the browser: there is nothing to install, and an outline stays on your computer. The page makes files of up to 100 cells and about 10 MB.

[PARDIG](https://developers.google.com/weathernext/guides/pardig) is an AI-based global rainfall estimate by Google DeepMind and Google Research. This repository holds a copy of it for the 2,101 land cells of Greece.

## Larger areas

For more than 100 cells, up to all of Greece, run the app on your own computer. It has the same map, no such limits, and works without the internet.

1. Download [the app](https://github.com/itsoukal/PARDIG_GR/archive/refs/heads/desktop.zip) (225 MB) and unzip it. It is the [`desktop`](https://github.com/itsoukal/PARDIG_GR/tree/desktop) branch of this repository.
2. On Windows 10 or 11 (64-bit), double-click `Start PARDIG.cmd`. There is nothing to install. Windows may warn you because the file comes from the internet.
3. On macOS or Linux, run `python3 app/app.py` in the unzipped folder. It needs Python 3.9 or later with numpy.

Python scripts can read the series directly from the app's files, see its `README.txt`.

## Records

| Record | Period, UTC | What it is |
|---|---|---|
| LR | 1999-01-01 to 2023-12-31 | Google's long record |
| NRT | 2016-01-01 07:45 to 2026-12-22 | Google's near-real-time record, copied on 2026-12-23 |
| Merged | 1999-01-01 to 2026-12-22 | Experimental: LR adjusted to NRT before 2016, then NRT unchanged. Made here, not by Google, and not peer reviewed |

Values are rounded to 0.01 mm/h. The 15-min values are rates at one instant. Hourly and daily depths take each rate to last 15 min.

## Time zone

The page starts with Athens time and can switch to UTC. Athens time here is UTC+2 all year, without summer time, so every day has 24 hours and in summer the time stamps are 1 h behind the clock. The choice holds for the charts, the time stamps, the hours and days that are summed, and the years of the annual maxima. The rates are the same in both; only their time stamps differ by 2 h.

In Athens time the LR and merged records start at 02:00 on 1 January 1999, and the last 2 h of each record are left out because they fall after its last whole day. NetCDF files in Athens time have the offset `+02:00` in their time units: R (`ncdf4`, `terra`) and CDO show Athens time, while `xarray` and `stars` convert the times to UTC.

## Annual maxima

The annual maxima are sliding-window maxima. For a duration $d$, a window moves over the 15-min rates in steps of 15 min, and the largest depth of each calendar year, in the chosen time zone, is kept:

$$
M_d(y) = \max_{t \in y} \left[ \Delta t \sum_{k=0}^{n-1} r(t - k \Delta t) \right], \quad n = \frac{d}{\Delta t} \qquad (1)
$$

Here $M_d(y)$ is the maximum depth (mm) of year $y$, $r(t)$ the rate (mm/h) at time stamp $t$, and $\Delta t = 0.25$ h. In Equation (1), $t$ is the last time stamp of the window, so a window counts in the year in which it ends. The 15-min maximum is the highest single rate times 0.25 h. Missing steps count as zero: the first 31 steps of NRT and, in Athens time, the first 2 h of each record.

## Before you use the numbers

- PARDIG is an experimental estimate, not gauge data. Google reports weaker skill over high mountains.
- Rates stop at 75 mm/h, so the peaks of the strongest storms can be cut.
- LR and NRT come from different inputs. Do not join them as they are, and take care with trends in LR, because its satellites changed over the years.
- The merged record maps LR to NRT per cell and season, using the years 2016–2023 that both cover. In years kept out of the fit, its 15-min annual maxima were still about 13% below NRT and its 24-h maxima about 5% above. LR is drier before about 2007, and this is not corrected.

## Files

- `index.html` and `page.js`: the page. `engine.js`: reads the packed data and writes NetCDF-4, CSV and zip files in the browser.
- `data/`: the packed records, and the maps that make the merged record. The format is described at the top of `engine.js`. The page asks the server only for the bytes of the chosen cells, about 0.1 MB for 25 years of one cell.
- `cells.json`: one row per cell: latitude and longitude index, row in its 5 × 5 block, then for LR, NRT and merged the mean annual depth (mm, years in UTC), wet time steps (%), highest rate (0.01 mm/h) and packed size (bytes). Latitude is the first index / 10 − 90, longitude the second / 10.
- `outline.json`: coastline and borders for the map.

After a change to `page.js` or `engine.js`, also change the `?v=` that follows its name in `index.html` and `page.js`. Otherwise a browser may keep using the old file for some minutes.

To try a change to the page, start `python -m http.server` in the folder of this repository and open http://localhost:8000. The limits are off there.

## Licence and citation

The rainfall data are PARDIG by Google DeepMind and Google Research, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). They were rounded, repackaged and, for the merged record, adjusted here. Google does not endorse this version. When you use them, cite:

> Shalev et al. (2026). PARDIG: Global Precipitation Estimates Learned from Sparse Satellite Observations. [arXiv:2611.13941](https://arxiv.org/abs/2611.13941)

Outlines: [Natural Earth](https://www.naturalearthdata.com/) (public domain) and [GSHHG](https://www.soest.hawaii.edu/pwessel/gshhg/) (LGPL). Font: Commissioner, SIL Open Font License 1.1, see `fonts/OFL.txt`.
