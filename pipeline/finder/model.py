"""Small residual U-Net on 1 m inputs: 4 photo bands, then 15 laser channels (either group may be blank). 5 independent outputs (green, fairway, bunker, tee, water)."""
import torch, torch.nn as nn, torch.nn.functional as F


class Res(nn.Module):
    def __init__(s, i, o, d=1):
        super().__init__()
        s.a = nn.Conv2d(i, o, 3, padding=d, dilation=d, bias=False); s.n1 = nn.BatchNorm2d(o)
        s.b = nn.Conv2d(o, o, 3, padding=1, bias=False); s.n2 = nn.BatchNorm2d(o)
        s.k = nn.Conv2d(i, o, 1, bias=False) if i != o else nn.Identity()

    def forward(s, x):
        return F.relu(s.n2(s.b(F.relu(s.n1(s.a(x))))) + s.k(x))


class UNet(nn.Module):
    def __init__(s, c=19, w=(20, 40, 80, 128, 160), out=5):
        super().__init__()
        s.stem = nn.Sequential(nn.Conv2d(c, w[0], 3, padding=1, bias=False), nn.BatchNorm2d(w[0]), nn.ReLU())
        s.e = nn.ModuleList([Res(w[max(i - 1, 0)], w[i]) for i in range(len(w))])
        s.mid = Res(w[-1], w[-1], 2)
        s.u = nn.ModuleList([nn.Conv2d(w[i + 1], w[i], 1, bias=False) for i in range(len(w) - 1)])
        s.d = nn.ModuleList([Res(w[i], w[i]) for i in range(len(w) - 1)])
        s.o = nn.Conv2d(w[0], out, 1)
        nn.init.constant_(s.o.bias, -3.)

    def forward(s, x):
        x = s.stem(x); sk = []
        for i, e in enumerate(s.e):
            x = e(F.max_pool2d(x, 2) if i else x); sk.append(x)
        x = s.mid(x)
        for i in range(len(s.u) - 1, -1, -1):
            x = s.d[i](F.interpolate(s.u[i](x), scale_factor=2, mode='bilinear', align_corners=False) + sk[i])
        return s.o(x)


def to_input(u8):
    return (u8.float() - 128) / 31
