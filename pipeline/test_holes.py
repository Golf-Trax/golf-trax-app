"""python pipeline/test_holes.py : made-up courses, for finding bugs only."""
import json, os, tempfile
import numpy as np
import shapely
import holes as H

F = H.Frame(-80, 35)
box = lambda x, y, w, h: F.back(shapely.box(x - w / 2, y - h / 2, x + w / 2, y + h / 2))
ll = lambda *c: F.back(shapely.LineString(c))

green, box1, box2 = box(0, 400, 24, 24), box(0, 20, 8, 12), box(0, 60, 8, 12)
drawn = [('green', 'g1', green, {}), ('tee', 't1', box1, {}), ('tee', 't2', box2, {})]
found = [('tee', 'x1', box(1, 21, 9, 12), {}),            # the drawn box again
         ('tee', 'x2', box(2, -20, 8, 10), {}),           # the back tee nobody drew
         ('tee', 'x3', box(2, -19, 8, 10), {}),           # the same one twice
         ('tee', 'x4', box(0, 400, 8, 10), {}),           # on the green
         ('tee', 'x5', box(60, -25, 8, 10), {}),          # a neighbour's
         ('tee', 'x6', box(0, -30, 2, 2), {}),            # a speck
         ('green', 'x7', box(3, 402, 24, 24), {}), ('green', 'x8', box(200, 0, 24, 24), {})]
m = H.merge_found(drawn, found)
assert m[:3] == drawn and [f[1] for f in m[3:]] == ['x8', 'x2', 'x5'], [f[1] for f in m]
assert H.merge_found(drawn, []) == drawn and [f[1] for f in H.merge_found([], found)][:2] == ['x7', 'x8']

line = [(7, ll((0, 20), (0, 400)), {'ref': '4', 'par': '4'})]
def spots(feats, lines=line):
    C = H.Course(feats, -80, 35)
    h = H.from_lines(C, lines)[0]
    H.hole_tees(C, [h])
    return {C.T[t][0] if t is not None else None: p for t, p in H.tee_spots(C, h)}, [C.T[t][0] if t is not None else None for t, _ in H.tee_spots(C, h)]
a, _ = spots(drawn)
b, order = spots(m)
assert order == ['x2', 't1', 't2'] and all(np.allclose(a[k], b[k]) for k in a), (order, a, b)
# a line that starts behind every box stands in for a tee, until the finder sees the box there
back = [(7, ll((0, -22), (0, 400)), {'ref': '4', 'par': '4'})]
assert spots(drawn, back)[1] == [None, 't1', 't2'] and spots(m, back)[1] == ['x2', 't1', 't2']
# not when it is on another green, or too long for the par
assert spots(drawn + [('green', 'g2', box(0, -25, 20, 20), {})], back)[1] == ['t1', 't2']
assert None not in spots(drawn, [(7, ll((0, -22), (0, 400)), {'ref': '4', 'par': '3'})])[1]

with tempfile.TemporaryDirectory() as d:
    f = lambda k, g, **p: {'type': 'Feature', 'geometry': shapely.geometry.mapping(g), 'properties': {'class': k, **p}}
    json.dump({'type': 'FeatureCollection', 'features': [f('green', green, green_id='g1', confidence=.9, held_back=False), f('green', box1, confidence=.9, held_back=True),
               f('green', box2, confidence=.2), f('tee', box1), f('bunker', box2)]}, open(f'{d}/a.geojson', 'w'))
    json.dump({'type': 'FeatureCollection', 'held_back': True, 'features': []}, open(f'{d}/b.geojson', 'w'))
    r = H.read_found(f'{d}/a.geojson', 0.5)
    assert len(H.read_found(f'{d}/a.geojson')) == 3
    assert [x[0] for x in r] == ['green', 'tee'] and all(len(x[1]) == 8 for x in r) and H.read_found(f'{d}/b.geojson') == []
if os.path.exists(H.MODEL):
    assert H.infer([]) == [] and H.infer([('tee', 't', box1, {})]) == []
    assert H.infer([('green', 'g', green, {})])[0]['green_feature_id'] == 'g'                       # no tees, no fairways
    assert len(H.infer(r, final=os.path.exists(H.FINAL))) == 1
    assert len(H.infer(r + [('fairway', 'f', box(0, 200, 30, 300), {})])) == 1
print('ok')
