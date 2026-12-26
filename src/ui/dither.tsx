import { useEffect, useRef } from "preact/hooks";
import { cx } from "./shared.ts";

// 4x4 ordered Bayer threshold matrix (normalized to 0..1), matching tripwire.sh/dither-kit.
const BAYER4: readonly (readonly number[])[] = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
].map((row) => row.map((v) => (v + 0.5) / 16));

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

  // Filling cells one fillRect at a time costs far more than one pixel upload.
  const image = ctx.createImageData(cols, rows);
  const pixels = image.data;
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
      const at = (y * cols + x) * 4;
      pixels[at] = r;
      pixels[at + 1] = g;
      pixels[at + 2] = b;
      pixels[at + 3] = alpha * 255;
    }
  }
  ctx.putImageData(image, 0, 0);
}

/**
 * Runs `draw` with the element's border-box size, now and on every resize. The observer reports
 * sizes after layout, so many surfaces mounting together don't each force one.
 */
function observeSize(element: Element, draw: (width: number, height: number) => void) {
  if (typeof ResizeObserver === "undefined") {
    const rect = element.getBoundingClientRect();
    draw(rect.width, rect.height);
    return;
  }
  const observer = new ResizeObserver(([entry]) => {
    const box = entry?.borderBoxSize?.[0];
    if (box) draw(box.inlineSize, box.blockSize);
    else {
      const rect = element.getBoundingClientRect();
      draw(rect.width, rect.height);
    }
  });
  observer.observe(element);
  return () => observer.disconnect();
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
    return observeSize(canvas, (width, height) =>
      paintDither(canvas, width, height, direction, tone, cell, opacity),
    );
  }, [direction, tone, cell, opacity]);

  return <canvas ref={ref} class={cx("fl-dither-canvas", className)} aria-hidden="true" />;
}

/* ---------- Dither Kit button fill ---------- */

export type DitherFill = "gradient" | "dotted" | "hatched" | "solid";
export type DitherBloom = "off" | "low" | "high" | "aura";

const BUTTON_CELL = 2;

const BUTTON_FILLS: Record<DitherTone, Rgb> = {
  brand: [150, 110, 255],
  neutral: [112, 112, 124],
  success: [40, 210, 110],
  warning: [255, 150, 50],
  danger: [240, 70, 70],
};

const BLOOM_PRESETS: Record<
  Exclude<DitherBloom, "off">,
  { blur: number; brightness: number; opacity: number; saturate: number }
> = {
  low: { blur: 3, brightness: 1.35, opacity: 0.7, saturate: 1.4 },
  high: { blur: 5, brightness: 1.5, opacity: 0.78, saturate: 1.5 },
  aura: { blur: 15, brightness: 2.9, opacity: 0.1, saturate: 3 },
};

function clamp01(t: number): number {
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

function paintButtonDither(
  ctx: CanvasRenderingContext2D,
  bloomCtx: CanvasRenderingContext2D | null,
  image: ImageData,
  fill: Rgb,
  pattern: DitherFill,
  intensity: number,
): void {
  const { width: cols, height: rows, data: pixels } = image;
  const bias = pattern === "dotted" ? 0.12 : 0;
  const [r, g, b] = fill;
  for (let y = 0; y < rows; y++) {
    const bayerRow = BAYER4[y & 3]!;
    const density =
      pattern === "gradient" ? 0.25 + 0.75 * ((y + 0.5) / rows) : pattern === "dotted" ? 0.5 : 0.75;
    const k = (0.3 + density * 0.7) * (1 + 0.22 * intensity);
    for (let x = 0; x < cols; x++) {
      const lit = pattern === "solid" || density > bayerRow[x & 3]! - 0.1 * intensity - bias;
      const empty = (pattern === "hatched" && ((x + y) & 3) >= 2) || (pattern === "dotted" && !lit);
      const at = (y * cols + x) * 4;
      pixels[at] = r;
      pixels[at + 1] = g;
      pixels[at + 2] = b;
      pixels[at + 3] = empty ? 0 : clamp01(lit ? k : k * 0.4) * 255;
    }
  }
  ctx.putImageData(image, 0, 0);
  // 1-cell pixelated outline in the fill color, brightening on hover/press.
  const borderAlpha = clamp01(0.5 + 0.25 * intensity);
  ctx.fillStyle = `rgba(${r},${g},${b},${borderAlpha.toFixed(3)})`;
  ctx.fillRect(0, 0, cols, 1);
  ctx.fillRect(0, rows - 1, cols, 1);
  ctx.fillRect(0, 0, 1, rows);
  ctx.fillRect(cols - 1, 0, 1, rows);
  if (bloomCtx) {
    bloomCtx.clearRect(0, 0, cols, rows);
    bloomCtx.drawImage(ctx.canvas, 0, 0);
  }
}

export interface DitherButtonSurfaceProps {
  tone?: DitherTone;
  pattern?: DitherFill;
  bloom?: DitherBloom;
  disabled?: boolean;
}

/**
 * Interactive ordered-dither canvas fill ported from tripwire.sh/dither-kit's DitherButton.
 * Listens on its parent button/link for hover, focus-visible, and press to ease density & alpha.
 */
export function DitherButtonSurface({
  tone = "brand",
  pattern = "gradient",
  bloom = "off",
  disabled,
}: DitherButtonSurfaceProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bloomRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const host = canvas?.parentElement;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !host || !ctx) return;
    const bloomCanvas = bloomRef.current;
    const bloomCtx = bloomCanvas?.getContext("2d") ?? null;
    const fill = BUTTON_FILLS[tone];
    const reduce =
      typeof window !== "undefined" &&
      (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false);

    let image: ImageData | null = null;
    let intensity = 0;
    let target = 0;
    let hovered = false;
    let focused = false;
    let raf = 0;

    const paint = () => {
      if (image) paintButtonDither(ctx, bloomCtx, image, fill, pattern, intensity);
    };

    const tick = () => {
      const delta = target - intensity;
      if (Math.abs(delta) < 0.01) {
        intensity = target;
        paint();
        raf = 0;
        return;
      }
      intensity += delta * 0.16;
      paint();
      raf = requestAnimationFrame(tick);
    };

    const setTarget = (next: number) => {
      target = disabled ? 0 : next;
      if (reduce) {
        intensity = target;
        paint();
      } else if (!raf) {
        raf = requestAnimationFrame(tick);
      }
    };

    const unobserve = observeSize(host, (width, height) => {
      const cols = Math.max(4, Math.round(width / BUTTON_CELL));
      const rows = Math.max(4, Math.round(height / BUTTON_CELL));
      image = ctx.createImageData(cols, rows);
      for (const surface of [canvas, bloomCanvas]) {
        if (!surface) continue;
        if (surface.width !== cols) surface.width = cols;
        if (surface.height !== rows) surface.height = rows;
      }
      paint();
    });

    const onEnter = () => {
      hovered = true;
      setTarget(1);
    };
    const onLeave = () => {
      hovered = false;
      setTarget(focused ? 1 : 0);
    };
    const onFocus = () => {
      if (host.matches(":focus-visible")) {
        focused = true;
        setTarget(1);
      }
    };
    const onBlur = () => {
      focused = false;
      setTarget(hovered ? 1 : 0);
    };
    const onDown = () => setTarget(1.5);
    const onUp = () => setTarget(hovered || focused ? 1 : 0);

    host.addEventListener("pointerenter", onEnter);
    host.addEventListener("pointerleave", onLeave);
    host.addEventListener("pointerdown", onDown);
    host.addEventListener("pointerup", onUp);
    host.addEventListener("pointercancel", onUp);
    host.addEventListener("focus", onFocus);
    host.addEventListener("blur", onBlur);

    return () => {
      if (raf) cancelAnimationFrame(raf);
      host.removeEventListener("pointerenter", onEnter);
      host.removeEventListener("pointerleave", onLeave);
      host.removeEventListener("pointerdown", onDown);
      host.removeEventListener("pointerup", onUp);
      host.removeEventListener("pointercancel", onUp);
      host.removeEventListener("focus", onFocus);
      host.removeEventListener("blur", onBlur);
      unobserve?.();
    };
  }, [tone, pattern, bloom, disabled]);

  const bloomCfg = !disabled && bloom !== "off" ? BLOOM_PRESETS[bloom] : null;

  return (
    <>
      <canvas ref={canvasRef} class="fl-dither-canvas fl-btn__dither" aria-hidden="true" />
      {bloomCfg && (
        <canvas
          ref={bloomRef}
          class="fl-dither-canvas fl-btn__bloom"
          aria-hidden="true"
          style={{
            filter: `blur(${bloomCfg.blur}px) brightness(${bloomCfg.brightness}) saturate(${bloomCfg.saturate})`,
            opacity: bloomCfg.opacity,
            mixBlendMode: "plus-lighter",
          }}
        />
      )}
    </>
  );
}
