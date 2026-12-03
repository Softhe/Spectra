import assert from "node:assert/strict";
import { test } from "node:test";
import { analysisWithRefined, standings, type Ranking } from "./rank.ts";
import type { RefinedMetrics } from "./refine.ts";
import type { Analysis } from "./types.ts";

const ranking = (order: string[], points: Record<string, number>, outsiders: string[] = []) =>
  ({ order, pointsById: points, pairwise: {}, outsiders: new Set(outsiders) }) as Ranking;

test("equal points share a standing; the next rank skips", () => {
  assert.deepEqual(standings(ranking(["x", "y", "z"], { x: 1.5, y: 1.5, z: 0 })), {
    x: 1,
    y: 1,
    z: 3,
  });
});

test("outsiders have no standing and do not occupy a rank", () => {
  assert.deepEqual(standings(ranking(["x", "y", "o"], { x: 1, y: 0, o: 0 }, ["o"])), {
    x: 1,
    y: 2,
    o: null,
  });
});

test("refined analyses plot the spectrum the verdict measured", () => {
  const base = {
    id: "x",
    meanDb: new Float32Array([1]),
    meanDbHzPerBin: 10,
  } as unknown as Analysis;
  const shared = new Float32Array([2]);
  const ref = { meanDb: shared, meanDbHzPerBin: 10.5 } as unknown as RefinedMetrics;
  const view = analysisWithRefined(base, ref);
  assert.equal(view.meanDb, shared);
  assert.equal(view.meanDbHzPerBin, 10.5);
  // Without a refined spectrum the whole-file one stays.
  assert.equal(analysisWithRefined(base, { ...ref, meanDb: undefined }).meanDb, base.meanDb);
});
