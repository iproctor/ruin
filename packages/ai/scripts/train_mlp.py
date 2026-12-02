#!/usr/bin/env python3
"""
Train a dual-head MLP (value + policy) on collected self-play data and emit
JSON weights readable by the TS inference code.

Architecture:
   Input (D)
      ↓
   Hidden1 (H1, ReLU)
      ↓
   Hidden2 (H2, ReLU)
      ↓
   ┌────┴────┐
   ↓         ↓
 Value     Policy
  (4)     (ACTION_DIM = 298)
 softmax    softmax

Losses:
  value_loss  = soft cross-entropy against the 0.8/0.2 target vector
  policy_loss = KL-divergence between predicted policy and normalized
                MCTS visit distribution (sparse target — most slots are 0)

Total loss = value_loss + alpha * policy_loss

Pure numpy. No torch dependency.

Usage:
  python3 packages/ai/scripts/train_mlp.py \
      --in packages/ai/data/training.jsonl \
      --out packages/ai/data/model.json \
      --epochs 50
"""

import argparse
import json
import math
import os
import sys
import time
from pathlib import Path

import numpy as np

from graph_net import GraphRegionNet

ACTION_DIM = 541          # v2 canonical action slots (fromRegion-aware) — must match action-canon.ts
LEGACY_ACTION_DIM = 298   # v1 canonical action slots (for legacy JSONL / checkpoints)
HAND_BLOCK_OFFSET = 694   # must match features.ts HAND_BLOCK_OFFSET
HAND_BLOCK_DIM = 30       # must match features.ts HAND_BLOCK_DIM
LEAKY_RELU_SLOPE = 0.01


# ── CLI ──────────────────────────────────────────────────────────────────────

def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser()
    ap.add_argument("--in", dest="in_path", required=True)
    ap.add_argument("--out", dest="out_path", required=True)
    ap.add_argument("--epochs", type=int, default=50)
    ap.add_argument("--batch", type=int, default=128)
    ap.add_argument("--lr", type=float, default=5e-3)
    ap.add_argument("--l2", type=float, default=1e-5)
    ap.add_argument("--adamw", action="store_true",
                    help="Use decoupled weight decay (AdamW) instead of coupled L2 inside Adam.")
    ap.add_argument("--activation", type=str, default="relu", choices=["relu", "leaky_relu"],
                    help="Trunk hidden activation. leaky_relu (0.01) prevents permanent dead-ReLU collapse.")
    ap.add_argument("--lr-schedule", type=str, default="const", choices=["const", "cosine"],
                    help="Learning-rate schedule over epochs.")
    ap.add_argument("--warmup-steps", type=int, default=0,
                    help="Linear LR warmup steps (helps prevent warm-start Adam spikes).")
    ap.add_argument("--arch", type=str, default="mlp", choices=["mlp", "graph"],
                    help="Model architecture: 'mlp' (v3 flat dual-head) or 'graph' (v6 region-equivariant GNN).")
    ap.add_argument("--graph-dim", type=int, default=96,
                    help="Hidden width D for --arch graph.")
    ap.add_argument("--graph-dk", type=int, default=16,
                    help="Bilinear move-head key/query rank DK for --arch graph.")
    ap.add_argument("--action-dim", type=int, default=0,
                    help="Policy output dimension. 0 = auto-detect from data (541 for v2, 298 for legacy).")
    ap.add_argument("--val", type=float, default=0.1)
    ap.add_argument("--hidden1", type=int, default=512)
    ap.add_argument("--hidden2", type=int, default=128)
    ap.add_argument("--policy-hidden", type=int, default=0,
                    help="Width of optional ReLU hidden layer between trunk and final policy projection. 0 = single linear projection (legacy).")
    ap.add_argument("--seed", type=int, default=1)
    ap.add_argument("--q-blend", type=float, default=0.0,
                    help="Blend weight toward each row's recorded root search value (row['q']). 0 = pure outcome target.")
    ap.add_argument("--policy-alpha", type=float, default=1.0,
                    help="Weight on policy loss (relative to value loss).")
    ap.add_argument("--value-subsample", type=float, default=1.0,
                    help="Fraction of non-policy (value-only) train rows sampled fresh each epoch "
                         "(policy rows are always kept 100%%). <1.0 cuts within-game ply redundancy, "
                         "raises policy density per mini-batch, and speeds up training ~2x.")
    ap.add_argument("--reweight-cap", type=float, default=1.5,
                    help="Cap on inverse-frequency sample weights. 1.0 disables reweighting (uniform). "
                         "Large values recover full inverse-freq. Caps prevent tenzen-style rare classes "
                         "from being upweighted so aggressively that value-head overestimates their odds "
                         "and MCTS misguides on optimistic leaf evals.")
    ap.add_argument("--scalar-value", action="store_true",
                    help="Train value head as a single scalar P(focus_power wins) with sigmoid + BCE "
                         "instead of 4-way softmax over all powers. Focuses trunk capacity on the only "
                         "output MCTS actually reads during focus-power training. Requires --power.")
    ap.add_argument("--iter", type=int, default=-1,
                    help="Iteration number to embed in the model JSON.")
    ap.add_argument("--power", type=str, default="",
                    help="Filter policy data to this power only (by 'p' field in JSONL).")
    ap.add_argument("--warm-start", type=str, default="",
                    help="Path to a model.json to warm-start from.")
    ap.add_argument("--overfit-batch", type=int, default=0,
                    help="Diagnostic mode: take the first N samples, use them as "
                         "both train and val, run --epochs gradient steps on this "
                         "fixed batch. A small net should drive policy loss toward "
                         "H(target) and top-1 toward ~100%% — if it can't, there's "
                         "a bug or optimizer issue, not a data plateau.")
    return ap.parse_args()


# ── Data loading ─────────────────────────────────────────────────────────────

def load_jsonl(
    path: str,
    q_blend: float = 0.0,
    target_power_idx: int = -1,
    action_dim: int = 0,
) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, int]:
    """
    q_blend: when > 0 and a row carries "q" (root search value per power),
    the value target becomes (1 - q_blend) * t + q_blend * q. Rows without
    "q" keep the pure outcome target.

    target_power_idx: when >= 0 (per-power training), align the viewpoint hand
    block [HAND_BLOCK_OFFSET : HAND_BLOCK_OFFSET + HAND_BLOCK_DIM] on EVERY row
    to that power's own hand using row["hands"][target_power_idx], matching
    inference 100% without leaking opponent hands. For legacy rows lacking
    "hands", zero the hand block whenever p != target_power_idx.

    Returns (X, T, P, has_policy, power_idx, game_id, resolved_action_dim).
    """
    xs, ts, visits_list, legal_list, pwr, gid = [], [], [], [], [], []
    max_dim = 0
    detected_action_dim = action_dim
    max_visit_slot = -1
    hands_aligned = 0
    legacy_zeroed = 0

    with open(path, "r") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            obj = json.loads(line)
            x = obj["x"]
            row_p = int(obj.get("p", -1))
            if target_power_idx >= 0 and len(x) >= HAND_BLOCK_OFFSET + HAND_BLOCK_DIM:
                hands = obj.get("hands")
                if hands is not None and target_power_idx < len(hands):
                    for k in range(HAND_BLOCK_DIM):
                        x[HAND_BLOCK_OFFSET + k] = 0.0
                    for card_idx in hands[target_power_idx]:
                        if 0 <= card_idx < HAND_BLOCK_DIM:
                            x[HAND_BLOCK_OFFSET + card_idx] = 1.0
                    hands_aligned += 1
                elif row_p != target_power_idx:
                    for k in range(HAND_BLOCK_DIM):
                        x[HAND_BLOCK_OFFSET + k] = 0.0
                    legacy_zeroed += 1
            if len(x) > max_dim:
                max_dim = len(x)
            xs.append(x)
            if "t" in obj:
                t = obj["t"]
                q = obj.get("q")
                if q_blend > 0 and q is not None and len(q) == len(t):
                    t = [(1 - q_blend) * tv + q_blend * qv for tv, qv in zip(t, q)]
                ts.append(t)
            else:
                soft = [0.0, 0.0, 0.0, 0.0]
                soft[int(obj["y"])] = 1.0
                ts.append(soft)
            meta = obj.get("meta") or {}
            if detected_action_dim <= 0 and meta.get("actionDim"):
                detected_action_dim = int(meta["actionDim"])
            visits = obj.get("visits")
            if visits:
                for slot in visits.keys():
                    si = int(slot)
                    if si > max_visit_slot:
                        max_visit_slot = si
            visits_list.append(visits)
            legal_list.append(obj.get("legal"))
            pwr.append(row_p)
            seed = meta.get("seed")
            gid.append(int(seed) if seed is not None else -(len(gid) + 1))

    if detected_action_dim <= 0:
        detected_action_dim = ACTION_DIM if max_visit_slot >= LEGACY_ACTION_DIM else LEGACY_ACTION_DIM

    if target_power_idx >= 0:
        if hands_aligned > 0:
            print(f"[viewpoint] aligned own hand on {hands_aligned}/{len(xs)} rows (matches inference)")
        if legacy_zeroed > 0:
            print(f"[viewpoint] zeroed opponent hand on {legacy_zeroed}/{len(xs)} legacy rows (no 'hands' field)")

    ps, mask = [], []
    L_mask = np.ones((len(xs), detected_action_dim), dtype=bool)
    # Mask the 27 always-impossible self-move diagonal slots (s == r) on every
    # 541-slot row, including legacy rows that predate per-row `legal` masks.
    if detected_action_dim == 541:
        diag_slots = [(c * 10 + 1 + r) * 9 + r for c in range(3) for r in range(9)]
        L_mask[:, diag_slots] = False
    explicit_legal_rows = 0
    for row_i, (visits, legal) in enumerate(zip(visits_list, legal_list)):
        policy = np.zeros(detected_action_dim, dtype=np.float32)
        has = False
        if visits:
            total = sum(visits.values())
            if total > 0:
                for slot, count in visits.items():
                    idx = int(slot)
                    if 0 <= idx < detected_action_dim:
                        policy[idx] = count / total
                has = True
        if has and isinstance(legal, list) and len(legal) > 0:
            row_mask = np.zeros(detected_action_dim, dtype=bool)
            for si in legal:
                if 0 <= si < detected_action_dim:
                    row_mask[si] = True
            # Guarantee every positive-target slot is unmasked (numerical safety).
            row_mask |= (policy > 0)
            if row_mask.any():
                L_mask[row_i] = row_mask
                explicit_legal_rows += 1
        elif has:
            # Legacy row: guarantee positive-target slots stay unmasked.
            L_mask[row_i] |= (policy > 0)
        ps.append(policy)
        mask.append(has)

    n_pol_loaded = sum(1 for m in mask if m)
    print(f"[legal-mask] {explicit_legal_rows}/{n_pol_loaded} policy rows have explicit legal masks (27 s==r diagonals masked globally)")

    # Right-pad with zeros to max_dim.
    n_short = sum(1 for x in xs if len(x) < max_dim)
    if n_short > 0:
        print(f"[load] padded {n_short}/{len(xs)} samples to width {max_dim}")
    for i, x in enumerate(xs):
        if len(x) < max_dim:
            xs[i] = x + [0.0] * (max_dim - len(x))
    X = np.array(xs, dtype=np.float32)
    T = np.array(ts, dtype=np.float32)
    P = np.array(ps, dtype=np.float32)
    M = np.array(mask, dtype=bool)
    PI = np.array(pwr, dtype=np.int32)
    G = np.array(gid, dtype=np.int64)
    return X, T, P, M, L_mask, PI, G, detected_action_dim


def flush_denormals(model) -> int:
    """Zero weights in the float32 denormal range. L2 decay parks dead weights
    there (38% of xarm's W1 at iter 4134); on Intel each one costs a microcode
    assist in both numpy matmuls and the native MCTS forward. Returns count."""
    tiny = np.finfo(np.float32).tiny
    n = 0
    for name in list(model._adam.keys()):
        a = getattr(model, name, None)
        if a is None:
            continue
        m = (a != 0) & (np.abs(a) < tiny)
        n += int(m.sum())
        a[m] = 0
    return n


# ── Model ────────────────────────────────────────────────────────────────────

POWER_NAMES = ["xarm", "gormen", "tenzen", "lasha"]
N_POWERS = len(POWER_NAMES)


class DualHeadMLP:
    """
    Shared trunk: D -> H1 (ReLU) -> H2 (ReLU)
    Value head:   H2 -> 4   (softmax)
    Policy heads: H2 -> 298 (softmax) — one per power when multi_policy=True,
                  otherwise a single shared head (backward compat).
    """

    def __init__(self, d: int, h1: int, h2: int, c: int, p: int,
                 seed: int = 1, multi_policy: bool = False,
                 policy_hidden: int = 0, scalar_value: bool = False,
                 activation: str = "relu") -> None:
        rng = np.random.default_rng(seed)
        self.multi_policy = multi_policy
        self.policy_hidden = policy_hidden
        self.scalar_value = scalar_value
        self.activation = activation
        self.W1 = rng.normal(0, math.sqrt(2 / d),  (d,  h1)).astype(np.float32)
        self.b1 = np.zeros(h1, dtype=np.float32)
        self.W2 = rng.normal(0, math.sqrt(2 / h1), (h1, h2)).astype(np.float32)
        self.b2 = np.zeros(h2, dtype=np.float32)
        # Value head: either 4-way softmax (legacy) or scalar sigmoid (focus mode)
        value_out = 1 if scalar_value else c
        self.Wv = rng.normal(0, math.sqrt(2 / h2), (h2, value_out)).astype(np.float32)
        self.bv = np.zeros(value_out, dtype=np.float32)
        # Optional policy hidden layer: a2 -> Wph -> ReLU -> Wp.
        # Width 0 means no hidden layer (legacy: a2 -> Wp directly).
        if policy_hidden > 0:
            self.Wph = rng.normal(0, math.sqrt(2 / h2), (h2, policy_hidden)).astype(np.float32)
            self.bph = np.zeros(policy_hidden, dtype=np.float32)
            policy_in = policy_hidden
        else:
            self.Wph = None
            self.bph = None
            policy_in = h2
        # Policy head(s) — projects policy_in -> p slots
        if multi_policy:
            for i in range(N_POWERS):
                setattr(self, f"Wp{i}", rng.normal(0, math.sqrt(2 / policy_in), (policy_in, p)).astype(np.float32))
                setattr(self, f"bp{i}", np.zeros(p, dtype=np.float32))
            self.Wp = None
            self.bp = None
        else:
            self.Wp = rng.normal(0, math.sqrt(2 / policy_in), (policy_in, p)).astype(np.float32)
            self.bp = np.zeros(p, dtype=np.float32)

        self._adam = {}
        param_names = ["W1", "b1", "W2", "b2", "Wv", "bv"]
        if policy_hidden > 0:
            param_names += ["Wph", "bph"]
        if multi_policy:
            for i in range(N_POWERS):
                param_names += [f"Wp{i}", f"bp{i}"]
        else:
            param_names += ["Wp", "bp"]
        for name in param_names:
            arr = getattr(self, name)
            self._adam[name] = (np.zeros_like(arr), np.zeros_like(arr))
        self._step = 0

    def _get_policy_weights(self, power_idx: 'np.ndarray | None') -> tuple:
        if not self.multi_policy:
            return self.Wp, self.bp
        raise ValueError("Use forward_multi for multi-policy models")

    def _act(self, z: np.ndarray) -> np.ndarray:
        if self.activation == "leaky_relu":
            return np.where(z > 0, z, LEAKY_RELU_SLOPE * z)
        return np.maximum(z, 0)

    def _act_grad(self, z: np.ndarray) -> np.ndarray:
        if self.activation == "leaky_relu":
            return np.where(z > 0, 1.0, LEAKY_RELU_SLOPE).astype(np.float32)
        return (z > 0).astype(np.float32)

    def forward(self, X: np.ndarray, legal_mask: 'np.ndarray | None' = None) -> tuple[np.ndarray, np.ndarray, dict]:
        z1 = X @ self.W1 + self.b1
        a1 = self._act(z1)
        z2 = a1 @ self.W2 + self.b2
        a2 = self._act(z2)

        # Value head: sigmoid (scalar mode) or softmax (multi-power mode)
        zv = a2 @ self.Wv + self.bv
        if self.scalar_value:
            # Clip for numerical stability; sigmoid is smooth
            v_probs = 1.0 / (1.0 + np.exp(-np.clip(zv, -30.0, 30.0)))
        else:
            zv_shift = zv - zv.max(axis=1, keepdims=True)
            ezv = np.exp(zv_shift)
            v_probs = ezv / ezv.sum(axis=1, keepdims=True)

        # Optional policy hidden layer: a2 -> Wph -> ReLU -> aph
        if self.policy_hidden > 0:
            zph = a2 @ self.Wph + self.bph
            aph = np.maximum(zph, 0)
            policy_in_act = aph
        else:
            zph = None
            aph = None
            policy_in_act = a2

        # Policy head — shared or per-power
        if self.multi_policy:
            p_probs = np.zeros((X.shape[0], getattr(self, "Wp0").shape[1]), dtype=np.float32)
            cache_pp = {}
            for i in range(N_POWERS):
                Wp_i = getattr(self, f"Wp{i}")
                bp_i = getattr(self, f"bp{i}")
                zp_i = policy_in_act @ Wp_i + bp_i
                zp_shift = zp_i - zp_i.max(axis=1, keepdims=True)
                ezp_i = np.exp(zp_shift)
                cache_pp[i] = ezp_i / ezp_i.sum(axis=1, keepdims=True)
            # p_probs won't be used directly in multi — cache per-power probs
            cache = {
                "X": X, "z1": z1, "a1": a1, "z2": z2, "a2": a2,
                "zph": zph, "aph": aph,
                "v_probs": v_probs, "pp_probs": cache_pp,
            }
            return v_probs, p_probs, cache
        else:
            zp = policy_in_act @ self.Wp + self.bp
            if legal_mask is not None:
                zp_m = np.where(legal_mask, zp, -1e9)
                zp_shift = zp_m - zp_m.max(axis=1, keepdims=True)
                ezp = np.where(legal_mask, np.exp(zp_shift), 0.0)
                p_probs = ezp / np.maximum(ezp.sum(axis=1, keepdims=True), 1e-12)
            else:
                zp_shift = zp - zp.max(axis=1, keepdims=True)
                ezp = np.exp(zp_shift)
                p_probs = ezp / ezp.sum(axis=1, keepdims=True)

            cache = {
                "X": X, "z1": z1, "a1": a1, "z2": z2, "a2": a2,
                "zph": zph, "aph": aph,
                "v_probs": v_probs, "p_probs": p_probs,
                "legal_mask": legal_mask,
            }
            return v_probs, p_probs, cache

    def backward(
        self,
        cache: dict,
        T_value: np.ndarray,
        T_policy: np.ndarray,
        policy_mask: np.ndarray,
        l2: float,
        policy_alpha: float,
        sample_weights: 'np.ndarray | None' = None,
        power_idx: 'np.ndarray | None' = None,
        extra_grad_a2: 'np.ndarray | None' = None,
        policy_denom: 'float | None' = None,
    ) -> dict:
        n = T_value.shape[0]
        v_probs = cache["v_probs"]

        # Value head: cross-entropy gradient, scaled by per-sample weights.
        grad_zv = (v_probs - T_value) / n
        if sample_weights is not None:
            grad_zv = grad_zv * sample_weights[:, None]

        # Policy head(s). When policy_hidden > 0 the chain is:
        #   a2 -> Wph -> aph (relu) -> Wp -> p_probs
        # Otherwise: a2 -> Wp -> p_probs.
        # We accumulate the gradient w.r.t. a2 (grad_a2_policy) so it can flow
        # back into the shared trunk alongside the value-head gradient.
        policy_in_act = cache["aph"] if self.policy_hidden > 0 else cache["a2"]
        grad_policy_in = np.zeros_like(policy_in_act)
        grads: dict = {}

        if self.multi_policy and power_idx is not None:
            pp_probs = cache["pp_probs"]
            # Untagged samples (p == -1): broadcast to all heads so they
            # train identically until power-tagged data starts flowing.
            untagged = policy_mask & (power_idx < 0)
            for i in range(N_POWERS):
                Wp_i = getattr(self, f"Wp{i}")
                mask_i = policy_mask & ((power_idx == i) | (power_idx < 0))
                n_i = max(1, int(mask_i.sum()))
                grad_zp_i = (pp_probs[i] - T_policy)
                grad_zp_i[~mask_i] = 0
                grad_zp_i = grad_zp_i * (policy_alpha / n_i)
                grads[f"Wp{i}"] = policy_in_act.T @ grad_zp_i + l2 * Wp_i
                grads[f"bp{i}"] = grad_zp_i.sum(axis=0)
                grad_policy_in += grad_zp_i @ Wp_i.T
        else:
            p_probs = cache["p_probs"]
            grad_zp = (p_probs - T_policy)
            lm = cache.get("legal_mask")
            if lm is not None:
                grad_zp = np.where(lm, grad_zp, 0.0)
            grad_zp[~policy_mask] = 0
            n_policy = max(1, int(policy_mask.sum()))
            denom = float(policy_denom) if (policy_denom is not None and policy_denom > 0.0) else float(n_policy)
            grad_zp = grad_zp * (policy_alpha / denom)
            grads["Wp"] = policy_in_act.T @ grad_zp + l2 * self.Wp
            grads["bp"] = grad_zp.sum(axis=0)
            grad_policy_in = grad_zp @ self.Wp.T

        # Backprop through optional policy hidden layer.
        if self.policy_hidden > 0:
            # grad_policy_in is grad_aph; relu mask via zph > 0.
            grad_zph = grad_policy_in * (cache["zph"] > 0)
            grads["Wph"] = cache["a2"].T @ grad_zph + l2 * self.Wph
            grads["bph"] = grad_zph.sum(axis=0)
            grad_a2_policy = grad_zph @ self.Wph.T
        else:
            grad_a2_policy = grad_policy_in

        # Heads -> a2 gradients
        grads["Wv"] = cache["a2"].T @ grad_zv + l2 * self.Wv
        grads["bv"] = grad_zv.sum(axis=0)
        grad_a2 = grad_zv @ self.Wv.T + grad_a2_policy
        if extra_grad_a2 is not None:
            # Gradient from auxiliary heads attached to the trunk (ablations).
            grad_a2 = grad_a2 + extra_grad_a2
        grad_z2 = grad_a2 * self._act_grad(cache["z2"])

        grad_W2 = cache["a1"].T @ grad_z2 + l2 * self.W2
        grad_b2 = grad_z2.sum(axis=0)

        grad_a1 = grad_z2 @ self.W2.T
        grad_z1 = grad_a1 * self._act_grad(cache["z1"])

        grads["W1"] = cache["X"].T @ grad_z1 + l2 * self.W1
        grads["b1"] = grad_z1.sum(axis=0)
        grads["W2"] = grad_W2
        grads["b2"] = grad_b2

        return grads

    def adam_step(self, grads: dict, lr: float,
                  beta1: float = 0.9, beta2: float = 0.999, eps: float = 1e-8,
                  weight_decay: float = 0.0, has_policy_grad: bool = True) -> None:
        self._step += 1
        lr_t = lr * math.sqrt(1 - beta2 ** self._step) / (1 - beta1 ** self._step)
        for name, g in grads.items():
            if not has_policy_grad and name in ("Wp", "bp", "Wph", "bph"):
                continue
            m, v = self._adam[name]
            m[:] = beta1 * m + (1 - beta1) * g
            v[:] = beta2 * v + (1 - beta2) * (g * g)
            p = getattr(self, name)
            if weight_decay > 0.0 and name.startswith("W"):
                p -= lr * weight_decay * p
            p -= lr_t * m / (np.sqrt(v) + eps)

    def to_json(self, d: int, h1: int, h2: int, c: int, p: int, iter_num: int = -1) -> dict:
        value_activation = "sigmoid" if self.scalar_value else "softmax"
        layers = [
            {"W": self.W1.tolist(), "b": self.b1.tolist(), "activation": self.activation},
            {"W": self.W2.tolist(), "b": self.b2.tolist(), "activation": self.activation},
            {"W": self.Wv.tolist(), "b": self.bv.tolist(), "activation": value_activation},
        ]
        if self.multi_policy:
            policy_heads = {}
            for i, name in enumerate(POWER_NAMES):
                policy_heads[name] = {
                    "W": getattr(self, f"Wp{i}").tolist(),
                    "b": getattr(self, f"bp{i}").tolist(),
                    "activation": "softmax",
                }
            return {
                "version": 4,
                "type": "mlp_multi_policy",
                "featureDim": d,
                "actionDim": p,
                "layers": layers,
                "policyHeads": policy_heads,
            }
        # When there's a policy hidden layer, emit `policyLayers` (list applied
        # in order: hidden ReLU then softmax projection). Otherwise emit the
        # legacy single `policyHead`. TS loader supports both.
        if self.policy_hidden > 0:
            policy_field = ("policyLayers", [
                {"W": self.Wph.tolist(), "b": self.bph.tolist(), "activation": "relu"},
                {"W": self.Wp.tolist(),  "b": self.bp.tolist(),  "activation": "softmax"},
            ])
        else:
            policy_field = ("policyHead", {
                "W": self.Wp.tolist(),
                "b": self.bp.tolist(),
                "activation": "softmax",
            })
        out = {
            "version": 3,
            "type": "mlp_dual",
            "featureDim": d,
            "actionDim": p,
            "layers": layers,
            policy_field[0]: policy_field[1],
        }
        if iter_num >= 0:
            out["iter"] = iter_num
        return out


# ── Loss helpers ─────────────────────────────────────────────────────────────

def soft_cross_entropy(probs: np.ndarray, T: np.ndarray) -> float:
    # If probs is (n, 1), it's scalar sigmoid output → binary cross-entropy.
    # Else multi-class softmax CE. Use float32-safe epsilon (1e-7); 1e-12
    # rounds to 0 in float32 and makes log(1-p) underflow to -inf for
    # saturated sigmoid outputs.
    eps = 1e-7
    if probs.shape[1] == 1:
        p = np.clip(probs, eps, 1.0 - eps)
        t = T.reshape(p.shape)
        return float(-(t * np.log(p) + (1.0 - t) * np.log(1.0 - p)).mean())
    return float(-(T * np.log(np.clip(probs, eps, 1.0))).sum(axis=1).mean())


def policy_cross_entropy(probs: np.ndarray, T: np.ndarray, mask: np.ndarray) -> float:
    if mask.sum() == 0:
        return 0.0
    eps = 1e-12
    rows = -(T[mask] * np.log(np.clip(probs[mask], eps, 1.0))).sum(axis=1)
    return float(rows.mean())


def argmax_agreement(probs: np.ndarray, T: np.ndarray) -> float:
    if probs.shape[1] == 1:
        # Scalar sigmoid: compare (p>0.5) to (t==1)
        pred = (probs.reshape(-1) > 0.5).astype(np.int32)
        truth = (T.reshape(-1) > 0.5).astype(np.int32)
        return float((pred == truth).mean())
    return float((probs.argmax(axis=1) == T.argmax(axis=1)).mean())


def policy_top1_accuracy(probs: np.ndarray, T: np.ndarray, mask: np.ndarray) -> float:
    if mask.sum() == 0:
        return 0.0
    p = probs[mask].argmax(axis=1)
    t = T[mask].argmax(axis=1)
    return float((p == t).mean())


def policy_topk_accuracy(probs: np.ndarray, T: np.ndarray, mask: np.ndarray, k: int) -> float:
    """Fraction of samples where the target's argmax action is among the
    model's top-k predicted actions."""
    if mask.sum() == 0:
        return 0.0
    p = probs[mask]
    if k >= p.shape[1]:
        return 1.0
    t = T[mask].argmax(axis=1)
    topk = np.argpartition(-p, k, axis=1)[:, :k]
    return float((topk == t.reshape(-1, 1)).any(axis=1).mean())


def policy_target_entropy(T: np.ndarray, mask: np.ndarray) -> float:
    """Mean H(pi_mcts) across masked samples. This is the floor that policy
    cross-entropy can reach — even a perfect model can't drive loss below it.
    Excess loss = policy_loss - H(target) = KL(target || model), the actual
    quantity training is trying to minimize."""
    if mask.sum() == 0:
        return 0.0
    eps = 1e-12
    t = T[mask]
    rows = -(t * np.log(np.clip(t, eps, 1.0))).sum(axis=1)
    return float(rows.mean())


def per_class_pred_dist(probs: np.ndarray, n_classes: int) -> list[float]:
    return [float(probs[:, c].mean()) for c in range(n_classes)]


# ── Main ─────────────────────────────────────────────────────────────────────

def main() -> int:
    args = parse_args()
    if not os.path.exists(args.in_path):
        print(f"[ERROR] training data not found: {args.in_path}", file=sys.stderr)
        return 1

    print(f"\n=== Train dual-head MLP ===")
    print(f"in:           {args.in_path}")
    print(f"out:          {args.out_path}")
    print(f"epochs:       {args.epochs}  batch: {args.batch}  lr: {args.lr}  l2: {args.l2}")
    print(f"hidden:       {args.hidden1} -> {args.hidden2}")
    print(f"policy alpha: {args.policy_alpha}")
    print()

    _t_load = time.time()
    target_pi = POWER_NAMES.index(args.power) if args.power else -1
    X, T_value, T_policy, has_policy, legal_mask, power_idx, game_id, action_dim = load_jsonl(
        args.in_path, args.q_blend, target_power_idx=target_pi, action_dim=args.action_dim,
    )
    n, d = X.shape
    print(f"loaded {n} samples, feature dim {d}, action dim {action_dim}  ({time.time() - _t_load:.1f}s)")
    print(f"policy rows: {int(has_policy.sum())} / {n}  ({100 * has_policy.mean():.1f}%)")
    if False:  # multi_policy disabled
        tagged = (power_idx >= 0).sum()
        print(f"power-tagged: {tagged} / {n}  ({100 * tagged / n:.1f}%)")
        for i, name in enumerate(POWER_NAMES):
            ct = int(((power_idx == i) & has_policy).sum())
            print(f"  {name} policy rows: {ct}")
    print(f"avg target distribution: {T_value.mean(axis=0).round(3).tolist()}")

    if args.power:
        pi = POWER_NAMES.index(args.power)
        other = has_policy & (power_idx >= 0) & (power_idx != pi)
        has_policy = has_policy & ~other
        T_policy[other] = 0
        print(f"--power {args.power}: kept {int(has_policy.sum())} policy rows, stripped {int(other.sum())}")

    rng = np.random.default_rng(args.seed)
    perm = rng.permutation(n)
    X = X[perm]; T_value = T_value[perm]; T_policy = T_policy[perm]; has_policy = has_policy[perm]; legal_mask = legal_mask[perm]; power_idx = power_idx[perm]; game_id = game_id[perm]
    if args.overfit_batch > 0:
        # Sanity-check mode: take a tiny slice, use it as both train and val.
        # A small net should be able to memorize this batch in a few hundred
        # gradient steps. If it can't, the issue is in the model/optimizer/
        # data plumbing, not the training distribution.
        ob = min(args.overfit_batch, n)
        # Prefer samples that have a policy target — meaningless to test
        # policy-learning on rows with `has_policy=False`.
        policy_idx = np.where(has_policy)[0]
        if len(policy_idx) >= ob:
            keep = policy_idx[:ob]
        else:
            keep = np.arange(ob)
        X = X[keep]; T_value = T_value[keep]; T_policy = T_policy[keep]
        has_policy = has_policy[keep]; legal_mask = legal_mask[keep]; power_idx = power_idx[keep]
        n = ob
        n_val = ob
        X_val, Tv_val, Tp_val, hp_val, L_val, pi_val = X, T_value, T_policy, has_policy, legal_mask, power_idx
        X_tr,  Tv_tr,  Tp_tr,  hp_tr,  L_tr,  pi_tr  = X, T_value, T_policy, has_policy, legal_mask, power_idx
        print(f"[overfit-batch] using {ob} samples as both train and val "
              f"(has_policy: {int(has_policy.sum())}/{ob})")
    else:
        # Deterministic game-level holdout split. Hashing each game's unique
        # seed with a fixed SplitMix64 mixer keeps every game permanently in
        # train OR val across rolling-window iterations — eliminating cross-iter
        # val leakage where a warm-started model had already trained on games
        # that later land in val (which made baseline ep 0 artificially low and
        # caused valid updates to be discarded).
        target_val = int(n * args.val)
        uniq, counts = np.unique(game_id, return_counts=True)
        if target_val > 0 and len(uniq) > 1:
            with np.errstate(over="ignore"):
                u = uniq.astype(np.uint64) + np.uint64(0x9E3779B97F4A7C15)
                u = (u ^ (u >> np.uint64(30))) * np.uint64(0xBF58476D1CE4E5B9)
                u = (u ^ (u >> np.uint64(27))) * np.uint64(0x94D049BB133111EB)
                u = u ^ (u >> np.uint64(31))
            thresh = int(round(args.val * 10000))
            val_games = uniq[(u % np.uint64(10000)) < np.uint64(thresh)]
            if len(val_games) == 0:
                # Tiny synthetic dataset fallback: hold out the lowest-hash game.
                val_games = uniq[np.argsort(u)[:1]]
            elif len(val_games) == len(uniq):
                val_games = uniq[np.argsort(u)[:-1]]
            k = len(val_games)
            val_mask = np.isin(game_id, val_games)
        else:
            k = 0
            val_mask = np.zeros(n, dtype=bool)
        # Reorder so val rows come first; downstream [:n_val] slicing
        # (e.g. sample_weights) stays valid.
        reorder = np.concatenate([np.where(val_mask)[0], np.where(~val_mask)[0]])
        X = X[reorder]; T_value = T_value[reorder]; T_policy = T_policy[reorder]
        has_policy = has_policy[reorder]; legal_mask = legal_mask[reorder]; power_idx = power_idx[reorder]; game_id = game_id[reorder]
        n_val = int(val_mask.sum())
        print(f"[split] game-level (hash-holdout): {k}/{len(uniq)} games -> {n_val} val rows (row target {target_val})")
        X_val,  Tv_val, Tp_val, hp_val, L_val, pi_val = X[:n_val], T_value[:n_val], T_policy[:n_val], has_policy[:n_val], legal_mask[:n_val], power_idx[:n_val]
        X_tr,   Tv_tr,  Tp_tr,  hp_tr,  L_tr,  pi_tr  = X[n_val:], T_value[n_val:], T_policy[n_val:], has_policy[n_val:], legal_mask[n_val:], power_idx[n_val:]
    # ── Inverse-frequency reweighting ──────────────────────────────────────────
    # Break the self-reinforcing loop: if xarm wins 80% of games, xarm-win
    # samples dominate the gradient and the model learns "predict xarm" instead
    # of learning to play the other powers. Fix: weight each sample by the
    # inverse of its winner's frequency. Rare winners (non-xarm) get amplified.
    winner_class = T_value.argmax(axis=1)  # which power won (0-3)
    class_counts = np.bincount(winner_class, minlength=4).astype(np.float32)
    class_counts = np.maximum(class_counts, 1)  # avoid div-by-zero
    class_freq = class_counts / class_counts.sum()
    # Weight = 1 / (4 * freq) → uniform classes get weight 1.0, rare classes get > 1
    inv_freq = 1.0 / (4.0 * class_freq)
    # Cap reweight to prevent rare-class overfit. With a class at 8% freq,
    # raw inv-freq is ~3.1× — applied to value-head gradient, this inflates the
    # predicted "this class wins" probability on any state the head sees as
    # ambiguously-good. MCTS then treats those states' leaves as optimistic,
    # picks the action that leads there, loses, and the next iter's rare-class
    # samples are the weighted noise of those losing games.
    inv_freq = np.minimum(inv_freq, args.reweight_cap)

    # Focus-power mode: we ONLY care about improving the focus power's play.
    # Reweight is disabled — all classes get uniform weight 1.0. With heavily
    # replicated demonstration data, the focus power's class freq looks
    # inflated, and inverse-freq would DOWN-weight exactly the samples we
    # injected on purpose. Disable the calibration entirely in focus mode.
    if args.power:
        inv_freq[:] = 1.0

    sample_weights = inv_freq[winner_class].astype(np.float32)
    # Split into train/val (same permutation as above). In overfit-batch mode
    # train == val == the entire (tiny) slice, so weight every sample equally.
    if args.overfit_batch > 0:
        sw_val = np.ones(n_val, dtype=np.float32)
        sw_tr = np.ones(n, dtype=np.float32)
    else:
        sw_val = sample_weights[:n_val]
        sw_tr = sample_weights[n_val:]
    _rw_names = ["xarm", "gormen", "tenzen", "lasha"]
    # avg rank: mean target value per power across all samples. Range [0,1]:
    # 1.0 = always 1st, 0.5 = random placement, 0.0 = always 4th. Richer than
    # class freq (top-rank rate) for tracking "fight harder" gains under
    # rank-target training — captures finishing 2nd/3rd, not just winning.
    avg_rank = T_value.mean(axis=0)
    print(f"class counts: {' '.join(f'{_rw_names[i]}:{int(class_counts[i])}' for i in range(4))}")
    print(f"class freq:   {' '.join(f'{_rw_names[i]}:{class_freq[i]:.3f}' for i in range(4))}")
    print(f"avg rank:     {' '.join(f'{_rw_names[i]}:{avg_rank[i]:.3f}' for i in range(4))}")
    print(f"reweight:     {' '.join(f'{_rw_names[i]}:{inv_freq[i]:.2f}' for i in range(4))}")
    print(f"train: {len(Tv_tr)}  val: {len(Tv_val)}\n")

    if args.scalar_value and not args.power:
        print(f"[ERROR] --scalar-value requires --power <focus>", file=sys.stderr)
        return 1
    # Reshape T_value from (n, 4) one-hot to (n, 1) scalar "focus-power wins?"
    # when --scalar-value is set. Target becomes a single 0/1.
    if args.scalar_value:
        pi_sv = POWER_NAMES.index(args.power)
        T_value = T_value[:, pi_sv:pi_sv+1].astype(np.float32)  # (n, 1)
        Tv_val = Tv_val[:, pi_sv:pi_sv+1].astype(np.float32)
        Tv_tr  = Tv_tr[:, pi_sv:pi_sv+1].astype(np.float32)
        print(f"[scalar-value] targets reshaped to (n,1) P({args.power} wins)")

    warm_loaded = False
    if args.arch == "graph":
        model = GraphRegionNet(
            d=args.graph_dim, dk=args.graph_dk, feature_dim=d,
            action_dim=action_dim, seed=args.seed,
        )
        print(f"[arch] GraphRegionNet D={args.graph_dim} DK={args.graph_dk} ({model.nparams()} params)")
        if args.warm_start:
            with open(args.warm_start) as wf:
                old = json.load(wf)
            if model.load_warm_start(old):
                warm_loaded = True
                print(f"warm-started graph_region from {args.warm_start}{' [' + args.power + ']' if args.power else ''}")
                nd = flush_denormals(model)
                if nd:
                    print(f"[warm-start] flushed {nd} denormal weights to zero")
            else:
                print(f"[warm-start] {args.warm_start} incompatible with graph_region (D={args.graph_dim}, DK={args.graph_dk}) — fresh init")
    else:
        model = DualHeadMLP(d, args.hidden1, args.hidden2, 4, action_dim,
                            seed=args.seed, policy_hidden=args.policy_hidden,
                            scalar_value=args.scalar_value, activation=args.activation)
    if args.arch == "mlp" and args.warm_start:
        with open(args.warm_start) as wf:
            old = json.load(wf)
        # v5 bundle: extract sub-model for the target power
        if old.get("version") == 5 and args.power and args.power in old.get("models", {}):
            old = old["models"][args.power]
        if old.get("version") == 3:
            old_feature_dim = int(old.get("featureDim", 0))
            trunk_mismatch = False
            staged_trunk: list[tuple[int, np.ndarray, np.ndarray]] = []
            for li, lj in enumerate(old["layers"][:2]):
                W = np.array(lj["W"], dtype=np.float32)
                b = np.array(lj["b"], dtype=np.float32)
                # If this is W1 and old feature dim is smaller, zero-pad rows.
                if li == 0 and old_feature_dim > 0 and W.shape[0] < d:
                    pad = np.zeros((d - W.shape[0], W.shape[1]), dtype=np.float32)
                    W = np.vstack([W, pad])
                    print(f"[warm-start] padded W1 from {old_feature_dim} → {d} input rows (zeros)")
                cur_W = getattr(model, f"W{li+1}")
                cur_b = getattr(model, f"b{li+1}")
                if W.shape != cur_W.shape or b.shape != cur_b.shape:
                    print(f"[warm-start] trunk W{li+1} shape {W.shape} ≠ current {cur_W.shape} — fresh init for trunk")
                    trunk_mismatch = True
                    break
                staged_trunk.append((li, W, b))
            if not trunk_mismatch:
                warm_loaded = True
                for li, W, b in staged_trunk:
                    setattr(model, f"W{li+1}", W)
                    setattr(model, f"b{li+1}", b)
            vl = old["layers"][2]
            old_Wv = np.array(vl["W"], dtype=np.float32)
            old_bv = np.array(vl["b"], dtype=np.float32)
            # Warm-start value head only if shape matches. Scalar-value mode
            # expects (H2, 1); legacy 4-way expects (H2, 4). Mismatch → keep
            # fresh random init and let training learn the new shape.
            #  - 2-output models (mid-target era): take column 0 (end head)
            #    and discard column 1.
            if old_Wv.shape == model.Wv.shape:
                model.Wv = old_Wv
                model.bv = old_bv
            elif args.scalar_value and old_Wv.shape == (model.Wv.shape[0], 2):
                model.Wv = old_Wv[:, 0:1].astype(np.float32)
                model.bv = old_bv[0:1].astype(np.float32)
                print(f"[warm-start] value-head 2→1 outputs, dropped mid-game column")
            else:
                print(f"[warm-start] value-head shape {old_Wv.shape} ≠ current {model.Wv.shape} — fresh init")
            # Policy head: warm-start only if architectures match. If the old
            # model had no hidden layer and we now do (or vice versa), the
            # final-projection shapes differ — keep the freshly initialized
            # policy head and rely on training to catch up.
            if "policyLayers" in old and args.policy_hidden > 0:
                pl = old["policyLayers"]
                if len(pl) >= 2 and len(pl[0]["W"][0]) == args.policy_hidden:
                    model.Wph = np.array(pl[0]["W"], dtype=np.float32)
                    model.bph = np.array(pl[0]["b"], dtype=np.float32)
                    model.Wp  = np.array(pl[1]["W"], dtype=np.float32)
                    model.bp  = np.array(pl[1]["b"], dtype=np.float32)
                else:
                    print(f"[warm-start] policy hidden width mismatch — fresh policy head")
            elif "policyHead" in old and args.policy_hidden == 0:
                ph = old["policyHead"]
                old_Wp = np.array(ph["W"], dtype=np.float32)
                old_bp = np.array(ph["b"], dtype=np.float32)
                if old_Wp.shape == model.Wp.shape and old_bp.shape == model.bp.shape:
                    model.Wp = old_Wp
                    model.bp = old_bp
                else:
                    print(f"[warm-start] policy head shape {old_Wp.shape} ≠ current {model.Wp.shape} — fresh policy head")
            else:
                print(f"[warm-start] policy architecture changed — fresh policy head, trunk + value reused")
            for name in model._adam:
                arr = getattr(model, name)
                model._adam[name] = (np.zeros_like(arr), np.zeros_like(arr))
            model._step = 0
            print(f"warm-started from {args.warm_start}{' [' + args.power + ']' if args.power else ''}")
            nd = flush_denormals(model)
            if nd:
                print(f"[warm-start] flushed {nd} denormal weights to zero")
        else:
            print(f"[WARN] warm-start model version {old.get('version')} — skipping")
    n_tr = len(Tv_tr)
    names = ["xarm", "gormen", "tenzen", "lasha"]

    def make_snap():
        if isinstance(model, GraphRegionNet):
            return model.snapshot()
        snap_keys = ["W1", "b1", "W2", "b2", "Wv", "bv"]
        if model.policy_hidden > 0:
            snap_keys += ["Wph", "bph"]
        if model.multi_policy:
            for i in range(N_POWERS):
                snap_keys += [f"Wp{i}", f"bp{i}"]
        else:
            snap_keys += ["Wp", "bp"]
        return {k: getattr(model, k).copy() for k in snap_keys}

    best_val = float("inf")
    best_ep = -1
    best_snap = None
    # Don't early-stop before the final cosine LR cooldown epochs.
    patience = args.epochs if args.lr_schedule == "cosine" else 8
    stale = 0

    # Evaluate epoch 0 (warm-start baseline) before any gradient step so we
    # never save a warm-start update that degraded held-out validation loss.
    if warm_loaded and args.overfit_batch == 0 and len(Tv_val) > 0:
        v0, p0, _ = model.forward(X_val, legal_mask=L_val)
        v0_loss = soft_cross_entropy(v0, Tv_val)
        p0_loss = policy_cross_entropy(p0, Tp_val, hp_val)
        best_val = v0_loss + args.policy_alpha * p0_loss
        best_ep = 0
        best_snap = make_snap()
        print(f"baseline ep 0  v -/{v0_loss:.3f}  p -/{p0_loss:.3f}  combined {best_val:.4f}")

    use_val_sub = (args.overfit_batch == 0) and (0.0 < args.value_subsample < 1.0)
    if use_val_sub:
        pol_tr_idx = np.where(hp_tr)[0]
        nonpol_tr_idx = np.where(~hp_tr)[0]
        n_nonpol_keep = max(1, int(round(len(nonpol_tr_idx) * args.value_subsample))) if len(nonpol_tr_idx) > 0 else 0
        n_ep_rows = len(pol_tr_idx) + n_nonpol_keep
        avg_pol_frac = max(0.05, len(pol_tr_idx) / max(1, n_ep_rows))
        print(
            f"[value-subsample] keeping 100% policy ({len(pol_tr_idx)}) + "
            f"{args.value_subsample*100:.0f}% non-policy ({n_nonpol_keep}/{len(nonpol_tr_idx)}) "
            f"= {n_ep_rows}/ep (pol {len(pol_tr_idx)/max(1,n_ep_rows)*100:.1f}%)"
        )
    else:
        n_ep_rows = n_tr
        avg_pol_frac = max(0.05, float(hp_tr.mean())) if n_tr > 0 else 1.0

    total_steps = max(1, args.epochs * math.ceil(n_ep_rows / args.batch))
    step_num = 0
    coupled_l2 = 0.0 if args.adamw else args.l2
    decoupled_wd = args.l2 if args.adamw else 0.0

    for epoch in range(1, args.epochs + 1):
        if use_val_sub:
            sub_np = rng.choice(nonpol_tr_idx, size=n_nonpol_keep, replace=False) if n_nonpol_keep > 0 else np.empty(0, dtype=np.int64)
            idx = np.concatenate([pol_tr_idx, sub_np])
            rng.shuffle(idx)
        else:
            idx = rng.permutation(n_tr)
        X_s = X_tr[idx]; Tv_s = Tv_tr[idx]; Tp_s = Tp_tr[idx]; hp_s = hp_tr[idx]; L_s = L_tr[idx]; sw_s = sw_tr[idx]; pi_s = pi_tr[idx]
        epoch_v_loss = 0.0
        epoch_p_loss = 0.0
        epoch_p_batches = 0
        n_batches = 0
        t0 = time.time()
        for i in range(0, len(idx), args.batch):
            xb = X_s[i:i + args.batch]
            tvb = Tv_s[i:i + args.batch]
            tpb = Tp_s[i:i + args.batch]
            hpb = hp_s[i:i + args.batch]
            lb = L_s[i:i + args.batch]
            wb = sw_s[i:i + args.batch]
            pib = pi_s[i:i + args.batch]
            v_probs, p_probs, cache = model.forward(xb, legal_mask=lb)
            epoch_v_loss += soft_cross_entropy(v_probs, tvb)
            n_pb = int(hpb.sum())
            if n_pb > 0:
                epoch_p_loss += policy_cross_entropy(p_probs, tpb, hpb)
                epoch_p_batches += 1
            # Fixed-denominator policy scaling eliminates batch-to-batch variance
            # spikes when a mini-batch happens to contain only a few policy rows.
            pol_denom = max(1.0, len(xb) * avg_pol_frac)
            grads = model.backward(cache, tvb, tpb, hpb, coupled_l2, args.policy_alpha, wb, policy_denom=pol_denom)
            step_num += 1
            eff_lr = args.lr
            if args.warmup_steps > 0 and step_num <= args.warmup_steps:
                eff_lr = args.lr * (step_num / args.warmup_steps)
            elif args.lr_schedule == "cosine":
                prog = (step_num - args.warmup_steps) / max(1, total_steps - args.warmup_steps)
                eff_lr = args.lr * 0.5 * (1.0 + math.cos(math.pi * min(1.0, max(0.0, prog))))
            model.adam_step(grads, eff_lr, weight_decay=decoupled_wd, has_policy_grad=(n_pb > 0))
            n_batches += 1

        train_v = epoch_v_loss / max(n_batches, 1)
        train_p = epoch_p_loss / max(epoch_p_batches, 1)
        v_probs_val, p_probs_val, _ = model.forward(X_val, legal_mask=L_val)
        val_v = soft_cross_entropy(v_probs_val, Tv_val)
        val_p = policy_cross_entropy(p_probs_val, Tp_val, hp_val)
        val_agree = argmax_agreement(v_probs_val, Tv_val)
        pol_top1 = policy_top1_accuracy(p_probs_val, Tp_val, hp_val)
        pol_top3 = policy_topk_accuracy(p_probs_val, Tp_val, hp_val, 3)
        pol_h_target = policy_target_entropy(Tp_val, hp_val)
        pol_excess = max(0.0, val_p - pol_h_target)
        if args.scalar_value:
            # Scalar mode: mean + std of predicted probability. Std distinguishes
            # a model that's learned to discriminate (wide spread) from one that
            # has collapsed to the base rate (std near 0 → uninformative to MCTS).
            # MAE in VP units and Pearson r measure within-range discrimination —
            # v-agree (binary above/below 0.5) misses gradient quality inside the
            # working range, which is exactly what MCTS needs to climb.
            v_pred = v_probs_val.reshape(-1)
            v_truth = Tv_val.reshape(-1)
            v_mean = float(v_pred.mean())
            v_std = float(v_pred.std())
            v_mae_vp = float(np.abs(v_pred - v_truth).mean()) * 50
            if v_pred.std() > 1e-6 and v_truth.std() > 1e-6:
                v_r = float(np.corrcoef(v_pred, v_truth)[0, 1])
            else:
                v_r = 0.0
            dist_str = f"p̄({args.power}):{v_mean:.3f} σ:{v_std:.3f} MAE:{v_mae_vp:.1f}VP r:{v_r:.2f}"
        else:
            dist = per_class_pred_dist(v_probs_val, 4)
            dist_str = " ".join(f"{names[c]}:{dist[c]:.2f}" for c in range(4))
        dt = time.time() - t0
        print(
            f"ep {epoch:2d}  "
            f"v {train_v:.3f}/{val_v:.3f}  "
            f"p {train_p:.3f}/{val_p:.3f}  "
            f"H {pol_h_target:.3f} Δ {pol_excess:.3f}  "
            f"v-agree {val_agree*100:.0f}%  "
            f"p-top1 {pol_top1*100:.0f}% top3 {pol_top3*100:.0f}%  "
            f"[{dist_str}]  ({dt:.1f}s)"
        )

        # Early stop on combined loss. Skip in overfit-batch mode so we can
        # watch the full curve even after val flattens (val == train here).
        if args.overfit_batch == 0:
            combined = val_v + args.policy_alpha * val_p
            if combined < best_val - 1e-4:
                best_val = combined
                best_ep = epoch
                best_snap = make_snap()
                stale = 0
            else:
                stale += 1
                if stale >= patience:
                    print(f"  (early stop at epoch {epoch})")
                    break

    if best_snap is not None:
        for k, v in best_snap.items():
            setattr(model, k, v)

    flush_denormals(model)
    out_path = Path(args.out_path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_out_path = out_path.with_name(f".{out_path.name}.tmp")
    with open(tmp_out_path, "w") as f:
        json.dump(model.to_json(d, args.hidden1, args.hidden2, 4, action_dim, iter_num=args.iter), f)
    os.replace(tmp_out_path, out_path)
    print(f"\nsaved model (best ep {best_ep}, val {best_val:.4f}) to {args.out_path}\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
