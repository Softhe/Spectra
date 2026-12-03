// Multi-file ranking (2–4 slots): the head-to-head verdict machinery of
// compareAnalyses powers a points table. Refined (shared-window) results
// patch the metrics they re-measured, so the leaderboard and the verdict
// panel always describe the same evidence.
import { compareAnalyses } from "./analyze";
import type { Analysis, Comparison } from "./types";
import { pairKey, type RefinedMetrics } from "./refine";

/**
 * An analysis with its refined metrics substituted where available. The
 * object identity changes, so memo callers key on the analysis, not this.
 */
export function analysisWithRefined(
  a: Analysis,
  ref?: RefinedMetrics,
  requireShared = false,
): Analysis {
  if (!ref) return requireShared ? { ...a, comparisonCoverage: { status: "unavailable" } } : a;
  return {
    ...a,
    comparisonCoverage: ref.coverage,
    cutoffHz: ref.cutoffHz,
    rolloff: ref.rolloff,
    brickwallHz: ref.brickwallHz,
    qualityClass: ref.qualityClass,
    score: ref.score,
    scoreParts: ref.scoreParts,
    sourceLimited: ref.sourceLimited,
    hfOccupancy: ref.hfOccupancy,
    hfSlope: ref.hfSlope,
    ...(ref.meanDb && ref.meanDbHzPerBin
      ? { meanDb: ref.meanDb, meanDbHzPerBin: ref.meanDbHzPerBin }
      : {}),
  };
}

export type Ranking = {
  /** Analysis ids, best first. */
  order: string[];
  /** Head-to-head points per id (win +1, tie +0.5 each). */
  pointsById: Record<string, number>;
  /** Pair verdicts keyed `idA|idb` in the arguments' order. */
  pairwise: Record<string, Comparison>;
  /** Files that aren't the same song as the group: unscored, listed last. */
  outsiders: Set<string>;
};

/**
 * Round-robin ranking of up to 4 files. Every pair is judged with the same
 * compareAnalyses verdict rules as the two-file headline (bandwidth margin
 * with the score veto, same-song guard), so leaderboard arithmetic never
 * disagrees with a pairwise verdict.
 */
export function rankedIds(
  files: Analysis[],
  refined?: Record<string, RefinedMetrics>,
  outsiders: Set<string> = new Set(),
  requireShared = false,
  /** Pair-specific measurements (Refinement.pairs); they win over `refined`. */
  pairs?: Record<string, Record<string, RefinedMetrics>>,
): Ranking {
  outsiders = new Set(outsiders);
  const eligible = new Set<string>();
  const patched = files.map((f) => ({
    f,
    v: analysisWithRefined(f, refined?.[f.id], requireShared),
  }));
  const pairwise: Record<string, Comparison> = {};
  const pointsById: Record<string, number> = {};
  for (const p of patched) pointsById[p.f.id] = 0;
  for (let i = 0; i < patched.length; i++) {
    for (let j = i + 1; j < patched.length; j++) {
      const ci = patched[i]!;
      const cj = patched[j]!;
      const own = pairs?.[pairKey(ci.f.id, cj.f.id)];
      const c = own
        ? compareAnalyses(
            analysisWithRefined(ci.f, own[ci.f.id], requireShared),
            analysisWithRefined(cj.f, own[cj.f.id], requireShared),
          )
        : compareAnalyses(ci.v, cj.v);
      pairwise[`${ci.f.id}|${cj.f.id}`] = c;
      // A different song scores nothing: a win against it says nothing
      // about which copy of THIS song is better, and a guarded tie would
      // hand out points just for loading it.
      if (
        outsiders.has(ci.f.id) ||
        outsiders.has(cj.f.id) ||
        c.outcome === "not-comparable" ||
        c.reasons.includes("shared-measurement-unavailable")
      )
        continue;
      eligible.add(ci.f.id);
      eligible.add(cj.f.id);
      if (c.winner === "a") pointsById[ci.f.id]! += 1;
      else if (c.winner === "b") pointsById[cj.f.id]! += 1;
      else {
        pointsById[ci.f.id]! += 0.5;
        pointsById[cj.f.id]! += 0.5;
      }
    }
  }
  for (const { f } of patched) if (!eligible.has(f.id)) outsiders.add(f.id);
  const order = [...patched]
    .sort(
      (x, y) =>
        Number(outsiders.has(x.f.id)) - Number(outsiders.has(y.f.id)) ||
        pointsById[y.f.id]! - pointsById[x.f.id]! ||
        y.v.score - x.v.score ||
        y.v.cutoffHz - x.v.cutoffHz ||
        x.f.fileName.localeCompare(y.f.fileName),
    )
    .map((p) => p.f.id);
  return { order, pointsById, pairwise, outsiders };
}

/**
 * The verdict for a pair in the (a, b) argument order the caller cares
 * about, from the ranking's pairwise table (which ran each pair once). The
 * decision fields are re-oriented; the prose (headline/detail) is written
 * for the table's own order and slot-agnostic labels, so callers that show
 * text must run compareAnalyses with real labels instead.
 */
export function pairComparison(ranking: Ranking, idA: string, idB: string): Comparison | null {
  if (idA === idB) return null;
  const straight = ranking.pairwise[`${idA}|${idB}`];
  if (straight) return straight;
  const flipped = ranking.pairwise[`${idB}|${idA}`];
  if (!flipped) return null;
  // Re-express the flipped verdict in the caller's orientation.
  const winner = flipped.winner === "a" ? "b" : flipped.winner === "b" ? "a" : "tie";
  return {
    ...flipped,
    winner,
    cutoffDeltaHz: -flipped.cutoffDeltaHz,
    songMatch: flipped.songMatch && { ...flipped.songMatch, lagSec: -flipped.songMatch.lagSec },
  };
}

/**
 * Displayed standing per id: 1-based competition rank by points, so files
 * with equal points share a rank ("1, 1, 3") instead of being split by the
 * score/cutoff/filename tie-breakers `order` uses. A rename must never change
 * which of two equally ranked copies reads as first. Outsiders get null.
 */
export function standings(ranking: Ranking): Record<string, number | null> {
  const out: Record<string, number | null> = {};
  const ranked = ranking.order.filter((id) => !ranking.outsiders.has(id));
  ranked.forEach((id, i) => {
    const prev = ranked[i - 1];
    out[id] =
      prev !== undefined && ranking.pointsById[prev] === ranking.pointsById[id]
        ? out[prev]!
        : i + 1;
  });
  for (const id of ranking.outsiders) out[id] = null;
  return out;
}
