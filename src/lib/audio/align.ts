// Same-song verification: a loudness envelope is kept for every analysis so a
// pair of files can be (1) aligned in time when one copy trims the intro and
// (2) checked for actually being the same recording before a verdict is
// rendered. Both jobs run on the envelope, never on the samples themselves, so
// this module is pure and browser-agnostic (unit-tested in align.test.ts).

export const ENVELOPE_BLOCK_SEC = 0.125;
/** dB-safe floor: blocks below this power are silence, excluded from scores. */
const EPS = 1e-12;
/** Lag ties (periodic/degenerate envelopes) within this correlation spread resolve to the smallest |lag|. */
const ALIGN_TIE_EPS = 1e-3;

export type Envelope = {
  /** Seconds per block — identical for every envelope we produce. */
  blockSec: number;
  /** Mean-square (power) per block along the whole file timeline. */
  power: Float32Array;
};

/** Built from an already-materialized mono mixdown. */
export function envelopeFromMono(
  mono: Float32Array,
  sampleRate: number,
  blockSec = ENVELOPE_BLOCK_SEC,
): Envelope {
  const block = Math.max(1, Math.floor(blockSec * sampleRate));
  const nBlocks = Math.max(1, Math.ceil(mono.length / block));
  const power = new Float32Array(nBlocks);
  for (let b = 0; b < nBlocks; b++) {
    const s = b * block;
    const e = Math.min(mono.length, s + block);
    let sum = 0;
    for (let i = s; i < e; i++) sum += mono[i]! * mono[i]!;
    power[b] = sum / Math.max(1, e - s);
  }
  return { blockSec, power };
}

/** Built from a strided tap over a big buffer (≤4 samples never touched at once). */
export function envelopeFromTaps(
  length: number,
  sampleRate: number,
  tap: (i: number) => number,
  blockSec = ENVELOPE_BLOCK_SEC,
): Envelope {
  const block = Math.max(1, Math.floor(blockSec * sampleRate));
  const nBlocks = Math.max(1, Math.ceil(length / block));
  const power = new Float32Array(nBlocks);
  const stride = Math.max(1, Math.floor(sampleRate / 4000)); // ~4000 taps/sec
  for (let b = 0; b < nBlocks; b++) {
    const s = b * block;
    const e = Math.min(length, s + block);
    let sum = 0;
    let taps = 0;
    for (let i = s; i < e; i += stride) {
      const v = tap(i);
      sum += v * v;
      taps++;
    }
    power[b] = sum / Math.max(1, taps);
  }
  return { blockSec, power };
}

/**
 * Pearson correlation of two (mean-removed, non-silence-masked) amplitude
 * envelopes over every block lag in `±maxLagSec` (both envelopes must share
 * `blockSec`). Returns the best correlation and the lag that produced it.
 *
 * The scan is exhaustive at block resolution: a coarse pre-scan can step
 * over the narrow correlation peak of percussive material and settle on a
 * wrong neighbourhood. Envelopes are tiny (8 blocks/s), so this stays cheap.
 */
export function alignEnvelopes(
  a: Envelope,
  b: Envelope,
  maxLagSec = 30,
): { lagSec: number; correlation: number; overlapSec: number } {
  const bs = a.blockSec;
  const range = Math.max(1, Math.ceil(maxLagSec / bs));
  // Any true alignment of two copies keeps most of the shorter one inside
  // the longer (a trim loses seconds, an excerpt sits wholly inside). Lags
  // with a sliver of overlap only add noisy correlations that win the max
  // by chance, so they are not candidates.
  const minOverlap = Math.max(
    Math.ceil(10 / bs),
    Math.floor(0.6 * Math.min(a.power.length, b.power.length)),
  );
  const corr = new Float64Array(2 * range + 1);
  let max = -Infinity;
  for (let c = -range; c <= range; c++) {
    const r = testLag(a, b, c, minOverlap).corr;
    corr[c + range] = r;
    if (r > max) max = r;
  }
  // Periodic or near-flat envelopes give near-equal correlation PEAKS at
  // every multiple of the period; a strict argmax would pick whichever won
  // by float noise, placing a preview seek arbitrarily far from the edit.
  // Break ties between distinct local maxima (never between neighbours on
  // one peak's slope, which would bias a genuine lag toward 0) by smallest
  // |lag|, against the global max so the result is scan-order independent.
  let bestLag = 0;
  let best = -Infinity;
  for (let c = -range; c <= range; c++) {
    const r = corr[c + range]!;
    if (r < max - ALIGN_TIE_EPS) continue;
    const left = c > -range ? corr[c + range - 1]! : -Infinity;
    const right = c < range ? corr[c + range + 1]! : -Infinity;
    if (r < left || r < right) continue; // on a slope, not a peak
    if (best === -Infinity || Math.abs(c) < Math.abs(bestLag)) {
      best = r;
      bestLag = c;
    }
  }
  const { overlapSec } = testLag(a, b, bestLag, minOverlap);
  return { lagSec: bestLag * bs, correlation: best, overlapSec };
}

/**
 * testLag: Pearson correlation of A shifted by `lagBlocks` against B — A block
 * i lines up with B block (i - lagBlocks), so a moment at A-time t sits at
 * B-time t − lagBlocks·blockSec: lag > 0 means B starts EARLIER (B lost
 * lead-in), lag < 0 means B starts later (extra lead-in in front of it).
 * Returns the squared correlation (`corr²`) plus the overlap used; lags
 * sharing fewer than `minOverlap` blocks (default 10 s) score −1.
 */
export function testLag(
  a: Envelope,
  b: Envelope,
  lagBlocks: number,
  minOverlap = Math.ceil(10 / a.blockSec),
): { corr2: number; corr: number; overlapSec: number } {
  const iStart = Math.max(0, lagBlocks);
  const iEnd = Math.min(a.power.length, b.power.length + lagBlocks);
  const iLen = iEnd - iStart;
  if (iLen < minOverlap) return { corr2: -1, corr: -1, overlapSec: iLen * a.blockSec };
  // Mean-removed amplitude Pearson: gain differences cancel, exact silences
  // are dropped so lead-in/out padding can't dominate the score.
  let meanA = 0;
  let meanB = 0;
  let n = 0;
  for (let i = 0; i < iLen; i++) {
    const va = a.power[iStart + i]!;
    const vb = b.power[iStart + i - lagBlocks]!;
    if (va < EPS || vb < EPS) continue;
    meanA += Math.sqrt(va);
    meanB += Math.sqrt(vb);
    n++;
  }
  if (n < minOverlap * 0.5) return { corr2: -1, corr: -1, overlapSec: iLen * a.blockSec };
  meanA /= n;
  meanB /= n;
  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < iLen; i++) {
    const va = a.power[iStart + i]!;
    const vb = b.power[iStart + i - lagBlocks]!;
    if (va < EPS || vb < EPS) continue;
    const da = Math.sqrt(va) - meanA;
    const db = Math.sqrt(vb) - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  const denom = Math.sqrt(varA * varB);
  const usable = varA > n * meanA * meanA * 1e-20 && varB > n * meanB * meanB * 1e-20;
  if (!usable) return { corr2: -1, corr: -1, overlapSec: iLen * a.blockSec };
  const r = Math.max(-1, Math.min(1, cov / denom));
  return { corr2: r * r, corr: r, overlapSec: iLen * a.blockSec };
}

export type SongMatchStatus = "same" | "uncertain" | "different";

export type SongMatch = {
  status: SongMatchStatus;
  /**
   * Alignment lag in seconds. A musical moment that sits at time t in File A
   * sits at `t − lagSec` in File B — so lagSec < 0 means File B starts later
   * (extra lead-in in front of the music). Precision is the envelope block
   * size (0.125 s) — plenty for preview seek, coarse for waveform matching
   * by design.
   */
  lagSec: number;
  /** Alignment Pearson r (−1 when there is not enough envelope to align). */
  correlation: number;
  /** Shared timeline the correlation was computed over, seconds. */
  overlapSec: number;
};

/** Time of a musical moment at `aTime` in File B, given B's lag vs A. */
export function bTimeOf(lagSec: number, aTime: number): number {
  return aTime - lagSec;
}

const SAME_CUTOFF = 0.83;
const UNCERTAIN_CUTOFF = 0.55;
const MIN_OVERLAP_SEC = 12;
/** Lag search for similar-length copies (lead-in/out trims). */
const BASE_LAG_SEC = 30;

const matchCache = new WeakMap<Envelope, WeakMap<Envelope, SongMatch>>();

/**
 * Same-song verdict for two envelopes. The correlation over the shared
 * timeline is the evidence; duration alone never decides — a 30 s store
 * preview or a truncated download is the same recording, and the lag search
 * widens by the length difference so an excerpt from mid-song still finds
 * its place. Memoized per envelope pair (verdicts re-render constantly).
 */
export function songMatchOf(a: Envelope, b: Envelope): SongMatch {
  const cached = matchCache.get(a)?.get(b);
  if (cached) return cached;
  const durDiffSec = Math.abs(a.power.length - b.power.length) * a.blockSec;
  const { lagSec, correlation, overlapSec } = alignEnvelopes(
    a,
    b,
    Math.max(BASE_LAG_SEC, durDiffSec + 5),
  );
  let status: SongMatchStatus;
  if (overlapSec < MIN_OVERLAP_SEC || correlation === -1) {
    // Too little shared timeline to verify anything — say so, without
    // claiming two 4-second clips are different songs.
    status = "uncertain";
  } else if (correlation >= SAME_CUTOFF) {
    status = "same";
  } else if (correlation >= UNCERTAIN_CUTOFF) {
    status = "uncertain";
  } else {
    status = "different";
  }
  const match: SongMatch = { status, lagSec, correlation, overlapSec };
  let inner = matchCache.get(a);
  if (!inner) {
    inner = new WeakMap();
    matchCache.set(a, inner);
  }
  inner.set(b, match);
  return match;
}

/** Sample the envelope at a fractional block position (linear between blocks). */
export function sampleEnvelope(env: Envelope, indexFloat: number): number {
  if (indexFloat <= 0) return env.power[Math.max(0, Math.round(indexFloat))] ?? 0;
  if (indexFloat >= env.power.length - 1) return env.power[env.power.length - 1] ?? 0;
  const i = Math.floor(indexFloat);
  const frac = indexFloat - i;
  return env.power[i]! * (1 - frac) + env.power[i + 1]! * frac;
}

/** Mean power (dBFS) of an envelope over [startSec, endSec) in its own time. */
export function envelopeLevelDb(env: Envelope, startSec: number, endSec: number): number | null {
  const from = Math.max(0, Math.floor(startSec / env.blockSec));
  const to = Math.min(env.power.length, Math.ceil(endSec / env.blockSec));
  if (to <= from) return null;
  let sum = 0;
  for (let i = from; i < to; i++) sum += env.power[i]!;
  return 10 * Math.log10(sum / (to - from) + EPS);
}

type LevelInput = { envelope?: Envelope; durationSec: number; rmsDb: number };

/**
 * Loudness of two aligned copies over the passage they share. `offA`/`offB`
 * map reference time t to each file's own time (t + off). Whole-file RMS is
 * the fallback: a long quiet intro in one copy would otherwise skew the
 * level match applied during the music both copies contain.
 */
export function sharedPassageLevels(
  a: LevelInput,
  offA: number,
  b: LevelInput,
  offB: number,
  minSec = 5,
): { a: number; b: number; shared: boolean } {
  const fallback = { a: a.rmsDb, b: b.rmsDb, shared: false };
  if (!a.envelope || !b.envelope) return fallback;
  const lo = Math.max(-offA, -offB);
  const hi = Math.min(a.durationSec - offA, b.durationSec - offB);
  if (hi - lo < minSec) return fallback;
  const la = envelopeLevelDb(a.envelope, lo + offA, hi + offA);
  const lb = envelopeLevelDb(b.envelope, lo + offB, hi + offB);
  if (la == null || lb == null || la < -100 || lb < -100) return fallback;
  return { a: la, b: lb, shared: true };
}

// ── Content check over shared passages ─────────────────────────────────────
// The envelope only proves two files get louder and quieter together; two
// different songs with a similar contour pass it. After refinement, every
// copy has been measured over the SAME aligned passages, so their low/mid
// spectral balance must agree too. Lossy codecs barely touch this range;
// they remove highs, which is exactly what the comparison measures, so the
// check stops well below the lower copy's measured ceiling.

/** Third-octave band centres (Hz) used for the content check. */
export const CONTENT_BAND_HZ = [
  160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150,
] as const;
const THIRD_OCTAVE_EDGE = Math.pow(2, 1 / 6);
/** Mean absolute band deviation (dB, gain removed) that marks different content. */
export const CONTENT_MISMATCH_DB = 4;
/** Bands this far below a file's loudest band are ignored (codec noise floors). */
const CONTENT_FLOOR_DB = 45;
const MIN_CONTENT_BANDS = 6;

/** Mean power (dB) per content band from a mean dB spectrum. */
export function contentBandsDb(meanDb: Float32Array, hzPerBin: number): number[] {
  return CONTENT_BAND_HZ.map((centre) => {
    const lo = Math.max(1, Math.ceil(centre / THIRD_OCTAVE_EDGE / hzPerBin));
    const hi = Math.min(meanDb.length - 1, Math.floor((centre * THIRD_OCTAVE_EDGE) / hzPerBin));
    let sum = 0;
    let n = 0;
    for (let k = lo; k <= hi; k++) {
      sum += Math.pow(10, meanDb[k]! / 10);
      n++;
    }
    return n > 0 ? 10 * Math.log10(sum / n + EPS) : -Infinity;
  });
}

/**
 * Gain-independent mean absolute difference of two band profiles, over every
 * band below 80% of the lower measured ceiling. Each band is floored at its
 * file's loudest band minus CONTENT_FLOOR_DB, so codec noise floors can't
 * create differences, while energy present in one copy and absent from the
 * other still counts (sparse material must not escape the check). Null when
 * too few bands sit below the ceiling to judge.
 */
export function contentDeviationDb(a: number[], b: number[], ceilingHz: number): number | null {
  const finite = (v: number[]) => v.filter(Number.isFinite);
  if (finite(a).length === 0 || finite(b).length === 0) return null;
  const floorA = Math.max(...finite(a)) - CONTENT_FLOOR_DB;
  const floorB = Math.max(...finite(b)) - CONTENT_FLOOR_DB;
  const diffs: number[] = [];
  CONTENT_BAND_HZ.forEach((centre, i) => {
    if (centre * THIRD_OCTAVE_EDGE > 0.8 * ceilingHz) return;
    const x = a[i];
    const y = b[i];
    if (x === undefined || y === undefined) return;
    // -Infinity (no bins) clamps to the floor like any other silent band.
    diffs.push(Math.max(floorA, x) - Math.max(floorB, y));
  });
  if (diffs.length < MIN_CONTENT_BANDS) return null;
  const gain = diffs.reduce((s, d) => s + d, 0) / diffs.length;
  return diffs.reduce((s, d) => s + Math.abs(d - gain), 0) / diffs.length;
}

// ── Content check, part two: how the music moves ───────────────────────────
// Average band levels can agree for two different songs in the same style.
// What a recording cannot share with another is WHEN each band gets louder
// or quieter: notes, chords and hits land at the same moments in every copy
// of one recording. So the shared passages are cut into short chunks, the
// band levels of each chunk are taken, and two copies' chunk-by-band
// patterns are correlated after removing each band's average (EQ, codec
// tilt) and each chunk's overall level (gain, a common loudness arc).

/** Chunk length for the time-pattern check; tolerates ±0.06 s alignment error. */
export const CONTENT_CHUNK_SEC = 0.5;
/** Below this pattern correlation, two copies are not treated as one recording. */
export const CONTENT_MIN_CORRELATION = 0.6;
const MIN_CONTENT_CHUNKS = 8;

/** Band levels per chunk, flattened chunk-major (CONTENT_BAND_HZ.length per chunk). */
export type ContentChunks = { chunks: Float32Array; counts: number[] };

/**
 * Chunk-by-band levels (dB) from STFT frames (dB per bin). `regionFrames`
 * gives each analysis region's frame count, in order, so chunks never span a
 * gap between regions and the same region lines up chunk for chunk across
 * copies.
 */
export function contentChunksDb(
  frames: Float32Array[],
  regionFrames: number[],
  hzPerBin: number,
  hopSec: number,
): ContentChunks {
  const nb = CONTENT_BAND_HZ.length;
  const bins = CONTENT_BAND_HZ.map((centre) => [
    Math.max(1, Math.ceil(centre / THIRD_OCTAVE_EDGE / hzPerBin)),
    Math.floor((centre * THIRD_OCTAVE_EDGE) / hzPerBin),
  ]);
  const out: number[] = [];
  const counts: number[] = [];
  let f0 = 0;
  for (const count of regionFrames) {
    const nChunks = Math.floor((count * hopSec) / CONTENT_CHUNK_SEC);
    for (let c = 0; c < nChunks; c++) {
      const from = f0 + Math.floor((c * CONTENT_CHUNK_SEC) / hopSec);
      const to = Math.min(f0 + count, f0 + Math.floor(((c + 1) * CONTENT_CHUNK_SEC) / hopSec));
      for (let b = 0; b < nb; b++) {
        const [lo, hi] = bins[b]!;
        let sum = 0;
        let n = 0;
        for (let f = from; f < to; f++) {
          const frame = frames[f]!;
          for (let k = lo!; k <= Math.min(hi!, frame.length - 1); k++) {
            sum += Math.pow(10, frame[k]! / 10);
            n++;
          }
        }
        out.push(n > 0 ? 10 * Math.log10(sum / n + EPS) : -Infinity);
      }
    }
    counts.push(nChunks);
    f0 += count;
  }
  return { chunks: Float32Array.from(out), counts };
}

/**
 * Correlation (−1…1) of two copies' chunk-by-band patterns over the bands
 * below 80% of the lower ceiling, double-centred (band means and chunk means
 * removed). Null when too little audio qualifies to judge.
 */
export function contentPatternCorrelation(
  a: ContentChunks,
  b: ContentChunks,
  ceilingHz: number,
): number | null {
  const nb = CONTENT_BAND_HZ.length;
  const bands = CONTENT_BAND_HZ.map((c, i) => [c, i] as const)
    .filter(([c]) => c * THIRD_OCTAVE_EDGE <= 0.8 * ceilingHz)
    .map(([, i]) => i);
  if (bands.length < MIN_CONTENT_BANDS || a.counts.length !== b.counts.length) return null;
  const floorOf = (x: ContentChunks) => {
    let max = -Infinity;
    for (const v of x.chunks) if (Number.isFinite(v) && v > max) max = v;
    return max - CONTENT_FLOOR_DB;
  };
  const fa = floorOf(a);
  const fb = floorOf(b);
  if (!Number.isFinite(fa) || !Number.isFinite(fb)) return null;
  // Paired rows: chunk c of region r in both copies.
  const rowsA: number[][] = [];
  const rowsB: number[][] = [];
  let offA = 0;
  let offB = 0;
  for (let r = 0; r < a.counts.length; r++) {
    const n = Math.min(a.counts[r]!, b.counts[r]!);
    for (let c = 0; c < n; c++) {
      rowsA.push(bands.map((i) => Math.max(fa, a.chunks[(offA + c) * nb + i]!)));
      rowsB.push(bands.map((i) => Math.max(fb, b.chunks[(offB + c) * nb + i]!)));
    }
    offA += a.counts[r]!;
    offB += b.counts[r]!;
  }
  if (rowsA.length < MIN_CONTENT_CHUNKS) return null;
  const centre = (rows: number[][]) => {
    const colMean = bands.map((_, j) => rows.reduce((s, row) => s + row[j]!, 0) / rows.length);
    return rows.map((row) => {
      const x = row.map((v, j) => v - colMean[j]!);
      const m = x.reduce((s, v) => s + v, 0) / x.length;
      return x.map((v) => v - m);
    });
  };
  const ca = centre(rowsA).flat();
  const cb = centre(rowsB).flat();
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < ca.length; i++) {
    sab += ca[i]! * cb[i]!;
    saa += ca[i]! * ca[i]!;
    sbb += cb[i]! * cb[i]!;
  }
  // No movement at all in either copy (a steady tone): nothing to verify.
  if (saa < 1e-9 || sbb < 1e-9) return null;
  return sab / Math.sqrt(saa * sbb);
}
