"""python test_fill.py : what may and may not be added to a drawn course (made-up shapes)."""
import json, os, sys, tempfile
import shapely
from shapely.affinity import translate
from shapely.geometry import LineString, Point, mapping
import fill, holes as H
F = H.Frame(-80, 35); u = lambda x, y: (-80 + x / (111320 * 0.8192), 35 + y / 110940)          # metres -> lon/lat near enough
disc = lambda x, y, r=12: shapely.Polygon([u(*c) for c in Point(x, y).buffer(r).exterior.coords])
drawn = [('green', 'g1', disc(0, 400), {}), ('tee', 't1', disc(0, 0, 6), {}), ('bunker', 'b1', disc(300, 0, 15), {})]
lines = [LineString([u(0, 0), u(0, 400)]), LineString([u(100, 0), u(100, 350)])]                 # the second has no green
with tempfile.TemporaryDirectory() as d:
    spots = [(3, 402, .95), (20, 400, .95), (300, 0, .95), (500, 0, .95), (600, 0, .3), (104, 352, .3)]   # on a drawn green; touching it; on a drawn bunker; clear and sure; clear but unsure; unsure at the bare line
    fs = [dict(type='Feature', geometry=mapping(disc(x, y)), properties={'class': 'green', 'confidence': c, 'kind': 'hole', 'held_back': c < .5}) for x, y, c in spots]
    p = f'{d}/a.geojson'; json.dump(dict(type='FeatureCollection', meta={}, features=fs), open(p, 'w')); c = fill.finds(p)
    add = [f for f in fill.new(drawn, lines, c) if fill.keep(f[3], .6, .1)]; at = {round((f[2].centroid.x + 80) * 91190) for f in add}
    assert at == {500, 104}, at
    json.dump(dict(type='FeatureCollection', features=[dict(type='Feature', geometry=mapping(f[2]), properties={'class': 'green', 'confidence': f[3]['confidence'], 'held_back': False}) for f in add]), open(p, 'w'))
    r = H.read_found(p); m = H.merge_found(drawn, r); assert {f[1] for f in r} == {f[1] for f in add} and m[:3] == drawn and len(m) == 5 and all(f[1][0] == 'x' for f in m[3:])
print('ok')
