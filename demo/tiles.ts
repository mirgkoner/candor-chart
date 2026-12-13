// Summary tiles for the visible range. Every figure comes from chart.describe(), the same
// structured output a screen reader or an agent reads, so the tiles cannot disagree with it.
// Refreshed from an overlay, like the drawdown panel: once per repaint of the main layer.
import type { Chart } from "../src/index.js";

function set(id: string, text: string, tone = "") {
  const node = document.getElementById(id)!;
  if (node.textContent !== text) node.textContent = text;
  if (node.dataset.tone !== tone) node.dataset.tone = tone;
}

export function installTiles(chart: Chart, format: (price: number) => string) {
  const box = document.getElementById("tiles")!;
  const fit = document.getElementById("fit") as HTMLButtonElement;
  const live = document.getElementById("live") as HTMLButtonElement;
  chart.addOverlay({
    above() {
      const { visible: v, viewMode, last } = chart.describe();
      fit.disabled = live.disabled = !last;
      fit.setAttribute("aria-pressed", String(viewMode === "fit"));
      live.setAttribute("aria-pressed", String(viewMode === "live"));
      box.hidden = !v;
      if (!v) return;
      const pct = v.changePct;
      set("k-change", (pct > 0 ? "+" : pct < 0 ? "−" : "") + Math.abs(pct).toFixed(2) + "%", pct > 0 ? "up" : pct < 0 ? "down" : "");
      set("k-high", format(v.high));
      set("k-low", format(v.low));
      set("k-range", (((v.high - v.low) / v.low) * 100).toFixed(2) + "%");
      const missing = v.gaps.reduce((n, g) => n + g.bars, 0);
      set("k-trust", Math.floor(((v.bars - v.provisionalBars) / v.bars) * 100) + "%", missing ? "warn" : "");
      set("k-trust-note", missing ? `${missing} missing` : v.provisionalBars ? `${v.provisionalBars} pending` : "all");
    },
  });
}

/**
 * Change over the last 5m, 1h, 4h... next to each timeframe button. Read from the bars the chart
 * is showing, so a period shorter than the current candle has no figure: one 4h candle cannot say
 * what the last 5 minutes did.
 */
export function installPeriodChanges(chart: Chart, buttons: HTMLElement) {
  chart.addOverlay({
    above(ctx) {
      const bars = ctx.bars;
      const last = bars[bars.length - 1];
      for (const b of buttons.querySelectorAll<HTMLButtonElement>("button[data-tf]")) {
        const out = b.querySelector("small")!;
        const period = Number(b.dataset.tf);
        let text = "";
        let tone = "";
        if (last && period >= ctx.interval) {
          const start = last.time + ctx.interval - period;
          let i = bars.length - 1;
          while (i > 0 && bars[i - 1].time >= start) i--;
          // Only when the loaded history reaches back that far.
          if (bars[i].time <= start || i > 0) {
            const pct = ((last.close - bars[i].open) / bars[i].open) * 100;
            text = (pct > 0 ? "+" : pct < 0 ? "−" : "") + Math.abs(pct).toFixed(2) + "%";
            tone = pct > 0 ? "up" : pct < 0 ? "down" : "";
          }
        }
        if (out.textContent !== text) out.textContent = text;
        if (out.dataset.tone !== tone) out.dataset.tone = tone;
      }
    },
  });
}
