import { Headphones } from "lucide-react";
import { Button } from "@/components/ui/button";
import { SlotBadge } from "@/components/file-slot";
import { SLOT_LABELS } from "@/components/slot-labels";
import { pairComparison, standings } from "@/lib/audio/rank";
import type { Ranking } from "@/lib/audio/rank";
import type { Refinement } from "@/lib/audio/refine";
import { formatHz } from "@/lib/audio/format";
import type { Analysis, SlotId } from "@/lib/audio/types";
import { cn } from "@/lib/utils";

/** Trace classes stay full literals so Tailwind keeps them. */
const TRACE_CLASS: Record<SlotId, string> = {
  a: "text-trace-a",
  b: "text-trace-b",
  c: "text-trace-c",
  d: "text-trace-d",
};

/**
 * Round-robin ranking of the loaded files (up to four). Rows are ordered by
 * head-to-head points; the same compareAnalyses verdict rules behind the
 * headline verdict decide every pair, so the table can never contradict a
 * pairwise call. "Ear" chips start a matched-loudness A/B round for the pair.
 */
export function Leaderboard({
  ranking,
  filesById,
  slotOfId,
  focusPair,
  refinement,
  onPairStart,
  onPairFocus,
}: {
  ranking: Ranking;
  /** analysis id → analysis (refined values patched in) for display fields. */
  filesById: Record<string, Analysis>;
  slotOfId: Record<string, SlotId | undefined>;
  focusPair: [string, string] | null;
  /** Present when the copies were re-measured over their shared passages. */
  refinement: Refinement | null;
  onPairStart: (idA: string, idB: string) => void;
  onPairFocus: (idA: string, idB: string) => void;
}) {
  const rows = ranking.order
    .map((fid) => ({ fid, analysis: filesById[fid] }))
    .filter((r) => r.analysis);
  const standing = standings(ranking);
  const tied = (fid: string) =>
    standing[fid] != null &&
    Object.entries(standing).some(([other, n]) => other !== fid && n === standing[fid]);
  const pairs: [string, string][] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      pairs.push([rows[i]!.fid, rows[j]!.fid]);
    }
  }

  return (
    <section
      className="rounded-xl bg-bg-elevated p-4 shadow-[var(--shadow-border)] sm:p-5"
      aria-label="Head-to-head ranking"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-sm font-medium text-fg">Pairwise results</h2>
          <p className="mt-0.5 text-xs text-muted">
            A preference earns one point. An inconclusive comparison earns half a point. Pairs that
            cannot be compared earn no points.
            {refinement
              ? " Measurements use shared passages."
              : " Shared measurements are required before ranking."}
          </p>
        </div>
      </div>
      <ol className="mt-4 flex flex-col">
        {rows.map((row, rank) => {
          const slot = slotOfId[row.fid];
          const points = ranking.pointsById[row.fid] ?? 0;
          // Only pairs that produced a usable verdict count toward the total:
          // a pair that is not comparable earned neither side anything.
          const verdicts = rows
            .filter((other) => other.fid !== row.fid && !ranking.outsiders.has(other.fid))
            .map((other) => pairComparison(ranking, row.fid, other.fid))
            .filter(
              (c) =>
                c &&
                c.outcome !== "not-comparable" &&
                !c.reasons.includes("shared-measurement-unavailable"),
            );
          const wins = verdicts.filter(
            (c) => c!.outcome === "preferred" && c!.winner === "a",
          ).length;
          return (
            <li
              key={row.fid}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border/60 py-3 last:border-b-0"
            >
              <span
                className="w-7 font-mono text-sm text-faint tabular-nums"
                title={tied(row.fid) ? "Tied on points with another copy" : undefined}
              >
                {ranking.outsiders.has(row.fid)
                  ? "N/A"
                  : tied(row.fid)
                    ? `=${standing[row.fid]}`
                    : `${standing[row.fid]}.`}
              </span>
              {slot && (
                <span
                  className={cn(
                    "inline-flex items-center gap-2 font-mono text-xs tracking-widest uppercase",
                    TRACE_CLASS[slot],
                  )}
                >
                  <SlotBadge slot={slot} className="size-5 text-[11px]" />
                  {SLOT_LABELS[slot]}
                </span>
              )}
              <span
                className="min-w-0 flex-1 truncate text-sm text-fg"
                title={row.analysis.fileName}
              >
                {row.analysis.fileName}
              </span>
              {ranking.outsiders.has(row.fid) ? (
                <span
                  className="font-mono text-xs text-warn"
                  title="No eligible comparison with matching identity and shared measurements is available"
                >
                  comparison unavailable · unranked
                </span>
              ) : (
                <>
                  <span
                    className="font-mono text-xs text-muted tabular-nums"
                    title="Head-to-head points"
                  >
                    {points.toFixed(1).replace(".0", "")} pt
                  </span>
                  <span
                    className="font-mono text-xs text-faint tabular-nums"
                    title="Comparisons favoring this copy"
                  >
                    {wins}/{verdicts.length} preferences
                  </span>
                </>
              )}
              <span className="font-mono text-xs text-fg tabular-nums">
                {row.analysis.score.toFixed(0)}
              </span>
              <span className="font-mono text-xs text-muted tabular-nums">
                {formatHz(row.analysis.cutoffHz)}
              </span>
              {slot && (
                <Button
                  variant={focusPair && focusPair[0] === row.fid ? "default" : "outline"}
                  size="sm"
                  onClick={() => {
                    // The leader faces the runner-up; everyone else faces the leader.
                    const other = rank === 0 ? rows[1] : rows[0];
                    if (other) onPairFocus(row.fid, other.fid);
                  }}
                  aria-label={
                    rank === 0
                      ? `Compare ${SLOT_LABELS[slot]} against the runner-up`
                      : `Compare ${SLOT_LABELS[slot]} against the leader`
                  }
                >
                  Focus
                </Button>
              )}
            </li>
          );
        })}
      </ol>
      {pairs.length > 1 && (
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="font-mono text-[11px] uppercase tracking-widest text-faint">
            Listen ·
          </span>
          {pairs.map(([x, y]) => {
            const sx = slotOfId[x];
            const sy = slotOfId[y];
            const lx = sx ? SLOT_LABELS[sx].replace("File ", "") : "?";
            const ly = sy ? SLOT_LABELS[sy].replace("File ", "") : "?";
            const focused =
              focusPair &&
              ((focusPair[0] === x && focusPair[1] === y) ||
                (focusPair[0] === y && focusPair[1] === x));
            return (
              <Button
                key={`${x}|${y}`}
                variant={focused ? "default" : "outline"}
                size="sm"
                onClick={() => onPairStart(x, y)}
                aria-label={`Start a matched-loudness A/B preview of File ${lx} and File ${ly}`}
              >
                <Headphones className="size-3.5" />
                {lx}⇄{ly}
              </Button>
            );
          })}
        </div>
      )}
    </section>
  );
}
