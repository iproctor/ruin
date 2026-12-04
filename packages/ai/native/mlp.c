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

#ifdef __APPLE__
#include <Accelerate/Accelerate.h>
#endif
#ifdef __ARM_NEON
#include <arm_neon.h>
#endif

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
  for (int i = 0; i < n; i++) x[i] -= maxv;
#ifdef __APPLE__
  vvexpf(x, x, &n);
  float sum = 0.0f;
  for (int i = 0; i < n; i++) sum += x[i];
#else
  float sum = 0.0f;
  for (int i = 0; i < n; i++) {
    x[i] = expf(x[i]);
    sum += x[i];
  }
#endif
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
#ifdef __ARM_NEON
  float32x4_t s0 = vdupq_n_f32(0.0f);
  float32x4_t s1 = vdupq_n_f32(0.0f);
  int i = 0;
  for (; i + 7 < n; i += 8) {
    s0 = vaddq_f32(s0, vld1q_f32(x + i));
    s1 = vaddq_f32(s1, vld1q_f32(x + i + 4));
  }
  float mean = vaddvq_f32(vaddq_f32(s0, s1));
  for (; i < n; i++) mean += x[i];
  mean /= (float)n;

  float32x4_t vmean = vdupq_n_f32(mean);
  float32x4_t v0 = vdupq_n_f32(0.0f);
  float32x4_t v1 = vdupq_n_f32(0.0f);
  i = 0;
  for (; i + 7 < n; i += 8) {
    float32x4_t d0 = vsubq_f32(vld1q_f32(x + i), vmean);
    float32x4_t d1 = vsubq_f32(vld1q_f32(x + i + 4), vmean);
    v0 = vfmaq_f32(v0, d0, d0);
    v1 = vfmaq_f32(v1, d1, d1);
  }
  float var = vaddvq_f32(vaddq_f32(v0, v1));
  for (; i < n; i++) {
    float d = x[i] - mean;
    var += d * d;
  }
  const float inv_std = 1.0f / sqrtf(var / (float)n + 1e-5f);
  float32x4_t vinv = vdupq_n_f32(inv_std);
  float32x4_t vslope = vdupq_n_f32(slope);
  float32x4_t vzero = vdupq_n_f32(0.0f);
  i = 0;
  for (; i + 3 < n; i += 4) {
    float32x4_t xi = vld1q_f32(x + i);
    float32x4_t gi = vld1q_f32(gamma + i);
    float32x4_t bi = vld1q_f32(beta + i);
    float32x4_t y = vfmaq_f32(bi, vmulq_f32(vsubq_f32(xi, vmean), vinv), gi);
    uint32x4_t mask = vcgtq_f32(y, vzero);
    vst1q_f32(x + i, vbslq_f32(mask, y, vmulq_f32(y, vslope)));
  }
  for (; i < n; i++) {
    float y = (x[i] - mean) * inv_std * gamma[i] + beta[i];
    x[i] = y > 0.0f ? y : slope * y;
  }
#else
  float s0 = 0.0f, s1 = 0.0f, s2 = 0.0f, s3 = 0.0f;
  int i = 0;
  for (; i + 3 < n; i += 4) {
    s0 += x[i]; s1 += x[i+1]; s2 += x[i+2]; s3 += x[i+3];
  }
  float mean = (s0 + s1) + (s2 + s3);
  for (; i < n; i++) mean += x[i];
  mean /= (float)n;
  float v0 = 0.0f, v1 = 0.0f, v2 = 0.0f, v3 = 0.0f;
  i = 0;
  for (; i + 3 < n; i += 4) {
    float d0 = x[i]-mean, d1 = x[i+1]-mean, d2 = x[i+2]-mean, d3 = x[i+3]-mean;
    v0 += d0*d0; v1 += d1*d1; v2 += d2*d2; v3 += d3*d3;
  }
  float var = (v0 + v1) + (v2 + v3);
  for (; i < n; i++) {
    float d = x[i] - mean;
    var += d * d;
  }
  const float inv_std = 1.0f / sqrtf(var / (float)n + 1e-5f);
  for (int j = 0; j < n; j++) {
    float y = (x[j] - mean) * inv_std * gamma[j] + beta[j];
    x[j] = y > 0.0f ? y : slope * y;
  }
#endif
}

/* Dense vector-matrix accumulate: out[0..N-1] += input[0..K-1] @ W[K, N]. */
static inline void linear_dense_add(
    const float* __restrict input,
    const float* __restrict W,
    float* __restrict out,
    int K,
    int N
) {
  for (int i = 0; i < K; i++) {
    const float xi = input[i];
    const float* row = W + (size_t)i * N;
    for (int j = 0; j < N; j++) out[j] += row[j] * xi;
  }
}

/* 9-row matrix-matrix accumulate: C[9, N] += A[9, K] @ B[K, N]. */
static inline void matmul9_add(
    const float* __restrict A, int lda,
    const float* __restrict B, int ldb,
    float* __restrict C, int ldc,
    int K, int N
) {
#ifdef __APPLE__
  cblas_sgemm(CblasRowMajor, CblasNoTrans, CblasNoTrans,
              9, N, K, 1.0f, A, lda, B, ldb, 1.0f, C, ldc);
#elif defined(__ARM_NEON)
  int j = 0;
  for (; j + 7 < N; j += 8) {
    float32x4_t c0a = vld1q_f32(C + 0*ldc + j), c0b = vld1q_f32(C + 0*ldc + j + 4);
    float32x4_t c1a = vld1q_f32(C + 1*ldc + j), c1b = vld1q_f32(C + 1*ldc + j + 4);
    float32x4_t c2a = vld1q_f32(C + 2*ldc + j), c2b = vld1q_f32(C + 2*ldc + j + 4);
    float32x4_t c3a = vld1q_f32(C + 3*ldc + j), c3b = vld1q_f32(C + 3*ldc + j + 4);
    float32x4_t c4a = vld1q_f32(C + 4*ldc + j), c4b = vld1q_f32(C + 4*ldc + j + 4);
    float32x4_t c5a = vld1q_f32(C + 5*ldc + j), c5b = vld1q_f32(C + 5*ldc + j + 4);
    float32x4_t c6a = vld1q_f32(C + 6*ldc + j), c6b = vld1q_f32(C + 6*ldc + j + 4);
    float32x4_t c7a = vld1q_f32(C + 7*ldc + j), c7b = vld1q_f32(C + 7*ldc + j + 4);
    float32x4_t c8a = vld1q_f32(C + 8*ldc + j), c8b = vld1q_f32(C + 8*ldc + j + 4);
    const float* bp = B + j;
    for (int k = 0; k < K; k++) {
      float32x4_t wa = vld1q_f32(bp);
      float32x4_t wb = vld1q_f32(bp + 4);
      bp += ldb;
      float a0=A[0*lda+k], a1=A[1*lda+k], a2=A[2*lda+k], a3=A[3*lda+k], a4=A[4*lda+k],
            a5=A[5*lda+k], a6=A[6*lda+k], a7=A[7*lda+k], a8=A[8*lda+k];
      c0a = vfmaq_n_f32(c0a, wa, a0); c0b = vfmaq_n_f32(c0b, wb, a0);
      c1a = vfmaq_n_f32(c1a, wa, a1); c1b = vfmaq_n_f32(c1b, wb, a1);
      c2a = vfmaq_n_f32(c2a, wa, a2); c2b = vfmaq_n_f32(c2b, wb, a2);
      c3a = vfmaq_n_f32(c3a, wa, a3); c3b = vfmaq_n_f32(c3b, wb, a3);
      c4a = vfmaq_n_f32(c4a, wa, a4); c4b = vfmaq_n_f32(c4b, wb, a4);
      c5a = vfmaq_n_f32(c5a, wa, a5); c5b = vfmaq_n_f32(c5b, wb, a5);
      c6a = vfmaq_n_f32(c6a, wa, a6); c6b = vfmaq_n_f32(c6b, wb, a6);
      c7a = vfmaq_n_f32(c7a, wa, a7); c7b = vfmaq_n_f32(c7b, wb, a7);
      c8a = vfmaq_n_f32(c8a, wa, a8); c8b = vfmaq_n_f32(c8b, wb, a8);
    }
    vst1q_f32(C+0*ldc+j, c0a); vst1q_f32(C+0*ldc+j+4, c0b);
    vst1q_f32(C+1*ldc+j, c1a); vst1q_f32(C+1*ldc+j+4, c1b);
    vst1q_f32(C+2*ldc+j, c2a); vst1q_f32(C+2*ldc+j+4, c2b);
    vst1q_f32(C+3*ldc+j, c3a); vst1q_f32(C+3*ldc+j+4, c3b);
    vst1q_f32(C+4*ldc+j, c4a); vst1q_f32(C+4*ldc+j+4, c4b);
    vst1q_f32(C+5*ldc+j, c5a); vst1q_f32(C+5*ldc+j+4, c5b);
    vst1q_f32(C+6*ldc+j, c6a); vst1q_f32(C+6*ldc+j+4, c6b);
    vst1q_f32(C+7*ldc+j, c7a); vst1q_f32(C+7*ldc+j+4, c7b);
    vst1q_f32(C+8*ldc+j, c8a); vst1q_f32(C+8*ldc+j+4, c8b);
  }
  for (; j < N; j++) {
    float c0=C[0*ldc+j], c1=C[1*ldc+j], c2=C[2*ldc+j], c3=C[3*ldc+j], c4=C[4*ldc+j],
          c5=C[5*ldc+j], c6=C[6*ldc+j], c7=C[7*ldc+j], c8=C[8*ldc+j];
    for (int k = 0; k < K; k++) {
      float w = B[(size_t)k * ldb + j];
      c0 += w*A[0*lda+k]; c1 += w*A[1*lda+k]; c2 += w*A[2*lda+k];
      c3 += w*A[3*lda+k]; c4 += w*A[4*lda+k]; c5 += w*A[5*lda+k];
      c6 += w*A[6*lda+k]; c7 += w*A[7*lda+k]; c8 += w*A[8*lda+k];
    }
    C[0*ldc+j]=c0; C[1*ldc+j]=c1; C[2*ldc+j]=c2; C[3*ldc+j]=c3; C[4*ldc+j]=c4;
    C[5*ldc+j]=c5; C[6*ldc+j]=c6; C[7*ldc+j]=c7; C[8*ldc+j]=c8;
  }
#else
  for (int k = 0; k < K; k++) {
    const float* brow = B + (size_t)k * ldb;
    float a0=A[0*lda+k], a1=A[1*lda+k], a2=A[2*lda+k], a3=A[3*lda+k], a4=A[4*lda+k],
          a5=A[5*lda+k], a6=A[6*lda+k], a7=A[7*lda+k], a8=A[8*lda+k];
    for (int j = 0; j < N; j++) {
      float w = brow[j];
      C[0*ldc+j] += w*a0; C[1*ldc+j] += w*a1; C[2*ldc+j] += w*a2;
      C[3*ldc+j] += w*a3; C[4*ldc+j] += w*a4; C[5*ldc+j] += w*a5;
      C[6*ldc+j] += w*a6; C[7*ldc+j] += w*a7; C[8*ldc+j] += w*a8;
    }
  }
#endif
}

typedef struct {
  int D;
  int DK;
  int rf;
  int gf;
  int pol_dim;       /* 39 + 6 * DK */
  float slope;
  int* ridx;         /* 9 * rf */
  int* gidx;         /* gf */
  float adj[81];
  float adj_norm[81];
  int adj_cnt[9];
  int adj_idx[9][9];
  float adj_w[9][9];
  float* weights;    /* packed contiguous copy */
  float* W_pol;      /* fused (D, pol_dim) policy projection matrix */
  float* b_pol;      /* fused (pol_dim,) policy bias vector */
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
  float* mean_bias;  /* D */
  float* cat2;       /* 9 * 2 * D */
  float* aa_all;     /* 9 * D */
  float* vp_in;      /* 3 * D */
  float* av1;        /* D */
  float* pol_proj;   /* 9 * pol_dim */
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
  ctx->pol_dim = 39 + 6 * DK;
  ctx->slope = leaky_slope;

  ctx->ridx = (int*)malloc(sizeof(int) * (size_t)(9 * rf));
  ctx->gidx = (int*)malloc(sizeof(int) * (size_t)gf);
  memcpy(ctx->ridx, ridx, sizeof(int) * (size_t)(9 * rf));
  memcpy(ctx->gidx, gidx, sizeof(int) * (size_t)gf);
  memcpy(ctx->adj, adj, sizeof(float) * 81);
  memcpy(ctx->adj_norm, adj_norm, sizeof(float) * 81);

  for (int r = 0; r < 9; r++) {
    int cnt = 0;
    for (int u = 0; u < 9; u++) {
      float w = adj_norm[r * 9 + u];
      if (w != 0.0f) {
        ctx->adj_idx[r][cnt] = u;
        ctx->adj_w[r][cnt] = w;
        cnt++;
      }
    }
    ctx->adj_cnt[r] = cnt;
  }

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

  /* Pre-pack fused policy projection W_pol (D, pol_dim) & b_pol (pol_dim). */
  const int pd = ctx->pol_dim;
  const int qk = 3 * DK;
  ctx->W_pol = (float*)malloc(sizeof(float) * (size_t)D * (size_t)pd);
  ctx->b_pol = (float*)calloc((size_t)pd, sizeof(float));
  memcpy(ctx->b_pol, ctx->b_res, sizeof(float) * 3);
  memcpy(ctx->b_pol + 3, ctx->b_card, sizeof(float) * 30);
  for (int i = 0; i < D; i++) {
    float* dst = ctx->W_pol + (size_t)i * pd;
    memcpy(dst,            ctx->W_res  + (size_t)i * 3,  sizeof(float) * 3);
    memcpy(dst + 3,        ctx->W_card + (size_t)i * 30, sizeof(float) * 30);
    memcpy(dst + 33,       ctx->W_msrc + (size_t)i * 3,  sizeof(float) * 3);
    memcpy(dst + 36,       ctx->W_mdst + (size_t)i * 3,  sizeof(float) * 3);
    memcpy(dst + 39,       ctx->W_mq   + (size_t)i * qk, sizeof(float) * (size_t)qk);
    memcpy(dst + 39 + qk,  ctx->W_mk   + (size_t)i * qk, sizeof(float) * (size_t)qk);
  }

  ctx->g         = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->g_proj    = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->h         = (float*)malloc(sizeof(float) * (size_t)(9 * D));
  ctx->h_next    = (float*)malloc(sizeof(float) * (size_t)(9 * D));
  ctx->h_mean    = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->mean_bias = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->cat2      = (float*)malloc(sizeof(float) * (size_t)(9 * 2 * D));
  ctx->aa_all    = (float*)malloc(sizeof(float) * (size_t)(9 * D));
  ctx->vp_in     = (float*)malloc(sizeof(float) * (size_t)(3 * D));
  ctx->av1       = (float*)malloc(sizeof(float) * (size_t)D);
  ctx->pol_proj  = (float*)malloc(sizeof(float) * (size_t)(9 * pd));
  return ctx;
}

EXPORT void graph_region_destroy(void* handle) {
  GraphRegionCtx* ctx = (GraphRegionCtx*)handle;
  if (!ctx) return;
  free(ctx->ridx); free(ctx->gidx); free(ctx->weights);
  free(ctx->W_pol); free(ctx->b_pol);
  free(ctx->g); free(ctx->g_proj); free(ctx->h); free(ctx->h_next);
  free(ctx->h_mean); free(ctx->mean_bias); free(ctx->cat2); free(ctx->aa_all);
  free(ctx->vp_in); free(ctx->av1); free(ctx->pol_proj);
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
  memcpy(g_proj, ctx->br, sizeof(float) * (size_t)D);
  linear_dense_add(g, ctx->Wgr, g_proj, D, D);

  /* 2. Region encoder: R_r @ Wr + g_proj -> LN -> LeakyReLU */
  float* h_cur = ctx->h;
  for (int r = 0; r < 9; r++) {
    float* hr = h_cur + (size_t)r * D;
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

  /* 3. Two residual graph message-passing layers.
   * Since h_mean is constant across all 9 regions, compute
   *   mean_bias = ba + h_mean @ Wa[2D : 3D, :]
   * ONCE per layer (saves 33% of Wa FLOPs), then run batched 9-row matmuls
   * for cat2 @ Wa[0 : 2D, :] and aa_all @ Wb. Two swaps leave final h in ctx->h. */
  float* h_dst = ctx->h_next;
  float* h_mean = ctx->h_mean;
  float* mean_bias = ctx->mean_bias;
  float* cat2 = ctx->cat2;
  float* aa_all = ctx->aa_all;
  for (int layer = 0; layer < 2; layer++) {
    const float* Wa  = layer == 0 ? ctx->Wmp1a : ctx->Wmp2a;
    const float* ba  = layer == 0 ? ctx->bmp1a : ctx->bmp2a;
    const float* gm  = layer == 0 ? ctx->gmp1  : ctx->gmp2;
    const float* bt  = layer == 0 ? ctx->btmp1 : ctx->btmp2;
    const float* Wb  = layer == 0 ? ctx->Wmp1b : ctx->Wmp2b;
    const float* bb  = layer == 0 ? ctx->bmp1b : ctx->bmp2b;

    memcpy(h_mean, h_cur, sizeof(float) * (size_t)D);
    for (int r = 1; r < 9; r++) {
      const float* hr = h_cur + (size_t)r * D;
      for (int j = 0; j < D; j++) h_mean[j] += hr[j];
    }
    for (int j = 0; j < D; j++) h_mean[j] *= (1.0f / 9.0f);

    /* mean_bias = ba + h_mean @ Wa_mean */
    memcpy(mean_bias, ba, sizeof(float) * (size_t)D);
    linear_dense_add(h_mean, Wa + (size_t)(2 * D) * D, mean_bias, D, D);

    /* Build cat2[r] = [h_cur[r], nbr[r]] and pre-fill aa_all[r] = mean_bias */
    for (int r = 0; r < 9; r++) {
      const float* hr = h_cur + (size_t)r * D;
      float* cr = cat2 + (size_t)r * (2 * D);
      memcpy(cr, hr, sizeof(float) * (size_t)D);
      float* nbr = cr + D;
      int cnt = ctx->adj_cnt[r];
      if (cnt > 0) {
        const float* hu0 = h_cur + (size_t)ctx->adj_idx[r][0] * D;
        float w0 = ctx->adj_w[r][0];
        for (int j = 0; j < D; j++) nbr[j] = w0 * hu0[j];
        for (int k = 1; k < cnt; k++) {
          const float* hu = h_cur + (size_t)ctx->adj_idx[r][k] * D;
          float wk = ctx->adj_w[r][k];
          for (int j = 0; j < D; j++) nbr[j] += wk * hu[j];
        }
      } else {
        memset(nbr, 0, sizeof(float) * (size_t)D);
      }
      memcpy(aa_all + (size_t)r * D, mean_bias, sizeof(float) * (size_t)D);
    }

    matmul9_add(cat2, 2 * D, Wa, D, aa_all, D, 2 * D, D);
    for (int r = 0; r < 9; r++) {
      layernorm_lrelu_inplace(aa_all + (size_t)r * D, gm, bt, D, slope);
      const float* hr = h_cur + (size_t)r * D;
      float* dr = h_dst + (size_t)r * D;
      for (int j = 0; j < D; j++) dr[j] = hr[j] + bb[j];
    }
    matmul9_add(aa_all, D, Wb, D, h_dst, D, D, D);

    float* tmp = h_cur;
    h_cur = h_dst;
    h_dst = tmp;
  }

  /* 4. Pool [mean(h), max(h), g] into vp_in (3 * D). h_cur == ctx->h here. */
  float* vp_mean = ctx->vp_in;
  float* vp_max  = ctx->vp_in + D;
  float* vp_g    = ctx->vp_in + 2 * D;
  memcpy(vp_mean, h_cur, sizeof(float) * (size_t)D);
  memcpy(vp_max,  h_cur, sizeof(float) * (size_t)D);
  for (int r = 1; r < 9; r++) {
    const float* hr = h_cur + (size_t)r * D;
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
  memcpy(ctx->av1, ctx->bv1, sizeof(float) * (size_t)D);
  linear_dense_add(ctx->vp_in, ctx->Wv1, ctx->av1, 3 * D, D);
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
  const int pd = ctx->pol_dim;
  const int qk = 3 * DK;
  const float* h = ctx->h;
  const float scale = 1.0f / sqrtf((float)DK);

  graph_region_trunk(ctx, input, input_len);
  float v = graph_region_value_head(ctx);

  /* Fused policy projection: pol_proj[9, pd] = b_pol + h[9, D] @ W_pol[D, pd] */
  float* pp = ctx->pol_proj;
  for (int r = 0; r < 9; r++) {
    memcpy(pp + (size_t)r * pd, ctx->b_pol, sizeof(float) * (size_t)pd);
  }
  matmul9_add(h, D, ctx->W_pol, pd, pp, pd, D, pd);

  for (int r = 0; r < 9; r++) {
    const float* pr = pp + (size_t)r * pd;
    /* Reserve summons: slot (c*10 + 0)*9 + r */
    policy_out[0 * 9 + r]  = pr[0];
    policy_out[10 * 9 + r] = pr[1];
    policy_out[20 * 9 + r] = pr[2];
    /* Card plays: slot 270 + card*9 + r */
    for (int ci = 0; ci < 30; ci++) policy_out[270 + ci * 9 + r] = pr[3 + ci];
  }

  /* Board moves: slot (c*10 + 1 + s)*9 + r */
  for (int c = 0; c < 3; c++) {
    const float bm = ctx->b_mv[c];
    const float ab = ctx->adj_b[c];
    const int q_off = 39 + c * DK;
    const int k_off = 39 + qk + c * DK;
    for (int s = 0; s < 9; s++) {
      const float* ps = pp + (size_t)s * pd;
      const float ms = ps[33 + c] + bm;
      const float* qs = ps + q_off;
      const float* arow = ctx->adj + s * 9;
      float* out_sr = policy_out + (c * 10 + 1 + s) * 9;
      for (int r = 0; r < 9; r++) {
        const float* pr = pp + (size_t)r * pd;
        const float* kr = pr + k_off;
        float dot = 0.0f;
        for (int k = 0; k < DK; k++) dot += qs[k] * kr[k];
        out_sr[r] = ms + pr[36 + c] + dot * scale + ab * arow[r];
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

/*
 * Batch all 4 powers' viewpoint evaluations into a single FFI call.
 * Mutates input[hand_offset .. hand_offset + hand_dim) in place per power.
 * Pass policy_power_idx in 0..3 (and non-NULL policy_out) to also compute
 * that power's policy distribution; pass -1 for value-only across all 4.
 */
EXPORT void graph_region_eval_all4(
    void* h0, void* h1, void* h2, void* h3,
    float* input, int input_len,
    int hand_offset, int hand_dim,
    const int* hand_cards, const int* hand_offsets,
    int policy_power_idx,
    float* values_out,
    float* policy_out
) {
  void* handles[4] = { h0, h1, h2, h3 };
  for (int p = 0; p < 4; p++) {
    if (hand_offset + hand_dim <= input_len) {
      memset(input + hand_offset, 0, sizeof(float) * (size_t)hand_dim);
      int start = hand_offsets[p];
      int end = hand_offsets[p + 1];
      for (int k = start; k < end; k++) {
        int idx = hand_cards[k];
        if (idx >= 0 && idx < hand_dim) input[hand_offset + idx] = 1.0f;
      }
    }
    if (p == policy_power_idx && policy_out != NULL) {
      values_out[p] = graph_region_forward(handles[p], input, input_len, policy_out);
    } else {
      values_out[p] = graph_region_value_only(handles[p], input, input_len);
    }
  }
}
