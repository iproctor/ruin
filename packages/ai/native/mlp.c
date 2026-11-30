/*
 * Native MLP forward pass for the value + policy heads.
 *
 * The model is a small feed-forward net: input → Linear+ReLU → Linear+ReLU
 * → branches to value (Linear+sigmoid) and policy (Linear+softmax).
 *
 * Weight matrices are stored row-major as flat float arrays:
 *   W1: (in_dim, h1)     b1: (h1)
 *   W2: (h1, h2)         b2: (h2)
 *   Wv: (h2, value_dim)  bv: (value_dim)
 *   Wp: (h2, policy_dim) bp: (policy_dim)
 *
 * Compile (macOS):
 *   clang -O3 -ffast-math -fPIC -shared -o libmlp.dylib mlp.c
 * Compile (Linux):
 *   gcc -O3 -ffast-math -fPIC -shared -o libmlp.so mlp.c
 *
 * Caller manages buffers — the library is stateless.
 */

#include <stdint.h>
#include <stdlib.h>
#include <math.h>
#include <string.h>

#ifdef _WIN32
#define EXPORT __declspec(dllexport)
#else
#define EXPORT __attribute__((visibility("default")))
#endif

/*
 * out = relu(input @ W + b)
 *   input: (in_dim,)         W: (in_dim, out_dim)         b: (out_dim,)
 *   out:   (out_dim,)
 *
 * Loop ordering puts in_dim outer (since most of `input` is 0 — features are
 * sparse-ish — early-out on input==0 cuts ~30% of the multiplies). Inner loop
 * is contiguous over W's row, enabling auto-vectorization.
 */
static inline void linear_relu(
    const float* __restrict input,
    const float* __restrict W,
    const float* __restrict b,
    float* __restrict out,
    int in_dim,
    int out_dim
) {
  memcpy(out, b, sizeof(float) * (size_t)out_dim);
  for (int i = 0; i < in_dim; i++) {
    const float xi = input[i];
    if (xi == 0.0f) continue;
    const float* row = W + (size_t)i * out_dim;
    for (int j = 0; j < out_dim; j++) {
      out[j] += row[j] * xi;
    }
  }
  for (int j = 0; j < out_dim; j++) {
    if (out[j] < 0.0f) out[j] = 0.0f;
  }
}

/* out = input @ W + b (no activation). Same loop structure as linear_relu. */
static inline void linear(
    const float* __restrict input,
    const float* __restrict W,
    const float* __restrict b,
    float* __restrict out,
    int in_dim,
    int out_dim
) {
  memcpy(out, b, sizeof(float) * (size_t)out_dim);
  for (int i = 0; i < in_dim; i++) {
    const float xi = input[i];
    if (xi == 0.0f) continue;
    const float* row = W + (size_t)i * out_dim;
    for (int j = 0; j < out_dim; j++) {
      out[j] += row[j] * xi;
    }
  }
}

/*
 * bfloat16 variants of the trunk layers. Weights are stored as the upper 16
 * bits of the fp32 value (round-to-nearest-even at load time on the JS side),
 * so widening back to fp32 is a 16-bit shift. Halves the bytes streamed per
 * forward; MCTS is memory-bandwidth bound once many processes share a box,
 * so this is close to a 2x throughput win. Accumulation stays fp32.
 */
static inline float bf16_to_f32(uint16_t h) {
  uint32_t u = (uint32_t)h << 16;
  float f;
  memcpy(&f, &u, sizeof f);
  return f;
}

static inline void linear_relu_bf16(
    const float* __restrict input,
    const uint16_t* __restrict W,
    const float* __restrict b,
    float* __restrict out,
    int in_dim,
    int out_dim
) {
  memcpy(out, b, sizeof(float) * (size_t)out_dim);
  for (int i = 0; i < in_dim; i++) {
    const float xi = input[i];
    if (xi == 0.0f) continue;
    const uint16_t* row = W + (size_t)i * out_dim;
    for (int j = 0; j < out_dim; j++) {
      out[j] += bf16_to_f32(row[j]) * xi;
    }
  }
  for (int j = 0; j < out_dim; j++) {
    if (out[j] < 0.0f) out[j] = 0.0f;
  }
}

/* In-place sigmoid. */
static inline void sigmoid_inplace(float* x, int n) {
  for (int i = 0; i < n; i++) {
    x[i] = 1.0f / (1.0f + expf(-x[i]));
  }
}

/* In-place softmax. */
static inline void softmax_inplace(float* x, int n) {
  float maxv = x[0];
  for (int i = 1; i < n; i++) if (x[i] > maxv) maxv = x[i];
  float sum = 0.0f;
  for (int i = 0; i < n; i++) {
    x[i] = expf(x[i] - maxv);
    sum += x[i];
  }
  const float inv = 1.0f / sum;
  for (int i = 0; i < n; i++) x[i] *= inv;
}

/*
 * Full dual-head forward pass. value_out and policy_out are written in
 * place. Caller-allocated scratch buffers (h1_buf, h2_buf) sized to h1 and h2.
 *
 * Returns 0 on success.
 */
EXPORT int mlp_forward(
    const float* W1, const float* b1,
    const float* W2, const float* b2,
    const float* Wv, const float* bv,
    const float* Wp, const float* bp,
    const float* input,
    float* h1_buf,
    float* h2_buf,
    float* value_out,
    float* policy_out,
    int in_dim,
    int h1,
    int h2,
    int value_dim,
    int policy_dim
) {
  /* trunk */
  linear_relu(input, W1, b1, h1_buf, in_dim, h1);
  linear_relu(h1_buf, W2, b2, h2_buf, h1, h2);

  /* value head */
  linear(h2_buf, Wv, bv, value_out, h2, value_dim);
  if (value_dim == 1) {
    sigmoid_inplace(value_out, 1);
  } else {
    softmax_inplace(value_out, value_dim);
  }

  /* policy head (caller passes Wp = NULL to skip) */
  if (Wp != NULL && policy_out != NULL && policy_dim > 0) {
    linear(h2_buf, Wp, bp, policy_out, h2, policy_dim);
    softmax_inplace(policy_out, policy_dim);
  }
  return 0;
}

/*
 * Value-only forward pass. Skips the policy branch. Returns the scalar
 * sigmoid output directly when value_dim==1; otherwise writes the full
 * softmax to value_out and returns the first slot.
 */
EXPORT float mlp_value_only(
    const float* W1, const float* b1,
    const float* W2, const float* b2,
    const float* Wv, const float* bv,
    const float* input,
    float* h1_buf,
    float* h2_buf,
    float* value_out,
    int in_dim,
    int h1,
    int h2,
    int value_dim
) {
  linear_relu(input, W1, b1, h1_buf, in_dim, h1);
  linear_relu(h1_buf, W2, b2, h2_buf, h1, h2);
  linear(h2_buf, Wv, bv, value_out, h2, value_dim);
  if (value_dim == 1) {
    sigmoid_inplace(value_out, 1);
  } else {
    softmax_inplace(value_out, value_dim);
  }
  return value_out[0];
}

/* bf16-trunk variant of mlp_forward: W1 and W2 are bf16, heads stay fp32. */
EXPORT int mlp_forward_bf16(
    const uint16_t* W1, const float* b1,
    const uint16_t* W2, const float* b2,
    const float* Wv, const float* bv,
    const float* Wp, const float* bp,
    const float* input,
    float* h1_buf,
    float* h2_buf,
    float* value_out,
    float* policy_out,
    int in_dim,
    int h1,
    int h2,
    int value_dim,
    int policy_dim
) {
  linear_relu_bf16(input, W1, b1, h1_buf, in_dim, h1);
  linear_relu_bf16(h1_buf, W2, b2, h2_buf, h1, h2);
  linear(h2_buf, Wv, bv, value_out, h2, value_dim);
  if (value_dim == 1) {
    sigmoid_inplace(value_out, 1);
  } else {
    softmax_inplace(value_out, value_dim);
  }
  if (Wp != NULL && policy_out != NULL && policy_dim > 0) {
    linear(h2_buf, Wp, bp, policy_out, h2, policy_dim);
    softmax_inplace(policy_out, policy_dim);
  }
  return 0;
}

/* bf16-trunk variant of mlp_value_only. */
EXPORT float mlp_value_only_bf16(
    const uint16_t* W1, const float* b1,
    const uint16_t* W2, const float* b2,
    const float* Wv, const float* bv,
    const float* input,
    float* h1_buf,
    float* h2_buf,
    float* value_out,
    int in_dim,
    int h1,
    int h2,
    int value_dim
) {
  linear_relu_bf16(input, W1, b1, h1_buf, in_dim, h1);
  linear_relu_bf16(h1_buf, W2, b2, h2_buf, h1, h2);
  linear(h2_buf, Wv, bv, value_out, h2, value_dim);
  if (value_dim == 1) {
    sigmoid_inplace(value_out, 1);
  } else {
    softmax_inplace(value_out, value_dim);
  }
  return value_out[0];
}

/* ============================================================================
 * Region-Equivariant Graph Network (v6: graph_region)
 * ============================================================================ */

static inline void layernorm_lrelu_inplace(
    float* __restrict x,
    const float* __restrict gamma,
    const float* __restrict beta,
    int n,
    float slope
) {
  float mean = 0.0f;
  for (int i = 0; i < n; i++) mean += x[i];
  mean /= (float)n;
  float var = 0.0f;
  for (int i = 0; i < n; i++) {
    float d = x[i] - mean;
    var += d * d;
  }
  const float inv_std = 1.0f / sqrtf(var / (float)n + 1e-5f);
  for (int i = 0; i < n; i++) {
    float y = (x[i] - mean) * inv_std * gamma[i] + beta[i];
    x[i] = y > 0.0f ? y : slope * y;
  }
}

typedef struct {
  int D;
  int DK;
  int rf;
  int gf;
  float slope;
  int* ridx;         /* 9 * rf */
  int* gidx;         /* gf */
  float adj[81];
  float adj_norm[81];
  float* weights;    /* packed contiguous copy */
  /* pointers into weights */
  const float *Wg, *bg, *gg, *btg;
  const float *Wr, *Wgr, *br, *gr, *btr;
  const float *Wmp1a, *bmp1a, *gmp1, *btmp1, *Wmp1b, *bmp1b;
  const float *Wmp2a, *bmp2a, *gmp2, *btmp2, *Wmp2b, *bmp2b;
  const float *W_res, *b_res, *W_card, *b_card;
  const float *W_msrc, *W_mdst, *b_mv, *W_mq, *W_mk, *adj_b;
  const float *W_pass, *b_pass;
  const float *Wv1, *bv1, *gv1, *btv1, *Wv2, *bv2;
  /* pre-allocated scratch buffers (zero malloc per forward) */
  float* g;          /* D */
  float* g_proj;     /* D */
  float* h;          /* 9 * D */
  float* h_next;     /* 9 * D */
  float* h_mean;     /* D */
  float* cat;        /* 3 * D */
  float* aa;         /* D */
  float* vp_in;      /* 3 * D */
  float* av1;        /* D */
  float* msrc;       /* 9 * 3 */
  float* mdst;       /* 9 * 3 */
  float* mq;         /* 9 * 3 * DK */
  float* mk;         /* 9 * 3 * DK */
} GraphRegionCtx;

EXPORT void* graph_region_create(
    int D, int DK, int rf, int gf, float leaky_slope,
    const int* ridx, const int* gidx,
    const float* adj, const float* adj_norm,
    const float* packed_weights
) {
  GraphRegionCtx* ctx = (GraphRegionCtx*)calloc(1, sizeof(GraphRegionCtx));
  if (!ctx) return NULL;
  ctx->D = D;
  ctx->DK = DK;
  ctx->rf = rf;
  ctx->gf = gf;
  ctx->slope = leaky_slope;

  ctx->ridx = (int*)malloc(sizeof(int) * (size_t)(9 * rf));
  ctx->gidx = (int*)malloc(sizeof(int) * (size_t)gf);
  memcpy(ctx->ridx, ridx, sizeof(int) * (size_t)(9 * rf));
  memcpy(ctx->gidx, gidx, sizeof(int) * (size_t)gf);
  memcpy(ctx->adj, adj, sizeof(float) * 81);
  memcpy(ctx->adj_norm, adj_norm, sizeof(float) * 81);

  size_t total =
      (size_t)gf * D + D + D + D
    + (size_t)rf * D + (size_t)D * D + D + D + D
    + 2 * ((size_t)3 * D * D + D + D + D + (size_t)D * D + D)
    + (size_t)D * 3 + 3 + (size_t)D * 30 + 30
    + (size_t)D * 3 + (size_t)D * 3 + 3 + (size_t)D * 3 * DK + (size_t)D * 3 * DK + 3
    + (size_t)3 * D + 1
    + (size_t)3 * D * D + D + D + D + D + 1;

  ctx->weights = (float*)malloc(sizeof(float) * total);
  memcpy(ctx->weights, packed_weights, sizeof(float) * total);

  const float* p = ctx->weights;
  #define TAKE(field, sz) do { ctx->field = p; p += (size_t)(sz); } while (0)
  TAKE(Wg, gf * D); TAKE(bg, D); TAKE(gg, D); TAKE(btg, D);
  TAKE(Wr, rf * D); TAKE(Wgr, D * D); TAKE(br, D); TAKE(gr, D); TAKE(btr, D);
  TAKE(Wmp1a, 3 * D * D); TAKE(bmp1a, D); TAKE(gmp1, D); TAKE(btmp1, D); TAKE(Wmp1b, D * D); TAKE(bmp1b, D);
  TAKE(Wmp2a, 3 * D * D); TAKE(bmp2a, D); TAKE(gmp2, D); TAKE(btmp2, D); TAKE(Wmp2b, D * D); TAKE(bmp2b, D);
  TAKE(W_res, D * 3); TAKE(b_res, 3); TAKE(W_card, D * 30); TAKE(b_card, 30);
  TAKE(W_msrc, D * 3); TAKE(W_mdst, D * 3); TAKE(b_mv, 3); TAKE(W_mq, D * 3 * DK); TAKE(W_mk, D * 3 * DK); TAKE(adj_b, 3);
  TAKE(W_pass, 3 * D); TAKE(b_pass, 1);
  TAKE(Wv1, 3 * D * D); TAKE(bv1, D); TAKE(gv1, D); TAKE(btv1, D); TAKE(Wv2, D); TAKE(bv2, 1);
  #undef TAKE

  ctx->g      = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->g_proj = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->h      = (float*)malloc(sizeof(float) * (size_t)(9 * D));
  ctx->h_next = (float*)malloc(sizeof(float) * (size_t)(9 * D));
  ctx->h_mean = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->cat    = (float*)malloc(sizeof(float) * (size_t)(3 * D));
  ctx->aa     = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->vp_in  = (float*)malloc(sizeof(float) * (size_t)(3 * D));
  ctx->av1    = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->msrc   = (float*)malloc(sizeof(float) * 27);
  ctx->mdst   = (float*)malloc(sizeof(float) * 27);
  ctx->mq     = (float*)malloc(sizeof(float) * (size_t)(9 * 3 * DK));
  ctx->mk     = (float*)malloc(sizeof(float) * (size_t)(9 * 3 * DK));
  return ctx;
}

EXPORT void graph_region_destroy(void* handle) {
  GraphRegionCtx* ctx = (GraphRegionCtx*)handle;
  if (!ctx) return;
  free(ctx->ridx); free(ctx->gidx); free(ctx->weights);
  free(ctx->g); free(ctx->g_proj); free(ctx->h); free(ctx->h_next);
  free(ctx->h_mean); free(ctx->cat); free(ctx->aa); free(ctx->vp_in);
  free(ctx->av1); free(ctx->msrc); free(ctx->mdst); free(ctx->mq); free(ctx->mk);
  free(ctx);
}

static void graph_region_trunk(GraphRegionCtx* ctx, const float* __restrict input, int input_len) {
  const int D = ctx->D;
  const int rf = ctx->rf;
  const int gf = ctx->gf;
  const float slope = ctx->slope;

  /* 1. Global encoder: G @ Wg + bg -> LN -> LeakyReLU */
  float* g = ctx->g;
  memcpy(g, ctx->bg, sizeof(float) * (size_t)D);
  for (int i = 0; i < gf; i++) {
    int col = ctx->gidx[i];
    if (col >= input_len) continue;
    float xi = input[col];
    if (xi == 0.0f) continue;
    const float* row = ctx->Wg + (size_t)i * D;
    for (int j = 0; j < D; j++) g[j] += row[j] * xi;
  }
  layernorm_lrelu_inplace(g, ctx->gg, ctx->btg, D, slope);

  /* Precompute g @ Wgr + br once (shared across all 9 regions) */
  float* g_proj = ctx->g_proj;
  linear(g, ctx->Wgr, ctx->br, g_proj, D, D);

  /* 2. Region encoder: R_r @ Wr + g_proj -> LN -> LeakyReLU */
  float* h = ctx->h;
  for (int r = 0; r < 9; r++) {
    float* hr = h + (size_t)r * D;
    memcpy(hr, g_proj, sizeof(float) * (size_t)D);
    const int* rcols = ctx->ridx + r * rf;
    for (int i = 0; i < rf; i++) {
      int col = rcols[i];
      if (col >= input_len) continue;
      float xi = input[col];
      if (xi == 0.0f) continue;
      const float* row = ctx->Wr + (size_t)i * D;
      for (int j = 0; j < D; j++) hr[j] += row[j] * xi;
    }
    layernorm_lrelu_inplace(hr, ctx->gr, ctx->btr, D, slope);
  }

  /* 3. Two residual graph message-passing layers */
  float* h_next = ctx->h_next;
  float* h_mean = ctx->h_mean;
  float* cat = ctx->cat;
  float* aa = ctx->aa;
  for (int layer = 0; layer < 2; layer++) {
    const float* Wa  = layer == 0 ? ctx->Wmp1a : ctx->Wmp2a;
    const float* ba  = layer == 0 ? ctx->bmp1a : ctx->bmp2a;
    const float* gm  = layer == 0 ? ctx->gmp1  : ctx->gmp2;
    const float* bt  = layer == 0 ? ctx->btmp1 : ctx->btmp2;
    const float* Wb  = layer == 0 ? ctx->Wmp1b : ctx->Wmp2b;
    const float* bb  = layer == 0 ? ctx->bmp1b : ctx->bmp2b;

    memset(h_mean, 0, sizeof(float) * (size_t)D);
    for (int r = 0; r < 9; r++) {
      const float* hr = h + (size_t)r * D;
      for (int j = 0; j < D; j++) h_mean[j] += hr[j];
    }
    for (int j = 0; j < D; j++) h_mean[j] *= (1.0f / 9.0f);

    for (int r = 0; r < 9; r++) {
      const float* hr = h + (size_t)r * D;
      memcpy(cat, hr, sizeof(float) * (size_t)D);
      float* nbr = cat + D;
      memset(nbr, 0, sizeof(float) * (size_t)D);
      const float* arow = ctx->adj_norm + r * 9;
      for (int u = 0; u < 9; u++) {
        float w = arow[u];
        if (w == 0.0f) continue;
        const float* hu = h + (size_t)u * D;
        for (int j = 0; j < D; j++) nbr[j] += w * hu[j];
      }
      memcpy(cat + 2 * D, h_mean, sizeof(float) * (size_t)D);

      linear(cat, Wa, ba, aa, 3 * D, D);
      layernorm_lrelu_inplace(aa, gm, bt, D, slope);
      float* out_r = h_next + (size_t)r * D;
      linear(aa, Wb, bb, out_r, D, D);
      for (int j = 0; j < D; j++) out_r[j] += hr[j];
    }
    memcpy(h, h_next, sizeof(float) * (size_t)(9 * D));
  }

  /* 4. Pool [mean(h), max(h), g] into vp_in (3 * D) */
  float* vp_mean = ctx->vp_in;
  float* vp_max  = ctx->vp_in + D;
  float* vp_g    = ctx->vp_in + 2 * D;
  memcpy(vp_mean, h, sizeof(float) * (size_t)D);
  memcpy(vp_max,  h, sizeof(float) * (size_t)D);
  for (int r = 1; r < 9; r++) {
    const float* hr = h + (size_t)r * D;
    for (int j = 0; j < D; j++) {
      vp_mean[j] += hr[j];
      if (hr[j] > vp_max[j]) vp_max[j] = hr[j];
    }
  }
  for (int j = 0; j < D; j++) vp_mean[j] *= (1.0f / 9.0f);
  memcpy(vp_g, g, sizeof(float) * (size_t)D);
}

static float graph_region_value_head(GraphRegionCtx* ctx) {
  const int D = ctx->D;
  linear(ctx->vp_in, ctx->Wv1, ctx->bv1, ctx->av1, 3 * D, D);
  layernorm_lrelu_inplace(ctx->av1, ctx->gv1, ctx->btv1, D, ctx->slope);
  float zv = ctx->bv2[0];
  for (int i = 0; i < D; i++) zv += ctx->av1[i] * ctx->Wv2[i];
  if (zv > 30.0f) zv = 30.0f;
  else if (zv < -30.0f) zv = -30.0f;
  return 1.0f / (1.0f + expf(-zv));
}

EXPORT float graph_region_value_only(void* handle, const float* input, int input_len) {
  GraphRegionCtx* ctx = (GraphRegionCtx*)handle;
  graph_region_trunk(ctx, input, input_len);
  return graph_region_value_head(ctx);
}

EXPORT float graph_region_forward(void* handle, const float* input, int input_len, float* policy_out) {
  GraphRegionCtx* ctx = (GraphRegionCtx*)handle;
  const int D = ctx->D;
  const int DK = ctx->DK;
  const float* h = ctx->h;
  const float scale = 1.0f / sqrtf((float)DK);

  graph_region_trunk(ctx, input, input_len);
  float v = graph_region_value_head(ctx);

  /* Policy head -> 541 logits */
  float res3[3];
  float card30[30];
  const float zero3[3] = {0.0f, 0.0f, 0.0f};
  float zero3dk[128];
  if (3 * DK <= 128) memset(zero3dk, 0, sizeof(float) * (size_t)(3 * DK));

  for (int r = 0; r < 9; r++) {
    const float* hr = h + (size_t)r * D;
    /* Reserve summons: slot (c*10 + 0)*9 + r */
    linear(hr, ctx->W_res, ctx->b_res, res3, D, 3);
    for (int c = 0; c < 3; c++) policy_out[(c * 10) * 9 + r] = res3[c];

    /* Card plays: slot 270 + card*9 + r */
    linear(hr, ctx->W_card, ctx->b_card, card30, D, 30);
    for (int ci = 0; ci < 30; ci++) policy_out[270 + ci * 9 + r] = card30[ci];

    /* Move src/dst linear + Q/K projections */
    linear(hr, ctx->W_msrc, zero3, ctx->msrc + r * 3, D, 3);
    linear(hr, ctx->W_mdst, zero3, ctx->mdst + r * 3, D, 3);
    float* mqr = ctx->mq + (size_t)r * (3 * DK);
    float* mkr = ctx->mk + (size_t)r * (3 * DK);
    memset(mqr, 0, sizeof(float) * (size_t)(3 * DK));
    memset(mkr, 0, sizeof(float) * (size_t)(3 * DK));
    for (int i = 0; i < D; i++) {
      float xi = hr[i];
      if (xi == 0.0f) continue;
      const float* rq = ctx->W_mq + (size_t)i * (3 * DK);
      const float* rk = ctx->W_mk + (size_t)i * (3 * DK);
      for (int j = 0; j < 3 * DK; j++) {
        mqr[j] += rq[j] * xi;
        mkr[j] += rk[j] * xi;
      }
    }
  }

  /* Board moves: slot (c*10 + 1 + s)*9 + r */
  for (int c = 0; c < 3; c++) {
    const float bm = ctx->b_mv[c];
    const float ab = ctx->adj_b[c];
    for (int s = 0; s < 9; s++) {
      const float ms = ctx->msrc[s * 3 + c];
      const float* qs = ctx->mq + (size_t)s * (3 * DK) + (size_t)c * DK;
      for (int r = 0; r < 9; r++) {
        const float* kr = ctx->mk + (size_t)r * (3 * DK) + (size_t)c * DK;
        float dot = 0.0f;
        for (int k = 0; k < DK; k++) dot += qs[k] * kr[k];
        policy_out[(c * 10 + 1 + s) * 9 + r] =
            ms + ctx->mdst[r * 3 + c] + dot * scale + bm + ab * ctx->adj[s * 9 + r];
      }
    }
  }

  /* Pass: slot 540 */
  float pass_l = ctx->b_pass[0];
  for (int i = 0; i < 3 * D; i++) pass_l += ctx->vp_in[i] * ctx->W_pass[i];
  policy_out[540] = pass_l;

  softmax_inplace(policy_out, 541);
  return v;
}
