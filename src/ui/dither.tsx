import { useEffect, useRef } from "preact/hooks";
import { cx } from "./shared.ts";

// 8x8 ordered Bayer threshold matrix (normalized to 0..1), matching Fleet's brand shader.
const BAYER8: readonly (readonly number[])[] = [
  [0, 32, 8, 40, 2, 34, 10, 42],
  [48, 16, 56, 24, 50, 18, 58, 26],
  [12, 44, 4, 36, 14, 46, 6, 38],
  [60, 28, 52, 20, 62, 30, 54, 22],
  [3, 35, 11, 43, 1, 33, 9, 41],
  [51, 19, 59, 27, 49, 17, 57, 25],
  [15, 47, 7, 39, 13, 45, 5, 37],
  [63, 31, 55, 23, 61, 29, 53, 21],
].map((row) => row.map((v) => (v + 0.5) / 64));

type Rgb = readonly [number, number, number];

export type DitherDirection = "up" | "down" | "left" | "right" | "radial";
export type DitherTone = "brand" | "neutral" | "success" | "warning" | "danger";

// Fleet brand purple ramp (#33175c -> #6d3fd1 -> #a873fa -> #e6d1ff) + semantic ramps.
const RAMPS: Record<DitherTone, readonly [Rgb, Rgb, Rgb]> = {
  brand: [
    [51, 23, 92],
    [109, 63, 209],
    [168, 115, 250],
  ],
  neutral: [
    [72, 72, 80],
    [120, 120, 132],
    [168, 168, 180],
  ],
  success: [
    [22, 101, 52],
    [34, 160, 86],
    [74, 222, 128],
  ],
  warning: [
    [133, 77, 14],
    [202, 138, 4],
    [251, 191, 36],
  ],
  danger: [
    [127, 29, 29],
    [185, 28, 28],
    [248, 113, 113],
  ],
};

const MAX_COLS = 640;
const MAX_ROWS = 400;

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function sampleRamp(ramp: readonly [Rgb, Rgb, Rgb], density: number): Rgb {
  const clamped = Math.max(0, Math.min(1, density));
  if (clamped < 0.5) {
    const t = clamped * 2;
    return [
      lerp(ramp[0][0], ramp[1][0], t),
      lerp(ramp[0][1], ramp[1][1], t),
      lerp(ramp[0][2], ramp[1][2], t),
    ];
  }
  const t = (clamped - 0.5) * 2;
  return [
    lerp(ramp[1][0], ramp[2][0], t),
    lerp(ramp[1][1], ramp[2][1], t),
    lerp(ramp[1][2], ramp[2][2], t),
  ];
}

function paintDither(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  direction: DitherDirection,
  tone: DitherTone,
  cell: number,
  opacity: number,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx || width <= 0 || height <= 0) return;
  const step = Math.max(2, Math.round(cell));
  const cols = Math.min(MAX_COLS, Math.max(4, Math.round(width / step)));
  const rows = Math.min(MAX_ROWS, Math.max(4, Math.round(height / step)));
  if (canvas.width !== cols) canvas.width = cols;
  if (canvas.height !== rows) canvas.height = rows;
  ctx.clearRect(0, 0, cols, rows);

  const ramp = RAMPS[tone];
  for (let y = 0; y < rows; y++) {
    const bayerRow = BAYER8[y & 7]!;
    const ny = (y + 0.5) / rows;
    for (let x = 0; x < cols; x++) {
      const nx = (x + 0.5) / cols;
      let t: number;
      if (direction === "up") t = 1 - ny;
      else if (direction === "down") t = ny;
      else if (direction === "left") t = 1 - nx;
      else if (direction === "right") t = nx;
      else {
        const dx = (nx - 0.5) * 2;
        const dy = (ny - 0.15) * 1.6;
        t = Math.min(1, Math.hypot(dx, dy));
      }
      const density = Math.max(0, 1 - t);
      const lit = density > bayerRow[x & 7]!;
      const alpha = (lit ? 0.35 + 0.65 * density : 0.1 * density) * opacity;
      if (alpha <= 0.008) continue;
      const [r, g, b] = sampleRamp(ramp, lit ? density : density * 0.5);
      ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(3)})`;
      ctx.fillRect(x, y, 1, 1);
    }
  }
}

export interface DitherProps {
  /** Edge the dither dissolves toward. Default `"up"` (rises from the bottom). */
  direction?: DitherDirection;
  /** Color ramp. Default `"brand"` (Fleet purple). */
  tone?: DitherTone;
  /** CSS pixels per dither cell. Default 3. */
  cell?: number;
  /** Overall opacity (0–1). Default 0.4. */
  opacity?: number;
  class?: string;
}

/**
 * Static Bayer 8x8 ordered-dither wash painted on a low-res pixelated canvas.
 * Drop inside a `position: relative; isolation: isolate` container as an ambient accent.
 */
export function Dither({
  direction = "up",
  tone = "brand",
  cell = 3,
  opacity = 0.4,
  class: className,
}: DitherProps) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const draw = () => {
      const rect = canvas.getBoundingClientRect();
      paintDither(canvas, rect.width, rect.height, direction, tone, cell, opacity);
    };
    draw();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(draw);
    observer.observe(canvas);
    return () => observer.disconnect();
  }, [direction, tone, cell, opacity]);

  return <canvas ref={ref} class={cx("fl-dither-canvas", className)} aria-hidden="true" />;
}
