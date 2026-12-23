import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  alignEnvelopes,
  bTimeOf,
  envelopeFromMono,
  envelopeFromTaps,
  sampleEnvelope,
  CONTENT_BAND_HZ,
  CONTENT_MIN_CORRELATION,
  contentPatternCorrelation,
  sharedPassageLevels,
  songMatchOf,
  testLag,
  type Envelope,
} from "./align.ts";

const BS = 0.125;
const blocks = (n: number, fill: (i: number) => number): Envelope => {
  const power = new Float32Array(n);
  for (let i = 0; i < n; i++) power[i] = fill(i);
  return { blockSec: BS, power };
};

/** Smooth identifiable envelope: slow musical swells, no flat runs. */
const musicish = (n: number): Envelope =>
  blocks(n, (i) => {
    const s = Math.sin(i / 23) * 0.4 + Math.sin(i / 7 + 1.3) * 0.3 + 0.8;
    return s * s; // power-scale, positive
  });

describe("envelopeFromMono", () => {
  it("does not call silent or constant recordings different", () => {
    for (const value of [0, 0.5]) {
      const env = blocks(160, () => value);
      assert.equal(songMatchOf(env, env).status, "uncertain");
    }
  });
  it("averages mean-square power per 0.125 s block", () => {
    // 8000 Hz → 1000 samples per block. Blocks 0,1: flat 0.5 and 1.
    const mono = new Float32Array(2000);
    for (let i = 0; i < 1000; i++) mono[i] = Math.sqrt(0.5);
    for (let i = 1000; i < 2000; i++) mono[i] = 1;
    const env = envelopeFromMono(mono, 8000);
    assert.equal(env.blockSec, 0.125);
    assert.equal(env.power.length, 2);
    assert.ok(Math.abs(env.power[0]! - 0.5) < 1e-6);
    assert.ok(Math.abs(env.power[1]! - 1) < 1e-6);
  });

  it("never emits an empty envelope", () => {
    const env = envelopeFromMono(new Float32Array(0), 44100);
    assert.equal(env.power.length, 1);
  });
});

describe("testLag (lag direction: A[i] pairs with B[i - lag])", () => {
  it("finds lag 0 and full correlation for identical envelopes", () => {
    const a = musicish(200);
    const r = testLag(a, a, 0);
    assert.ok(r.corr > 0.999);
    assert.ok(Math.abs(r.overlapSec - 25) < 0.2);
  });

  it("pairs A[i] with B[i - lag]: a B delayed by k blocks peaks at lag = -k", () => {
    // B leads with k blocks of distinct filler, then A's content from its
    // start: B[i] = A[i - k] past the head. For A[i] ↔ B[i - lag] to hold,
    // lag must be -k (negative lag = B starts later).
    const a = musicish(200);
    const k = 8;
    const b = blocks(200, (i) => (i < k ? 0.29 : a.power[i - k]!));
    const at0 = testLag(a, b, 0);
    const atK = testLag(a, b, k);
    const atMinusK = testLag(a, b, -k);
    assert.ok(atMinusK.corr > 0.999, `corr at -k ${atMinusK.corr}`);
    assert.ok(atMinusK.corr2 > at0.corr2, "peak must beat lag 0");
    assert.ok(atMinusK.corr2 > atK.corr2, "peak must beat +k");
  });

  it("a B advanced (starts earlier by k blocks) peaks at lag = +k", () => {
    const a = musicish(200);
    // B[i] = A[i + 8]: B's block i is A's 1-second-later content.
    const b = blocks(192, (i) => a.power[i + 8]!);
    const at = testLag(a, b, 8);
    assert.ok(at.corr > 0.999, `corr at +k ${at.corr}`);
  });

  it("returns corr -1 when the overlap is under 10 s", () => {
    const a = musicish(80); // 10 s
    const r = testLag(
      a,
      blocks(80, () => 1),
      20,
    ); // 60 blocks = 7.5 s overlap
    assert.equal(r.corr, -1);
  });
});

describe("alignEnvelopes", () => {
  it("recovers a 1 s delay at block resolution", () => {
    const a = musicish(240); // 30 s
    const k = 8; // 1 s
    // B = 1 s of distinct filler, then A's content from its start: B starts
    // 1 s LATE relative to A, so B[i] = A[i - k] past the filler head.
    const b = blocks(240, (i) => (i < k ? 0.31 : a.power[i - k]!));
    const { lagSec, correlation } = alignEnvelopes(a, b);
    assert.ok(Math.abs(lagSec + k * BS) <= BS / 2, `lagSec ${lagSec}, want ${-k * BS}`);
    assert.ok(correlation > 0.99);
  });

  it("is gain-invariant (amplitude Pearson, mean-removed)", () => {
    const a = musicish(200);
    const b = blocks(200, (i) => a.power[i]! * 9);
    const { lagSec, correlation } = alignEnvelopes(a, b);
    assert.equal(lagSec, 0);
    assert.ok(correlation > 0.999);
  });

  // Two copies of the same periodic material produce near-identical
  // correlations at every integer multiple of the period (here ~1e-5 apart
  // from strided-tap float noise); the scan must keep lag 0, not wander to
  // whichever multi-period lag happened to edge out the rest.
  const periodicShapes: [string, (t: number) => number, number[]][] = [
    ["near-constant master (period 5.3 s)", (t) => 0.95 + 0.05 * Math.sin((2 * Math.PI * t) / 5.3), [26.5]],
    [
      "repeating percussion (period 0.5 s)",
      (t) => {
        const tb = t % 0.5;
        return Math.exp(-tb * 30) * (0.8 + 0.2 * Math.sin((2 * Math.PI * t) / 11));
      },
      [22],
    ],
  ];

  for (const [name, shape, tieLagSecs] of periodicShapes) {
    it(`prefers lag 0 over tied periodic lags (${name})`, () => {
      const taps = (sr: number) =>
        envelopeFromTaps(Math.floor(240 * sr), sr, (i) => shape(i / sr));
      const a = taps(48000);
      const b = taps(44100);
      const { lagSec, correlation } = alignEnvelopes(a, b);
      assert.equal(Math.abs(lagSec), 0, `lagSec ${lagSec}, want 0`);
      assert.ok(correlation > 0.999);
      // The lags it must refuse are genuine ties of the returned one.
      for (const tieLagSec of tieLagSecs) {
        const r = testLag(a, b, Math.round(tieLagSec / a.blockSec)).corr;
        assert.ok(
          Math.abs(r - correlation) < 2e-3,
          `lag ${tieLagSec}s r=${r} should tie the returned ${correlation}`,
        );
      }
    });
  }

  // The tie-break must only arbitrate between distinct peaks: on a slow,
  // smooth envelope the lags beside the true one sit within the tie epsilon,
  // and must not drag an exact trim one block toward 0.
  it("keeps the exact lag of a trim on a broad correlation peak", () => {
    const shape = (t: number) =>
      1 + 0.3 * Math.sin(t / 3.1) + 0.2 * Math.sin(t / 7.7 + 1) + 0.15 * Math.sin(t / 1.9 + 2);
    const n = 240 / BS;
    for (const cutSec of [-8, -3, 3, 8]) {
      const k = Math.round(cutSec / BS);
      const a = blocks(n, (i) => shape(i * BS) ** 2);
      const b = blocks(n, (i) => shape((i + k) * BS) ** 2);
      const { lagSec, correlation } = alignEnvelopes(a, b);
      assert.equal(lagSec, cutSec, `cut ${cutSec}s`);
      assert.ok(correlation > 0.9999);
    }
  });
});

describe("songMatchOf", () => {
  it("verifies identical takes as same with lag 0", () => {
    const a = musicish(400); // 50 s
    const m = songMatchOf(
      a,
      blocks(400, (i) => a.power[i]!),
    );
    assert.equal(m.status, "same");
    assert.equal(m.lagSec, 0);
    assert.ok(m.correlation > 0.999);
  });

  it("verifies a trimmed copy as same with the right lag sign", () => {
    // A carries 4 s of (near-)silence lead-in before the music; B is the
    // music only — B starts 4 s EARLIER in the timeline, which the pairing
    // direction (A[i] ↔ B[i - lag]) encodes as POSITIVE lag = +4 s.
    const pad = 32;
    const body = musicish(360);
    const a = blocks(360 + pad, (i) => (i < pad ? 1e-9 : body.power[i - pad]!));
    const b = body;
    const m = songMatchOf(a, b);
    assert.equal(m.status, "same");
    assert.ok(Math.abs(m.lagSec - pad * BS) <= BS / 2.0001, `lagSec ${m.lagSec}`);
    // The lag is the cross-time map: bTime = aTime - lagSec.
    assert.equal(bTimeOf(m.lagSec, pad * BS), 0);
  });

  it("calls unrelated takes different", () => {
    const a = musicish(400);
    // Decorrelated: wide pseudorandom swells share no shape with A.
    const b = blocks(400, (i) => {
      const jitter = (((i * 2654435761) % 97) / 97) * 1.7 + 0.05;
      return jitter * jitter;
    });
    const m = songMatchOf(a, b);
    assert.equal(m.status, "different");
  });

  it("returns uncertain — not different — when the shared timeline is under 12 s", () => {
    const a = musicish(90); // 11.25 s
    const m = songMatchOf(
      a,
      blocks(90, (i) => a.power[i]!),
    );
    assert.equal(m.status, "uncertain");
    assert.ok(m.overlapSec < 12);
  });

  it("verifies a short excerpt (store preview) as same, never different by length alone", () => {
    // A: 120 s song. B: a 30 s preview cut from 60 s in — 4× shorter, and
    // the lag (60 s) is far outside the ±30 s trim search for equal lengths.
    const a = blocks(960, (i) => {
      const s =
        Math.sin(i / 23) * 0.4 + Math.sin(i / 7 + 1.3) * 0.3 + Math.sin(i / 3.1) * 0.2 + 0.9;
      return s * s;
    });
    const start = 480;
    const b = blocks(240, (i) => a.power[start + i]!);
    const m = songMatchOf(a, b);
    assert.equal(m.status, "same");
    assert.ok(Math.abs(m.lagSec - start * BS) <= BS / 2, `lagSec ${m.lagSec}`);
    assert.equal(bTimeOf(m.lagSec, 75), 15);
  });

  it("ignores sliver overlaps: a chance tail-to-head match can't outvote the whole files", () => {
    // B is unrelated to A except that its last 12 s copy A's first 12 s. The
    // only perfect match needs a lag leaving 12 s of 50 s overlapping — not
    // how two copies of one song line up — so the verdict is "different".
    const a = musicish(400);
    const tail = 96;
    const b = blocks(400, (i) => {
      if (i >= 400 - tail) return a.power[i - (400 - tail)]!;
      const jitter = (((i * 2654435761) % 97) / 97) * 1.7 + 0.05;
      return jitter * jitter;
    });
    const m = songMatchOf(a, b);
    assert.equal(m.status, "different");
    assert.ok(m.overlapSec >= 0.6 * 50, `overlap ${m.overlapSec}`);
  });

  it("memoizes per envelope pair", () => {
    const a = musicish(400);
    const b = blocks(400, (i) => a.power[i]!);
    assert.equal(songMatchOf(a, b), songMatchOf(a, b));
  });
});

describe("bTimeOf", () => {
  it("maps A time to B time as bTime = aTime - lagSec", () => {
    // B starts 2 s later than A (lagSec = -2): A's chorus at 30 s sits at 32 s.
    assert.equal(bTimeOf(-2, 30), 32);
    // B starts 1 s earlier (lagSec = +1): A's 30 s sits at B 29 s.
    assert.equal(bTimeOf(1, 30), 29);
    assert.equal(bTimeOf(0, 5), 5);
  });
});

describe("sampleEnvelope", () => {
  it("interpolates linearly between blocks and clamps at the edges", () => {
    const env = blocks(4, (i) => i + 1); // 1,2,3,4
    assert.equal(sampleEnvelope(env, 0), 1);
    assert.equal(sampleEnvelope(env, 0.5), 1.5);
    assert.equal(sampleEnvelope(env, 2.25), 3.25);
    assert.equal(sampleEnvelope(env, 99), 4);
    assert.equal(sampleEnvelope(env, -5), 1);
  });
});

describe("sharedPassageLevels", () => {
  const env = (power: number[]) => ({ blockSec: 1, power: Float32Array.from(power) });
  const music = Array.from({ length: 30 }, () => 0.1);

  it("ignores a quiet intro that only one copy has", () => {
    // B = 10 s near-silent intro + the same 30 s of music at the same level.
    const a = { envelope: env(music), durationSec: 30, rmsDb: -10 };
    const b = { envelope: env([...Array(10).fill(1e-6), ...music]), durationSec: 40, rmsDb: -11.2 };
    // A moment at reference (A) time t sits at t + 10 in B.
    const levels = sharedPassageLevels(a, 0, b, 10);
    assert.equal(levels.shared, true);
    assert.ok(Math.abs(levels.a - levels.b) < 1e-6, `${levels.a} vs ${levels.b}`);
  });

  it("falls back to whole-file RMS without enough shared audio", () => {
    const a = { envelope: env(music), durationSec: 30, rmsDb: -10 };
    const b = { envelope: env(music), durationSec: 30, rmsDb: -13 };
    assert.deepEqual(sharedPassageLevels(a, 0, b, 28), { a: -10, b: -13, shared: false });
  });
});

describe("contentPatternCorrelation", () => {
  const nb = CONTENT_BAND_HZ.length;
  // A deterministic "melody": which band is loud changes every chunk.
  const chunks = (seed: number, n: number, shape: (b: number, c: number) => number) => {
    const out = new Float32Array(n * nb);
    for (let c = 0; c < n; c++)
      for (let b = 0; b < nb; b++)
        out[c * nb + b] = -40 + 20 * Math.sin(seed * 1.7 * (b + 1) * (c + 3)) + shape(b, c);
    return { chunks: out, counts: [n] };
  };

  it("matches one recording despite gain, EQ tilt and a loudness arc", () => {
    const a = chunks(1, 32, () => 0);
    const b = chunks(1, 32, (band, c) => -6 + band * 0.8 + 10 * Math.sin(c / 10));
    assert.ok(contentPatternCorrelation(a, b, 20000)! > 0.99);
  });

  it("separates different music with the same overall shape", () => {
    const r = contentPatternCorrelation(
      chunks(1, 32, () => 0),
      chunks(2, 32, () => 0),
      20000,
    );
    assert.ok(r !== null && r < CONTENT_MIN_CORRELATION, String(r));
  });

  it("cannot judge a steady signal or too few chunks", () => {
    const steady = { chunks: new Float32Array(32 * nb).fill(-30), counts: [32] };
    assert.equal(contentPatternCorrelation(steady, steady, 20000), null);
    assert.equal(
      contentPatternCorrelation(
        chunks(1, 4, () => 0),
        chunks(1, 4, () => 0),
        20000,
      ),
      null,
    );
  });
});
