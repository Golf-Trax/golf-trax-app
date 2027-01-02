"""Course polygon -> green outlines with confidence, from public aerial photos and laser data only.

  python find.py course.geojson out.geojson                 a (Multi)Polygon / Feature / FeatureCollection in lon/lat
  python find.py --ids ids.txt --out DIR [--years 2]        many courses from courses.parquet, one file each
Output: FeatureCollection of polygons, EPSG:4326: green_id, confidence, kind, held_back; with --all also fairway, bunker, tee, water."""
import argparse, json, os, sys, time
import numpy as np, shapely
from shapely.geometry import mapping, shape
from pyproj import Transformer
import points as P, features as FE, infer as I, photos
F = P.DATA + '/'
MIN_SIZE = {'fairway': 300, 'bunker': 15, 'tee': 20, 'water': 60}


def find(polygon, net, years=2, use_laser=True, extras=False, choose=None):
    zone, bounds, _ = photos.grid(polygon)
    t = Transformer.from_crs(4326, 26900 + zone, always_xy=True); U = shapely.transform(polygon, lambda c: np.stack(t.transform(c[:, 0], c[:, 1]), 1))
    if max(bounds[2] - bounds[0], bounds[3] - bounds[1]) > 6000: return None, dict(err='too spread out')
    ph, yrs = photos.course_photos(polygon, years); meta = dict(photo_years=yrs, zone=zone); L = None
    if use_laser:
        try:
            r, m = P.course_rasters(polygon); meta.update({k: m.get(k) for k in ('project', 'year', 'density', 'err')})
            if r is not None: L = FE.feats(r, bounds, U)
        except (MemoryError, ValueError, OSError) as e: meta['laser_error'] = type(e).__name__
    if L is None:
        if ph is None: return None, dict(meta, err='no photos and no laser data')
        L = FE.blank(bounds, U)
    p = I.predict_years(net, ph, L); c = I.outlines(p, bounds); c = [q for q in c if q['poly'].distance(U) < 15]
    from select_greens import choose as pick
    out = (choose or pick)(c)
    back = lambda g: shapely.transform(g, lambda v: np.stack(t.transform(v[:, 0], v[:, 1], direction='INVERSE'), 1))
    fs = [dict(type='Feature', geometry=mapping(back(q['poly'].simplify(.15))), properties=dict(**{'class': 'green'}, green_id=f'g{i}', confidence=round(q['conf'], 3), kind=q.get('kind', 'hole'), held_back=bool(q['held']), area_m2=round(q['area']))) for i, q in enumerate(out, 1)]
    if extras:
        for k, name in enumerate(FE.CLASSES[1:], 1):
            for g in I.regions(p[k], bounds, MIN_SIZE[name]):
                fs.append(dict(type='Feature', geometry=mapping(back(g.simplify(.3))), properties={'class': name}))
    return dict(type='FeatureCollection', meta=meta, features=fs), meta


def main():
    a = argparse.ArgumentParser(); a.add_argument('files', nargs='*'); a.add_argument('--ids'); a.add_argument('--out'); a.add_argument('--model', default=F + 'model.pt'); a.add_argument('--years', type=int, default=2); a.add_argument('--no-laser', action='store_true'); a.add_argument('--all', action='store_true')
    o = a.parse_args(); net = I.load_model(o.model)
    if o.ids:
        import pandas as pd
        c = pd.read_parquet('/workspace/golfmap/data/courses.parquet', columns=['course_id', 'polygon']).set_index('course_id'); os.makedirs(o.out, exist_ok=True)
        jobs = [(shapely.from_wkb(c.polygon[i]), f'{o.out}/{i}.geojson') for i in open(o.ids).read().split()]
    else:
        j = json.load(open(o.files[0])); g = [f['geometry'] for f in j['features']] if j['type'] == 'FeatureCollection' else [j.get('geometry', j)]
        jobs = [(shapely.union_all([shape(x) for x in g]), o.files[1])]
    for g, path in jobs:
        if os.path.exists(path) and o.ids: continue
        t = time.time(); r, m = find(g, net, o.years, not o.no_laser, o.all)
        json.dump(r or dict(type='FeatureCollection', held_back=True, meta=m, features=[]), open(path, 'w'))
        print(os.path.basename(path), sum(f['properties']['class'] == 'green' for f in r['features']) if r else 0, 'greens', round(time.time() - t, 1), 's', json.dumps(m), flush=True)


if __name__ == '__main__':
    main()
