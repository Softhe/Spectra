// Regression suite for the quality-judgment layer: classes, scores,
// verdicts, and header parsing. Pure functions only. runs in milliseconds
// under `npm test` (no browser, no audio files).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import {
  analyzeFile,
  scanSourceStats,
  bitGridCheck,
  classifyQuality,
  compareAnalyses,
  decodeErrorMessage,
  decodeRateFor,
  decodedBelowFileRate,
  limitLabel,
  pickRegions,
  pickRegionsFromBuffer,
  resampleFramesToDisplay,
  runDsp,
  scoreOf,
} from "./analyze.ts";
import { fft } from "./fft.ts";
import { sniffContainer } from "./sniff.ts";
import { rankedIds } from "./rank.ts";
import { sharedClipFraction } from "./refine.ts";
import type { Analysis, QualityClass, RolloffKind } from "./types.ts";

describe("resource and invalid-sample guards", () => {
  it("counts clipping only inside measured passages and resets runs between them", () => {
    const audio = new Float32Array(100).fill(1);
    audio.fill(0, 20, 80);
    assert.equal(sharedClipFraction(audio, [{ start: 20, end: 80 }]), 0);
    assert.equal(sharedClipFraction(audio, [{ start: 0, end: 20 }]), 1);
    assert.equal(
      sharedClipFraction(audio, [
        { start: 0, end: 10 },
        { start: 90, end: 100 },
      ]),
      0,
    );
  });
  it("rejects oversized non-WAV files without reading the full file", async () => {
    const file = new File([new Uint8Array(64)], "large.flac");
    Object.defineProperty(file, "size", { value: 700 * 1024 * 1024 });
    Object.defineProperty(file, "arrayBuffer", {
      value: () => {
        throw new Error("full read attempted");
      },
    });
    await assert.rejects(
      analyzeFile(file),
      (error: Error) => !error.message.includes("full read attempted"),
    );
  });
  it("keeps streaming statistics finite when channels contain invalid samples", async () => {
    const left = new Float32Array(512).fill(0.25);
    const right = new Float32Array(512).fill(0.25);
    left[20] = NaN;
    right[30] = Infinity;
    const stats = await scanSourceStats({
      sampleRate: 8000,
      length: 512,
      numberOfChannels: 2,
      async sliceChannels(start, end) {
        return [left.slice(start, end), right.slice(start, end)];
      },
    });
    for (const value of [stats.rmsDb, stats.crestDb, stats.stereoWidth, ...stats.envelope.power])
      assert.ok(Number.isFinite(value));
  });
});

function mkAnalysis(o: {
  id?: string;
  cutoff?: number;
  rolloff?: RolloffKind;
  score?: number;
  cls?: QualityClass;
  codec?: string;
  claimed?: number | null;
  ckbps?: number;
  limited?: boolean;
  duration?: number;
}): Analysis {
  return {
    id: o.id ?? "x",
    fileName: o.id ?? "x",
    fileSize: 0,
    mimeType: "",
    objectUrl: "",
    durationSec: o.duration ?? 146,
    envelope: {
      blockSec: 0.125,
      power: Float32Array.from(
        { length: 160 },
        (_, i) => 1 + 0.2 * Math.sin(i / 7) + 0.1 * Math.cos(i / 13),
      ),
    },
    sampleRate: 44100,
    channels: 2,
    container: {
      codec: o.codec ?? "MP3",
      sampleRate: 44100,
      channels: 2,
      bitDepth: 16,
      claimedKbps: o.claimed ?? null,
      vbr: null,
    },
    containerKbps: o.ckbps ?? 0,
    cutoffHz: o.cutoff ?? 22050,
    nyquistHz: 22050,
    rolloff: o.rolloff ?? "natural",
    brickwallHz: null,
    qualityClass: o.cls ?? "lossless",
    score: o.score ?? 90,
    scoreParts: { ceiling: 62, rolloff: 12, air: 14, clarity: 12, clip: 0 },
    sourceLimited: o.limited ?? false,
    liteAnalysis: false,
    cacheKey: null,
    peakDb: 0,
    rmsDb: -9,
    crestDb: 9,
    clipFraction: 0,
    stereoWidth: 0.1,
    hfOccupancy: 0.3,
    hfSlope: 0,
    meanDb: new Float32Array(),
    meanDbHzPerBin: 0,
    spectrogram: {
      frames: new Float32Array(),
      nFrames: 0,
      nBins: 0,
      maxHz: 0,
      durationSec: 0,
      excerptStartSec: 0,
    },
  };
}

describe("classifyQuality", () => {
  it("grades a full-bandwidth natural encode lossless", () => {
    assert.equal(classifyQuality(22039, 22050, "natural", 0.56), "lossless");
  });
  it("walks the ladder by ceiling", () => {
    assert.equal(classifyQuality(19638, 22050, "brickwall", 0.56), "high");
    assert.equal(classifyQuality(18292, 22050, "brickwall", 0.25), "medium");
    assert.equal(classifyQuality(15902, 22050, "brickwall", 0.02), "standard");
    assert.equal(classifyQuality(12188, 22050, "brickwall", 0), "low");
    assert.equal(classifyQuality(8000, 22050, "brickwall", 0), "telephone");
  });
  it("caps starved full-band mush at low", () => {
    assert.equal(classifyQuality(22050, 22050, "natural", 1, { bbFlatness: 0.7 }), "low");
  });
  it("caps source-limited ceilings at high", () => {
    assert.equal(classifyQuality(22039, 22050, "natural", 0.16, { sourceLimited: true }), "high");
  });
  it("does not punish 48 kHz lossless for living under 22 kHz", () => {
    assert.equal(classifyQuality(22000, 24000, "natural", 0.5), "lossless");
    assert.equal(classifyQuality(21500, 24000, "natural", 0.5), "high");
  });
  it("grades lossy ceilings by absolute frequency, not by sample rate", () => {
    // Encoder low-passes don't move with the rate: a 20 kHz natural ceiling
    // is the same encode at 48 kHz as at 44.1 kHz.
    for (const [hz, occ] of [
      [20000, 0.25],
      [18600, 0.1],
      [17100, 0.05],
      [14200, 0],
      [10100, 0],
    ]) {
      for (const r of ["natural", "brickwall"] as const) {
        assert.equal(
          classifyQuality(hz, 24000, r, occ),
          classifyQuality(hz, 22050, r, occ),
          `${hz} Hz ${r}`,
        );
      }
    }
    assert.equal(classifyQuality(20000, 24000, "natural", 0.25), "high");
  });
});

describe("scoreOf", () => {
  const base = {
    cutoffHz: 22039,
    nyquistHz: 22050,
    rolloff: "natural" as RolloffKind,
    hfOccupancy: 0.56,
    clipFraction: 0,
    bbFlatness: 0.115,
  };
  it("scores a transparent master in the mid-90s", () => {
    const { total: s, parts } = scoreOf(base);
    assert.ok(s > 90 && s <= 100, `got ${s}`);
    // Parts explain the whole: ceiling dominates, nothing docked.
    assert.equal(parts.rolloff, 12);
    assert.equal(parts.clip, 0);
    assert.ok(
      Math.abs(parts.ceiling + parts.rolloff + parts.air + parts.clarity + parts.clip - s) < 1e-6,
    );
  });
  it("scores a 128k-style brickwall in the low 60s", () => {
    const { total: s, parts } = scoreOf({
      ...base,
      cutoffHz: 15902,
      rolloff: "brickwall",
      hfOccupancy: 0.024,
      bbFlatness: 0.027,
    });
    assert.ok(s > 55 && s < 68, `got ${s}`);
    assert.equal(parts.rolloff, 0);
    assert.ok(parts.ceiling < 50, `ceiling part ${parts.ceiling}`);
  });
  it("caps starved mush at 35", () => {
    assert.ok(scoreOf({ ...base, hfOccupancy: 1, bbFlatness: 0.7 }).total <= 35);
  });
  it("docks sustained clipping", () => {
    assert.ok(scoreOf({ ...base, clipFraction: 0.005 }).total < scoreOf(base).total - 10);
  });
});

describe("compareAnalyses", () => {
  it("does not award points for unavailable shared measurements or uncertain recordings", () => {
    const files = [mkAnalysis({ id: "a", score: 95 }), mkAnalysis({ id: "b", score: 40 })];
    const excluded = new Set<string>();
    const pending = rankedIds(files, undefined, excluded, true);
    assert.deepEqual(pending.pointsById, { a: 0, b: 0 });
    assert.equal(pending.outsiders.size, 2);
    assert.equal(excluded.size, 0);
    const short = { blockSec: 0.125, power: new Float32Array([1, 2, 3]) };
    const uncertain = rankedIds(files.map((file) => ({ ...file, envelope: short })));
    assert.deepEqual(uncertain.pointsById, { a: 0, b: 0 });
    assert.equal(uncertain.outsiders.size, 2);
  });
  it("withholds a preference when either recording envelope is absent", () => {
    const a = mkAnalysis({ cutoff: 22000, score: 95 });
    const b = mkAnalysis({ cutoff: 12000, score: 40 });
    const c = compareAnalyses({ ...a, envelope: undefined }, b);
    assert.equal(c.winner, "tie");
    assert.equal(c.identityStatus, "unverified");
    assert.equal(c.outcome, "not-comparable");
  });
  it("withholds a large apparent quality lead when recording identity is uncertain", () => {
    const envelope = {
      blockSec: 0.125,
      power: Float32Array.from({ length: 32 }, (_, i) => 1 + Math.sin(i)),
    };
    const c = compareAnalyses(
      { ...mkAnalysis({ cutoff: 22000, score: 95 }), envelope },
      { ...mkAnalysis({ cutoff: 12000, score: 40 }), envelope },
    );
    assert.equal(c.winner, "tie");
    assert.equal(c.outcome, "not-comparable");
    assert.deepEqual(c.reasons, ["identity-uncertain"]);
  });

  it("does not compare a refined file against an unrefined or differently measured copy", () => {
    const shared = {
      status: "shared" as const,
      key: "windows-1",
      measuredSec: 16,
      overlapSec: 158,
      windows: 4,
    };
    const a = { ...mkAnalysis({ cutoff: 22000, score: 95 }), comparisonCoverage: shared };
    for (const coverage of [
      undefined,
      { status: "unavailable" as const },
      { ...shared, key: "windows-2" },
    ]) {
      const c = compareAnalyses(a, {
        ...mkAnalysis({ cutoff: 12000, score: 40 }),
        comparisonCoverage: coverage,
      });
      assert.equal(c.winner, "tie");
      assert.deepEqual(c.reasons, ["shared-measurement-unavailable"]);
    }
    const c = compareAnalyses(a, {
      ...mkAnalysis({ cutoff: 12000, score: 40 }),
      comparisonCoverage: shared,
    });
    assert.equal(c.winner, "a");
    assert.equal(c.coverage?.measuredSec, 16);
    assert.equal(c.coverage?.overlapSec, 158);
  });

  it("describes a neutral measurement without claiming equal fidelity", () => {
    const c = compareAnalyses(mkAnalysis({}), mkAnalysis({}));
    assert.equal(c.outcome, "inconclusive");
    assert.equal(c.headline, "No clear quality difference detected");
    assert.match(c.detail, /do not establish equal fidelity/);
  });
  it("declares the wider-bandwidth copy winner on the reported user case", () => {
    const c = compareAnalyses(
      mkAnalysis({
        id: "A",
        cutoff: 21900,
        rolloff: "steep",
        score: 84,
        cls: "high",
        codec: "FLAC",
        ckbps: 824,
      }),
      mkAnalysis({
        id: "B",
        cutoff: 19300,
        rolloff: "natural",
        score: 85,
        cls: "high",
        codec: "WAV",
        claimed: 1411,
        ckbps: 1411,
      }),
    );
    assert.equal(c.winner, "a");
    assert.equal(c.confidence, "high");
    assert.match(c.headline, /File A likely preserves more/);
    assert.match(c.detail, /WAV.*band-limited/);
  });
  it("lets a 1-point score gap not veto kilohertz of bandwidth, but a 20-point gap does", () => {
    const narrowWin = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 21900, score: 84 }),
      mkAnalysis({ id: "B", cutoff: 19300, score: 85 }),
    );
    assert.equal(narrowWin.winner, "a");
    const crushed = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22000, score: 70 }),
      mkAnalysis({ id: "B", cutoff: 19000, score: 92 }),
    );
    assert.equal(crushed.winner, "b");
    assert.equal(crushed.confidence, "medium");
  });
  it("wins on a decisive score gap alone", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22039, score: 100 }),
      mkAnalysis({ id: "B", cutoff: 22039, score: 87 }),
    );
    assert.equal(c.winner, "a");
  });
  it("names both ceilings when a tie still shows a visible gap", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 20000, score: 70 }),
      mkAnalysis({ id: "B", cutoff: 19000, score: 76 }),
    );
    assert.equal(c.winner, "tie");
    assert.match(c.detail, /File A reaches 20\.0 kHz and File B 19\.0 kHz/);
  });
  it("keeps the classic line for near-identical ceilings", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 16000, score: 70 }),
      mkAnalysis({ id: "B", cutoff: 15800, score: 71 }),
    );
    assert.equal(c.winner, "tie");
    assert.match(c.detail, /Both reach about 16\.0 kHz/);
  });
  it("explains source-limited ties", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22039, score: 91, limited: true }),
      mkAnalysis({ id: "B", cutoff: 22039, score: 93, limited: true }),
    );
    assert.equal(c.winner, "tie");
    assert.match(c.detail, /estimate, not proof/);
  });
  it("never claims more air for a score win over an equal-or-higher ceiling", () => {
    // A: natural 19 kHz, B: brickwalled 20 kHz. the score overrides the
    // 1 kHz bandwidth gap, so "more air kept" would contradict itself.
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 19000, rolloff: "natural", score: 88, cls: "high" }),
      mkAnalysis({ id: "B", cutoff: 20000, rolloff: "brickwall", score: 70, cls: "high" }),
    );
    assert.equal(c.winner, "a");
    assert.doesNotMatch(c.detail, /more air kept/);
    assert.match(c.detail, /File A reaches 19\.0 kHz and File B 20\.0 kHz/);
    assert.match(c.detail, /natural rolloff.*brickwall low-pass/);
    assert.match(c.detail, /88 vs 70/);
    // A genuine bandwidth win keeps the classic line.
    const wide = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22000, score: 92 }),
      mkAnalysis({ id: "B", cutoff: 16000, rolloff: "brickwall", score: 62, cls: "standard" }),
    );
    assert.match(
      wide.detail,
      /^22\.0 kHz of estimated bandwidth versus 16\.0 kHz. 6\.0 kHz more measured high-frequency reach\./,
    );
  });
  it("flags a band-limited CAF wrapper like the other lossless shells", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22000, score: 90, codec: "CAF" }),
      mkAnalysis({ id: "B", cutoff: 16000, score: 62, cls: "standard", codec: "CAF", ckbps: 1200 }),
    );
    assert.equal(c.winner, "a");
    assert.match(c.detail, /CAF .*band-limited/);
  });
  it("does not accuse a source-limited lossless file of being band-limited", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "A", cutoff: 22039, score: 95 }),
      mkAnalysis({ id: "B", cutoff: 22039, score: 80, cls: "high", codec: "FLAC", limited: true }),
    );
    assert.equal(c.winner, "a");
    assert.doesNotMatch(c.detail, /band-limited/);
  });
  it("flags a fake-lossless WINNER that shows an encoder brickwall", () => {
    const c = compareAnalyses(
      mkAnalysis({
        id: "A",
        cutoff: 20000,
        rolloff: "brickwall",
        score: 80,
        cls: "high",
        codec: "FLAC",
        ckbps: 900,
      }),
      mkAnalysis({ id: "B", cutoff: 16000, rolloff: "brickwall", score: 60, cls: "standard" }),
    );
    assert.equal(c.winner, "a");
    assert.match(c.detail, /File A is wrapped as FLAC .*band-limited/);
  });
  it("does not flag a steep-but-wide lossless winner", () => {
    const c = compareAnalyses(
      mkAnalysis({
        id: "A",
        cutoff: 21900,
        rolloff: "steep",
        score: 84,
        cls: "high",
        codec: "FLAC",
        ckbps: 824,
      }),
      mkAnalysis({ id: "B", cutoff: 16000, rolloff: "brickwall", score: 60, cls: "standard" }),
    );
    assert.equal(c.winner, "a");
    assert.doesNotMatch(c.detail, /File A is wrapped/);
  });
});

describe("decodeRateFor", () => {
  it("lifts sub-32 kHz AAC hints to their SBR output rate", () => {
    assert.equal(decodeRateFor(22050, "AAC"), 44100);
    assert.equal(decodeRateFor(24000, "AAC"), 48000); // 44.1 would cut 22.05–24 kHz
    assert.equal(decodeRateFor(11025, "AAC"), 44100);
    assert.equal(decodeRateFor(16000, "AAC"), 48000);
  });
  it("leaves every other rate and codec at its own rate", () => {
    assert.equal(decodeRateFor(44100, "AAC"), 44100);
    assert.equal(decodeRateFor(32000, "AAC"), 32000);
    assert.equal(decodeRateFor(22050, "FLAC"), 22050);
    assert.equal(decodeRateFor(24000, "MP3"), 24000);
    assert.equal(decodeRateFor(22050, "PCM"), 22050);
    assert.equal(decodeRateFor(22050, null), 22050);
    assert.equal(decodeRateFor(null, "AAC"), null);
  });
});

describe("resampleFramesToDisplay", () => {
  it("never extrapolates past the last FFT bin on the top row", () => {
    const frame = new Float32Array(2048).fill(-60);
    frame[2046] = -20;
    frame[2047] = -100;
    const d = resampleFramesToDisplay([frame], 44100, 0, 1);
    // Old code: 2·(−100) − (−20) = −180 dB of invented energy.
    assert.equal(d.frames[d.nBins - 1], -100);
    for (const v of d.frames) assert.ok(v >= -100 && v <= -20, `out of range: ${v}`);
  });
});

describe("bitGridCheck", () => {
  const signal = (n: number, bits: number, dither = false) => {
    const x = new Float32Array(n);
    const scale = 2 ** (bits - 1);
    for (let i = 0; i < n; i++) {
      const v = 0.5 * Math.sin(i * 0.0137) + 0.2 * Math.sin(i * 0.31);
      x[i] = dither ? v + (Math.random() - 0.5) / 2 ** 23 : Math.round(v * scale) / scale;
    }
    return x;
  };

  it("reads 16-bit content padded into a 24-bit container as 16", () => {
    assert.equal(bitGridCheck([signal(20_000, 16), signal(20_000, 16)]), 16);
  });

  it("reads honest 24-bit content as 24", () => {
    assert.equal(bitGridCheck([signal(20_000, 24)]), 24);
  });

  it("returns null for digital silence instead of claiming 16-bit", () => {
    assert.equal(bitGridCheck([new Float32Array(200_000)]), null);
  });

  it("needs every channel on the grid: one 24-bit channel disproves a pad", () => {
    assert.equal(bitGridCheck([signal(20_000, 16), signal(20_000, 24)]), 24);
  });

  it("returns null for off-grid (resampled / float) audio", () => {
    const x = new Float32Array(20_000).map((_, i) => 0.3 * Math.sin(i * 0.01) + 1e-9 * i);
    assert.equal(bitGridCheck([x]), null);
  });
});

describe("compareAnalyses · labels and pad notes", () => {
  it("writes the slots' real letters into the prose", () => {
    const c = compareAnalyses(
      mkAnalysis({ id: "c", cutoff: 20000, score: 90 }),
      mkAnalysis({ id: "a", cutoff: 16000, score: 60, rolloff: "brickwall" }),
      { a: "C", b: "A" },
    );
    assert.equal(c.winner, "a");
    assert.match(c.headline, /File C/);
    assert.match(c.detail, /File A has a sharp spectral cutoff/);
  });

  it("notes a padded container once, in ties too", () => {
    const pad = { ...mkAnalysis({ id: "p", codec: "FLAC" }), effectiveBits: 16 };
    pad.container = { ...pad.container, bitDepth: 24 };
    const honest = mkAnalysis({ id: "h", codec: "FLAC" });
    const loses = compareAnalyses(honest, { ...pad, cutoffHz: 16000, score: 50 });
    assert.equal(loses.detail.match(/stores 16-bit audio/g)?.length, 1);
    const tie = compareAnalyses(honest, pad);
    assert.equal(tie.winner, "tie");
    assert.equal(tie.detail.match(/stores 16-bit audio/g)?.length, 1);
  });
});

describe("runDsp lite spans", () => {
  it("labels the spectrogram with the true excerpt position, not the slice offset", async () => {
    // Mirror analyzeFile's lite path: a concatenated slice buffer whose
    // excerpt lives locally at 16 s but at 384 s (32% of a 20-min song) in
    // the original file. The spans must carry the true wall-clock start.
    const sr = 44100;
    const win = 4 * sr;
    const localRegions = [
      { start: 0, end: win },
      { start: win, end: win * 2 },
      { start: win * 2, end: win * 3 },
      { start: win * 3, end: win * 4 },
    ];
    const localExcerpt = { start: win * 4, end: win * 4 + 12 * sr };
    const mono = new Float32Array(localExcerpt.end);
    for (let i = 0; i < mono.length; i++) {
      mono[i] = Math.sin((2 * Math.PI * 440 * i) / sr) * 0.3;
    }
    const res = await runDsp(mono, sr, 0, undefined, {
      regions: localRegions,
      excerpt: localExcerpt,
      excerptStartSec: 384,
      excerptDurSec: 12,
    });
    assert.equal(res.spectrogram.excerptStartSec, 384);
    assert.equal(res.spectrogram.durationSec, 12);
  });
});

describe("runDsp unconfirmed decode rate", () => {
  // Broadband noise shaped ~−4.8 dB/oct (music-like flatness) times `gain`
  // (default: hard stop above `topHz`). Deterministic (fixed LCG seed).
  function shapedNoise(
    sr: number,
    topHz: number,
    gain: (f: number) => number = () => 1,
    n = 1 << 18,
  ): Float32Array {
    const re = new Float32Array(n);
    const im = new Float32Array(n);
    let seed = 7;
    const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
    for (let k = 1; k < n / 2; k++) {
      const f = (k * sr) / n;
      if (f < 40 || f > topHz) continue;
      const mag = Math.pow(f / 1000, -0.8) * gain(f);
      const ph = rnd() * 2 * Math.PI;
      re[k] = mag * Math.cos(ph);
      im[k] = mag * Math.sin(ph);
      re[n - k] = re[k]!;
      im[n - k] = -im[k]!;
    }
    fft(re, im, true);
    let peak = 0;
    for (let i = 0; i < n; i++) peak = Math.max(peak, Math.abs(re[i]!));
    for (let i = 0; i < n; i++) re[i] = (re[i]! / peak) * 0.5;
    return re;
  }
  // Kaiser (β = 8) windowed-sinc 44.1 → 48 kHz resampler: what a decoder
  // does to a 44.1 kHz file when the decode runs at 48 kHz. 160 output
  // phases repeat (48000 / 44100 = 160 / 147), so kernels are tabulated.
  function resample441to48(x: Float32Array, cutFrac: number, half: number): Float32Array {
    const i0 = (v: number) => {
      let sum = 1;
      let term = 1;
      for (let k = 1; k < 30; k++) {
        term *= (v / 2 / k) ** 2;
        sum += term;
      }
      return sum;
    };
    const fc = cutFrac / 2; // cycles per input sample
    const kernels: Float64Array[] = [];
    for (let p = 0; p < 160; p++) {
      const frac = (p * 147) / 160 - Math.floor((p * 147) / 160);
      const ker = new Float64Array(2 * half);
      for (let j = 0; j < 2 * half; j++) {
        const d = frac + half - 1 - j; // t − k for k = c − half + 1 + j
        const r = d / half;
        if (Math.abs(r) >= 1) continue;
        const sinc = d === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * d) / (Math.PI * d);
        ker[j] = sinc * (i0(8 * Math.sqrt(1 - r * r)) / i0(8));
      }
      kernels.push(ker);
    }
    const out = new Float32Array(Math.floor((x.length * 160) / 147));
    for (let n = 0; n < out.length; n++) {
      const c = Math.floor((n * 147) / 160);
      const ker = kernels[n % 160]!;
      let s = 0;
      for (let j = 0; j < 2 * half; j++) {
        const k = c - half + 1 + j;
        if (k >= 0 && k < x.length) s += x[k]! * ker[j]!;
      }
      out[n] = s;
    }
    return out;
  }
  const verdict = (r: Awaited<ReturnType<typeof runDsp>>) => [
    r.cutoffHz,
    r.rolloff,
    r.brickwallHz,
    r.qualityClass,
    r.score,
    r.sourceLimited,
  ];
  const unconfirmed = { rateConfirmed: false };

  it("reads a 44.1 kHz source's band edge as natural, not a brickwall", async () => {
    const mono = shapedNoise(48000, 21900);
    const asDecoded = await runDsp(mono, 48000, 0);
    assert.equal(asDecoded.rolloff, "brickwall"); // confirmed-rate behavior unchanged
    assert.notEqual(asDecoded.qualityClass, "lossless");
    const confirmed = await runDsp(mono, 48000, 0, undefined, undefined, undefined, {
      rateConfirmed: true,
    });
    assert.equal(confirmed.cutoffHz, asDecoded.cutoffHz);
    assert.equal(confirmed.score, asDecoded.score);

    const r = await runDsp(mono, 48000, 0, undefined, undefined, undefined, unconfirmed);
    assert.equal(r.rolloff, "natural");
    assert.equal(r.brickwallHz, null);
    assert.equal(r.qualityClass, "lossless");
    assert.ok(r.cutoffHz >= 21350 && r.cutoffHz <= 22050, `cutoff ${r.cutoffHz}`);
    assert.equal(r.nyquistHz, 24000); // the decode Nyquist is still reported
  });
  it("still calls a real encoder low-pass a brickwall", async () => {
    const r = await runDsp(
      shapedNoise(48000, 20000),
      48000,
      0,
      undefined,
      undefined,
      undefined,
      unconfirmed,
    );
    assert.equal(r.rolloff, "brickwall");
    assert.equal(r.qualityClass, "high");
  });
  it("leaves a 44.1 kHz decode untouched (no lower Nyquist to infer)", async () => {
    const mono = shapedNoise(44100, 21900);
    const a = await runDsp(mono, 44100, 0);
    const b = await runDsp(mono, 44100, 0, undefined, undefined, undefined, unconfirmed);
    assert.deepEqual(
      [b.cutoffHz, b.rolloff, b.qualityClass, b.score],
      [a.cutoffHz, a.rolloff, a.qualityClass, a.score],
    );
  });
  it("rejects the inference when a cliff provably exceeds 22.05 kHz", async () => {
    // Content up to 22.1–22.4 kHz can't come from a 44.1 kHz source: these
    // read exactly as a confirmed-rate decode reads them.
    for (const top of [22100, 22200, 22300, 22400]) {
      const mono = shapedNoise(48000, top);
      const a = await runDsp(mono, 48000, 0);
      const b = await runDsp(mono, 48000, 0, undefined, undefined, undefined, unconfirmed);
      assert.deepEqual(verdict(b), verdict(a), `cut ${top}`);
      assert.equal(b.rolloff, "brickwall", `cut ${top}`);
      assert.notEqual(b.qualityClass, "lossless", `cut ${top}`);
      assert.equal(b.cutoffHz, b.brickwallHz, `cut ${top}`);
    }
  });
  it("bounds the documented ambiguous band (≈21.35–22.09 kHz)", async () => {
    // Below the band: a real low-pass, as confirmed.
    for (const top of [20000, 21000, 21300]) {
      const r = await runDsp(
        shapedNoise(48000, top),
        48000,
        0,
        undefined,
        undefined,
        undefined,
        unconfirmed,
      );
      assert.equal(r.rolloff, "brickwall", `cut ${top}`);
      assert.notEqual(r.qualityClass, "lossless", `cut ${top}`);
    }
    // Inside it a hard cut is indistinguishable from a 44.1 kHz source's
    // band edge and is read as one (see detectCutoff's edgeFor).
    for (const top of [21600, 22000, 22050]) {
      const r = await runDsp(
        shapedNoise(48000, top),
        48000,
        0,
        undefined,
        undefined,
        undefined,
        unconfirmed,
      );
      assert.equal(r.rolloff, "natural", `cut ${top}`);
      assert.equal(r.qualityClass, "lossless", `cut ${top}`);
      assert.ok(r.cutoffHz <= 22050, `cut ${top}: ${r.cutoffHz}`);
    }
  });
  it("reads a resampled full-band 44.1 kHz source as lossless", async () => {
    const src = shapedNoise(44100, 22050, () => 1, 1 << 17);
    const mono = resample441to48(src, 0.97, 64);
    const confirmed = await runDsp(mono, 48000, 0);
    assert.equal(confirmed.rolloff, "brickwall"); // its edge, read as a cut
    const r = await runDsp(mono, 48000, 0, undefined, undefined, undefined, unconfirmed);
    assert.equal(r.rolloff, "natural");
    assert.equal(r.qualityClass, "lossless");
  });
  it("uses only the container rate's Nyquist when that rate is known", async () => {
    // 96 kHz decode of content cut at 22.05 kHz. Unknown rate: plausibly a
    // 44.1 kHz source. Known 48 kHz container (native decode failed): only
    // a 24 kHz edge is plausible, so 22.05 kHz is a real low-pass.
    const mono = shapedNoise(96000, 22050);
    const a = await runDsp(mono, 96000, 0);
    const unknown = await runDsp(mono, 96000, 0, undefined, undefined, undefined, unconfirmed);
    assert.equal(unknown.rolloff, "natural");
    assert.equal(unknown.qualityClass, "lossless");
    const known48 = await runDsp(mono, 96000, 0, undefined, undefined, undefined, {
      rateConfirmed: false,
      sourceRate: 48000,
    });
    assert.deepEqual(verdict(known48), verdict(a));
    assert.equal(known48.rolloff, "brickwall");
    const known441 = await runDsp(mono, 96000, 0, undefined, undefined, undefined, {
      rateConfirmed: false,
      sourceRate: 44100,
    });
    assert.equal(known441.rolloff, "natural");
    // 96 kHz container decoded at 48 kHz: its Nyquist is above ours.
    const at48 = shapedNoise(48000, 22050);
    const b = await runDsp(at48, 48000, 0);
    const known96 = await runDsp(at48, 48000, 0, undefined, undefined, undefined, {
      rateConfirmed: false,
      sourceRate: 96000,
    });
    assert.deepEqual(verdict(known96), verdict(b));
  });
  it("never infers an edge from a natural fade", async () => {
    // HF-quiet (−8.4 dB/oct) 48 kHz material fading gently from 21.5 / 22
    // kHz: occupancy runs out near 22 kHz with no cliff. Must be judged
    // against the decode Nyquist, exactly as a confirmed decode is.
    for (const f0 of [21500, 22000]) {
      const mono = shapedNoise(
        48000,
        24000,
        (f) => Math.pow(f / 1000, -0.6) * (f < f0 ? 1 : Math.pow(10, (-6 * (f - f0)) / 20000)),
      );
      const a = await runDsp(mono, 48000, 0);
      const b = await runDsp(mono, 48000, 0, undefined, undefined, undefined, unconfirmed);
      assert.equal(a.rolloff, "natural", `fade ${f0}`);
      assert.deepEqual(verdict(b), verdict(a), `fade ${f0}`);
    }
  });
  // AAC with a sub-32 kHz header rate is decoded at the doubled rate
  // (decodeRateFor) and analyzed with rateConfirmed: false + sourceRate.
  const lifted = { rateConfirmed: false, sourceRate: 22050 };
  it("grades a genuine 22.05 kHz AAC decoded at 44.1 kHz against its own band", async () => {
    // Plain LC-AAC: the decoder's resampler leaves a cliff at 11.025 kHz.
    const mono = shapedNoise(44100, 10900);
    const r = await runDsp(mono, 44100, 0, undefined, undefined, undefined, lifted);
    const naive = await runDsp(mono, 44100, 0);
    assert.notEqual(r.rolloff, "brickwall", "source band edge must not read as an encoder cut");
    assert.equal(naive.rolloff, "brickwall"); // what the lift alone would have reported
    assert.ok(r.cutoffHz <= 11025, `cutoff ${r.cutoffHz}`);
  });
  it("keeps HE-AAC's SBR band when the header advertises the core rate", async () => {
    // SBR reconstructs up to ~16 kHz: content runs straight past 11.025 kHz.
    const mono = shapedNoise(44100, 16000);
    const r = await runDsp(mono, 44100, 0, undefined, undefined, undefined, lifted);
    assert.ok(r.cutoffHz > 15000, `cutoff ${r.cutoffHz}`);
    assert.deepEqual(verdict(r), verdict(await runDsp(mono, 44100, 0)));
  });
  it("reports no HF slope when Nyquist leaves under a quarter octave above 10 kHz", async () => {
    const r = await runDsp(shapedNoise(22050, 11000), 22050, 0);
    assert.equal(r.hfSlope, 0);
  });
  it("keeps the confirmed path identical with or without options", async () => {
    for (const top of [20000, 21900, 22200, 24000]) {
      const mono = shapedNoise(48000, top);
      const a = await runDsp(mono, 48000, 0);
      const b = await runDsp(mono, 48000, 0, undefined, undefined, undefined, {
        rateConfirmed: true,
        sourceRate: 44100,
      });
      assert.deepEqual(verdict(b), verdict(a), `cut ${top}`);
      assert.deepEqual(Array.from(b.meanDb), Array.from(a.meanDb));
    }
  });

  describe("grading guards for silence and starved encodes", () => {
    it("does not grade digital silence as full-band lossless", async () => {
      const r = await runDsp(new Float32Array(1 << 18), 44100, 0);
      assert.notEqual(r.qualityClass, "lossless");
      assert.ok(r.hfOccupancy < 0.05, `hfOccupancy ${r.hfOccupancy}`);
    });
    it("does not grade a DC offset as full-band lossless", async () => {
      const r = await runDsp(new Float32Array(1 << 18).fill(0.001), 44100, 0);
      assert.notEqual(r.qualityClass, "lossless");
      assert.ok(r.hfOccupancy < 0.05, `hfOccupancy ${r.hfOccupancy}`);
    });
    it("does not grade sparse low-frequency music as telephone quality", async () => {
      // Loud chord below 600 Hz, near-empty mid band, 16-bit quantized like
      // the corpus "quiet" reference. Gating silence on the mid band alone
      // threw every frame away and graded this lossless source telephone.
      const sr = 44100;
      const mono = new Float32Array(sr * 8);
      for (let i = 0; i < mono.length; i++) {
        const t = i / sr;
        const v =
          0.16 * Math.sin(2 * Math.PI * 220 * t) +
          0.11 * Math.sin(2 * Math.PI * 277.18 * t) +
          0.09 * Math.sin(2 * Math.PI * 329.63 * t);
        mono[i] = Math.round(v * 32767) / 32767;
      }
      const r = await runDsp(mono, sr, 0);
      assert.notEqual(r.qualityClass, "telephone");
      assert.ok(r.cutoffHz > 15000, `cutoff ${r.cutoffHz}`);
    });
    it("finds a starved encode's low-pass near 5 kHz", async () => {
      const r = await runDsp(shapedNoise(44100, 5000), 44100, 0);
      assert.ok(r.cutoffHz > 4300 && r.cutoffHz < 5700, `cutoff ${r.cutoffHz}`);
      assert.equal(r.rolloff, "brickwall");
      assert.ok(r.brickwallHz !== null && Math.abs(r.brickwallHz - 5000) < 700);
    });
  });
});

describe("makeDemoFiles", () => {
  it("renders byte-identical files every call so the result cache bites", async () => {
    // Repeat "Load a demo comparison" resolves through the IndexedDB cache
    // only when the seeded render produces the same bytes each time.
    const { makeDemoFiles } = await import("./demo.ts");
    const [first, second] = await Promise.all([makeDemoFiles(), makeDemoFiles()]);
    const [a1, a2] = [await first.a.arrayBuffer(), await second.a.arrayBuffer()];
    const [b1, b2] = [await first.b.arrayBuffer(), await second.b.arrayBuffer()];
    assert.ok(a1.byteLength > 1_000_000);
    assert.ok(Buffer.from(a1).equals(Buffer.from(a2)), "demo master bytes differ between calls");
    assert.ok(Buffer.from(b1).equals(Buffer.from(b2)), "demo rip bytes differ between calls");
    // And they really are well-formed PCM WAVs (RIFF/WAVE, 44.1 kHz stereo).
    assert.equal(String.fromCharCode(...new Uint8Array(a1, 0, 4)), "RIFF");
    assert.equal(String.fromCharCode(...new Uint8Array(a1, 8, 4)), "WAVE");
  });

  it("is long enough to be verified as one recording", async () => {
    // The demo once ran 6.5 s, below the 12 s matching minimum, so it always
    // landed on "Recording match is uncertain" and never showed a comparison.
    const { makeDemoFiles } = await import("./demo.ts");
    const { envelopeFromMono, envelopeFromTaps, songMatchOf } = await import("./align.ts");
    const files = await makeDemoFiles();
    const mono = async (f: File) => {
      const pcm = new Int16Array((await f.arrayBuffer()).slice(44));
      const out = new Float32Array(pcm.length / 2);
      for (let i = 0; i < out.length; i++) out[i] = (pcm[2 * i]! + pcm[2 * i + 1]!) / 65536;
      return out;
    };
    const [ma, mb] = [await mono(files.a), await mono(files.b)];
    // The app builds envelopes from strided taps (analyzeFile); the dense
    // mono path is checked too so either builder keeps the demo matchable.
    const taps = (m: Float32Array) => envelopeFromTaps(m.length, 44100, (i) => m[i]!);
    for (const [name, match] of [
      ["taps", songMatchOf(taps(ma), taps(mb))],
      ["mono", songMatchOf(envelopeFromMono(ma, 44100), envelopeFromMono(mb, 44100))],
    ] as const) {
      assert.equal(match.status, "same", name);
      assert.equal(match.lagSec, 0, name);
    }
  });
});

describe("sniffContainer", () => {
  const u8 = (arr: number[]) => new Uint8Array(arr).buffer;
  it("reads CBR MP3 headers, ignores deep false Xing hits", () => {
    const b = new Uint8Array(9000);
    b.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], 0);
    b.set([0xff, 0xfb, 0x90, 0x64], 10);
    b.set([0x58, 0x69, 0x6e, 0x67], 8000); // "Xing" far outside the first frame
    const r = sniffContainer(u8([...b]), "song.mp3", "audio/mpeg");
    assert.equal(r.codec, "MP3");
    assert.equal(r.claimedKbps, 128);
    assert.equal(r.vbr, null);
  });
  it("reports VBR bitrate as unknown instead of the placeholder frame", () => {
    const b = new Uint8Array(4200);
    b.set([0xff, 0xfb, 0x20, 0x64], 0); // 32k first frame
    b.set([0x58, 0x69, 0x6e, 0x67], 100); // "Xing"
    const r = sniffContainer(u8([...b]), "vbr.mp3", "audio/mpeg");
    assert.equal(r.vbr, true);
    assert.equal(r.claimedKbps, null);
  });
  it("walks tagless VBR frames and refuses to carry the placeholder claim", () => {
    // First frame 320 kbps (144·320000/44100 → 1044-byte stride), data frames
    // at 128 kbps (417-byte stride), no Xing/Info/VBRI anywhere.
    const b = new Uint8Array(8192);
    const frame = (off: number, idx: number) => {
      b[off] = 0xff;
      b[off + 1] = 0xfb;
      b[off + 2] = idx << 4;
      b[off + 3] = 0xc4;
    };
    frame(0, 0xe); // 320 kbps placeholder
    frame(1044, 0x9); // 128 kbps real data
    frame(1044 + 417, 0x9);
    frame(1044 + 2 * 417, 0x9);
    const r = sniffContainer(u8([...b]), "song.mp3", "audio/mpeg");
    assert.equal(r.vbr, true);
    assert.equal(r.claimedKbps, null);
  });
  it("keeps a tagless CBR claim when the walk confirms one bitrate", () => {
    const b = new Uint8Array(8192);
    const frame = (off: number, idx: number) => {
      b[off] = 0xff;
      b[off + 1] = 0xfb;
      b[off + 2] = idx << 4;
      b[off + 3] = 0xc4;
    };
    let pos = 0;
    for (let f = 0; f < 20; f++) {
      frame(pos, 0x9); // 128 kbps throughout (417-byte stride)
      pos += 417;
    }
    const r = sniffContainer(u8([...b]), "song.mp3", "audio/mpeg");
    assert.equal(r.claimedKbps, 128);
    assert.equal(r.vbr, null);
  });
  it("reads Opus-in-MP4 via dOps, not stray metadata text", () => {
    // M4A whose ©nam metadata literally says "Opus" but whose track is AAC.
    const b = new Uint8Array(2048);
    const view = new DataView(b.buffer);
    const w32 = (v: number, o: number) => view.setUint32(o, v, false);
    const str = (s: string, o: number) => {
      for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i);
    };
    w32(2048, 0);
    str("ftypM4A ", 4);
    w32(64, 100);
    str("moov", 104);
    w32(40, 148);
    str("udta", 152);
    w32(32, 188);
    str("\xa9nam", 192);
    str("Opus (Mixed)", 200);
    const r = sniffContainer(u8([...b]), "album.m4a", "audio/mp4");
    assert.equal(r.codec, "AAC");
  });
  it("calls a real Opus-in-MP4 track Opus", () => {
    const b = new Uint8Array(512);
    const view = new DataView(b.buffer);
    const w32 = (v: number, o: number) => view.setUint32(o, v, false);
    const str = (s: string, o: number) => {
      for (let i = 0; i < s.length; i++) b[o + i] = s.charCodeAt(i);
    };
    w32(512, 0);
    str("ftypM4A ", 4);
    w32(64, 100);
    str("moov", 104);
    w32(40, 148);
    str("trak", 152);
    // Sample entry "Opus" + the spec-required dOps box.
    str("Opus", 200);
    str("dOps", 240);
    const r = sniffContainer(u8([...b]), "song.m4a", "audio/mp4");
    assert.equal(r.codec, "Opus");
  });
  it("takes the MP4 average bitrate, not the max", () => {
    const b = new Uint8Array(256);
    b.set([0, 0, 0, 32, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 0);
    const e = 64;
    b.set([0x65, 0x73, 0x64, 0x73], e);
    const w32 = (v: number, o: number) => {
      b[o] = (v >>> 24) & 255;
      b[o + 1] = (v >>> 16) & 255;
      b[o + 2] = (v >>> 8) & 255;
      b[o + 3] = v & 255;
    };
    w32(256000, e + 12);
    w32(128000, e + 16);
    const r = sniffContainer(u8([...b]), "song.m4a", "audio/mp4");
    assert.equal(r.codec, "AAC");
    assert.equal(r.claimedKbps, 128);
  });
  it("parses tagged FLAC and real Vorbis packets", () => {
    const f = new Uint8Array(64);
    f.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x05], 0);
    f.set([0x66, 0x4c, 0x61, 0x43], 15);
    f.set([0x10, 0x00, 0x00, 0x22], 19);
    f[33] = 0x0a;
    f[34] = 0xc4;
    f[35] = 0x42;
    f[36] = 0xf0;
    const rf = sniffContainer(u8([...f]), "t.flac", "audio/flac");
    assert.deepEqual([rf.codec, rf.sampleRate, rf.channels, rf.bitDepth], ["FLAC", 44100, 2, 16]);
    const g = new Uint8Array(128);
    g.set([0x4f, 0x67, 0x67, 0x53], 0);
    g.set([0x01, 0x76, 0x6f, 0x72, 0x62, 0x69, 0x73, 0, 0, 0, 0, 2, 0x44, 0xac, 0, 0], 28);
    const rg = sniffContainer(u8([...g]), "s.ogg", "audio/ogg");
    assert.deepEqual([rg.codec, rg.sampleRate, rg.channels], ["Vorbis", 44100, 2]);
  });
  it(
    "reads a genuine FFmpeg M4A timescale (not duration)",
    { skip: !existsSync(`${process.env.CORPUS_DIR || "/tmp/corpus"}/bright-aac-128.m4a`) },
    async () => {
      const { readFileSync } = await import("node:fs");
      const p = `${process.env.CORPUS_DIR || "/tmp/corpus"}/bright-aac-128.m4a`;
      const b = readFileSync(p);
      const ab = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
      const r = sniffContainer(ab, "bright-aac-128.m4a", "audio/mp4");
      assert.deepEqual([r.codec, r.sampleRate, r.channels, r.vbr], ["AAC", 44100, 2, true]);
    },
  );
});

describe("decodeErrorMessage", () => {
  it("points ALAC at Safari or a FLAC/WAV conversion", () => {
    const m = decodeErrorMessage("song.m4a", "ALAC");
    assert.match(m, /'song\.m4a'/);
    assert.match(m, /Apple Lossless \(ALAC\)/);
    assert.match(m, /Safari/);
    assert.match(m, /FLAC or WAV/);
  });
  it("blames Safari for Opus/Vorbis", () => {
    const m = decodeErrorMessage("song.opus", "Opus");
    assert.match(m, /Safari can't play Opus files/);
    assert.match(m, /Chrome or Firefox/);
    assert.match(decodeErrorMessage("s.ogg", "Vorbis"), /Safari can't play Vorbis/);
  });
  it("falls back to the generic format list", () => {
    const m = decodeErrorMessage("song.m4a", "AAC");
    assert.equal(m, "Could not decode 'song.m4a'. Try MP3, M4A, AAC, WAV, FLAC, or OGG.");
  });
});

describe("pickRegionsFromBuffer", () => {
  const sr = 8000;
  const totalSec = 160; // > 20 s so pickRegions takes the loudness-ranked path
  const mid = totalSec / 2;
  const len = totalSec * sr;

  /** Minimal AudioBuffer stand-in. the suite runs in plain node. */
  const fakeBuffer = (channels: Float32Array[]): AudioBuffer =>
    ({
      length: channels[0]!.length,
      sampleRate: sr,
      numberOfChannels: channels.length,
      getChannelData: (c: number) => channels[c]!,
    }) as unknown as AudioBuffer;

  // Opposite loud halves: ch0 loud in the first, ch1 louder in the second.
  // The channel mean is louder in the second half (0.35 vs 0.2 amp), so
  // channel-0-only ranking (the old bug) analyzed the quiet mix half.
  const ch0 = new Float32Array(len);
  const ch1 = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    const t = i / sr;
    if (i < mid * sr) ch0[i] = 0.4 * Math.sin(2 * Math.PI * 440 * t);
    else ch1[i] = 0.7 * Math.sin(2 * Math.PI * 440 * t);
  }
  const meanMix = new Float32Array(len);
  for (let i = 0; i < len; i++) meanMix[i] = (ch0[i]! + ch1[i]!) * 0.5;

  it("ranks stereo by the channel mean. picks pickRegions' regions on the mixdown", () => {
    assert.deepEqual(pickRegionsFromBuffer(fakeBuffer([ch0, ch1])), pickRegions(meanMix, sr));
  });

  it("prefers loud-mix windows over channel-0-only loudness", () => {
    const regions = pickRegionsFromBuffer(fakeBuffer([ch0, ch1]));
    const inLoudHalf = regions.filter((r) => r.start >= mid * sr).length;
    assert.ok(
      inLoudHalf >= 3,
      `only ${inLoudHalf}/4 windows in the louder mix half: ${JSON.stringify(regions)}`,
    );
  });

  it("is identical to pickRegions for mono buffers", () => {
    const mono = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      const loud = Math.floor(i / sr / 40) % 2 === 0; // alternating 40 s bands
      if (i % 5 === 0) mono[i] = (loud ? 0.5 : 0.05) * Math.sin(2 * Math.PI * 220 * (i / sr));
    }
    assert.deepEqual(pickRegionsFromBuffer(fakeBuffer([mono])), pickRegions(mono, sr));
  });
});

describe("cross-format verdict notes", () => {
  const hires = (o: Partial<Analysis> = {}): Analysis => ({
    ...mkAnalysis({ id: "HR", cutoff: 38000, codec: "FLAC", cls: "lossless", score: 90 }),
    sampleRate: 96000,
    nyquistHz: 48000,
    container: {
      codec: "FLAC",
      sampleRate: 96000,
      channels: 2,
      bitDepth: 24,
      claimedKbps: null,
      vbr: null,
    },
    ...o,
  });
  const cd = (o: Partial<Analysis> = {}): Analysis => ({
    ...mkAnalysis({ id: "CD", cutoff: 21800, codec: "FLAC", cls: "lossless", score: 90 }),
    ...o,
  });

  it("says a CD copy at its format limit lost nothing it could hold", () => {
    const c = compareAnalyses(hires(), cd());
    assert.equal(c.winner, "a");
    assert.match(c.detail, /File B reaches the limit of its format: a 44\.1 kHz file/);
    assert.match(c.detail, /the sample rate alone explains the difference above that point/);
  });
  it("does not blame the format when the browser decoded below the file's rate", () => {
    const base = cd();
    const fellBack = cd({ container: { ...base.container, sampleRate: 96000 } });
    assert.equal(decodedBelowFileRate(fellBack), true);
    assert.equal(limitLabel(fellBack), "decode limit");
    assert.equal(decodedBelowFileRate(base), false);
    const c = compareAnalyses(hires(), fellBack);
    assert.doesNotMatch(c.detail, /limit of its format/);
  });
  it("keeps the hearing note off a lead that starts below 20 kHz", () => {
    const c = compareAnalyses(hires({ cutoffHz: 23000 }), cd({ cutoffHz: 19600 }));
    assert.equal(c.winner, "a");
    assert.doesNotMatch(c.detail, /beyond the range most adults hear/);
  });
  it("flags a lead that lies entirely above hearing", () => {
    const c = compareAnalyses(hires(), cd());
    assert.match(c.detail, /File A lies above 21\.8 kHz, beyond the range most adults hear/);
  });
  it("does not add format-limit or hearing notes to an audible bandwidth win", () => {
    const c = compareAnalyses(
      cd(),
      mkAnalysis({ id: "MP3", cutoff: 16000, rolloff: "brickwall", score: 70, cls: "standard" }),
    );
    assert.equal(c.winner, "a");
    assert.doesNotMatch(c.detail, /limit of its format|beyond the range most adults hear/);
  });
  it("names a likely upsampled hi-res file in ties too, without the generic band-limit line", () => {
    const up = hires({ cutoffHz: 21500, rolloff: "brickwall", qualityClass: "high" });
    const tie = compareAnalyses(up, cd({ cutoffHz: 21600 }));
    assert.equal(tie.winner, "tie");
    assert.match(tie.detail, /File A is a 96 kHz file, but its content ends near 21\.5 kHz/);
    assert.match(tie.detail, /consistent with a 44\.1 kHz source/);
    const lost = compareAnalyses(
      up,
      mkAnalysis({ id: "MP3", cutoff: 16000, rolloff: "brickwall", score: 70, cls: "standard" }),
    );
    assert.equal(lost.winner, "a");
    assert.match(lost.detail, /converted to a higher sample rate/);
    assert.doesNotMatch(lost.detail, /File A is wrapped as FLAC/);
  });
  it("never calls a natural hi-res fade an upsample", () => {
    const c = compareAnalyses(hires({ cutoffHz: 23000, rolloff: "natural" }), cd());
    assert.doesNotMatch(c.detail, /converted to a higher sample rate/);
  });
  it("notes a mono copy beside a stereo copy", () => {
    const c = compareAnalyses(cd(), cd({ id: "M", channels: 1, stereoWidth: 0 }));
    assert.equal(c.winner, "tie");
    assert.match(c.detail, /File B is mono and File A has 2 channels/);
  });
  it("notes mono audio stored as stereo", () => {
    const c = compareAnalyses(cd({ stereoWidth: 0 }), cd({ id: "S", stereoWidth: 0.2 }));
    assert.match(c.detail, /File A has almost identical left and right channels/);
  });
  it("keeps the mono-stored-as-stereo note to two-channel files", () => {
    const c = compareAnalyses(
      cd({ channels: 6, stereoWidth: 0 }),
      cd({ id: "S", channels: 6, stereoWidth: 0.2 }),
    );
    assert.doesNotMatch(c.detail, /identical left and right/);
  });
  it("adds no channel note when the layouts agree", () => {
    const c = compareAnalyses(cd(), cd({ id: "S2" }));
    assert.doesNotMatch(c.detail, /mono|identical left and right/);
  });
});
