"""U-Net working at 1.2 m that takes 0.6 m photos (each 2 x 2 block as 16 channels) plus 6 height channels, and answers at 0.6 m."""
import torch, torch.nn as nn, torch.nn.functional as F
from model import Res


class Net(nn.Module):
    def __init__(s, c=22, w=(24, 48, 88, 136, 176), out=5):
        super().__init__()
        s.w = w; s.stem = nn.Sequential(nn.Conv2d(c, w[0] * 2, 3, padding=1, bias=False), nn.BatchNorm2d(w[0] * 2), nn.ReLU(), nn.Conv2d(w[0] * 2, w[0], 3, padding=1, bias=False), nn.BatchNorm2d(w[0]), nn.ReLU())
        s.e = nn.ModuleList([nn.Identity() if i == 0 else Res(w[i - 1], w[i]) for i in range(len(w))]); s.mid = Res(w[-1], w[-1], 2)
        s.u = nn.ModuleList([nn.Conv2d(w[i + 1], w[i], 1, bias=False) for i in range(len(w) - 1)]); s.d = nn.ModuleList([Res(w[i], w[i]) for i in range(len(w) - 1)])
        s.o = nn.Conv2d(w[0], out * 4, 3, padding=1); nn.init.constant_(s.o.bias, -3.)

    def forward(s, photo, dem):
        x = s.stem(torch.cat([F.pixel_unshuffle(photo, 2), dem], 1)); sk = []
        for i, e in enumerate(s.e):
            x = e(F.max_pool2d(x, 2) if i else x); sk.append(x)
        x = s.mid(x)
        for i in range(len(s.u) - 1, -1, -1):
            x = s.d[i](F.interpolate(s.u[i](x), scale_factor=2, mode='nearest') + sk[i])
        return F.pixel_shuffle(s.o(x), 2)


def warm(net, sd):
    """Copy what fits from the first model; narrower old layers fill the corner of the wider new ones."""
    new = net.state_dict(); n = 0
    for k, v in sd.items():
        if k in new and not k.startswith(('stem', 'o.')) and v.is_floating_point() and v.dim() == new[k].dim() and all(a <= b for a, b in zip(v.shape, new[k].shape)):
            new[k][tuple(slice(0, a) for a in v.shape)] = v; n += 1
    net.load_state_dict(new); return n
