"""python pipeline/test_mapper.py : made-up surfaces, for finding bugs only."""
import base64
import numpy as np
import shapely
from mapper import encode, measure_green, plane_slope


def decode(base, z, shape):
    d = np.frombuffer(base64.b64decode(z), 'i1').reshape(shape).astype(int)
    return (base + np.cumsum(d[:, 0])[:, None] + np.c_[np.zeros(shape[0], int), np.cumsum(d[:, 1:], 1)]) / 100


r, c = np.mgrid[0:30, 0:30]
hill = (100 + 0.03 * c - 0.04 * r).astype('float32')        # rises 3% east and 4% north
s, d = plane_slope(hill)
assert np.allclose(s[5:-5, 5:-5], 5, atol=1e-2)
assert np.allclose(d[5:-5, 5:-5], 180 + np.degrees(np.arctan2(3, 4)), atol=0.2)   # downhill is south-west
rng = np.random.default_rng(1)
p = (50 + np.cumsum(rng.normal(0, .05, (40, 33)), 1)).astype('float32')
base, z = encode(p)
assert np.abs(decode(base, z, p.shape) - p).max() <= 0.0051
cliff = p.copy(); cliff[:, 20:] += 3
base, z = encode(cliff)
assert np.abs(decode(base, z, p.shape) - cliff)[:, :20].max() <= 0.0051      # clipping never corrupts cells before the step
g = measure_green(np.tile(hill, (3, 3)), 1000, 2090, shapely.box(1008, 2068, 1024, 2084))
assert abs(g['s'][0] - 5) < 0.05 and g['g']['x'] == 10040
print('ok')
