"""PARDIG rainfall for Greece: read the packed records, merge them, and write NetCDF-4 or CSV files.

app.py uses this module. It also works on its own:

    import pardig
    time, rain = pardig.series(37.97, 23.72, "merged", "2016-01-01", "2016-12-31", step=60)

15-min values are rates in mm/h. Hourly and daily values are depths in mm.
Times are UTC+2 all year (Athens winter time, zone=2) or UTC (zone=0).
Needs Python 3.9 or later and numpy.

Data files, <record>_<latitude block>.bin: the bytes "PARDIG1\\n", the number of cells n and of chunks m (uint32),
then n pairs of grid indices (int32), n x m stream lengths (uint32), and the zlib streams. A stream holds 35,064 steps
(365.25 days) as int16, in 0.01 mm/h, -1 = missing or padding: first all low bytes, then all high bytes. That is
exactly an HDF5 shuffle + deflate chunk, so a full-period NetCDF file needs no recompression.
"""
import contextlib
import functools
import json
import math
import os
import re
import shutil
import struct
import time
import zlib
from collections import deque
from concurrent.futures import ThreadPoolExecutor

import numpy as np

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data")
CHUNK = 35064                       # steps in one stream
DAY = 96                            # steps in one day
START = np.datetime64("1999-01-01")  # first day of LR and of the merged record
JOIN_DAY = 6209 * DAY               # merged record: step of 2016-01-01 00:00, where the NRT files start
JOIN = JOIN_DAY + 31                # and of 07:45, the first NRT value
# Zones: 0 is UTC and 2 is UTC+2 all year (Athens winter time). The stored steps count from 00:00 UTC. Everywhere else a step counts
# from 00:00 of the chosen zone, so step s is the stored step s - lag. In UTC+2 the first 2 h of a record are missing, and its last
# 2 h fall after the last whole day.
ZONES = (0, 2)
CAP = 75.0                          # largest rate in PARDIG, mm/h
DUR = [1, 2, 4, 8, 12, 24, 48, 96, 192]  # durations of the annual maxima, in steps
DUR_NAME = ["15min", "30min", "1h", "2h", "3h", "6h", "12h", "24h", "48h"]
FLAG = ["", "LR_adjusted", "NRT", "both"]
# day0: first day of the record, counted from 1999-01-01; nt: steps; col: first of its columns in cells.json (mean, wet %, max, bytes)
REC = {
    "lr": dict(name="PARDIG-LR", long="long record", day0=0, nt=876576, col=3,
               caveat="the changing mix of satellites can shift the long record, so take care with trends"),
    "nrt": dict(name="PARDIG-NRT", long="near-real-time record", day0=6209, nt=384864, col=7,
                caveat="NRT and LR use different input data, so do not join them without adjustment"),
    "mrg": dict(name="PARDIG-merged", long="LR adjusted to NRT, then NRT", day0=0, nt=980928, col=11,
                caveat="the merged record is a derived product, not one of Google's"),
}
LICENCE = ("PARDIG, Google DeepMind and Google Research, CC BY 4.0. Cite Shalev et al. (2026), PARDIG: Global Precipitation "
           "Estimates Learned from Sparse Satellite Observations, arXiv:2611.13941.")
MERGE = ("Before 2016-01-01 07:45 UTC the merged series is LR adjusted to NRT by quantile maps fitted on 2016-2023, per cell and season, "
         "for 15-min rates and daily depths together. From then on it is NRT, unchanged. On years not used for fitting, 15-min annual maxima "
         "remain about 13% below NRT and 24-h maxima about 5% above. LR is relatively drier before about 2007, which this does not correct, "
         "so treat 1999-2006 as lower confidence and do not use the merged series for trends.")
COPY = "2026-12-23: copied from the Zarr stores in gs://pardig_1 and rounded from float32 to 0.01 mm/h."
NOTE = {  # UTC stands for the chosen zone, see note()
    15: "Instantaneous rate at the time stamp, not a 15-min total. Rates are capped at 75 mm/h in the source.",
    60: "Hourly total from the four 15-min rates at :00, :15, :30 and :45, each taken to last 15 min. The time stamp is the start of the hour, UTC.",
    1440: "Daily total from the 96 rates of the UTC day, each taken to last 15 min. The time stamp is the start of the day, UTC.",
}


def zone_name(zone):
    return f"UTC+{zone}" if zone else "UTC"


def note(step, zone):
    return NOTE[step].replace("UTC", zone_name(zone))


def _first_step(a, step, zone):
    """15-min and hourly files start at the first stored step."""
    return max(a, 4 * zone) if step < 1440 else a


class DataError(Exception):
    """A data file is missing or damaged."""


# ---------- cells ----------
@functools.lru_cache(maxsize=None)
def cells():
    """{(lat index, lon index): row of cells.json}. Latitude is index / 10 - 90 and longitude is index / 10."""
    with open(os.path.join(DATA, "cells.json"), encoding="utf-8") as f:
        return {(r[0], r[1]): [m] + r for m, r in enumerate(json.load(f))}


def cell_at(lat, lon):
    c = (math.floor((lat + 90) * 10 + 0.5), math.floor(lon * 10 + 0.5))  # as on the page
    if c not in cells():
        raise ValueError(f"No Greek land cell at {lat}, {lon}")
    return c


# ---------- reading ----------
@functools.lru_cache(maxsize=None)
def _index(rec, block):
    path = os.path.join(DATA, f"{rec}_{block}.bin")
    again = f"The data file {os.path.basename(path)} is missing or incomplete. If the folder is in Dropbox, wait until it has synced."
    try:
        size = os.path.getsize(path)
        with open(path, "rb") as f:
            magic, n, m = struct.unpack("<8sII", f.read(16))
            if magic != b"PARDIG1\n":
                raise DataError(again)
            ji = np.frombuffer(f.read(8 * n), "<i4").reshape(n, 2).tolist()
            length = np.frombuffer(f.read(4 * n * m), "<u4").reshape(n, m).astype(np.int64)
    except (OSError, ValueError, struct.error) as e:
        raise DataError(again) from e
    head, total = 16 + 8 * n + 4 * n * m, length.sum(axis=1)
    if size != head + total.sum():
        raise DataError(again)
    at = head + np.concatenate(([0], np.cumsum(total)[:-1]))
    return path, {tuple(c): (int(at[k]), length[k].tolist()) for k, c in enumerate(ji)}


def streams(rec, cell):
    """The packed streams of one cell of LR or NRT."""
    path, index = _index(rec, cell[0] // 5)
    at, length = index[cell]
    with open(path, "rb") as f:
        f.seek(at)
        b = f.read(sum(length))
    if len(b) != sum(length):
        raise DataError(f"The data file {os.path.basename(path)} is incomplete.")
    ends = np.cumsum(length).tolist()
    return [b[e - n:e] for e, n in zip(ends, length)]


def raw(rec, cell, a, b):
    """Steps a to b - 1 of LR or NRT as int16, in 0.01 mm/h."""
    s, out = streams(rec, cell), np.empty(b - a, np.int16)
    for m in range(a // CHUNK, (b - 1) // CHUNK + 1):
        try:
            u = np.frombuffer(zlib.decompress(s[m]), np.uint8).reshape(2, CHUNK)
        except (zlib.error, ValueError) as e:
            raise DataError(f"The data file {rec}_{cell[0] // 5}.bin is damaged.") from e
        v = np.ascontiguousarray(u.T).view("<i2").ravel()
        t = m * CHUNK
        lo, hi = max(a, t), min(b, t + CHUNK)
        out[lo - a:hi - a] = v[lo - t:hi - t]
    return out


# ---------- merged record ----------
@functools.lru_cache(maxsize=None)
def _maps():
    """Quantile maps from LR to NRT: {kind: (first node of each map, x nodes, y nodes, slope above the last node)}.
    Map number = 4 x cell row + season (0 DJF, 1 MAM, 2 JJA, 3 SON)."""
    try:
        with np.load(os.path.join(DATA, "lr_to_nrt_maps.npz")) as z:
            out = {}
            for kind, unit in (("pass1_rate", 0.002), ("pass1_daily", 0.01), ("pass2_rate", 0.002)):
                first = np.concatenate(([0], np.cumsum(z[kind + "_n"].astype(np.int64))))
                out[kind] = (first, z[kind + "_x_delta"].astype(np.int64), z[kind + "_y_delta"].astype(np.int64), [float(f"{v:.6g}") for v in z[kind + "_slope"].tolist()], unit)
            return out
    except Exception as e:  # numpy and zipfile raise many kinds for a damaged file
        raise DataError("The data file lr_to_nrt_maps.npz is missing or damaged. If the folder is in Dropbox, wait until it has synced.") from e


def _apply(kind, row, season, v):
    first, x, y, slope, unit = _maps()[kind]
    k = 4 * row + season
    x, y = (np.cumsum(q[first[k]:first[k + 1]]) * unit for q in (x, y))
    lo = np.clip(np.searchsorted(x, v, side="right") - 1, 0, len(x) - 2)
    with np.errstate(divide="ignore", invalid="ignore"):  # two nodes can share one x; values there are above the last node
        out = y[lo] + (y[lo + 1] - y[lo]) * (v - x[lo]) / (x[lo + 1] - x[lo])
    out[v < x[0]] = y[0]
    above = v >= x[-1]
    out[above] = y[-1] + slope[k] * (v[above] - x[-1])
    return out


def _depth(r):
    return np.cumsum(r, axis=1)[:, -1] * 0.25  # added in time order, to agree with the web version to the last digit


def _map_rates(kind, row, r, season):
    y = np.zeros_like(r)
    for s in range(4):
        i = (season == s) & (r > 0)
        y[i] = np.minimum(_apply(kind, row, s, r[i]), CAP)
    return y


def _to_depth(r, target):
    """Scale each day of r (days x 96) to a target depth in mm, then apply the cap."""
    d = _depth(r)
    return np.minimum(r * np.where(d > 0, target / np.where(d > 0, d, 1), 0)[:, None], CAP)


def adjusted(cell, a, b):
    """LR adjusted to NRT, for whole UTC days: map the rates, scale each day to its mapped depth, map the rates again
    and scale each day back. int16, in 0.01 mm/h."""
    row = cells()[cell][0]
    q = raw("lr", cell, a, b).reshape(-1, DAY)
    out, days = np.zeros_like(q), np.flatnonzero(q.any(axis=1))  # dry days stay dry
    x = q[days] / 100.0
    season = ((START + a // DAY + days).astype("M8[M]").astype(np.int64) + 1) % 12 // 3
    depth, target = _depth(x), np.zeros(len(x))
    for s in range(4):
        i = season == s
        target[i] = _apply("pass1_daily", row, s, depth[i])
    season = season[:, None]
    r = _to_depth(_map_rates("pass1_rate", row, x, season), target)
    r = _to_depth(_map_rates("pass2_rate", row, r, season), _depth(r))
    out[days] = np.floor(r * 100 + 0.5)
    return out.ravel()


def values(rec, cell, a, b, lag=0):
    """Steps a to b - 1 of any record as int16, in 0.01 mm/h, -1 = missing."""
    if not lag:
        return stored(rec, cell, a, b)
    out, start = np.full(b - a, -1, np.int16), max(a, lag)
    if b > start:
        out[start - a:] = stored(rec, cell, start - lag, b - lag)
    return out


def stored(rec, cell, a, b):
    """The stored steps a to b - 1 of any record."""
    if rec != "mrg":
        return raw(rec, cell, a, b)
    out = np.empty(b - a, np.int16)
    if a < JOIN:
        e = min(b, JOIN)
        day = a // DAY * DAY  # the adjustment works on whole UTC days
        out[:e - a] = adjusted(cell, day, min(-(-b // DAY) * DAY, JOIN_DAY + DAY))[a - day:e - day]
    if b > JOIN:
        s = max(a, JOIN)
        out[s - a:] = raw("nrt", cell, s - JOIN_DAY, b - JOIN_DAY)
    return out


def aggregate(q, f):
    """Sums of f steps, in 0.0025 mm; -1 where any step is missing."""
    if f == 1:
        return q
    r = q.reshape(-1, f)
    s = r.sum(axis=1, dtype=np.int32)
    s[(r < 0).any(axis=1)] = -1
    return s


def flags(a, n, f):
    """Source of n totals of f steps from the stored step a of the merged record: 1 adjusted LR, 2 NRT, 3 both."""
    s = a + np.arange(n, dtype=np.int64) * f
    return np.where(s + f <= JOIN, 1, np.where(s >= JOIN, 2, 3)).astype(np.int8)


def _year_step(rec, year):
    return (int((np.datetime64(f"{year}-01-01") - START).astype(int)) - REC[rec]["day0"]) * DAY


def maxima(q, a, rec):
    """Annual maxima of each complete calendar year, by sliding window; a window belongs to the year in which it ends.
    Missing steps count as zero. Depths are in 0.0025 mm; end is the step after the window."""
    p, b, years = np.concatenate(([0], np.cumsum(np.maximum(q, 0), dtype=np.int64))), a + len(q), []
    y = (START + REC[rec]["day0"] + a // DAY).astype("M8[Y]").astype(int) + 1970
    while _year_step(rec, y + 1) <= b:
        s, e = _year_step(rec, y) - a, _year_step(rec, y + 1) - a
        if s >= 0:
            depth, end = [], []
            for d in DUR:
                lo = max(s + 1, d)
                v = p[lo:e + 1] - p[lo - d:e + 1 - d]
                k = int(v.argmax())
                depth.append(int(v[k]))
                end.append(a + lo + k)
            years.append(dict(year=int(y), total=int(p[e] - p[s]), depth=depth, end=end))
        y += 1
    return years


def _step(rec, day, end=False):
    d = np.datetime64(day, "D")
    s = (int((d - START).astype(int)) + end - REC[rec]["day0"]) * DAY
    if not 0 <= s <= REC[rec]["nt"]:
        first = START + REC[rec]["day0"]
        raise ValueError(f"{REC[rec]['name']} runs from {first} to {first + REC[rec]['nt'] // DAY - 1}")
    return s


def series(lat, lon, record="merged", first=None, last=None, step=15, zone=2):
    """Times and values of the cell that holds a point. record: "lr", "nrt" or "merged". step: 15, 60 or 1440 min.
    first and last are dates, both included. zone: 2 for UTC+2 all year (Athens winter time) or 0 for UTC; it holds for the
    times, days and dates. Missing values are NaN."""
    rec = {"merged": "mrg"}.get(record, record)
    if rec not in REC or step not in NOTE:
        raise ValueError('record is "lr", "nrt" or "merged", and step is 15, 60 or 1440')
    if zone not in ZONES:
        raise ValueError("zone is 2 for UTC+2 (Athens winter time) or 0 for UTC")
    cell, f = cell_at(lat, lon), step // 15
    a = _step(rec, first) if first else 0
    b = _step(rec, last, True) if last else REC[rec]["nt"]
    if b <= a:
        raise ValueError("The last day is before the first")
    a = _first_step(a, step, zone)
    v = aggregate(values(rec, cell, a, b, 4 * zone), f)
    t = (START + REC[rec]["day0"]).astype("M8[m]") + (a + np.arange(len(v)) * f) * 15
    return t, np.where(v < 0, np.nan, v * (0.01 if f == 1 else 0.0025))


# ---------- HDF5 / NetCDF-4 ----------
_UNDEF = 0xFFFFFFFFFFFFFFFF
_TYPE = {  # HDF5 datatype messages: little-endian signed integers and float64
    "i1": bytes([0x10, 8, 0, 0, 1, 0, 0, 0, 0, 0, 8, 0]),
    "i2": bytes([0x10, 8, 0, 0, 2, 0, 0, 0, 0, 0, 16, 0]),
    "i4": bytes([0x10, 8, 0, 0, 4, 0, 0, 0, 0, 0, 32, 0]),
    "f8": bytes([0x11, 0x20, 0x3F, 0, 8, 0, 0, 0, 0, 0, 64, 0, 52, 11, 0, 52, 0xFF, 3, 0, 0]),
}


def _pad(b):
    return b + bytes(-len(b) % 8)


def _space(dims):
    return struct.pack("<BB6x", 1, len(dims)) + b"".join(struct.pack("<Q", d) for d in dims)


def _attribute(name, dtype, space, data):
    n = name.encode() + b"\0"
    return 0x0C, struct.pack("<BxHHH", 1, len(n), len(dtype), len(space)) + _pad(n) + _pad(dtype) + _pad(space) + data


def _text(name, s):
    d = s.encode("ascii") + b"\0"
    return _attribute(name, struct.pack("<BxxxI", 0x13, len(d)), _space([]), d)


def _number(name, kind, v, scalar=False):
    v = np.atleast_1d(np.asarray(v, "<" + kind))
    return _attribute(name, _TYPE[kind], _space([] if scalar else [len(v)]), v.tobytes())


def shuffle(v):
    """Low bytes first, then high bytes, as the HDF5 shuffle filter does."""
    v = np.ascontiguousarray(v)
    return v.view(np.uint8).reshape(-1, v.itemsize).T.tobytes()


def _packed(v, m, size):
    """Chunk m of v, filled up with -1, shuffled and deflated."""
    c = np.full(size, -1, v.dtype)
    part = v[m * size:(m + 1) * size]
    c[:len(part)] = part
    return zlib.compress(shuffle(c), 6)


class H5:
    """The small part of HDF5 that a classic-model NetCDF-4 file with chunked variables needs."""

    def __init__(self, f):
        self.f, self.pos = f, 96
        f.write(bytes(96))

    def put(self, b):
        at = self.pos
        b = _pad(b)
        self.f.write(b)
        self.pos += len(b)
        return at

    def header(self, messages):
        body = b"".join(struct.pack("<HH4x", kind, len(_pad(d))) + _pad(d) for kind, d in messages)
        return self.put(struct.pack("<BxHII4x", 1, len(messages), 1, len(body)) + body)

    def contiguous(self, kind, dims, v, attrs):
        data = np.asarray(v, "<" + kind).tobytes()
        at = self.put(data)
        return self.header([(1, _space(dims)), (3, _TYPE[kind]), (5, bytes([2, 2, 2, 1, 0, 0, 0, 0])),
                            (8, struct.pack("<BBQQ", 3, 1, at, len(data)))] + attrs)

    def _btree(self, chunks, chunk, dims):
        k, rank = 32, len(dims)
        size = 24 + 2 * k * 8 + (2 * k + 1) * (8 + 8 * (rank + 1))
        key = lambda offset, n: struct.pack(f"<II{rank + 1}Q", n, 0, *offset, 0)
        after = key([-(-d // c) * c for d, c in zip(dims, chunk)], 0)
        items, level = [(key(offset, n), at) for offset, at, n in chunks], 0
        while True:
            count, first, up = -(-len(items) // (2 * k)), self.pos, []
            for m in range(count):
                part = items[m * 2 * k:(m + 1) * 2 * k]
                last = m == count - 1
                b = struct.pack("<4sBBHQQ", b"TREE", 1, level, len(part), first + (m - 1) * size if m else _UNDEF, _UNDEF if last else first + (m + 1) * size)
                b += b"".join(q + struct.pack("<Q", at) for q, at in part) + (after if last else items[(m + 1) * 2 * k][0])
                up.append((part[0][0], self.put(b.ljust(size, b"\0"))))
            if count == 1:
                return up[0][1]
            items, level = up, level + 1

    def chunked(self, kind, dims, chunk, chunks, attrs):
        """chunks: [(offset, address, bytes)] in the order of their offsets. The fill value is -1."""
        n = int(kind[1])
        tree = self._btree(chunks, chunk, dims)
        layout = struct.pack("<BBBQ", 3, 2, len(dims) + 1, tree) + b"".join(struct.pack("<I", d) for d in list(chunk) + [n])
        filters = struct.pack("<BB6xHHHHI4xHHHHI4x", 1, 2, 2, 0, 1, 1, n, 1, 0, 1, 1, 6)
        return self.header([(1, _space(dims)), (3, _TYPE[kind]), (5, struct.pack("<BBBBI", 2, 3, 2, 1, n) + b"\xff" * n), (11, filters), (8, layout)] + attrs)

    def dimension_list(self, addresses):
        heap = b"".join(struct.pack("<HH4xQQ", m + 1, 1, 8, a) for m, a in enumerate(addresses))
        heap = struct.pack("<4sB3xQ", b"GCOL", 1, 4096) + heap + struct.pack("<HH4xQ", 0, 0, 4096 - 16 - len(heap))
        at = self.put(heap.ljust(4096, b"\0"))
        reference = bytes([0x17, 0, 0, 0, 8, 0, 0, 0])
        return _attribute("DIMENSION_LIST", struct.pack("<B3xI", 0x19, 16) + reference, _space([len(addresses)]),
                          b"".join(struct.pack("<IQI", 1, at, m + 1) for m in range(len(addresses))))

    def finish(self, links, attrs):
        """links: {name: header address}, at most 8."""
        names, heap, offset = sorted(links), bytes(8), {}
        for n in names:
            offset[n] = len(heap)
            heap += _pad(n.encode() + b"\0")
        data = self.put(heap)
        local = self.put(struct.pack("<4sIQQQ", b"HEAP", 0, len(heap), 1, data))
        node = struct.pack("<4sBxH", b"SNOD", 1, len(names)) + b"".join(struct.pack("<QQ24x", offset[n], links[n]) for n in names)
        symbols = self.put(node.ljust(8 + 40 * 8, b"\0"))
        tree = self.put(struct.pack("<4sBBHQQQQQ", b"TREE", 0, 0, 1, _UNDEF, _UNDEF, 0, symbols, offset[names[-1]]).ljust(24 + 32 * 8 + 33 * 8, b"\0"))
        root = self.header([(0x11, struct.pack("<QQ", tree, local))] + attrs)
        self.f.seek(0)
        self.f.write(b"\x89HDF\r\n\x1a\n" + struct.pack("<8BHHI", 0, 0, 0, 0, 0, 8, 8, 0, 4, 16, 0)
                     + struct.pack("<QQQQQQIIQQ", 0, _UNDEF, self.pos, _UNDEF, 0, root, 1, 0, tree, local))


_WGS84 = ('GEOGCS["WGS 84",DATUM["WGS_1984",SPHEROID["WGS 84",6378137,298.257223563,AUTHORITY["EPSG","7030"]],AUTHORITY["EPSG","6326"]],'
          'PRIMEM["Greenwich",0,AUTHORITY["EPSG","8901"]],UNIT["degree",0.0174532925199433,AUTHORITY["EPSG","9122"]],'
          'AXIS["Latitude",NORTH],AXIS["Longitude",EAST],AUTHORITY["EPSG","4326"]]')


def _each(work, items, tick):
    """work(item) for every item, on several threads, in order and with few results waiting."""
    n = max(2, min(8, os.cpu_count() or 2))
    pool, waiting, left, done = ThreadPoolExecutor(n), deque(), iter(items), 0
    try:
        for item in left:
            waiting.append((item, pool.submit(work, item)))
            if len(waiting) >= 2 * n:
                item, job = waiting.popleft()
                yield item, job.result()
                done += 1
                tick(done)
        while waiting:
            item, job = waiting.popleft()
            yield item, job.result()
            done += 1
            tick(done)
    finally:
        pool.shutdown(wait=True, cancel_futures=True)


def _netcdf(path, rec, order, day, b, step, zone, tick, keep):
    r, f, lag, a = REC[rec], step // 15, 4 * zone, _first_step(day, step, zone)
    n = (b - a) // f
    kind, size = ("i2" if f == 1 else "i4"), min(CHUNK, n)
    count, j1, i0 = -(-n // size), max(c[0] for c in order), min(c[1] for c in order)
    nj, ni = j1 - min(c[0] for c in order) + 1, max(c[1] for c in order) - i0 + 1  # rows run from north to south, as GDAL expects with a GeoTransform
    whole = rec != "mrg" and f == 1 and a == lag and b == r["nt"]

    def work(c):
        q = None if whole and not keep else values(rec, c, day, b, lag)
        if whole:
            return q, streams(rec, c)
        v = aggregate(q[a - day:], f)
        return q, [_packed(v, m, size) for m in range(count)]

    with open(path, "wb") as out, contextlib.closing(_each(work, order, tick)) as jobs:
        h, chunks = H5(out), []
        for c, (q, packed) in jobs:
            chunks += [((m * size, j1 - c[0], c[1] - i0), h.put(s), len(s)) for m, s in enumerate(packed)]
            if keep:
                keep(c, q)
        chunks.sort()

        def along_time(dtype, v, attrs):
            return h.chunked(dtype, [n], [size], [((m * size,), h.put(s), len(s)) for m, s in enumerate(_packed(v, m, size) for m in range(count))], attrs)

        def scale(name, number, extra):
            return [_text("CLASS", "DIMENSION_SCALE"), _text("NAME", name), _number("_Netcdf4Dimid", "i4", number, True)] + extra

        minutes = ((a + np.arange(n, dtype=np.int64) * f) * 15 + r["day0"] * 1440).astype("<i4")
        times = along_time("i4", minutes, scale("time", 0, [_text("units", "minutes since 1999-01-01 00:00:00" + (f" +{zone:02d}:00" if zone else "")), _text("calendar", "proleptic_gregorian"), _text("standard_name", "time"), _text("axis", "T")]))
        lat = h.contiguous("f8", [nj], (j1 - np.arange(nj) - 900) / 10, scale("lat", 1, [_text("units", "degrees_north"), _text("standard_name", "latitude"), _text("axis", "Y")]))
        lon = h.contiguous("f8", [ni], (i0 + np.arange(ni)) / 10, scale("lon", 2, [_text("units", "degrees_east"), _text("standard_name", "longitude"), _text("axis", "X")]))
        rain = h.chunked(kind, [n, nj, ni], [size, 1, 1], chunks, [
            h.dimension_list([times, lat, lon]), _number("_Netcdf4Coordinates", "i4", [0, 1, 2]), _number("_FillValue", kind, -1),
            _number("scale_factor", "f8", 0.01 if f == 1 else 0.0025), _number("add_offset", "f8", 0), _text("units", "mm h-1" if f == 1 else "mm"),
            _text("long_name", {15: "Precipitation rate", 60: "Hourly precipitation", 1440: "Daily precipitation"}[step]), _text("grid_mapping", "crs"),
            _text("cell_methods", "time: point" if f == 1 else "time: sum"), _text("comment", note(step, zone))])
        # GeoTransform lets GDAL (terra, QGIS) place a file that has a single row or column of cells
        crs = h.contiguous("i4", [], 0, [_text("grid_mapping_name", "latitude_longitude"), _number("semi_major_axis", "f8", 6378137, True), _number("inverse_flattening", "f8", 298.257223563, True),
                                         _text("spatial_ref", _WGS84), _text("GeoTransform", f"{(i0 - 0.5) / 10} 0.1 0 {(j1 - 899.5) / 10} 0 -0.1")])
        links = dict(time=times, lat=lat, lon=lon, crs=crs, precipitation=rain)
        if rec == "mrg":  # the source is the same for every cell, so it is stored once per time step
            links["source_flag"] = along_time("i1", flags(a - lag, n, f), [
                h.dimension_list([times]), _number("_Netcdf4Coordinates", "i4", [0]), _number("_FillValue", "i1", -1),
                _text("long_name", "Record that the values of this time step come from"), _number("flag_values", "i1", [1, 2, 3]), _text("flag_meanings", " ".join(FLAG[1:]))])
        h.finish(links, [_text("Conventions", "CF-1.8"), _text("title", r["name"] + " precipitation, selected cells in Greece"), _text("source", LICENCE), _text("license", "CC BY 4.0"),
                         _text("comment", "Values rounded to 0.01 mm/h from the original float32. Cells that were not selected are missing."), _text("history", COPY + (" " + MERGE if rec == "mrg" else ""))])


# ---------- CSV ----------
def num(x):
    """The shortest text of a number, with at most 4 decimals."""
    s = f"{x:.4f}".rstrip("0").rstrip(".")
    return "0" if s == "-0" else s


def _texts(v, unit):
    """Text of each value of v (integers in units of `unit`); missing values are empty."""
    u, at = np.unique(v, return_inverse=True)
    return np.array(["" if x < 0 else num(x * unit) for x in u.tolist()], object)[at.reshape(-1)].tolist()


def _csv(path, rec, order, day, b, step, zone, tick, keep):
    r, f, lag, a = REC[rec], step // 15, 4 * zone, _first_step(day, step, zone)
    n, columns = (b - a) // f, {}

    def work(c):
        q = values(rec, c, day, b, lag)
        return q, aggregate(q[a - day:], f)

    with contextlib.closing(_each(work, order, tick)) as jobs:
        for c, (q, v) in jobs:
            columns[c] = v
            if keep:
                keep(c, q)
    names = sorted(columns, key=lambda c: (-c[0], c[1]))  # north to south, west to east
    merged, t0 = rec == "mrg", (START + r["day0"]).astype("M8[m]")
    source = flags(a - lag, n, f) if merged else None
    with open(path, "w", encoding="ascii", newline="") as out:
        out.write((f"time_utc_plus_{zone}," if zone else "time_utc,") + ("source," if merged else "") + ",".join(f"{(j - 900) / 10:.1f}N_{i / 10:.1f}E" for j, i in names) + "\n")
        rows = max(256, 1_000_000 // len(names))  # lines held in memory at once
        for k in range(0, n, rows):
            e = min(n, k + rows)
            stamp = np.datetime_as_string(t0 + (a + np.arange(k, e) * f) * 15, unit="m").astype("S16").view("u1").reshape(-1, 16).copy()
            stamp[:, 10] = 32  # a space instead of the T
            table = [stamp.view("S16").ravel().astype("U16").tolist()]
            if merged:
                table.append([FLAG[x] for x in source[k:e].tolist()])
            table += [_texts(columns[c][k:e], 0.01 if f == 1 else 0.0025) for c in names]
            out.write("\n".join(map(",".join, zip(*table))) + "\n")


# ---------- one save ----------
def _retry(action, *args):
    """Dropbox or a virus scanner can hold a new file for a moment."""
    for k in range(30):
        try:
            return action(*args)
        except PermissionError:
            if k == 29:
                raise
            time.sleep(0.1)


def _readme(rec, count, a, b, step, zone, fmt, with_maxima, name):
    r, merged, Z = REC[rec], rec == "mrg", zone_name(zone)
    start = rec != "nrt" and zone and not a  # the missing first 2 h are part of the period
    t0 = (START + r["day0"]).astype("M8[m]")
    lines = [f"{r['name']} ({r['long']}) precipitation for {count} cell(s) in Greece", "",
             f"Period: {t0 + _first_step(a, step, zone) * 15} to {t0 + b * 15 - step} {Z} (time stamps" + (", Athens winter time all year, without summer time)" if zone else ")"),
             "Values: " + ("mm/h. " if step == 15 else "mm. ") + note(step, zone),
             "Missing values: " + ("_FillValue" if fmt == "nc" else "empty") + ". " + (
                 f"NRT starts at 2016-01-01 {7 + zone:02d}:45 {Z} and this copy ends on 2026-12-22." if rec == "nrt"
                 else f"Only the first day, because the record starts at 1999-01-01 02:00 {Z}." if start and step == 1440 else "There are none in this record.")]
    if merged:
        lines += ["", MERGE, "Source of each value: " + ("variable source_flag, 1 = LR_adjusted, 2 = NRT, 3 = both" if fmt == "nc" else "column source, LR_adjusted, NRT or both")
                  + '. "both" marks a total or a year that spans the change on 2016-01-01.', ""]
    lines += ["Grid: 0.1 degree. lat and lon are the cell centres. cells.csv gives the mean annual depth over the complete years of the record" + (", here years in UTC." if zone else "."),
              "Rounding: 0.01 mm/h, applied to the original float32 rates" + (", and again after the adjustment." if merged else ".")]
    if with_maxima:
        lines += [f"Annual maxima: depths in mm from sliding windows over the 15-min rates, for complete calendar years ({Z}). A window counts in the year in which it ends. "
                  "The 15-min depth is one rate times 0.25 h. Missing steps count as zero" + (", here the first 2 h of 1999." if start else ".")]
    lines += [""]
    if fmt == "nc":
        lines += ["In R:", f'  library(ncdf4); d <- nc_open("{name}.nc")', '  p <- ncvar_get(d, "precipitation")  # for several cells: lon, lat, time',
                  '  t <- as.POSIXct("1999-01-01", tz = "' + (f"Etc/GMT-{zone}" if zone else "UTC") + '") + 60 * ncvar_get(d, "time")' + (f"  # R writes {Z} as Etc/GMT-{zone}" if zone else "")]
        if zone:
            lines += [f"The time units in the file carry the offset +{zone:02d}:00. terra and CDO show {Z}; xarray and stars convert the times to UTC."]
        lines += ["terra makes a layer of every time step, so use it for daily files or short periods.", ""]
    lines += ["Limits stated by Google: experimental product; rates capped at 75 mm/h, which can clip convective peaks; weaker skill over high mountains; " + r["caveat"] + ".", "",
              LICENCE, "https://developers.google.com/weathernext/guides/pardig",
              "The values were rounded and repackaged" + (", and LR was adjusted to NRT" if merged else "") + "; Google does not endorse this version.", ""]
    return "\r\n".join(lines)


def build(folder, rec, chosen, a, b, step, fmt, with_maxima, name, progress=lambda done, total: None, zone=2):
    """Write the data, cells.csv, README.txt and, if asked, annual_maxima_mm.csv into a new folder inside `folder`.
    chosen: grid indices [(lat index, lon index)]; a, b: steps from the start of the record, on whole days of the zone.
    zone: 2 for UTC+2 all year (Athens winter time) or 0 for UTC.
    Returns the new folder and the size of its files. Nothing stays behind if this fails."""
    known = cells()
    order = sorted({tuple(c) for c in chosen}, key=lambda c: (c[0] // 5, c[1] // 5, c))
    if rec not in REC or step not in NOTE or fmt not in ("nc", "csv") or zone not in ZONES:
        raise ValueError("Unknown record, time step, file type or time zone")
    if not order or any(c not in known for c in order):
        raise ValueError("Select at least one Greek land cell")
    if a % DAY or b % DAY or not 0 <= a < b <= REC[rec]["nt"]:
        raise ValueError("The period is outside the record")
    if fmt == "csv" and (b - a) // (step // 15) * len(order) > 1e8:
        raise ValueError("This is too much for one CSV")
    name = re.sub(r"[^A-Za-z0-9_.-]", "_", name).strip(".")[:120] or "pardig"
    os.makedirs(folder, exist_ok=True)
    k, target = 1, os.path.join(folder, name)
    while True:  # never write over an earlier save
        try:
            os.mkdir(target)
            break
        except FileExistsError:
            k += 1
            target = os.path.join(folder, f"{name}_{k}")
    try:
        rows, merged = [], rec == "mrg"

        def keep(c, q):
            for y in maxima(q, a, rec):
                s = _year_step(rec, y["year"])
                source = [FLAG[flags(s - 4 * zone, 1, _year_step(rec, y["year"] + 1) - s)[0]]] if merged else []
                rows.append((-c[0], c[1], y["year"], ",".join([num((c[0] - 900) / 10), num(c[1] / 10), str(y["year"])] + source + [f"{(y['total'] + 20) // 40 / 10:.1f}"]
                                                             + [f"{(v + 2) // 4 / 100:.2f}" for v in y["depth"]])))

        part = os.path.join(target, f"~{name}.tmp")  # Dropbox skips names like this
        (_netcdf if fmt == "nc" else _csv)(part, rec, order, a, b, step, zone, lambda done: progress(done, len(order)), keep if with_maxima else None)
        _retry(os.replace, part, os.path.join(target, f"{name}.{fmt}"))
        text, listed = {}, sorted(order, key=lambda c: (-c[0], c[1]))
        col = REC[rec]["col"] + 1  # cells() puts the row number first
        text["cells.csv"] = "lat,lon,mean_annual_mm,max_rate_mm_h\n" + "".join(
            f"{num((c[0] - 900) / 10)},{num(c[1] / 10)},{num(known[c][col])},{num(known[c][col + 2] / 100)}\n" for c in listed)
        if with_maxima:
            text["annual_maxima_mm.csv"] = "lat,lon,year," + ("source," if merged else "") + "annual_total," + ",".join(DUR_NAME) + "\n" + "".join(r[3] + "\n" for r in sorted(rows))
        text["README.txt"] = _readme(rec, len(order), a, b, step, zone, fmt, with_maxima, name)
        for n, s in text.items():
            with open(os.path.join(target, n), "w", encoding="ascii", newline="") as f:
                f.write(s)
        return target, sum(os.path.getsize(os.path.join(target, n)) for n in os.listdir(target))
    except BaseException:
        shutil.rmtree(target, ignore_errors=True)
        raise
