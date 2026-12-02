#!/usr/bin/env python3
"""
Region-Equivariant Graph Network (GraphRegionNet, v6 JSON format).

Architecture:
  1. Global encoder:  G (258) -> D (LayerNorm + LeakyReLU)
  2. Region encoder:  [R_r (68), g (D)] -> D per region r=0..8 (shared weights, LN + LeakyReLU)
  3. 2 residual graph message-passing layers over ADJACENCY:
       cat = [h_r, mean_{u in N(r)} h_u, mean_all(h)] (3D -> D -> LN + LeakyReLU -> D)
  4. Region-equivariant factored 541-slot policy head:
       - reserve summons (3 x 9 = 27):    shared h_r -> 3 logits (9x sharing)
       - board moves (3 x 9 x 9 = 243):   shared src + dst + bilinear(Q, K) + adj_bias (81x sharing)
       - card plays (30 x 9 = 270):       shared h_r -> 30 logits (9x sharing)
       - pass (1):                        [mean(h), max(h), g] -> 1 logit
  5. Permutation-invariant value head:
       [mean(h), max(h), g] -> D (LN + LeakyReLU) -> 1 (sigmoid)
"""
from __future__ import annotations

import json
import math
import os
import numpy as np

LEAKY_SLOPE = 0.01
GRAPH_ACTION_DIM = 541

# The 27 always-impossible self-move diagonal slots (c*10 + 1 + r)*9 + r
# where source region == destination region.
SELF_MOVE_DIAG_SLOTS = np.array(
    [(c * 10 + 1 + r) * 9 + r for c in range(3) for r in range(9)],
    dtype=np.int64,
)
VALID_ACTION_MASK = np.ones(GRAPH_ACTION_DIM, dtype=bool)
VALID_ACTION_MASK[SELF_MOVE_DIAG_SLOTS] = False

POLICY_PARAM_NAMES = frozenset({
    "W_res", "b_res", "W_card", "b_card",
    "W_msrc", "W_mdst", "b_mv", "W_mq", "W_mk", "adj_b",
    "W_pass", "b_pass",
})

# Exact 9x9 adjacency matrix from packages/engine/src/constants.ts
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
for _u, _nbrs in ADJ_LIST.items():
    for _v in _nbrs:
        ADJ_MAT[_u, _v] = 1.0
ADJ_NORM = ADJ_MAT / np.maximum(ADJ_MAT.sum(axis=1, keepdims=True), 1.0)


def load_region_layout() -> tuple[np.ndarray, np.ndarray]:
    layout_path = os.path.join(os.path.dirname(__file__), "ablate", "region_layout.json")
    layout = json.load(open(layout_path))
    return (
        np.array(layout["regions"], dtype=np.int64),
        np.array(layout["global"], dtype=np.int64),
    )


def _ln_forward(x: np.ndarray, gamma: np.ndarray, beta: np.ndarray, eps: float = 1e-5):
    mean = x.mean(axis=-1, keepdims=True)
    var = ((x - mean) ** 2).mean(axis=-1, keepdims=True)
    inv_std = 1.0 / np.sqrt(var + eps)
    xh = (x - mean) * inv_std
    return xh * gamma + beta, (xh, inv_std, gamma)


def _ln_backward(dy: np.ndarray, cache):
    xh, inv_std, gamma = cache
    dgamma = (dy * xh).reshape(-1, xh.shape[-1]).sum(axis=0)
    dbeta = dy.reshape(-1, xh.shape[-1]).sum(axis=0)
    dxh = dy * gamma
    d = xh.shape[-1]
    dx = (inv_std / d) * (
        d * dxh
        - dxh.sum(axis=-1, keepdims=True)
        - xh * (dxh * xh).sum(axis=-1, keepdims=True)
    )
    return dx, dgamma, dbeta


def _lrelu(x: np.ndarray) -> np.ndarray:
    return np.where(x > 0, x, LEAKY_SLOPE * x)


def _lrelu_grad(z: np.ndarray) -> np.ndarray:
    return np.where(z > 0, 1.0, LEAKY_SLOPE).astype(z.dtype)


class GraphRegionNet:
    PARAM_NAMES = [
        "Wg", "bg", "gg", "btg",
        "Wr", "Wgr", "br", "gr", "btr",
        "Wmp1a", "bmp1a", "gmp1", "btmp1", "Wmp1b", "bmp1b",
        "Wmp2a", "bmp2a", "gmp2", "btmp2", "Wmp2b", "bmp2b",
        "W_res", "b_res", "W_card", "b_card",
        "W_msrc", "W_mdst", "b_mv", "W_mq", "W_mk", "adj_b",
        "W_pass", "b_pass",
        "Wv1", "bv1", "gv1", "btv1", "Wv2", "bv2",
    ]

    def __init__(
        self,
        d: int = 96,
        dk: int = 16,
        feature_dim: int = 870,
        action_dim: int = GRAPH_ACTION_DIM,
        seed: int = 1,
        ridx: np.ndarray | None = None,
        gidx: np.ndarray | None = None,
    ) -> None:
        if action_dim != GRAPH_ACTION_DIM:
            raise ValueError(f"GraphRegionNet requires action_dim={GRAPH_ACTION_DIM}, got {action_dim}")
        if ridx is None or gidx is None:
            ridx, gidx = load_region_layout()
        # If feature_dim > layout max, append extra columns to global indices
        layout_max = max(int(ridx.max()), int(gidx.max())) + 1
        if feature_dim > layout_max:
            extra = np.arange(layout_max, feature_dim, dtype=np.int64)
            gidx = np.concatenate([gidx, extra])
        elif feature_dim < layout_max:
            raise ValueError(f"GraphRegionNet feature_dim {feature_dim} < layout_max {layout_max}")

        self.ridx = ridx
        self.gidx = gidx
        self.nr, self.rf = ridx.shape
        self.gf = len(gidx)
        self.feature_dim = feature_dim
        self.action_dim = action_dim
        self.D = d
        self.DK = dk
        self.scalar_value = True
        self.multi_policy = False
        self.policy_hidden = 0

        rng = np.random.default_rng(seed)
        def he(i, o): return rng.normal(0, math.sqrt(2.0 / i), (i, o)).astype(np.float32)

        self.Wg = he(self.gf, d); self.bg = np.zeros(d, np.float32)
        self.gg = np.ones(d, np.float32); self.btg = np.zeros(d, np.float32)

        self.Wr = he(self.rf, d); self.Wgr = he(d, d); self.br = np.zeros(d, np.float32)
        self.gr = np.ones(d, np.float32); self.btr = np.zeros(d, np.float32)

        for l in (1, 2):
            setattr(self, f"Wmp{l}a", he(3 * d, d))
            setattr(self, f"bmp{l}a", np.zeros(d, np.float32))
            setattr(self, f"gmp{l}", np.ones(d, np.float32))
            setattr(self, f"btmp{l}", np.zeros(d, np.float32))
            setattr(self, f"Wmp{l}b", rng.normal(0, math.sqrt(1.0 / d), (d, d)).astype(np.float32))
            setattr(self, f"bmp{l}b", np.zeros(d, np.float32))

        self.W_res = he(d, 3); self.b_res = np.zeros(3, np.float32)
        self.W_card = he(d, 30); self.b_card = np.zeros(30, np.float32)
        self.W_msrc = he(d, 3); self.W_mdst = he(d, 3); self.b_mv = np.zeros(3, np.float32)
        self.W_mq = he(d, 3 * dk); self.W_mk = he(d, 3 * dk)
        self.adj_b = np.zeros(3, np.float32)
        self.W_pass = he(3 * d, 1); self.b_pass = np.zeros(1, np.float32)

        self.Wv1 = he(3 * d, d); self.bv1 = np.zeros(d, np.float32)
        self.gv1 = np.ones(d, np.float32); self.btv1 = np.zeros(d, np.float32)
        self.Wv2 = he(d, 1); self.bv2 = np.zeros(1, np.float32)

        self._adam = {k: (np.zeros_like(getattr(self, k)), np.zeros_like(getattr(self, k))) for k in self.PARAM_NAMES}
        self._param_step = {k: 0 for k in self.PARAM_NAMES}
        self._step = 0

    def nparams(self) -> int:
        return sum(getattr(self, k).size for k in self.PARAM_NAMES)

    def forward(self, X: np.ndarray, legal_mask: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray, dict]:
        B = X.shape[0]
        D, DK = self.D, self.DK
        G = X[:, self.gidx]
        R = X[:, self.ridx]

        ug = G @ self.Wg + self.bg
        zg, lng = _ln_forward(ug, self.gg, self.btg)
        g = _lrelu(zg)

        ur = R @ self.Wr + (g @ self.Wgr)[:, None, :] + self.br
        zr, lnr = _ln_forward(ur, self.gr, self.btr)
        h = _lrelu(zr)

        mp_caches = []
        for l in (1, 2):
            nbr = np.einsum("ij,bjd->bid", ADJ_NORM, h)
            pool = np.broadcast_to(h.mean(axis=1, keepdims=True), h.shape)
            cat = np.concatenate([h, nbr, pool], axis=-1)
            W_a = getattr(self, f"Wmp{l}a"); b_a = getattr(self, f"bmp{l}a")
            gm = getattr(self, f"gmp{l}"); bt = getattr(self, f"btmp{l}")
            W_b = getattr(self, f"Wmp{l}b"); b_b = getattr(self, f"bmp{l}b")
            ua = cat @ W_a + b_a
            za, lna = _ln_forward(ua, gm, bt)
            aa = _lrelu(za)
            dh = aa @ W_b + b_b
            mp_caches.append((h, cat, za, lna, aa))
            h = h + dh

        h_mean = h.mean(axis=1)
        h_max_idx = h.argmax(axis=1)
        h_max = np.take_along_axis(h, h_max_idx[:, None, :], axis=1)[:, 0, :]
        vp_in = np.concatenate([h_mean, h_max, g], axis=-1)

        res_l = h @ self.W_res + self.b_res
        msrc = (h @ self.W_msrc).transpose(0, 2, 1)
        mdst = (h @ self.W_mdst).transpose(0, 2, 1)
        mq = (h @ self.W_mq).reshape(B, 9, 3, DK).transpose(0, 2, 1, 3)
        mk = (h @ self.W_mk).reshape(B, 9, 3, DK).transpose(0, 2, 1, 3)
        scale = 1.0 / math.sqrt(DK)
        bilin = np.einsum("bcsd,bcrd->bcsr", mq, mk) * scale
        mv_l = (
            msrc[:, :, :, None]
            + mdst[:, :, None, :]
            + bilin
            + self.b_mv[None, :, None, None]
            + self.adj_b[None, :, None, None] * ADJ_MAT[None, None, :, :]
        )

        summon_l = np.empty((B, 3, 10, 9), dtype=h.dtype)
        summon_l[:, :, 0, :] = res_l.transpose(0, 2, 1)
        summon_l[:, :, 1:, :] = mv_l

        card_l = (h @ self.W_card + self.b_card).transpose(0, 2, 1)
        pass_l = vp_in @ self.W_pass + self.b_pass

        zp = np.concatenate([summon_l.reshape(B, 270), card_l.reshape(B, 270), pass_l], axis=1)
        if legal_mask is not None:
            zp_masked = np.where(legal_mask, zp, -1e9)
            zp_s = zp_masked - zp_masked.max(axis=1, keepdims=True)
            ez = np.where(legal_mask, np.exp(zp_s), 0.0)
            p = ez / np.maximum(ez.sum(axis=1, keepdims=True), 1e-12)
        else:
            zp_s = zp - zp.max(axis=1, keepdims=True)
            ez = np.exp(zp_s)
            p = ez / ez.sum(axis=1, keepdims=True)

        uv1 = vp_in @ self.Wv1 + self.bv1
        zv1, lnv1 = _ln_forward(uv1, self.gv1, self.btv1)
        av1 = _lrelu(zv1)
        zv = av1 @ self.Wv2 + self.bv2
        v = 1.0 / (1.0 + np.exp(-np.clip(zv, -30.0, 30.0)))

        cache = dict(
            G=G, R=R, zg=zg, lng=lng, g=g, zr=zr, lnr=lnr,
            mp_caches=mp_caches, h=h, h_max_idx=h_max_idx, vp_in=vp_in,
            mq=mq, mk=mk, zv1=zv1, lnv1=lnv1, av1=av1, v=v, p=p,
            legal_mask=legal_mask,
        )
        return v, p, cache

    def backward(
        self,
        cache: dict,
        T_value: np.ndarray,
        T_policy: np.ndarray,
        policy_mask: np.ndarray,
        l2: float,
        policy_alpha: float,
        sample_weights: np.ndarray | None = None,
        policy_denom: float | None = None,
    ) -> dict:
        B = len(T_value)
        D, DK = self.D, self.DK
        scale = 1.0 / math.sqrt(DK)
        grads = {k: np.zeros_like(getattr(self, k)) for k in self.PARAM_NAMES}

        gzv = (cache["v"] - T_value) / B
        if sample_weights is not None:
            gzv = gzv * sample_weights[:, None]
        grads["Wv2"] = cache["av1"].T @ gzv
        grads["bv2"] = gzv.sum(0)
        gav1 = gzv @ self.Wv2.T
        gzv1 = gav1 * _lrelu_grad(cache["zv1"])
        guv1, grads["gv1"], grads["btv1"] = _ln_backward(gzv1, cache["lnv1"])
        grads["Wv1"] = cache["vp_in"].T @ guv1
        grads["bv1"] = guv1.sum(0)
        g_vp_in = guv1 @ self.Wv1.T

        gzp = cache["p"] - T_policy
        legal_mask = cache.get("legal_mask")
        if legal_mask is not None:
            gzp = np.where(legal_mask, gzp, 0.0)
        gzp[~policy_mask] = 0.0
        n_pol = int(policy_mask.sum())
        denom = float(policy_denom) if (policy_denom is not None and policy_denom > 0.0) else float(max(1, n_pol))
        gzp *= policy_alpha / denom

        g_sum = gzp[:, :270].reshape(B, 3, 10, 9)
        g_res = g_sum[:, :, 0, :].transpose(0, 2, 1)
        g_mv = g_sum[:, :, 1:, :]
        g_card = gzp[:, 270:540].reshape(B, 30, 9).transpose(0, 2, 1)
        g_pass = gzp[:, 540:541]

        h = cache["h"]
        h_flat = h.reshape(B * 9, D)

        grads["W_pass"] = cache["vp_in"].T @ g_pass
        grads["b_pass"] = g_pass.sum(0)
        g_vp_in = g_vp_in + g_pass @ self.W_pass.T

        grads["W_res"] = h_flat.T @ g_res.reshape(B * 9, 3)
        grads["b_res"] = g_res.sum(axis=(0, 1))
        gh = g_res @ self.W_res.T

        grads["W_card"] = h_flat.T @ g_card.reshape(B * 9, 30)
        grads["b_card"] = g_card.sum(axis=(0, 1))
        gh = gh + g_card @ self.W_card.T

        grads["b_mv"] = g_mv.sum(axis=(0, 2, 3))
        grads["adj_b"] = (g_mv * ADJ_MAT[None, None, :, :]).sum(axis=(0, 2, 3))
        g_msrc = g_mv.sum(axis=3).transpose(0, 2, 1)
        g_mdst = g_mv.sum(axis=2).transpose(0, 2, 1)
        grads["W_msrc"] = h_flat.T @ g_msrc.reshape(B * 9, 3)
        grads["W_mdst"] = h_flat.T @ g_mdst.reshape(B * 9, 3)
        gh = gh + g_msrc @ self.W_msrc.T + g_mdst @ self.W_mdst.T

        g_mq = np.einsum("bcsr,bcrd->bcsd", g_mv, cache["mk"]) * scale
        g_mk = np.einsum("bcsr,bcsd->bcrd", g_mv, cache["mq"]) * scale
        g_mq_f = g_mq.transpose(0, 2, 1, 3).reshape(B * 9, 3 * DK)
        g_mk_f = g_mk.transpose(0, 2, 1, 3).reshape(B * 9, 3 * DK)
        grads["W_mq"] = h_flat.T @ g_mq_f
        grads["W_mk"] = h_flat.T @ g_mk_f
        gh = gh + (g_mq_f @ self.W_mq.T + g_mk_f @ self.W_mk.T).reshape(B, 9, D)

        g_hmean = g_vp_in[:, :D]
        g_hmax = g_vp_in[:, D:2 * D]
        gg = g_vp_in[:, 2 * D:]
        gh = gh + g_hmean[:, None, :] / 9.0
        b_idx = np.arange(B)[:, None]
        d_idx = np.arange(D)[None, :]
        np.add.at(gh, (b_idx, cache["h_max_idx"], d_idx), g_hmax)

        for l in (2, 1):
            _, cat, za, lna, aa = cache["mp_caches"][l - 1]
            W_a = getattr(self, f"Wmp{l}a")
            W_b = getattr(self, f"Wmp{l}b")
            gh_f = gh.reshape(B * 9, D)
            grads[f"Wmp{l}b"] = aa.reshape(B * 9, D).T @ gh_f
            grads[f"bmp{l}b"] = gh_f.sum(0)
            gaa = gh @ W_b.T
            gza = gaa * _lrelu_grad(za)
            gua, grads[f"gmp{l}"], grads[f"btmp{l}"] = _ln_backward(gza, lna)
            grads[f"Wmp{l}a"] = cat.reshape(B * 9, 3 * D).T @ gua.reshape(B * 9, D)
            grads[f"bmp{l}a"] = gua.sum(axis=(0, 1))
            gcat = gua @ W_a.T
            gh_self = gcat[:, :, :D]
            gh_nbr = np.einsum("ji,bjd->bid", ADJ_NORM, gcat[:, :, D:2 * D])
            gh_pool = gcat[:, :, 2 * D:].mean(axis=1, keepdims=True)
            gh = gh + gh_self + gh_nbr + gh_pool

        gzr = gh * _lrelu_grad(cache["zr"])
        gur, grads["gr"], grads["btr"] = _ln_backward(gzr, cache["lnr"])
        grads["Wr"] = cache["R"].reshape(B * 9, self.rf).T @ gur.reshape(B * 9, D)
        grads["br"] = gur.sum(axis=(0, 1))
        gur_sum = gur.sum(axis=1)
        grads["Wgr"] = cache["g"].T @ gur_sum
        gg = gg + gur_sum @ self.Wgr.T

        gzg = gg * _lrelu_grad(cache["zg"])
        gug, grads["gg"], grads["btg"] = _ln_backward(gzg, cache["lng"])
        grads["Wg"] = cache["G"].T @ gug
        grads["bg"] = gug.sum(0)

        if l2 > 0.0:
            for k in self.PARAM_NAMES:
                if k.startswith("W") and k != "Wv2":
                    grads[k] = grads[k] + l2 * getattr(self, k)

        return grads

    def adam_step(
        self,
        grads: dict,
        lr: float,
        beta1: float = 0.9,
        beta2: float = 0.999,
        eps: float = 1e-8,
        weight_decay: float = 0.0,
        has_policy_grad: bool = True,
    ) -> None:
        self._step += 1
        for name in self.PARAM_NAMES:
            # On mini-batches with 0 policy rows, skip updating policy-only
            # parameters so AdamW doesn't decay them without gradient signal.
            if not has_policy_grad and name in POLICY_PARAM_NAMES:
                continue
            self._param_step[name] += 1
            t = self._param_step[name]
            lr_t = lr * math.sqrt(1 - beta2 ** t) / (1 - beta1 ** t)
            g = grads[name]
            m, v = self._adam[name]
            m[:] = beta1 * m + (1 - beta1) * g
            v[:] = beta2 * v + (1 - beta2) * (g * g)
            p = getattr(self, name)
            # Exclude scalar value output projection Wv2 (96x1) from weight decay
            # so AdamW regularizes trunk/policy without compressing value-head sigma.
            if weight_decay > 0.0 and name.startswith("W") and name != "Wv2":
                p -= lr * weight_decay * p
            p -= lr_t * m / (np.sqrt(v) + eps)

    def snapshot(self) -> dict:
        return {k: getattr(self, k).copy() for k in self.PARAM_NAMES}

    def load_warm_start(self, obj: dict) -> bool:
        if obj.get("version") != 6 or obj.get("type") != "graph_region":
            return False
        if int(obj.get("D", -1)) != self.D or int(obj.get("DK", -1)) != self.DK:
            return False
        w = obj.get("weights") or {}
        staged: dict[str, np.ndarray] = {}
        for k in self.PARAM_NAMES:
            if k not in w:
                return False
            arr = np.array(w[k], dtype=np.float32)
            cur = getattr(self, k)
            if k == "Wg" and arr.shape[1] == cur.shape[1] and arr.shape[0] < cur.shape[0]:
                pad = np.zeros((cur.shape[0] - arr.shape[0], arr.shape[1]), dtype=np.float32)
                arr = np.vstack([arr, pad])
            if arr.shape != cur.shape:
                return False
            staged[k] = arr
        for k, arr in staged.items():
            setattr(self, k, arr)
            self._adam[k] = (np.zeros_like(arr), np.zeros_like(arr))
            self._param_step[k] = 0
        self._step = 0
        return True

    def to_json(self, d_in: int, h1: int = 0, h2: int = 0, c: int = 4, p: int = GRAPH_ACTION_DIM, iter_num: int = -1) -> dict:
        del h1, h2, c
        out = {
            "version": 6,
            "type": "graph_region",
            "featureDim": int(d_in),
            "actionDim": int(p),
            "D": int(self.D),
            "DK": int(self.DK),
            "leakySlope": float(LEAKY_SLOPE),
            "regionIndices": self.ridx.tolist(),
            "globalIndices": self.gidx.tolist(),
            "adj": ADJ_MAT.tolist(),
            "adjNorm": ADJ_NORM.tolist(),
            "weights": {k: getattr(self, k).tolist() for k in self.PARAM_NAMES},
        }
        if iter_num >= 0:
            out["iter"] = int(iter_num)
        return out
