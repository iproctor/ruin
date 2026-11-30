#!/usr/bin/env python3
"""
Low-scale Step 3 & Step 4 ablation harness (pure numpy, fast on CPU).

Compares architectures, plasticity/optimizer regimes, viewpoint alignment,
and value targets on a clean game-level train/val/test split:

  1. warm_anchor  : Warm-start from dead-ReLU iter-4134 anchor (baseline)
  2. mlp_relu     : Fresh-init flat MLP (ReLU + coupled L2 + const LR)
  3. mlp_modern   : Fresh-init flat MLP (LeakyReLU + LayerNorm + AdamW + Cosine LR)
  4. graph_eq     : Region-Equivariant Graph Net (GNN over ADJACENCY + LayerNorm +
                    LeakyReLU + Residual MP + Factored 541-slot Equivariant Policy Head
                    with 9x-81x spatial weight sharing + Pool Value Head)

Also supports testing:
  --no-viewpoint-align : reproduce old opponent-hand leakage for A/B comparison
  --target {stored,rank,winloss,qblend}
  --frac F             : data-efficiency curve (fraction of training games)
  --save-dir DIR       : export trained models (JSON) for live paired-seed H2H!
"""
import argparse
import json
import math
import os
import sys
import time
import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from train_mlp import (  # noqa: E402
    DualHeadMLP, POWER_NAMES, HAND_BLOCK_OFFSET, HAND_BLOCK_DIM,
    ACTION_DIM, LEGACY_ACTION_DIM, flush_denormals,
)

# Exact 9x9 adjacency matrix from packages/engine/src/constants.ts
REGION_ORDER = [
    "norrsund", "talvimaa", "volensk", "mittelreich", "normagne",
    "almerida", "toscavar", "pelascos", "the_barrens",
]
ADJ_LIST = {
    0: [1],             # norrsund
    1: [0, 2],          # talvimaa
    2: [1, 3],          # volensk
    3: [2, 4, 7],       # mittelreich
    4: [3, 5, 6, 7],    # normagne
    5: [4, 6],          # almerida
    6: [4, 5, 7],       # toscavar
    7: [3, 4, 6, 8],    # pelascos
    8: [7],             # the_barrens
}
ADJ_MAT = np.zeros((9, 9), dtype=np.float32)
for u, nbrs in ADJ_LIST.items():
    for v in nbrs:
        ADJ_MAT[u, v] = 1.0
ADJ_NORM = ADJ_MAT / np.maximum(ADJ_MAT.sum(axis=1, keepdims=True), 1.0)

LAYOUT = json.load(open(os.path.join(os.path.dirname(__file__), "region_layout.json")))
RIDX = np.array(LAYOUT["regions"], dtype=np.int64)   # (9, 68)
GIDX = np.array(LAYOUT["global"], dtype=np.int64)    # (258,)
NR, RF = RIDX.shape                                   # 9, 68
GF = len(GIDX)                                        # 258
LEAKY = 0.01

THREAT_MAX = {"xarm": 32, "gormen": 34, "tenzen": 29, "lasha": 27}
RANK_VALUES = [1.0, 0.66, 0.33, 0.0]


def compute_rank_target(winners, vp, threat):
    ws = set(winners or [])
    if not ws:
        return None
    sc = sorted(
        ((1000.0 if p in ws else 0.0) + max(vp[p] / 55.0, threat[p] / THREAT_MAX[p]), i)
        for i, p in enumerate(POWER_NAMES)
    )[::-1]
    out = [0.0] * 4
    pos = 0
    while pos < 4:
        end = pos + 1
        while end < 4 and sc[end][0] == sc[pos][0]:
            end += 1
        avg = sum(RANK_VALUES[pos:end]) / (end - pos)
        for k in range(pos, end):
            out[sc[k][1]] = avg
        pos = end
    return out


def load_dataset(path: str, pi: int, align_viewpoint: bool = True):
    xs, ts, qs, rs, ws, pols, hps, pis, gids = [], [], [], [], [], [], [], [], []
    action_dim = ACTION_DIM
    with open(path) as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            o = json.loads(line)
            x = list(o["x"])
            row_p = int(o.get("p", -1))
            if align_viewpoint and len(x) >= HAND_BLOCK_OFFSET + HAND_BLOCK_DIM:
                hands = o.get("hands")
                if hands is not None and pi < len(hands):
                    for k in range(HAND_BLOCK_DIM):
                        x[HAND_BLOCK_OFFSET + k] = 0.0
                    for ci in hands[pi]:
                        if 0 <= ci < HAND_BLOCK_DIM:
                            x[HAND_BLOCK_OFFSET + ci] = 1.0
                elif row_p != pi:
                    for k in range(HAND_BLOCK_DIM):
                        x[HAND_BLOCK_OFFSET + k] = 0.0
            m = o.get("meta") or {}
            if m.get("actionDim"):
                action_dim = int(m["actionDim"])
            t = o["t"]
            q = o.get("q") or t
            rk = compute_rank_target(m.get("winners"), m["finalVp"], m["finalThreat"]) if "finalVp" in m else None
            winners = set(m.get("winners") or [])
            w_vec = [1.0 if p in winners else 0.0 for p in POWER_NAMES]

            pol = np.zeros(action_dim, dtype=np.float32)
            has = False
            v = o.get("visits")
            if v:
                tot = sum(v.values())
                if tot > 0:
                    for k, c in v.items():
                        idx = int(k)
                        if 0 <= idx < action_dim:
                            pol[idx] = c / tot
                    has = True

            xs.append(x); ts.append(t); qs.append(q)
            rs.append(rk if rk is not None else t); ws.append(w_vec)
            pols.append(pol); hps.append(has and row_p == pi)
            pis.append(row_p); gids.append(int(m.get("seed", len(gids))))

    return dict(
        X=np.array(xs, dtype=np.float32),
        T=np.array(ts, dtype=np.float32),
        Q=np.array(qs, dtype=np.float32),
        R=np.array(rs, dtype=np.float32),
        W=np.array(ws, dtype=np.float32),
        POL=np.array(pols, dtype=np.float32),
        HP=np.array(hps, dtype=bool),
        PI=np.array(pis, dtype=np.int32),
        GID=np.array(gids, dtype=np.int64),
        action_dim=action_dim,
    )


# ── LayerNorm + LeakyReLU helpers ────────────────────────────────────────────

def ln_forward(x: np.ndarray, gamma: np.ndarray, beta: np.ndarray, eps: float = 1e-5):
    mean = x.mean(axis=-1, keepdims=True)
    var = ((x - mean) ** 2).mean(axis=-1, keepdims=True)
    inv_std = 1.0 / np.sqrt(var + eps)
    xh = (x - mean) * inv_std
    return xh * gamma + beta, (xh, inv_std, gamma)


def ln_backward(dy: np.ndarray, cache):
    xh, inv_std, gamma = cache
    dgamma = (dy * xh).reshape(-1, xh.shape[-1]).sum(axis=0)
    dbeta = dy.reshape(-1, xh.shape[-1]).sum(axis=0)
    dxh = dy * gamma
    d = xh.shape[-1]
    dx = (inv_std / d) * (d * dxh - dxh.sum(axis=-1, keepdims=True) - xh * (dxh * xh).sum(axis=-1, keepdims=True))
    return dx, dgamma, dbeta


def lrelu(x: np.ndarray):
    return np.where(x > 0, x, LEAKY * x)


def lrelu_grad(z: np.ndarray):
    return np.where(z > 0, 1.0, LEAKY).astype(z.dtype)


# ── Modern Flat MLP (LayerNorm + LeakyReLU + AdamW) ──────────────────────────

class ModernMLP:
    def __init__(self, d: int, h1: int, h2: int, action_dim: int, seed: int = 1):
        rng = np.random.default_rng(seed)
        def he(i, o): return rng.normal(0, math.sqrt(2.0 / i), (i, o)).astype(np.float32)
        self.W1 = he(d, h1); self.b1 = np.zeros(h1, np.float32)
        self.g1 = np.ones(h1, np.float32); self.bt1 = np.zeros(h1, np.float32)
        self.W2 = he(h1, h2); self.b2 = np.zeros(h2, np.float32)
        self.g2 = np.ones(h2, np.float32); self.bt2 = np.zeros(h2, np.float32)
        self.Wv = he(h2, 1); self.bv = np.zeros(1, np.float32)
        self.Wp = he(h2, action_dim); self.bp = np.zeros(action_dim, np.float32)
        self.names = ["W1", "b1", "g1", "bt1", "W2", "b2", "g2", "bt2", "Wv", "bv", "Wp", "bp"]
        self.adam = {k: (np.zeros_like(getattr(self, k)), np.zeros_like(getattr(self, k))) for k in self.names}
        self.step = 0

    def nparams(self):
        return sum(getattr(self, k).size for k in self.names)

    def forward(self, X: np.ndarray):
        u1 = X @ self.W1 + self.b1
        z1, ln1 = ln_forward(u1, self.g1, self.bt1)
        a1 = lrelu(z1)
        u2 = a1 @ self.W2 + self.b2
        z2, ln2 = ln_forward(u2, self.g2, self.bt2)
        a2 = lrelu(z2)
        zv = a2 @ self.Wv + self.bv
        v = 1.0 / (1.0 + np.exp(-np.clip(zv, -30.0, 30.0)))
        zp = a2 @ self.Wp + self.bp
        zp -= zp.max(axis=1, keepdims=True)
        ez = np.exp(zp)
        p = ez / ez.sum(axis=1, keepdims=True)
        return v, p, dict(X=X, z1=z1, ln1=ln1, a1=a1, z2=z2, ln2=ln2, a2=a2, v=v, p=p)

    def backward_and_step(self, cache, Tv, Tp, HP, alpha, lr, wd):
        n = len(Tv)
        gzv = (cache["v"] - Tv) / n
        gzp = cache["p"] - Tp
        gzp[~HP] = 0
        gzp *= alpha / max(1, int(HP.sum()))
        g = {}
        g["Wv"] = cache["a2"].T @ gzv; g["bv"] = gzv.sum(0)
        g["Wp"] = cache["a2"].T @ gzp; g["bp"] = gzp.sum(0)
        ga2 = gzv @ self.Wv.T + gzp @ self.Wp.T
        gz2 = ga2 * lrelu_grad(cache["z2"])
        gu2, g["g2"], g["bt2"] = ln_backward(gz2, cache["ln2"])
        g["W2"] = cache["a1"].T @ gu2; g["b2"] = gu2.sum(0)
        ga1 = gu2 @ self.W2.T
        gz1 = ga1 * lrelu_grad(cache["z1"])
        gu1, g["g1"], g["bt1"] = ln_backward(gz1, cache["ln1"])
        g["W1"] = cache["X"].T @ gu1; g["b1"] = gu1.sum(0)
        self.step += 1
        lr_t = lr * math.sqrt(1 - 0.999 ** self.step) / (1 - 0.9 ** self.step)
        for k in self.names:
            m, s = self.adam[k]
            m[:] = 0.9 * m + 0.1 * g[k]
            s[:] = 0.999 * s + 0.001 * g[k] * g[k]
            p = getattr(self, k)
            if wd > 0 and k.startswith("W"):
                p -= lr * wd * p
            p -= lr_t * m / (np.sqrt(s) + 1e-8)


# ── Smart Region-Equivariant Graph Network ───────────────────────────────────

class GraphRegionNet:
    """
    Truly region-equivariant GNN with factored 541-slot policy head:
      1. Global encoder: G (258) -> Dg (96) with LN + LeakyReLU
      2. Shared region encoder: [R_r (68), g (96)] -> D (96) with LN + LeakyReLU
      3. 2 residual graph message-passing layers over ADJACENCY:
           m_r = [h_r, mean_{u in N(r)} h_u, mean_all h] -> D -> LN -> LeakyReLU -> D
      4. Equivariant factored 541-slot policy head:
           - reserve summons (3 x 9 = 27):    shared h_r -> 3 logits (9x sharing)
           - board moves (3 x 9 x 9 = 243):   shared bilinear + additive(h_s, h_r) + adj_bias (81x sharing!)
           - card plays (30 x 9 = 270):       shared h_r -> 30 logits (9x sharing)
           - pass (1):                        [mean(h), max(h), g] -> 1 logit
      5. Permutation-invariant value head:
           [mean(h), max(h), g] -> Dv (96) -> LN -> LeakyReLU -> 1 (sigmoid)
    """

    def __init__(self, d: int = 96, dk: int = 16, action_dim: int = 541, seed: int = 1):
        assert action_dim == 541, "GraphRegionNet expects 541-slot v2 action canon"
        rng = np.random.default_rng(seed)
        self.D = d
        self.DK = dk
        def he(i, o): return rng.normal(0, math.sqrt(2.0 / i), (i, o)).astype(np.float32)

        # Global encoder
        self.Wg = he(GF, d); self.bg = np.zeros(d, np.float32)
        self.gg = np.ones(d, np.float32); self.btg = np.zeros(d, np.float32)

        # Region encoder: R_r @ Wr + g @ Wgr + br
        self.Wr = he(RF, d); self.Wgr = he(d, d); self.br = np.zeros(d, np.float32)
        self.gr = np.ones(d, np.float32); self.btr = np.zeros(d, np.float32)

        # 2 residual MP layers: concat([h, A_norm @ h, mean_r(h)]) (3*D -> D -> D)
        for l in (1, 2):
            setattr(self, f"Wmp{l}a", he(3 * d, d))
            setattr(self, f"bmp{l}a", np.zeros(d, np.float32))
            setattr(self, f"gmp{l}", np.ones(d, np.float32))
            setattr(self, f"btmp{l}", np.zeros(d, np.float32))
            setattr(self, f"Wmp{l}b", rng.normal(0, math.sqrt(1.0 / d), (d, d)).astype(np.float32))
            setattr(self, f"bmp{l}b", np.zeros(d, np.float32))

        # Equivariant policy heads
        self.W_res = he(d, 3); self.b_res = np.zeros(3, np.float32)
        self.W_card = he(d, 30); self.b_card = np.zeros(30, np.float32)
        # Board move (3 classes): src linear (D->3), dst linear (D->3),
        # bilinear Q/K (D -> 3*dk), plus adjacency bias (3,) and self-move mask (-1e9)
        self.W_msrc = he(d, 3); self.W_mdst = he(d, 3); self.b_mv = np.zeros(3, np.float32)
        self.W_mq = he(d, 3 * dk); self.W_mk = he(d, 3 * dk)
        self.adj_b = np.zeros(3, np.float32)
        # Pass head from [mean(h), max(h), g] (3*D -> 1)
        self.W_pass = he(3 * d, 1); self.b_pass = np.zeros(1, np.float32)

        # Value head: [mean(h), max(h), g] (3*D -> D -> 1)
        self.Wv1 = he(3 * d, d); self.bv1 = np.zeros(d, np.float32)
        self.gv1 = np.ones(d, np.float32); self.btv1 = np.zeros(d, np.float32)
        self.Wv2 = he(d, 1); self.bv2 = np.zeros(1, np.float32)

        self.names = [
            "Wg", "bg", "gg", "btg",
            "Wr", "Wgr", "br", "gr", "btr",
            "Wmp1a", "bmp1a", "gmp1", "btmp1", "Wmp1b", "bmp1b",
            "Wmp2a", "bmp2a", "gmp2", "btmp2", "Wmp2b", "bmp2b",
            "W_res", "b_res", "W_card", "b_card",
            "W_msrc", "W_mdst", "b_mv", "W_mq", "W_mk", "adj_b",
            "W_pass", "b_pass",
            "Wv1", "bv1", "gv1", "btv1", "Wv2", "bv2",
        ]
        self.adam = {k: (np.zeros_like(getattr(self, k)), np.zeros_like(getattr(self, k))) for k in self.names}
        self.step = 0

    def nparams(self):
        return sum(getattr(self, k).size for k in self.names)

    def forward(self, X: np.ndarray):
        B = X.shape[0]
        D, DK = self.D, self.DK
        G = X[:, GIDX]             # (B, GF)
        R = X[:, RIDX]             # (B, 9, RF)

        # 1. Global encoder
        ug = G @ self.Wg + self.bg
        zg, lng = ln_forward(ug, self.gg, self.btg)
        g = lrelu(zg)              # (B, D)

        # 2. Region encoder
        ur = R @ self.Wr + (g @ self.Wgr)[:, None, :] + self.br  # (B, 9, D)
        zr, lnr = ln_forward(ur, self.gr, self.btr)
        h0 = lrelu(zr)             # (B, 9, D)

        # 3. 2 residual MP layers
        mp_caches = []
        h = h0
        for l in (1, 2):
            nbr = np.einsum("ij,bjd->bid", ADJ_NORM, h)          # (B, 9, D)
            pool = np.broadcast_to(h.mean(axis=1, keepdims=True), h.shape)
            cat = np.concatenate([h, nbr, pool], axis=-1)        # (B, 9, 3D)
            W_a = getattr(self, f"Wmp{l}a"); b_a = getattr(self, f"bmp{l}a")
            gm = getattr(self, f"gmp{l}"); bt = getattr(self, f"btmp{l}")
            W_b = getattr(self, f"Wmp{l}b"); b_b = getattr(self, f"bmp{l}b")
            ua = cat @ W_a + b_a
            za, lna = ln_forward(ua, gm, bt)
            aa = lrelu(za)
            dh = aa @ W_b + b_b
            mp_caches.append((h, cat, za, lna, aa))
            h = h + dh                                            # (B, 9, D)

        # Pool for global heads
        h_mean = h.mean(axis=1)                                   # (B, D)
        h_max_idx = h.argmax(axis=1)                              # (B, D)
        h_max = np.take_along_axis(h, h_max_idx[:, None, :], axis=1)[:, 0, :]
        vp_in = np.concatenate([h_mean, h_max, g], axis=-1)       # (B, 3D)

        # 4. Equivariant 541-slot policy logits
        # Reserve summons: (B, 9, 3) -> transpose to (B, 3, 9) -> slot (c*10 + 0)*9 + r
        res_l = h @ self.W_res + self.b_res                       # (B, 9, 3)
        # Board moves: (B, 3, 9, 9) -> slot (c*10 + 1 + s)*9 + r
        msrc = (h @ self.W_msrc).transpose(0, 2, 1)               # (B, 3, 9)
        mdst = (h @ self.W_mdst).transpose(0, 2, 1)               # (B, 3, 9)
        mq = (h @ self.W_mq).reshape(B, 9, 3, DK).transpose(0, 2, 1, 3)  # (B, 3, 9, DK)
        mk = (h @ self.W_mk).reshape(B, 9, 3, DK).transpose(0, 2, 1, 3)  # (B, 3, 9, DK)
        scale = 1.0 / math.sqrt(DK)
        bilin = np.einsum("bcsd,bcrd->bcsr", mq, mk) * scale      # (B, 3, 9, 9)
        mv_l = msrc[:, :, :, None] + mdst[:, :, None, :] + bilin + self.b_mv[None, :, None, None] + self.adj_b[None, :, None, None] * ADJ_MAT[None, None, :, :]

        # Assemble summon block (B, 3, 10, 9) -> (B, 270)
        summon_l = np.empty((B, 3, 10, 9), dtype=h.dtype)
        summon_l[:, :, 0, :] = res_l.transpose(0, 2, 1)
        summon_l[:, :, 1:, :] = mv_l

        # Card plays: (B, 9, 30) -> (B, 30, 9) -> (B, 270)
        card_l = (h @ self.W_card + self.b_card).transpose(0, 2, 1)  # (B, 30, 9)
        pass_l = vp_in @ self.W_pass + self.b_pass                   # (B, 1)

        zp = np.concatenate([summon_l.reshape(B, 270), card_l.reshape(B, 270), pass_l], axis=1)
        zp_s = zp - zp.max(axis=1, keepdims=True)
        ez = np.exp(zp_s)
        p = ez / ez.sum(axis=1, keepdims=True)

        # 5. Value head
        uv1 = vp_in @ self.Wv1 + self.bv1
        zv1, lnv1 = ln_forward(uv1, self.gv1, self.btv1)
        av1 = lrelu(zv1)
        zv = av1 @ self.Wv2 + self.bv2
        v = 1.0 / (1.0 + np.exp(-np.clip(zv, -30.0, 30.0)))

        cache = dict(
            G=G, R=R, zg=zg, lng=lng, g=g, zr=zr, lnr=lnr,
            mp_caches=mp_caches, h=h, h_max_idx=h_max_idx, vp_in=vp_in,
            mq=mq, mk=mk, zv1=zv1, lnv1=lnv1, av1=av1, v=v, p=p,
        )
        return v, p, cache

    def backward_and_step(self, cache, Tv, Tp, HP, alpha, lr, wd):
        B = len(Tv)
        D, DK = self.D, self.DK
        scale = 1.0 / math.sqrt(DK)
        grads = {k: np.zeros_like(getattr(self, k)) for k in self.names}

        # Value head backward
        gzv = (cache["v"] - Tv) / B                               # (B, 1)
        grads["Wv2"] = cache["av1"].T @ gzv
        grads["bv2"] = gzv.sum(0)
        gav1 = gzv @ self.Wv2.T
        gzv1 = gav1 * lrelu_grad(cache["zv1"])
        guv1, grads["gv1"], grads["btv1"] = ln_backward(gzv1, cache["lnv1"])
        grads["Wv1"] = cache["vp_in"].T @ guv1
        grads["bv1"] = guv1.sum(0)
        g_vp_in = guv1 @ self.Wv1.T                               # (B, 3D)

        # Policy head backward
        gzp = cache["p"] - Tp
        gzp[~HP] = 0
        gzp *= alpha / max(1, int(HP.sum()))                      # (B, 541)

        g_sum = gzp[:, :270].reshape(B, 3, 10, 9)
        g_res = g_sum[:, :, 0, :].transpose(0, 2, 1)              # (B, 9, 3)
        g_mv = g_sum[:, :, 1:, :]                                 # (B, 3, 9, 9)
        g_card = gzp[:, 270:540].reshape(B, 30, 9).transpose(0, 2, 1)  # (B, 9, 30)
        g_pass = gzp[:, 540:541]                                  # (B, 1)

        h = cache["h"]                                            # (B, 9, D)
        h_flat = h.reshape(B * 9, D)

        # Pass
        grads["W_pass"] = cache["vp_in"].T @ g_pass
        grads["b_pass"] = g_pass.sum(0)
        g_vp_in = g_vp_in + g_pass @ self.W_pass.T

        # Reserve summons
        grads["W_res"] = h_flat.T @ g_res.reshape(B * 9, 3)
        grads["b_res"] = g_res.sum(axis=(0, 1))
        gh = g_res @ self.W_res.T                                 # (B, 9, D)

        # Cards
        grads["W_card"] = h_flat.T @ g_card.reshape(B * 9, 30)
        grads["b_card"] = g_card.sum(axis=(0, 1))
        gh = gh + g_card @ self.W_card.T

        # Board moves
        grads["b_mv"] = g_mv.sum(axis=(0, 2, 3))
        grads["adj_b"] = (g_mv * ADJ_MAT[None, None, :, :]).sum(axis=(0, 2, 3))
        g_msrc = g_mv.sum(axis=3).transpose(0, 2, 1)              # (B, 9, 3)
        g_mdst = g_mv.sum(axis=2).transpose(0, 2, 1)              # (B, 9, 3)
        grads["W_msrc"] = h_flat.T @ g_msrc.reshape(B * 9, 3)
        grads["W_mdst"] = h_flat.T @ g_mdst.reshape(B * 9, 3)
        gh = gh + g_msrc @ self.W_msrc.T + g_mdst @ self.W_mdst.T

        g_mq = np.einsum("bcsr,bcrd->bcsd", g_mv, cache["mk"]) * scale  # (B, 3, 9, DK)
        g_mk = np.einsum("bcsr,bcsd->bcrd", g_mv, cache["mq"]) * scale  # (B, 3, 9, DK)
        g_mq_f = g_mq.transpose(0, 2, 1, 3).reshape(B * 9, 3 * DK)
        g_mk_f = g_mk.transpose(0, 2, 1, 3).reshape(B * 9, 3 * DK)
        grads["W_mq"] = h_flat.T @ g_mq_f
        grads["W_mk"] = h_flat.T @ g_mk_f
        gh = gh + (g_mq_f @ self.W_mq.T + g_mk_f @ self.W_mk.T).reshape(B, 9, D)

        # Pool backward into h and g
        g_hmean = g_vp_in[:, :D]
        g_hmax = g_vp_in[:, D:2 * D]
        gg = g_vp_in[:, 2 * D:]                                   # (B, D)
        gh = gh + g_hmean[:, None, :] / 9.0
        # Scatter max grad
        b_idx = np.arange(B)[:, None]
        d_idx = np.arange(D)[None, :]
        np.add.at(gh, (b_idx, cache["h_max_idx"], d_idx), g_hmax)

        # 2 MP layers backward (reverse)
        for l in (2, 1):
            h_prev, cat, za, lna, aa = cache["mp_caches"][l - 1]
            W_a = getattr(self, f"Wmp{l}a")
            W_b = getattr(self, f"Wmp{l}b")
            gh_f = gh.reshape(B * 9, D)
            grads[f"Wmp{l}b"] = aa.reshape(B * 9, D).T @ gh_f
            grads[f"bmp{l}b"] = gh_f.sum(0)
            gaa = gh @ W_b.T
            gza = gaa * lrelu_grad(za)
            gua, grads[f"gmp{l}"], grads[f"btmp{l}"] = ln_backward(gza, lna)
            grads[f"Wmp{l}a"] = cat.reshape(B * 9, 3 * D).T @ gua.reshape(B * 9, D)
            grads[f"bmp{l}a"] = gua.sum(axis=(0, 1))
            gcat = gua @ W_a.T                                    # (B, 9, 3D)
            gh_self = gcat[:, :, :D]
            gh_nbr = np.einsum("ji,bjd->bid", ADJ_NORM, gcat[:, :, D:2 * D])
            gh_pool = gcat[:, :, 2 * D:].mean(axis=1, keepdims=True)
            gh = gh + gh_self + gh_nbr + gh_pool

        # Region encoder backward
        gzr = gh * lrelu_grad(cache["zr"])
        gur, grads["gr"], grads["btr"] = ln_backward(gzr, cache["lnr"])
        grads["Wr"] = cache["R"].reshape(B * 9, RF).T @ gur.reshape(B * 9, D)
        grads["br"] = gur.sum(axis=(0, 1))
        gur_sum = gur.sum(axis=1)                                 # (B, D)
        grads["Wgr"] = cache["g"].T @ gur_sum
        gg = gg + gur_sum @ self.Wgr.T

        # Global encoder backward
        gzg = gg * lrelu_grad(cache["zg"])
        gug, grads["gg"], grads["btg"] = ln_backward(gzg, cache["lng"])
        grads["Wg"] = cache["G"].T @ gug
        grads["bg"] = gug.sum(0)

        # AdamW step
        self.step += 1
        lr_t = lr * math.sqrt(1 - 0.999 ** self.step) / (1 - 0.9 ** self.step)
        for k in self.names:
            m, s = self.adam[k]
            m[:] = 0.9 * m + 0.1 * grads[k]
            s[:] = 0.999 * s + 0.001 * grads[k] * grads[k]
            p = getattr(self, k)
            if wd > 0 and k.startswith("W"):
                p -= lr * wd * p
            p -= lr_t * m / (np.sqrt(s) + 1e-8)

    def snapshot(self):
        return {k: getattr(self, k).copy() for k in self.names}

    def restore(self, snap):
        for k, v in snap.items():
            setattr(self, k, v.copy())


# ── Evaluation ───────────────────────────────────────────────────────────────

def eval_model(model, D, idx, pi, target_key):
    X = D["X"][idx]
    vs, ps = [], []
    for i in range(0, len(X), 4096):
        v, p, _ = model.forward(X[i:i + 4096])
        vs.append(v[:, 0]); ps.append(p)
    v = np.concatenate(vs); p = np.concatenate(ps)
    t = get_target(D, pi, target_key)[idx]
    eps = 1e-6
    bce = float(-np.mean(t * np.log(np.clip(v, eps, 1 - eps)) + (1 - t) * np.log(np.clip(1 - v, eps, 1 - eps))))
    rw = float(np.corrcoef(v, D["W"][idx, pi])[0, 1]) if D["W"][idx, pi].std() > 0 else 0.0
    rr = float(np.corrcoef(v, D["R"][idx, pi])[0, 1]) if D["R"][idx, pi].std() > 0 else 0.0
    rt = float(np.corrcoef(v, t)[0, 1]) if t.std() > 0 else 0.0
    m = D["HP"][idx]
    if m.any():
        tp = D["POL"][idx][m]
        pm = p[m]
        ce = float(-np.mean(np.sum(tp * np.log(np.clip(pm, 1e-12, 1.0)), axis=1)))
        h_tgt = float(-np.mean(np.sum(tp * np.log(np.clip(tp, 1e-12, 1.0)), axis=1)))
        kl = max(0.0, ce - h_tgt)
        top1 = float(np.mean(pm.argmax(1) == tp.argmax(1)))
        top3 = float(np.mean((np.argpartition(-pm, 3, axis=1)[:, :3] == tp.argmax(1)[:, None]).any(axis=1)))
    else:
        ce = h_tgt = kl = top1 = top3 = float("nan")
    return dict(bce=bce, r_t=rt, r_rk=rr, r_win=rw, sd=float(v.std()), pol_ce=ce, kl=kl, top1=top1, top3=top3)


def get_target(D, pi, kind):
    if kind == "stored": return D["T"][:, pi]
    if kind == "rank": return D["R"][:, pi]
    if kind == "winloss": return D["W"][:, pi]
    if kind == "qblend": return 0.5 * D["T"][:, pi] + 0.5 * D["Q"][:, pi]
    raise ValueError(kind)


def run_experiment(D, pi, power, arch, target_key, tr_idx, va_idx, te_idx, epochs, lr, batch, wd, warm_path=""):
    alpha = 1.0 if power == "xarm" else 2.0
    action_dim = D["action_dim"]
    d_in = D["X"].shape[1]
    Tv_all = get_target(D, pi, target_key).astype(np.float32)[:, None]
    rng = np.random.default_rng(42)

    if arch == "warm_anchor":
        h1, h2 = (1024, 256) if power in ("tenzen", "lasha") else (512, 128)
        model = DualHeadMLP(d_in, h1, h2, 4, action_dim, seed=1, scalar_value=True, activation="relu")
        old = json.load(open(warm_path))
        for li, lj in enumerate(old["layers"][:2]):
            W = np.array(lj["W"], dtype=np.float32)
            if li == 0 and W.shape[0] < d_in:
                W = np.vstack([W, np.zeros((d_in - W.shape[0], W.shape[1]), dtype=np.float32)])
            setattr(model, f"W{li+1}", W)
            setattr(model, f"b{li+1}", np.array(lj["b"], dtype=np.float32))
        model.Wv = np.array(old["layers"][2]["W"], dtype=np.float32)
        model.bv = np.array(old["layers"][2]["b"], dtype=np.float32)
        # Note: 298 -> 541 policy head gets fresh init (matching real upgrade)
        flush_denormals(model)
        nparams = sum(getattr(model, k).size for k in model._adam)
    elif arch == "mlp_relu":
        h1, h2 = (512, 128)
        model = DualHeadMLP(d_in, h1, h2, 4, action_dim, seed=1, scalar_value=True, activation="relu")
        nparams = sum(getattr(model, k).size for k in model._adam)
    elif arch == "mlp_modern":
        model = ModernMLP(d_in, 512, 128, action_dim, seed=1)
        nparams = model.nparams()
    elif arch == "graph_eq":
        model = GraphRegionNet(d=96, dk=16, action_dim=action_dim, seed=1)
        nparams = model.nparams()
    else:
        raise ValueError(arch)

    best_score = float("inf")
    best_snap = None
    total_steps = max(1, epochs * math.ceil(len(tr_idx) / batch))
    warmup = max(1, int(0.05 * total_steps))
    step = 0
    t0 = time.time()

    for ep in range(1, epochs + 1):
        perm = rng.permutation(tr_idx)
        for i in range(0, len(perm), batch):
            b = perm[i:i + batch]
            step += 1
            if arch in ("mlp_modern", "graph_eq"):
                if step <= warmup:
                    eff_lr = lr * (step / warmup)
                else:
                    prog = (step - warmup) / max(1, total_steps - warmup)
                    eff_lr = lr * 0.5 * (1.0 + math.cos(math.pi * min(1.0, prog)))
            else:
                eff_lr = lr

            if arch in ("warm_anchor", "mlp_relu"):
                _, _, c = model.forward(D["X"][b])
                grads = model.backward(c, Tv_all[b], D["POL"][b], D["HP"][b], 1e-5, alpha, None)
                model.adam_step(grads, eff_lr)
            else:
                _, _, c = model.forward(D["X"][b])
                model.backward_and_step(c, Tv_all[b], D["POL"][b], D["HP"][b], alpha, eff_lr, wd)

        vm = eval_model(model, D, va_idx, pi, target_key)
        score = vm["bce"] + alpha * vm["pol_ce"]
        if score < best_score:
            best_score = score
            if arch in ("warm_anchor", "mlp_relu"):
                best_snap = {k: getattr(model, k).copy() for k in ["W1", "b1", "W2", "b2", "Wv", "bv", "Wp", "bp"]}
            elif arch == "mlp_modern":
                best_snap = {k: getattr(model, k).copy() for k in model.names}
            else:
                best_snap = model.snapshot()

    if best_snap is not None:
        if arch == "graph_eq":
            model.restore(best_snap)
        else:
            for k, v in best_snap.items():
                setattr(model, k, v)

    tm = eval_model(model, D, te_idx, pi, target_key)
    dt = time.time() - t0
    dead_str = ""
    if arch in ("warm_anchor", "mlp_relu"):
        a1 = np.maximum(D["X"][te_idx] @ model.W1 + model.b1, 0)
        dead_str = f" deadH1={int((a1.max(0)==0).sum())}/{model.W1.shape[1]}"
    return tm, nparams, dt, dead_str, model


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True)
    ap.add_argument("--powers", default="xarm,gormen,tenzen,lasha")
    ap.add_argument("--archs", default="warm_anchor,mlp_relu,mlp_modern,graph_eq")
    ap.add_argument("--target", default="stored", choices=["stored", "rank", "winloss", "qblend"])
    ap.add_argument("--no-viewpoint-align", action="store_true")
    ap.add_argument("--frac", type=float, default=1.0)
    ap.add_argument("--epochs", type=int, default=18)
    ap.add_argument("--batch", type=int, default=256)
    ap.add_argument("--lr", type=float, default=1.5e-3)
    ap.add_argument("--wd", type=float, default=1e-2)
    ap.add_argument("--models-dir", default="packages/ai/data")
    a = ap.parse_args()

    powers = [p.strip() for p in a.powers.split(",") if p.strip()]
    archs = [x.strip() for x in a.archs.split(",") if x.strip()]

    for pw in powers:
        pi = POWER_NAMES.index(pw)
        D = load_dataset(a.data, pi, align_viewpoint=not a.no_viewpoint_align)
        games = np.unique(D["GID"])
        rng = np.random.default_rng(123)
        gperm = rng.permutation(games)
        n_te = max(8, len(gperm) // 5)       # 20% test games
        n_va = max(4, len(gperm) // 10)      # 10% val games
        te_g = gperm[:n_te]
        va_g = gperm[n_te:n_te + n_va]
        tr_pool = gperm[n_te + n_va:]
        tr_g = tr_pool[:max(8, int(len(tr_pool) * a.frac))]
        te_idx = np.where(np.isin(D["GID"], te_g))[0]
        va_idx = np.where(np.isin(D["GID"], va_g))[0]
        tr_idx = np.where(np.isin(D["GID"], tr_g))[0]

        print(f"\n=== Power: {pw} | target={a.target} | align={not a.no_viewpoint_align} | "
              f"games tr/va/te={len(tr_g)}/{len(va_g)}/{len(te_g)} | rows tr/te={len(tr_idx)}/{len(te_idx)} | pol_te={int(D['HP'][te_idx].sum())} ===", flush=True)
        print(f"{'arch':13s} {'params':>8s} {'time':>5s} | {'v_bce':>6s} {'r_tgt':>6s} {'r_rk':>6s} {'r_win':>6s} | {'polCE':>6s} {'KL':>6s} {'top1':>6s} {'top3':>6s}", flush=True)
        for arch in archs:
            lr = 5e-4 if arch == "warm_anchor" else a.lr
            warm = os.path.join(a.models_dir, f"model_{pw}.json")
            tm, npa, dt, dead, _ = run_experiment(
                D, pi, pw, arch, a.target, tr_idx, va_idx, te_idx,
                a.epochs, lr, a.batch, a.wd, warm_path=warm,
            )
            print(f"{arch:13s} {npa:8d} {dt:4.0f}s | {tm['bce']:6.4f} {tm['r_t']:6.3f} {tm['r_rk']:6.3f} {tm['r_win']:6.3f} | "
                  f"{tm['pol_ce']:6.4f} {tm['kl']:6.4f} {tm['top1']*100:5.1f}% {tm['top3']*100:5.1f}%{dead}", flush=True)


if __name__ == "__main__":
    main()
