import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { compareGroup, type GroupInput } from "./compare-group.ts";

const SR = 44100;

/** Deterministic harmonic + noise signal with a song-like loudness envelope. */
function render(seconds: number, seed: number, envelopeRate: number): Float32Array[] {
  let s = seed | 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const n = Math.round(seconds * SR);
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  let pink = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.35 + 0.3 * Math.sin(2 * Math.PI * envelopeRate * t) * Math.sin(0.7 * t + seed);
    pink = 0.97 * pink + 0.03 * (rnd() * 2 - 1);
    let v = pink * 2;
    for (const f of [110, 220, 440, 880, 1760, 3520, 7040])
      v += 0.05 * Math.sin(2 * Math.PI * f * t);
    left[i] = env * v * 0.6;
    right[i] = env * (v * 0.55 + 0.05 * (rnd() * 2 - 1));
  }
  return [left, right];
}

function input(name: string, channels: Float32Array[], sha256: string | null): GroupInput {
  const length = channels[0]!.length;
  const audio = {
    sampleRate: SR,
    length,
    numberOfChannels: channels.length,
    duration: length / SR,
    getChannelData: (c: number) => channels[c]!,
  } as unknown as AudioBuffer;
  return {
    sha256,
    audio,
    info: {
      fileName: name,
      fileSize: length * 4,
      mimeType: "",
      objectUrl: "",
      container: {
        codec: "FLAC",
        sampleRate: SR,
        channels: channels.length,
        bitDepth: 16,
        claimedKbps: null,
        vbr: null,
      },
      cacheKey: null,
    },
  };
}

const copy = (channels: Float32Array[]) => channels.map((c) => c.slice());

/**
 * Same loudness contour over noise with a chosen tilt (`smooth` near 1 is
 * dark, 0 is white): different material, identical envelope.
 */
function contoured(seconds: number, smooth: number, seed: number): Float32Array[] {
  let s = seed | 0;
  const rnd = () => {
    s = (Math.imul(s, 1664525) + 1013904223) | 0;
    return (s >>> 0) / 4294967296;
  };
  const n = Math.round(seconds * SR);
  const out = new Float32Array(n);
  let y = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = 0.35 + 0.3 * Math.sin(2 * Math.PI * 0.31 * t) * Math.sin(0.7 * t + 7);
    y = smooth * y + (1 - smooth) * (rnd() * 2 - 1);
    out[i] = env * y * (smooth > 0.5 ? 4 : 0.5);
  }
  return [out, out.slice()];
}

/** Windowed-sinc low-pass (flat passband): a stand-in for a lossy encode's ceiling. */
function lowpass(channels: Float32Array[], cutoffHz: number, taps = 255): Float32Array[] {
  const h = new Float32Array(taps);
  const m = (taps - 1) / 2;
  const fc = cutoffHz / SR;
  let sum = 0;
  for (let k = 0; k < taps; k++) {
    const x = k - m;
    const sinc = x === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * x) / (Math.PI * x);
    h[k] =
      sinc *
      (0.42 -
        0.5 * Math.cos((2 * Math.PI * k) / (taps - 1)) +
        0.08 * Math.cos((4 * Math.PI * k) / (taps - 1)));
    sum += h[k]!;
  }
  for (let k = 0; k < taps; k++) h[k]! /= sum;
  return channels.map((c) => {
    const out = new Float32Array(c.length);
    for (let i = 0; i < c.length; i++) {
      let acc = 0;
      for (let k = 0; k < taps; k++) {
        const j = i - k + m;
        if (j >= 0 && j < c.length) acc += h[k]! * c[j]!;
      }
      out[i] = acc;
    }
    return out;
  });
}

describe("headless group comparison", () => {
  it("rejects fewer than two or more than four files", async () => {
    const one = input("a.flac", render(1, 1, 0.3), "x");
    await assert.rejects(compareGroup([one]), /between 2 and 4/);
    await assert.rejects(compareGroup([one, one, one, one, one]), /between 2 and 4/);
  });

  it("reports byte-identical files without inventing a quality preference", async () => {
    const pcm = render(12, 7, 0.31);
    const report = await compareGroup([
      input("a.flac", pcm, "same"),
      input("b.flac", copy(pcm), "same"),
    ]);
    assert.equal(report.recommendation.status, "identical-bytes");
    assert.equal(report.recommendation.keep, null);
    assert.equal(report.pairs[0]!.identity.bytes, true);
    assert.equal(report.pairs[0]!.identity.decoded, null);
  });

  it("separates identical decoded audio from identical bytes", async () => {
    const pcm = render(12, 7, 0.31);
    const report = await compareGroup([
      input("a.flac", pcm, "hash-a"),
      input("a.wav", copy(pcm), "hash-b"),
    ]);
    assert.equal(report.pairs[0]!.identity.bytes, false);
    assert.equal(report.pairs[0]!.identity.decoded?.status, "exact");
    assert.doesNotMatch(report.pairs[0]!.identity.decoded!.detail, /browser/);
    assert.equal(report.recommendation.status, "identical-audio");
    assert.equal(report.recommendation.keep, null);
  });

  it("never recommends a copy across different recordings", async () => {
    const report = await compareGroup([
      input("a.flac", render(12, 7, 0.31), "hash-a"),
      input("b.flac", render(12, 99, 0.83), "hash-b"),
    ]);
    assert.equal(report.pairs[0]!.outcome, "not-comparable");
    assert.equal(report.pairs[0]!.preferred, null);
    assert.equal(report.recommendation.status, "not-comparable");
    assert.equal(report.recommendation.keep, null);
    assert.ok(report.files.every((f) => f.unranked && f.rank === null));
  });

  it("does not call samples exact when one input had non-finite values", async () => {
    const pcm = render(12, 7, 0.31);
    const withNaN = copy(pcm);
    withNaN[0]![1000] = Number.NaN;
    pcm[0]![1000] = 0;
    const report = await compareGroup([
      input("a.flac", pcm, "hash-a"),
      input("b.flac", withNaN, "hash-b"),
    ]);
    assert.equal(report.pairs[0]!.identity.decoded?.status, "unavailable");
    assert.match(report.pairs[0]!.identity.decoded!.detail, /non-finite/);
    assert.notEqual(report.recommendation.status, "identical-audio");
  });

  it("reports a failed shared measurement as inconclusive, not a different recording", async () => {
    const pcm = render(12, 7, 0.31);
    let refining = false;
    const failing = (i: GroupInput): GroupInput => {
      const real = i.audio;
      const audio = Object.create(real) as AudioBuffer;
      audio.getChannelData = (c: number) => {
        if (refining) throw new Error("source unavailable");
        return real.getChannelData(c);
      };
      for (const k of ["sampleRate", "length", "numberOfChannels", "duration"] as const)
        Object.defineProperty(audio, k, { value: real[k] });
      return { ...i, audio };
    };
    const report = await compareGroup(
      [failing(input("a.flac", pcm, "hash-a")), failing(input("b.flac", copy(pcm), "hash-b"))],
      {
        onProgress: (phase) => {
          if (phase.startsWith("refine")) refining = true;
        },
      },
    );
    assert.ok(report.pairs[0]!.reasons.includes("shared-measurement-unavailable"));
    assert.equal(report.recommendation.status, "inconclusive");
    assert.equal(report.recommendation.keep, null);
  });

  it("skips the decoded-sample check when asked", async () => {
    const pcm = render(12, 7, 0.31);
    const report = await compareGroup(
      [input("a.flac", pcm, "hash-a"), input("b.flac", copy(pcm), "hash-b")],
      { checkDecodedEquivalence: false },
    );
    assert.equal(report.pairs[0]!.identity.decoded, null);
    assert.notEqual(report.recommendation.status, "identical-audio");
  });

  it("withholds a preference when the loudness contour matches but the content does not", async () => {
    const report = await compareGroup(
      [
        input("dark.flac", contoured(20, 0.97, 3), "hash-a"),
        input("bright.flac", contoured(20, 0, 5), "hash-b"),
      ],
      { checkDecodedEquivalence: false },
    );
    const pair = report.pairs[0]!;
    assert.equal(pair.outcome, "not-comparable", pair.detail);
    assert.deepEqual(pair.reasons, ["identity-uncertain"]);
    assert.equal(pair.recordingMatch, "uncertain");
    assert.equal(report.recommendation.keep, null);
  });

  it("still prefers the full-band copy of the same recording over a band-limited one", async () => {
    const pcm = render(20, 7, 0.31);
    const report = await compareGroup(
      [input("full.flac", pcm, "hash-a"), input("limited.flac", lowpass(pcm, 11000), "hash-b")],
      { checkDecodedEquivalence: false },
    );
    const pair = report.pairs[0]!;
    assert.equal(pair.recordingMatch, "same", pair.detail);
    assert.equal(pair.outcome, "preferred", pair.detail);
    assert.equal(pair.preferred, "A");
  });

  it("withholds a preference for sparse tones that only share a loudness contour", async () => {
    // The original counterexample: 400 Hz vs 1 kHz under one stepped contour.
    const tone = (f: number): Float32Array[] => {
      const n = SR * 20;
      const pcm = Float32Array.from(
        { length: n },
        (_, i) =>
          (0.6 + 0.3 * Math.sin(Math.floor(i / (SR / 8)) * 0.43)) *
          Math.sin((2 * Math.PI * f * i) / SR) *
          0.45,
      );
      return [pcm];
    };
    const report = await compareGroup(
      [input("400.wav", tone(400), "hash-a"), input("1000.wav", tone(1000), "hash-b")],
      { checkDecodedEquivalence: false },
    );
    const pair = report.pairs[0]!;
    assert.equal(pair.outcome, "not-comparable", pair.detail);
    assert.equal(pair.preferred, null);
    assert.equal(report.recommendation.keep, null);
  });

  it("measures treble that is out of phase between the channels", async () => {
    // Mid = band-limited music, side = the treble above 8 kHz. A mono mix of
    // the full copy equals the band-limited copy exactly, so a mid-only
    // measurement could not tell them apart.
    const [x] = render(20, 7, 0.31);
    const [lo] = lowpass([x!], 8000);
    const hi = x!.map((v, i) => v - lo![i]!);
    const full = [lo!.map((v, i) => v + hi[i]!), lo!.map((v, i) => v - hi[i]!)];
    const limited = [lo!.slice(), lo!.slice()];
    const report = await compareGroup(
      [input("full.flac", full, "hash-a"), input("limited.flac", limited, "hash-b")],
      { checkDecodedEquivalence: false },
    );
    const pair = report.pairs[0]!;
    assert.equal(pair.recordingMatch, "same", pair.detail);
    assert.equal(pair.preferred, "A", pair.detail);
    assert.ok(report.files[0]!.base.cutoffHz > report.files[1]!.base.cutoffHz + 2000);
  });

  it("detects clipping in one channel even when the mix stays below full scale", async () => {
    const [x] = render(12, 7, 0.31);
    const left = x!.map((v, i) => (Math.floor(i / 4096) % 4 === 0 ? (v >= 0 ? 1 : -1) : v));
    const right = new Float32Array(left.length);
    const report = await compareGroup(
      [input("a.flac", [left, right], "hash-a"), input("b.flac", [x!, x!.slice()], "hash-b")],
      { checkDecodedEquivalence: false },
    );
    assert.ok(report.files[0]!.clipFraction > 0.1, String(report.files[0]!.clipFraction));
    assert.ok(report.files[0]!.peakDb > -0.01);
  });

  it("keeps a full-length pair's own evidence when a third slot holds a short excerpt", async () => {
    const pcm = render(40, 7, 0.31);
    const excerpt = pcm.map((c) => c.slice(SR * 14, SR * 27));
    const report = await compareGroup(
      [
        input("full.flac", pcm, "hash-a"),
        input("limited.flac", lowpass(pcm, 11000), "hash-b"),
        input("excerpt.flac", excerpt, "hash-c"),
      ],
      { checkDecodedEquivalence: false },
    );
    const ab = report.pairs.find((p) => p.a === "A" && p.b === "B")!;
    const ac = report.pairs.find((p) => p.a === "A" && p.b === "C")!;
    assert.equal(ab.preferred, "A", ab.detail);
    // A/B is measured over its own 40 s overlap, not the 13 s every copy shares.
    assert.ok(ab.measuredSec! > ac.measuredSec!, `${ab.measuredSec} vs ${ac.measuredSec}`);
  });

  it("still measures each excerpt against the full copy when the excerpts don't overlap", async () => {
    const pcm = render(60, 7, 0.31);
    const report = await compareGroup(
      [
        input("full.flac", pcm, "hash-a"),
        input(
          "intro.flac",
          lowpass(
            pcm.map((c) => c.slice(0, SR * 20)),
            11000,
          ),
          "hash-b",
        ),
        input(
          "outro.flac",
          lowpass(
            pcm.map((c) => c.slice(SR * 40)),
            11000,
          ),
          "hash-c",
        ),
      ],
      { checkDecodedEquivalence: false },
    );
    for (const label of ["B", "C"]) {
      const pair = report.pairs.find((p) => p.a === "A" && p.b === label)!;
      assert.ok(!pair.reasons.includes("shared-measurement-unavailable"), pair.detail);
      assert.equal(pair.preferred, "A", pair.detail);
    }
    const bc = report.pairs.find((p) => p.a === "B" && p.b === "C")!;
    assert.equal(bc.preferred, null);
    // A beats both copies it can be measured against.
    assert.equal(report.recommendation.status, "preferred");
    assert.equal(report.recommendation.keep, "A");
  });
});
