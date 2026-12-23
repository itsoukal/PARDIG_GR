PARDIG RAINFALL FOR GREECE, AS AN APP ON YOUR COMPUTER

Start       Double-click "Start PARDIG.cmd". The page opens in your browser.
            Nothing has to be installed, and the app works without the internet.
            Windows 10 or 11, 64-bit. The first start unpacks the app's own Python
            (52 MB) into %LOCALAPPDATA%\PARDIG_GR, outside this folder.
Stop        Close the black window.
Your files  Each save makes a new folder inside "saved". You can type another folder
            on the page, and the app remembers it. Nothing is overwritten.
            If this folder is in Dropbox, "saved" uses your Dropbox space too.
Move        Copy or move the whole folder, also to a USB drive or another computer.
Remove      Delete this folder and %LOCALAPPDATA%\PARDIG_GR.

What it holds
  LR      1999-01-01 to 2023-12-31, every 15 min
  NRT     2016-01-01 07:45 UTC to 2026-12-22, every 15 min. This copy is not updated.
  Merged  1999-01-01 to 2026-12-22: LR adjusted to NRT, then NRT. The app makes it
          from the two records and the maps in app\data\lr_to_nrt_maps.npz.
  for the 2,101 cells of 0.1 degree that cover Greek land, rounded to 0.01 mm/h.
  Charts and files use Athens winter time (UTC+2 all year) or UTC, as you choose on the page.

From Python (3.9 or later, with numpy)
  import sys
  sys.path.insert(0, r"C:\path\to\PARDIG_GR\app")
  import pardig
  time, rain = pardig.series(37.97, 23.72, "merged", "2016-01-01", "2016-12-31", step=60)
  "lr", "nrt" or "merged"; step 15 gives mm/h, 60 and 1440 give mm.
  Times are UTC+2, Athens winter time; add zone=0 for UTC.
  On Linux or macOS the app starts with:  python3 app/app.py

Before you use the numbers
  PARDIG is an experimental, AI-based estimate, not gauge data. Rates stop at 75 mm/h.
  Do not join LR and NRT as they are. The merged record is experimental: made here, not by
  Google, and not peer reviewed. Do not use it for trends. Annual maxima are sliding-window maxima: a window moves over
  the 15-min rates in steps of 15 min and counts in the calendar year in which it ends.
  The page and the README beside each saved file say more.

Data      PARDIG, Google DeepMind and Google Research, CC BY 4.0, rounded, repackaged and,
          for the merged record, adjusted here. Google does not endorse this version.
          Cite Shalev et al. (2026), PARDIG: Global Precipitation Estimates Learned from
          Sparse Satellite Observations, arXiv:2611.13941.
Outlines  Natural Earth and GSHHG.
Web page  https://itsoukal.github.io/PARDIG_GR/ makes smaller files without a download.
          Code: https://github.com/itsoukal/PARDIG_GR
Software  Python (PSF licence) and numpy (BSD licence, with OpenBLAS) in app\runtime.zip,
          with their licence files. Commissioner font, SIL Open Font License 1.1.
