"""Cheap aerial views of one finished map: the whole course at 2.4 m and up to 9 greens at 0.6 m, from the newest photo and one about 8 years older.

grab(map_dict) -> dict of uint8 arrays. Green squares are 72 m (120 px), centred on the green."""
import os, sys, json
from concurrent.futures import ThreadPoolExecutor
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import numpy as np, rasterio, naip
from rasterio.vrt import WarpedVRT
from rasterio.transform import from_origin
from rasterio.windows import Window
from rasterio.enums import Resampling
from pyproj import Transformer

CHIP, FINE, WIDE, NG = 120, 0.6, 2.4, 9


def frame(m):
    """Box of the good greens (+120 m) in metres, and up to NG greens spread over them."""
    z, ox, oy = m['o']
    gs = [g for g in m['greens'] if 'd' not in g and not g.get('practice')] or [g for g in m['greens'] if 'd' not in g] or m['greens']
    c = np.array([[ox + g['c'][0] / 10, oy + g['c'][1] / 10] for g in gs])
    mid = np.median(c, 0); far = np.abs(c - mid).max(1) > 2000
    if far.any() and (~far).any():
        gs = [g for g, f in zip(gs, far) if not f]; c = c[~far]
    x0, y0 = c.min(0) - 120; x1, y1 = c.max(0) + 120
    pick = np.unique(np.linspace(0, len(gs) - 1, min(NG, len(gs))).round().astype(int))
    return 26900 + z, (x0, y0, x1, y1), c[pick], [gs[i] for i in pick]


def _read(epsg, box, centres, urls):
    x0, y0, x1, y1 = box
    W, H = int((x1 - x0) / WIDE) + 1, int((y1 - y0) / WIDE) + 1
    wide = np.zeros((4, H, W), 'uint8'); chips = np.zeros((len(centres), 4, CHIP, CHIP), 'uint8')
    for u in urls:
        if wide.any(0).mean() > .998 and chips.any(1).all():
            break
        with rasterio.open(f'/vsicurl/{u}?{naip.token()}') as s:
            with WarpedVRT(s, crs=epsg, transform=from_origin(x0, y1, WIDE, WIDE), width=W, height=H, resampling=Resampling.average) as v:
                a = v.read()
            a = a if len(a) >= 4 else np.concatenate([a, a[:1]])
            k = ~wide.any(0) & a[:4].any(0); wide[:, k] = a[:4][:, k]
            w, h = round((x1 - x0) / FINE), round((y1 - y0) / FINE)
            with WarpedVRT(s, crs=epsg, transform=from_origin(x0, y1, FINE, FINE), width=w, height=h, resampling=Resampling.bilinear) as v:
                for i, (cx, cy) in enumerate(centres):
                    if chips[i].any(0).mean() > .998:
                        continue
                    a = v.read(window=Window(round((cx - x0) / FINE) - CHIP // 2, round((y1 - cy) / FINE) - CHIP // 2, CHIP, CHIP))
                    a = a if len(a) >= 4 else np.concatenate([a, a[:1]])
                    k = ~chips[i].any(0) & a[:4].any(0); chips[i][:, k] = a[:4][:, k]
    return wide, chips


def grab(m, old=True):
    epsg, box, centres, gs = frame(m)
    w, s, e, n = Transformer.from_crs(epsg, 4326, always_xy=True).transform_bounds(*box)
    sc = naip.scenes(w, s, e, n)
    years = sorted({x[0] for x in sc}, reverse=True)
    out = {'box': np.array(box), 'epsg': epsg, 'centres': centres, 'years': np.array(years)}
    # newest year that really covers the course
    new = None
    for yr in years:
        wide, chips = _read(epsg, box, centres, [x[3] for x in sc if x[0] == yr])
        if wide.any(0).mean() > .9:
            new = yr; out.update(wide=wide, chips=chips, year=yr); break
    if new is None:
        return None
    if old:
        cand = sorted([y for y in years if y <= new - 4], key=lambda y: abs(new - y - 8))
        for yr in cand[:2]:
            wide, chips = _read(epsg, box, centres, [x[3] for x in sc if x[0] == yr])
            if wide.any(0).mean() > .9:
                out.update(wide_old=wide, chips_old=chips, year_old=yr); break
    return out


def outline(m, g):
    z, ox, oy = m['o']
    return np.array(g['p'], float).reshape(-1, 2) / 10 + [ox, oy]
