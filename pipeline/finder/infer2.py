"""Run the 0.6 m model over a course: probabilities at 0.6 m, averaged over photo years."""
import numpy as np, torch
from net2 import Net
from prep import norm_photo


def load_model(path):
    sd = torch.load(path, map_location='cpu'); n = Net(); n.load_state_dict(sd['net']); return n.eval().to(memory_format=torch.channels_last)


@torch.no_grad()
def predict(net, photos, dem, coarse=False, no_dem=False, tile=384, pad=32, only=None):
    """photos: list of uint8 [4,2H,2W]; dem uint8 [6,H,W] -> uint8 probabilities [5,2H,2W] (255 = certain). only: bool [H,W], skip tiles outside it."""
    _, H, W = dem.shape; d = (dem[5].astype('f4') - 128) / 31 * 15; step = tile - 2 * pad; out = np.zeros((5, 2 * H, 2 * W), 'f4')
    if no_dem: dem = np.concatenate([np.full_like(dem[:5], 128), dem[5:]])
    pp = lambda a, k, v: np.pad(a, ((0, 0), (pad * k, (pad + tile) * k), (pad * k, (pad + tile) * k)), constant_values=v)
    D = pp(dem, 1, 128); D[5][D[5] == 128] = 35; near = d > -12
    if only is not None: near &= only
    for a in photos or [np.zeros((4, 2 * H, 2 * W), 'u1')]:
        P = pp(norm_photo(a, d), 2, 128)
        for r in range(0, H, step):
            for c in range(0, W, step):
                n = near[r:r + step, c:c + step]
                if not n.any(): continue
                # cut the tile down to what is needed, in multiples of 16
                rr, cc = np.where(n.any(1))[0], np.where(n.any(0))[0]; r0, r1, c0, c1 = r + rr[0], r + rr[-1] + 1, c + cc[0], c + cc[-1] + 1
                h, w = -(-(r1 - r0 + 2 * pad) // 16) * 16, -(-(c1 - c0 + 2 * pad) // 16) * 16
                p = (torch.from_numpy(P[:, 2 * r0:2 * (r0 + h), 2 * c0:2 * (c0 + w)].copy()).float()[None] - 128) / 31; q = (torch.from_numpy(D[:, r0:r0 + h, c0:c0 + w].copy()).float()[None] - 128) / 31
                if coarse: p = torch.nn.functional.avg_pool2d(p, 2).repeat_interleave(2, 2).repeat_interleave(2, 3)
                with torch.autocast('cpu', torch.bfloat16): o = net(p.contiguous(memory_format=torch.channels_last), q.contiguous(memory_format=torch.channels_last))
                out[:, 2 * r0:2 * r1, 2 * c0:2 * c1] += torch.sigmoid(o.float())[0, :, 2 * pad:2 * (pad + r1 - r0), 2 * pad:2 * (pad + c1 - c0)].numpy()
    return (out / max(len(photos), 1) * 255 + .5).astype('u1')
