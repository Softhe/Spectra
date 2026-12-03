import { Trophy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { limitLabel } from "@/lib/audio/analyze";
import { formatHz, frequencyTicksKHz } from "@/lib/audio/format";
import type { Analysis, SlotId } from "@/lib/audio/types";
import { cn } from "@/lib/utils";

/** Left gutter for the dB labels, in CSS px. The frequency label row below
 *  uses the same value so it stays aligned at any root font size. */
const GUTTER_PX = 40;

const TRACE_VARS = ["--color-trace-a", "--color-trace-b", "--color-trace-c", "--color-trace-d"];
const TRACE_CLASS = ["text-trace-a", "text-trace-b", "text-trace-c", "text-trace-d"];
const TRACE_BORDER = ["border-trace-a", "border-trace-b", "border-trace-c", "border-trace-d"];
const TRACE_FALLBACKS = ["#8fbfb4", "#c4b49a", "#a8a4c8", "#c8a4b0"];
const SLOTS: SlotId[] = ["a", "b", "c", "d"];

type Props = {
  /** Ready analyses in slot order (up to 4), refined values already patched. */
  files: (Analysis | null)[];
  /**
   * The same slots' whole-file analyses. When any file in `files` carries a
   * shared-passage measurement, a toggle switches between the two views.
   */
  baseFiles?: (Analysis | null)[];
  /** Slot letter whose trace gets the winner treatment (focused pair). */
  winnerSlot?: SlotId | null;
  className?: string;
};

/** Above this the plot would squash the audible band into a sliver. */
const PLOT_MAX_HZ = 48000;
const HEARING_HZ = 20000;

/**
 * The shared frequency axis: the widest file's Nyquist (meanDb runs to it),
 * never narrower than the CD band so 44.1/48 kHz pairs keep their old view.
 */
function plotMaxHz(files: (Analysis | null)[]): number {
  return Math.min(PLOT_MAX_HZ, Math.max(22050, ...files.map((f) => f?.nyquistHz ?? 0)));
}

/** `#rrggbb` → rgba() at `alpha`; other colour syntaxes pass through opaque. */
function hexAlpha(color: string, alpha: number): string {
  const m = /^#([0-9a-f]{6})$/i.exec(color.trim());
  if (!m) return color;
  const n = parseInt(m[1]!, 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}

function drawTrace(
  ctx: CanvasRenderingContext2D,
  meanDb: Float32Array,
  hzPerBin: number,
  color: string,
  w: number,
  h: number,
  maxHz: number,
  dbMin: number,
  dbMax: number,
  thin: boolean,
) {
  ctx.beginPath();
  ctx.strokeStyle = color;
  // Slots C/D run thinner so a four-trace plot stays readable; winner-edge
  // separation still comes from paint order and opacity below.
  ctx.lineWidth = thin ? 1.2 : 1.5;
  let started = false;
  const last = Math.min(meanDb.length - 1, Math.floor(maxHz / hzPerBin));
  for (let k = 1; k <= last; k++) {
    const hz = k * hzPerBin;
    const x = (hz / maxHz) * w;
    const db = meanDb[k]!;
    const y = h - ((db - dbMin) / (dbMax - dbMin)) * h;
    if (!started) {
      ctx.moveTo(x, y);
      started = true;
    } else ctx.lineTo(x, y);
  }
  ctx.stroke();
}

export function SpectrumPlot({ files: sharedFiles, baseFiles, winnerSlot, className }: Props) {
  const hasShared = sharedFiles.some((f) => f?.comparisonCoverage?.status === "shared");
  const [view, setView] = useState<"shared" | "whole">("shared");
  const showShared = hasShared && view === "shared";
  // Curves and ceiling markers always come from the same measurement.
  const files = showShared || !baseFiles ? sharedFiles : baseFiles;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function paint() {
      const canvas = canvasRef.current;
      const wrap = wrapRef.current;
      if (!canvas || !wrap) return;
      const fullWidth = wrap.clientWidth;
      const w = fullWidth - GUTTER_PX;
      const h = wrap.clientHeight;
      if (w < 8 || h < 8) return;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      canvas.width = Math.floor(fullWidth * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${fullWidth}px`;
      canvas.style.height = `${h}px`;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, fullWidth, h);
      ctx.translate(GUTTER_PX, 0);

      const maxHz = plotMaxHz(files);
      const dbMin = -90;
      // Loud low end must not flat-line against the top edge: lift the
      // ceiling to the next 10 dB above the hottest *drawn* bin (never below
      // -10). meanDb runs to Nyquist, past the plotted range on hi-res files.
      let peak = -Infinity;
      for (const x of files) {
        if (!x) continue;
        const last = Math.min(x.meanDb.length - 1, Math.floor(maxHz / x.meanDbHzPerBin));
        for (let k = 1; k <= last; k++) peak = Math.max(peak, x.meanDb[k]!);
      }
      const dbMax = Math.max(-10, Math.ceil((peak + 2) / 10) * 10);

      const faintCol = getComputedStyle(wrap).getPropertyValue("--color-faint").trim() || "#7b808a";
      // Hi-res axis: the band above hearing is tinted, so a lead that lives
      // only there reads as ultrasonic at a glance.
      if (maxHz > HEARING_HZ + 2000) {
        const xh = (HEARING_HZ / maxHz) * w;
        ctx.fillStyle = "rgba(232,234,238,0.035)";
        ctx.fillRect(xh, 0, w - xh, h);
        ctx.font = "11px 'IBM Plex Mono', monospace";
        ctx.textAlign = "left";
        ctx.fillStyle = faintCol;
        // Start the caption past any format-limit line (and its rotated
        // label) that falls just above 20 kHz, so the two never overlap.
        const limitXs = files
          .filter((f): f is Analysis => !!f && f.nyquistHz < maxHz - 200)
          .map((f) => (f.nyquistHz / maxHz) * w);
        const nearLimit = limitXs.filter((x) => x >= xh - 4 && x < xh + 200);
        const textX = Math.max(xh + 6, ...nearLimit.map((x) => x + 18));
        const caption =
          w - textX >= ctx.measureText("above 20 kHz hearing range").width + 4
            ? "above 20 kHz hearing range"
            : "above hearing";
        if (w - textX >= ctx.measureText(caption).width + 4) ctx.fillText(caption, textX, h - 8);
      }
      ctx.strokeStyle = "rgba(232,234,238,0.08)";
      ctx.lineWidth = 1;
      for (const kHz of frequencyTicksKHz(maxHz)) {
        const x = ((kHz * 1000) / maxHz) * w;
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
      }
      const faint = getComputedStyle(wrap).getPropertyValue("--color-faint").trim() || "#7b808a";
      ctx.font = "12px 'IBM Plex Mono', monospace";
      ctx.textAlign = "right";
      ctx.fillStyle = faint;
      ctx.fillText(String(dbMax), -8, 12);
      ctx.fillText(String(dbMin), -8, h - 2);
      // Every 20 dB from the floor up, so a lifted ceiling (loud low end) still
      // gets gridlines instead of one 50 dB gap at the top.
      const dbTicks: number[] = [];
      for (let db = dbMin + 20; db <= dbMax - 15; db += 20) dbTicks.push(db);
      for (const db of dbTicks) {
        const y = h - ((db - dbMin) / (dbMax - dbMin)) * h;
        ctx.beginPath();
        ctx.moveTo(0, y);
        ctx.lineTo(w, y);
        ctx.stroke();
        if (y > 20 && y < h - 16) ctx.fillText(String(db), -8, y + 4);
      }

      const style = getComputedStyle(wrap);
      const traces = files
        .map((f, i) => ({
          x: f,
          col: style.getPropertyValue(TRACE_VARS[i]!).trim() || TRACE_FALLBACKS[i]!,
          slot: SLOTS[i]!,
          index: i,
        }))
        .filter((t): t is { x: Analysis; col: string; slot: SlotId; index: number } => !!t.x);

      // Two copies with clearly different ceilings: shade the band between
      // the two estimates, so the difference reads at a glance. The label
      // names the estimate, not exclusive content: a ceiling is an energy
      // threshold, and the narrower copy can still hold quieter sound there.
      if (traces.length === 2) {
        const [lo, hi] = [...traces].sort((p, q) => p.x.cutoffHz - q.x.cutoffHz);
        if (lo && hi && hi.x.cutoffHz - lo.x.cutoffHz >= 1000) {
          const x0 = (lo.x.cutoffHz / maxHz) * w;
          const x1 = Math.min(w, (hi.x.cutoffHz / maxHz) * w);
          const band = ctx.createLinearGradient(0, 0, 0, h);
          band.addColorStop(0, hexAlpha(hi.col, 0.16));
          band.addColorStop(1, hexAlpha(hi.col, 0.02));
          ctx.fillStyle = band;
          ctx.fillRect(x0, 0, x1 - x0, h);
          const text = `above ${lo.slot.toUpperCase()} ceiling`;
          ctx.font = "11px 'IBM Plex Mono', monospace";
          const tw = ctx.measureText(text).width;
          if (x1 - x0 > tw + 12) {
            // Vertically between the two traces across the band, so the label
            // never sits on either line.
            const bandMean = (x: Analysis) => {
              const k0 = Math.max(1, Math.ceil(lo.x.cutoffHz / x.meanDbHzPerBin));
              const k1 = Math.min(
                x.meanDb.length - 1,
                Math.floor(hi.x.cutoffHz / x.meanDbHzPerBin),
              );
              let sum = 0;
              let n = 0;
              for (let k = k0; k <= k1; k++) {
                sum += x.meanDb[k]!;
                n++;
              }
              return n ? sum / n : dbMin;
            };
            const midDb = (bandMean(hi.x) + bandMean(lo.x)) / 2;
            const yMid = h - ((midDb - dbMin) / (dbMax - dbMin)) * h;
            ctx.fillStyle = hexAlpha(hi.col, 0.9);
            ctx.textAlign = "center";
            ctx.fillText(text, (x0 + x1) / 2, Math.max(48, Math.min(h - 8, yMid + 4)));
          }
          ctx.font = "12px 'IBM Plex Mono', monospace";
        }
      }

      // Below the ceilings the traces overlap almost exactly; the winner
      // paints last so it is never hidden, over slightly faded losers.
      // Without a winner (tie / identical) neither trace is faded.
      const decided = winnerSlot != null && traces.some((t) => t.slot === winnerSlot);
      if (decided && winnerSlot != null) {
        traces.sort((t1, t2) => (t1.slot === winnerSlot ? 1 : t2.slot === winnerSlot ? -1 : 0));
      }
      traces.forEach((t) => {
        ctx.globalAlpha = decided && winnerSlot !== t.slot ? 0.75 : 1;
        // Alternating dash makes even 4 coplanar traces traceable back to
        // their legend chip.
        ctx.setLineDash(t.index % 2 === 1 ? [6, 4] : []);
        drawTrace(
          ctx,
          t.x.meanDb,
          t.x.meanDbHzPerBin,
          t.col,
          w,
          h,
          maxHz,
          dbMin,
          dbMax,
          t.index >= 2,
        );
      });
      ctx.globalAlpha = 1;
      ctx.setLineDash([]);

      // A file whose format ends inside the axis can't have content past
      // that line: mark it so an empty right side reads as "can't", not "lost".
      ctx.font = "11px 'IBM Plex Mono', monospace";
      // One marker per boundary and limit kind: a file decoded below its
      // own rate shares a line with a native file but not its label.
      const limits = [
        ...new Map(
          traces
            .filter((t) => t.x.nyquistHz < maxHz - 200)
            .map((t) => [`${t.x.nyquistHz}|${limitLabel(t.x)}`, t.x.nyquistHz] as const),
        ),
      ];
      for (const [key, hz] of limits) {
        const label = key.slice(key.indexOf("|") + 1);
        const x = (hz / maxHz) * w;
        ctx.strokeStyle = "rgba(232,234,238,0.35)";
        ctx.setLineDash([1, 3]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.setLineDash([]);
        const who = traces
          .filter((t) => t.x.nyquistHz === hz && limitLabel(t.x) === label)
          .map((t) => t.slot.toUpperCase())
          .join("/");
        ctx.save();
        ctx.translate(x + 4, h - 22);
        ctx.rotate(-Math.PI / 2);
        ctx.textAlign = "left";
        ctx.fillStyle = faintCol;
        ctx.fillText(`${who} ${label} ${formatHz(hz)}`, 0, 8);
        ctx.restore();
      }
      ctx.font = "12px 'IBM Plex Mono', monospace";

      const mark = (hz: number, color: string, label: string, y: number) => {
        const x = (hz / maxHz) * w;
        ctx.strokeStyle = color;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, 0);
        ctx.lineTo(x, h);
        ctx.stroke();
        ctx.setLineDash([]);
        const text = `${label} ${formatHz(hz)}`;
        const textWidth = ctx.measureText(text).width;
        const labelX = Math.max(4, Math.min(x - textWidth - 5, w - textWidth - 4));
        ctx.fillStyle = "#101218";
        ctx.fillRect(labelX - 2, y - 11, textWidth + 4, 15);
        ctx.fillStyle = color;
        ctx.textAlign = "left";
        ctx.fillText(text, labelX, y);
      };
      // Ceiling markers stagger down the left edge in slot order; a bump of
      // 14 px per trace keeps same-position ceilings legible instead of
      // stacking labels on the same pixel row.
      traces.forEach((t, i) => mark(t.x.cutoffHz, t.col, t.slot.toUpperCase(), 14 + i * 18));
    }

    paint();
    const wrap = wrapRef.current;
    if (!wrap) return;
    // Window drags fire ResizeObserver dozens of times per second; coalesce
    // to one repaint per frame (each is a few ms, but they queue up).
    let raf = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(paint);
    });
    ro.observe(wrap);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [files, winnerSlot]);

  if (!files.some((f) => f)) return null;

  // Same axis width the canvas paints (paint() clamps at 22050): labels must
  // sit at the true frequency positions, not at fixed thirds of the box.
  const maxHzLabel = plotMaxHz(files);

  return (
    <div
      className={cn(
        "rounded-xl bg-bg-elevated p-4 shadow-[var(--shadow-border)] sm:p-5",
        className,
      )}
    >
      <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-sm font-medium text-fg">Average spectrum</h2>
          <p className="mt-0.5 max-w-2xl text-xs leading-relaxed text-muted">
            {showShared
              ? "Measured over the passages every copy shares, the same evidence behind the verdict."
              : "Measured over each file's own analysis windows."}{" "}
            A cutoff does not establish an original bitrate.
          </p>
          {hasShared && baseFiles && (
            <div
              role="group"
              aria-label="Spectrum measurement"
              className="mt-2 inline-flex rounded-md border border-border p-0.5 font-mono text-[11px]"
            >
              {(
                [
                  ["shared", "Shared passages"],
                  ["whole", "Whole file"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={view === value}
                  onClick={() => setView(value)}
                  className={cn(
                    "rounded px-2 py-0.5 transition-colors",
                    view === value ? "bg-bg-subtle text-fg" : "text-muted hover:text-fg",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          )}
        </div>
        <div className="flex flex-wrap gap-3 font-mono text-xs sm:gap-4">
          {files.map((f, i) =>
            i < SLOTS.length && f ? (
              <span key={SLOTS[i]} className={cn("flex items-center gap-1.5", TRACE_CLASS[i])}>
                {winnerSlot === SLOTS[i] && <Trophy className="size-3 text-win" />}
                <span
                  className={cn(
                    "inline-block w-5 border-t-2",
                    i % 2 === 1 ? "border-dashed" : "",
                    TRACE_BORDER[i],
                  )}
                />
                {SLOTS[i]!.toUpperCase()} · {formatHz(f.cutoffHz)}
              </span>
            ) : null,
          )}
        </div>
      </div>
      <div ref={wrapRef} className="h-48 w-full sm:h-56">
        <canvas
          ref={canvasRef}
          className="block size-full"
          role="img"
          aria-label={`Average spectrum plot.${files.map((f, i) => (f ? ` File ${SLOTS[i]!.toUpperCase()} ceiling ${formatHz(f.cutoffHz)}.` : "")).join("")}`}
        />
      </div>
      {/* Labels sit at the true frequency positions (the axis runs to the
          spectrogram's maxHz, not exactly 20 kHz), aligned with the 10/20 kHz
          gridlines drawn above. */}
      <div
        className="relative mt-1 h-4 font-mono text-xs text-faint"
        style={{ marginLeft: GUTTER_PX }}
      >
        <span className="absolute left-0">0</span>
        {frequencyTicksKHz(maxHzLabel)
          .filter((k) => k * 1000 < maxHzLabel - 500)
          .map((k) => (
            <span
              key={k}
              className="absolute -translate-x-1/2 whitespace-nowrap"
              style={{ left: `${((k * 1000) / maxHzLabel) * 100}%` }}
            >
              {k} kHz
            </span>
          ))}
      </div>
    </div>
  );
}
