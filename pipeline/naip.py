"""Free NAIP aerial photos (public domain) through Microsoft's Planetary Computer. photo(bounds lon/lat) -> RGBN array."""
import os, threading, time, requests
os.environ.setdefault('GDAL_DISABLE_READDIR_ON_OPEN', 'EMPTY_DIR')
os.environ.setdefault('GDAL_HTTP_MAX_RETRY', '6'); os.environ.setdefault('GDAL_HTTP_RETRY_DELAY', '1')
import numpy as np, rasterio
from rasterio.vrt import WarpedVRT
from rasterio.transform import from_origin
API = 'https://planetarycomputer.microsoft.com/api/'
_tok, _lock = [None, 0], threading.Lock()


def token():
    with _lock:
        if time.time() > _tok[1]:
            r = requests.get(API + 'sas/v1/token/naip', timeout=60); r.raise_for_status()
            _tok[:] = [r.json()['token'], time.time() + 1500]
        return _tok[0]


def scenes(w, s, e, n):
    """Newest first: [(year, gsd, epsg, url)] covering any part of the box."""
    for k in range(6):
        r = requests.post(API + 'stac/v1/search', json={'collections': ['naip'], 'bbox': [w, s, e, n], 'limit': 100}, timeout=60)
        if r.status_code < 500 and r.status_code != 429:
            break
        time.sleep(2 ** k)
    r.raise_for_status()
    out = [(int(f['properties']['naip:year']), f['properties'].get('gsd'), f['properties'].get('proj:epsg') or f['properties'].get('proj:code'),
            f['assets']['image']['href'], f['bbox']) for f in r.json()['features']]
    return sorted(out, key=lambda x: -x[0])


def photo(epsg, x0, y0, x1, y1, lonlat, res=0.6, year=None):
    """uint8 (4,H,W) red green blue near-infrared on a north-up grid in `epsg`, and the years used."""
    W, H = round((x1 - x0) / res), round((y1 - y0) / res)
    out, years = np.zeros((4, H, W), 'uint8'), []
    sc = [s for s in scenes(*lonlat) if year is None or s[0] == year]
    for yr, _, _, u, _ in sc:
        gap = ~out.any(0)
        if gap.mean() < 0.002:
            break
        with rasterio.open(f'/vsicurl/{u}?{token()}') as src, WarpedVRT(src, crs=epsg, transform=from_origin(x0, y1, res, res), width=W, height=H, resampling=rasterio.enums.Resampling.bilinear) as v:
            a = v.read()
        if a.shape[0] < 4:
            a = np.concatenate([a, a[:1]])
        m = gap & a.any(0)
        if m.any():
            out[:, m] = a[:4, m]; years.append(yr)
    return out, years
