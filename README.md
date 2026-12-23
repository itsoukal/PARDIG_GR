# PARDIG rainfall for Greece

**Open the app: https://itsoukal.github.io/PARDIG_GR/**

Pick 0.1° cells on a map of Greece and save their rainfall series, every 15 minutes, hourly or daily, as NetCDF or CSV. A table of annual maxima, from 15 min to 48 h, can be added. Cells can also be chosen by coordinates or with a basin outline (shapefile, GeoJSON or KML). Everything runs in the browser: there is nothing to install, and an outline stays on your computer.

[PARDIG](https://developers.google.com/weathernext/guides/pardig) is an AI-based global rainfall estimate by Google DeepMind and Google Research. This repository holds a copy of it for the 2,101 land cells of Greece.

## Records

| Record | Period (UTC) | What it is |
|---|---|---|
| LR | 1999-01-01 to 2023-12-31 | Google's long record |
| NRT | 2016-01-01 07:45 to 2026-12-22 | Google's near-real-time record, copied on 2026-12-23 |
| Merged | 1999-01-01 to 2026-12-22 | Experimental: LR adjusted to NRT before 2016, then NRT unchanged. Made here, not by Google, and not peer reviewed |

Values are rounded to 0.01 mm/h. The 15-min values are rates at one instant. Hourly and daily depths take each rate to last 15 min.

## Before you use the numbers

- PARDIG is an experimental estimate, not gauge data. Google reports weaker skill over high mountains.
- Rates stop at 75 mm/h, so the peaks of the strongest storms can be cut.
- LR and NRT come from different inputs. Do not join them as they are, and take care with trends in LR, because its satellites changed over the years.
- The merged record maps LR to NRT per cell and season, using the years 2016–2023 that both cover. In years kept out of the fit, its 15-min annual maxima were still about 13% below NRT and its 24-h maxima about 5% above. LR is drier before about 2007, and this is not corrected.

## Files

- `index.html` and `page.js`: the page. `engine.js`: reads the packed data and writes NetCDF-4, CSV and zip files in the browser.
- `data/`: the packed records, and the maps that make the merged record. The format is described at the top of `engine.js`. The page asks the server only for the bytes of the chosen cells, about 0.1 MB for 25 years of one cell.
- `cells.json`: one row per cell: latitude and longitude index, row in its 5 × 5 block, then for LR, NRT and merged the mean annual depth (mm), wet time steps (%), highest rate (0.01 mm/h) and packed size (bytes). Latitude is the first index / 10 − 90, longitude the second / 10.
- `outline.json`: coastline and borders for the map.

After a change to `page.js` or `engine.js`, also change the `?v=` that follows its name in `index.html` and `page.js`. Otherwise a browser may keep using the old file for some minutes.

To run the app on your own computer, download the repository, start `python -m http.server` in its folder and open http://localhost:8000.

## Licence and citation

The rainfall data are PARDIG by Google DeepMind and Google Research, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). They were rounded, repackaged and, for the merged record, adjusted here. Google does not endorse this version. When you use them, cite:

> Shalev et al. (2026). PARDIG: Global Precipitation Estimates Learned from Sparse Satellite Observations. [arXiv:2611.13941](https://arxiv.org/abs/2611.13941)

Outlines: [Natural Earth](https://www.naturalearthdata.com/) (public domain) and [GSHHG](https://www.soest.hawaii.edu/pwessel/gshhg/) (LGPL). Font: Commissioner, SIL Open Font License 1.1, see `fonts/OFL.txt`.
