// Fair-comparison refinement. The base analysis judges each file over windows
// placed at fixed fractions of ITS OWN length. with differently-trimmed
// copies (an extra 6 s lead-in, a radio edit, a 30 s preview) the two files
// get judged on different musical material, and the bandwidth verdict reflects
// placement luck. Once every file is analyzed, this pass re-measures the group
// over the same musical windows: picked once on a reference file's envelope,
// inside the stretch every copy shares, then mapped into each file's own
// timeline through the envelope alignment.
//
// The re-measurement goes through the exact base DSP (runDspParallel over
// sliced spans, workers included), so refined and base numbers can only differ
// by WHICH audio was measured, never by how. Pure per-file DSP, no UI.
import {
  CancelledError,
  decodeNative,
  sliceMono,
  throwIfAborted,
  type DspOptions,
} from "./analyze";
import { runDspParallel } from "./dsp-client";
import { contentBandsDb, songMatchOf, type ContentChunks, type SongMatch } from "./align";
import { bufferSource, type SliceSource } from "./source";
import { WavPcmSource, wavMetaFromBlob } from "./wav-source";
import type { Analysis, QualityClass, RolloffKind, ScoreParts } from "./types";

/** A file's re-measured verdict over the shared comparison windows. */
export type RefinedMetrics = {
  id: string;
  coverage?: Analysis["comparisonCoverage"];
  cutoffHz: number;
  rolloff: RolloffKind;
  brickwallHz: number | null;
  hfOccupancy: number;
  hfSlope: number;
  qualityClass: QualityClass;
  score: number;
  scoreParts: ScoreParts;
  sourceLimited: boolean;
  /** Mean spectrum over the shared passages, so the plot shows this evidence. */
  meanDb?: Float32Array;
  meanDbHzPerBin?: number;
};

/**
 * Time alignment of a group of files against one reference. Cheap (envelope
 * math only) and independent of refinement, so A/B previews stay
 * pair-aligned even when re-measuring is skipped or fails.
 */
export type GroupAlignment = {
  refId: string;
  /**
   * A musical moment at reference time t sits at `t + offsetById[id]` in
   * that file (0 for the reference itself).
   */
  offsetById: Record<string, number>;
  /** Same-song verification of each file against the reference. */
  matchById: Record<string, SongMatch>;
};

export type Refinement = {
  refId: string;
  /** Number of shared windows measured, and their total length in seconds. */
  windows: number;
  measuredSec: number;
  overlapSec: number;
  /**
   * Group-wide refined verdicts keyed by analysis id (files that could not
   * be refined absent; empty when the group stretch was too short). Window
   * counts above describe this group measurement (0 when there is none).
   */
  refined: Record<string, RefinedMetrics>;
  /**
   * Pair-specific measurements over a pair's own overlap, keyed by
   * pairKey(), each holding both members' metrics. See pairRefined().
   */
  pairs?: Record<string, Record<string, RefinedMetrics>>;
};

/**
 * Choose the reference with the most confirmed ("same") matches. ties go to
 * the longest copy, whose timeline covers everyone else's. then express
 * every file's offset in its time base. With slot A holding the odd song
 * out, the other copies still align with each other instead of all being
 * dropped. Only confirmed matches count: a short excerpt can sit "uncertain"
 * against an unrelated song, and must not pull it into the group by
 * becoming the reference.
 */
export function alignGroup(analyses: Analysis[]): GroupAlignment | null {
  const withEnv = analyses.filter((x) => x.envelope && x.durationSec > 0);
  if (withEnv.length < 2) return null;
  let ref = withEnv[0]!;
  let refScore = -1;
  for (const cand of withEnv) {
    const verified = withEnv.filter(
      (o) => o !== cand && songMatchOf(cand.envelope!, o.envelope!).status === "same",
    ).length;
    if (verified > refScore || (verified === refScore && cand.durationSec > ref.durationSec)) {
      ref = cand;
      refScore = verified;
    }
  }
  const offsetById: Record<string, number> = { [ref.id]: 0 };
  const matchById: Record<string, SongMatch> = {};
  for (const x of withEnv) {
    if (x === ref) continue;
    const m = songMatchOf(ref.envelope!, x.envelope!);
    matchById[x.id] = m;
    // songMatch maps ref time → file time as t − lagSec.
    offsetById[x.id] = -m.lagSec;
  }
  return { refId: ref.id, offsetById, matchById };
}

type Span = { start: number; end: number };

export function sharedClipFraction(mono: Float32Array, regions: Span[]): number {
  let clipped = 0;
  let measured = 0;
  for (const region of regions) {
    let run = 0;
    for (let i = region.start; i < region.end; i++) {
      measured++;
      if (Math.abs(mono[i]!) >= 0.999) run++;
      else {
        if (run >= 16) clipped += run;
        run = 0;
      }
    }
    if (run >= 16) clipped += run;
  }
  return clipped / Math.max(1, measured);
}

/** Mirrors the base window layout (analyze.ts scanRegions), in seconds. */
function sharedWindows(
  env: { blockSec: number; power: Float32Array },
  lo: number,
  hi: number,
): Span[] {
  const span = hi - lo;
  if (span <= 8) return [{ start: lo, end: hi }];
  const win = Math.min(4, span / 3);
  const at = (f: number): Span => {
    const s = lo + Math.min(f * span, span - win);
    return { start: s, end: s + win };
  };
  if (span < 20) return [0.15, 0.5, 0.75].map(at);
  const loudness = (w: Span) => {
    const from = Math.floor(w.start / env.blockSec);
    const to = Math.min(env.power.length, Math.ceil(w.end / env.blockSec));
    let sum = 0;
    for (let b = from; b < to; b++) sum += env.power[b]!;
    return to > from ? sum / (to - from) : 0;
  };
  return [0.08, 0.24, 0.4, 0.56, 0.72, 0.86]
    .map(at)
    .sort((x, y) => loudness(y) - loudness(x))
    .slice(0, 4)
    .sort((x, y) => x.start - y.start);
}

/**
 * Supplies the audio to re-measure for one analysis. The browser default
 * re-reads the file behind `objectUrl`; the command-line tool passes a source
 * over PCM it already decoded.
 */
export type OpenSource = (analysis: Analysis, signal?: AbortSignal) => Promise<SliceSource>;

/** Bytes → a slice source: WAV streams frames off disk, anything else decodes. */
async function openSource(analysis: Analysis, signal?: AbortSignal): Promise<SliceSource> {
  const res = await fetch(analysis.objectUrl);
  if (!res.ok) throw new Error("File no longer available.");
  const blob = await res.blob();
  throwIfAborted(signal);
  const wav = await wavMetaFromBlob(blob).catch(() => null);
  if (wav) return new WavPcmSource(blob, wav);
  // Same decode (and fallback-rate) semantics as analyzeFile; sliceMono
  // zeroes any non-finite samples a corrupt decode leaves behind.
  const buffer = await decodeNative(
    await blob.arrayBuffer(),
    analysis.container.sampleRate,
    analysis.container.codec,
  );
  throwIfAborted(signal);
  return bufferSource(buffer);
}

async function remeasure(
  analysis: Analysis,
  source: SliceSource,
  windows: Span[],
  offset: number,
  signal?: AbortSignal,
): Promise<(RefinedMetrics & { contentBandsDb: number[]; content?: ContentChunks }) | null> {
  const sr = source.sampleRate;
  const regions = windows.map((w) => {
    const len = Math.round((w.end - w.start) * sr);
    const start = Math.max(0, Math.min(Math.round((w.start + offset) * sr), source.length - len));
    return { start, end: Math.min(source.length, start + len) };
  });
  if (regions.some((r) => r.end - r.start < 2048)) return null;
  const { mono, side, spans, clipFraction } = await sliceMono(source, regions, undefined, signal);
  const decode = analysis.decode ?? { rateConfirmed: true, sourceRateHint: null };
  const options: DspOptions = decode.rateConfirmed
    ? { rateConfirmed: true, contentChunks: true }
    : { rateConfirmed: false, sourceRate: decode.sourceRateHint, contentChunks: true };
  const dsp = await runDspParallel(
    mono,
    sr,
    // Measured on the original channels over exactly these windows.
    clipFraction,
    undefined,
    spans,
    signal,
    options,
    side,
  );
  return {
    id: analysis.id,
    cutoffHz: dsp.cutoffHz,
    rolloff: dsp.rolloff,
    brickwallHz: dsp.brickwallHz,
    hfOccupancy: dsp.hfOccupancy,
    hfSlope: dsp.hfSlope,
    qualityClass: dsp.qualityClass,
    score: dsp.score,
    scoreParts: dsp.scoreParts,
    sourceLimited: dsp.sourceLimited,
    meanDb: dsp.meanDb,
    meanDbHzPerBin: dsp.meanDbHzPerBin,
    contentBandsDb: contentBandsDb(dsp.meanDb, dsp.meanDbHzPerBin),
    content: dsp.content,
  };
}

/** Key for a pair's own measurement, independent of argument order. */
export function pairKey(idA: string, idB: string): string {
  return idA < idB ? `${idA}|${idB}` : `${idB}|${idA}`;
}

/**
 * The measurements a pair is judged on: its own shared passages when the
 * group-wide stretch was too short for it, otherwise the group's.
 */
export function pairRefined(
  refinement: Refinement | null | undefined,
  idA: string,
  idB: string,
): [RefinedMetrics | undefined, RefinedMetrics | undefined] {
  const own = refinement?.pairs?.[pairKey(idA, idB)];
  if (own) return [own[idA], own[idB]];
  return [refinement?.refined[idA], refinement?.refined[idB]];
}

/**
 * A pair gets its own measurement when it overlaps for at least this long
 * and the group-wide stretch covers less than PAIR_SHARE_MIN of that overlap
 * (a short excerpt in a third slot must not shrink two full copies' evidence).
 */
const PAIR_MIN_OVERLAP_SEC = 12;
const PAIR_SHARE_MIN = 0.5;

/**
 * Comparable copies need common windows: even equal-duration copies can
 * select different regions through independent loudness ranking.
 */
export function needsRefinement(analyses: Analysis[], alignment: GroupAlignment): boolean {
  return analyses.length >= 2 && analyses.some((x) => x.id === alignment.refId);
}

type Job = {
  key: string;
  members: string[];
  windows: Span[];
  overlapSec: number;
};

/**
 * Shared-window refinement for the files in `alignment` that verified as the
 * same song. The group is measured over the stretch every copy covers; a pair
 * whose own overlap is much longer than that stretch (or when the stretch
 * collapses, e.g. two excerpts from different parts of one reference) is also
 * measured over its own overlap. Each file is opened once and serves every
 * measurement it belongs to. One unreadable file is skipped without killing
 * the rest. Returns null when nothing could be refined; callers must withhold
 * a preference when common measurement is unavailable.
 */
export async function refineAnalyses(
  analyses: Analysis[],
  alignment: GroupAlignment,
  onProgress?: (phase: string, amount: number) => void,
  signal?: AbortSignal,
  open: OpenSource = openSource,
): Promise<Refinement | null> {
  const ref = analyses.find((x) => x.id === alignment.refId);
  if (!ref?.envelope) return null;
  const group = analyses.filter(
    (x) => x === ref || (alignment.matchById[x.id] && alignment.matchById[x.id]!.status === "same"),
  );
  if (group.length < 2 || !needsRefinement(group, alignment)) return null;
  throwIfAborted(signal);

  // The stretch of reference time a set of copies covers together.
  const span = (members: Analysis[]) => {
    let lo = 0;
    let hi = ref.durationSec;
    for (const x of members) {
      const off = alignment.offsetById[x.id] ?? 0;
      lo = Math.max(lo, -off);
      hi = Math.min(hi, x.durationSec - off);
    }
    return { lo, hi, len: hi - lo };
  };
  const ids = (members: Analysis[]) => members.map((f) => f.id).sort();
  const jobFor = (members: Analysis[], lo: number, hi: number): Job => {
    const windows = sharedWindows(ref.envelope!, lo, hi);
    return {
      key: JSON.stringify([ref.id, ids(members), windows]),
      members: ids(members),
      windows,
      overlapSec: hi - lo,
    };
  };

  const whole = span(group);
  const groupJob = whole.len >= 2 ? jobFor(group, whole.lo, whole.hi) : null;
  const pairJobs = new Map<string, Job>();
  if (group.length > 2 || !groupJob) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const pair = [group[i]!, group[j]!];
        const own = span(pair);
        if (own.len < PAIR_MIN_OVERLAP_SEC) continue;
        if (groupJob && whole.len >= PAIR_SHARE_MIN * own.len) continue;
        pairJobs.set(pairKey(pair[0]!.id, pair[1]!.id), jobFor(pair, own.lo, own.hi));
      }
    }
  }
  const jobs = [...(groupJob ? [groupJob] : []), ...pairJobs.values()];
  if (jobs.length === 0) return null;

  const results = new Map<Job, Record<string, RefinedMetrics>>(jobs.map((job) => [job, {}]));
  for (let i = 0; i < group.length; i++) {
    const x = group[i]!;
    const mine = jobs.filter((job) => job.members.includes(x.id));
    if (mine.length === 0) continue;
    throwIfAborted(signal);
    onProgress?.(`re-measuring ${x.fileName}`, 0.05 + (0.9 * i) / group.length);
    try {
      const source = await open(x, signal);
      for (const job of mine) {
        const metrics = await remeasure(
          x,
          source,
          job.windows,
          alignment.offsetById[x.id] ?? 0,
          signal,
        );
        if (!metrics) continue;
        const { contentBandsDb: bands, content, ...rest } = metrics;
        results.get(job)![x.id] = {
          ...rest,
          coverage: {
            status: "shared",
            key: job.key,
            windows: job.windows.length,
            measuredSec: job.windows.reduce((n, w) => n + (w.end - w.start), 0),
            overlapSec: job.overlapSec,
            contentBandsDb: bands,
            content,
          },
        };
      }
    } catch (err) {
      // A slot cleared mid-run (or one unreadable file) must not take the
      // group down with it. a cancellation aborts everything, the rest skip.
      if (err instanceof CancelledError) throw err;
      throwIfAborted(signal);
    }
  }

  const groupRefined = groupJob ? results.get(groupJob)! : {};
  const refined = Object.keys(groupRefined).length >= 2 ? groupRefined : {};
  const pairs: Record<string, Record<string, RefinedMetrics>> = {};
  for (const [key, job] of pairJobs) {
    const got = results.get(job)!;
    if (Object.keys(got).length === 2) pairs[key] = got;
  }
  if (Object.keys(refined).length === 0 && Object.keys(pairs).length === 0) return null;
  onProgress?.("done", 1);
  const measured = Object.keys(refined).length > 0 && groupJob;
  return {
    refId: ref.id,
    windows: measured ? groupJob.windows.length : 0,
    overlapSec: measured ? groupJob.overlapSec : 0,
    measuredSec: measured ? groupJob.windows.reduce((n, w) => n + (w.end - w.start), 0) : 0,
    refined,
    pairs,
  };
}
