import type { ComponentChildren } from "preact";
import wordmarkSvg from "../../templates/public/fleet/wordmark.svg" with { type: "text" };
import { Dither } from "./dither.tsx";
import { Toaster } from "./feedback.tsx";
import { cx, type Gap, gapStyle } from "./shared.ts";

const wordmark = wordmarkSvg
  .replace(/<style>[\s\S]*?<\/style>/, "")
  .replace(/width="96" height="32"/, 'width="84" height="28"');

export type Width = "md" | "lg" | "full";

/* ---------- App shell ---------- */

export interface NavItem {
  label: ComponentChildren;
  href: string;
  /** Marks the active item. */
  current?: boolean;
}

export interface AppShellProps {
  /** App name shown next to the Fleet wordmark. */
  title?: ComponentChildren;
  /** Top-level navigation links. */
  nav?: NavItem[];
  /** Right side of the top bar (buttons, badges). */
  actions?: ComponentChildren;
  /** Content width: `md` (760px, default), `lg` (1080px), or `full`. */
  width?: Width;
  /** Show the "Gate" link back to the Fleet home. Default true. */
  gate?: boolean;
  children?: ComponentChildren;
}

/** The outer frame of a Fleet app: top bar, centered content, and toasts. Use once at the root. */
export function AppShell({
  title,
  nav,
  actions,
  width = "md",
  gate = true,
  children,
}: AppShellProps) {
  return (
    <div class={cx("fl-shell", `fl-width--${width}`)}>
      <header class="fl-shell__bar">
        <div class="fl-container fl-shell__inner">
          <a class="fl-shell__brand" href="/">
            <span
              class="fl-shell__mark"
              aria-hidden="true"
              dangerouslySetInnerHTML={{ __html: wordmark }}
            />
            <span class="fl-visually-hidden">Fleet</span>
            {title && <span class="fl-shell__title">{title}</span>}
          </a>
          {nav && nav.length > 0 && (
            <nav class="fl-shell__nav" aria-label="Main">
              {nav.map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  aria-current={item.current ? "page" : undefined}
                >
                  {item.label}
                </a>
              ))}
            </nav>
          )}
          <div class="fl-shell__actions">
            {actions}
            {gate && (
              <a class="fl-shell__gate" href="https://gate.fleet" aria-label="Open Fleet Gate">
                <span class="fl-shell__gate-label">Gate</span>
                <span aria-hidden="true">↗</span>
              </a>
            )}
          </div>
        </div>
      </header>
      <main class="fl-container fl-shell__main">{children}</main>
      <Toaster />
    </div>
  );
}

/* ---------- Page & section ---------- */

export interface PageProps {
  title: ComponentChildren;
  description?: ComponentChildren;
  /** Buttons aligned with the title, e.g. a primary "New" action. */
  actions?: ComponentChildren;
  /** Purple dither behind the title. Default true. */
  dither?: boolean;
  class?: string;
  children?: ComponentChildren;
}

/** One screen: big pixel-font title, optional description and actions, then sections. */
export function Page({
  title,
  description,
  actions,
  dither = true,
  class: className,
  children,
}: PageProps) {
  return (
    <div class={cx("fl-page", className)}>
      <div class="fl-page__head">
        {dither && <Dither class="fl-dither" direction="left" cell={3} opacity={0.45} />}
        <div class="fl-page__intro">
          <h1 class="fl-heading fl-heading--1">{title}</h1>
          {description && <p class="fl-page__description">{description}</p>}
        </div>
        {actions && <Row gap="sm">{actions}</Row>}
      </div>
      {children}
    </div>
  );
}

export interface SectionProps {
  title?: ComponentChildren;
  description?: ComponentChildren;
  actions?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}

/** A titled group of content inside a Page. */
export function Section({ title, description, actions, class: className, children }: SectionProps) {
  return (
    <section class={cx("fl-section", className)}>
      {(title || description || actions) && (
        <div class="fl-section__head">
          <div>
            {title && <h2 class="fl-heading fl-heading--2">{title}</h2>}
            {description && <p class="fl-text fl-text--muted">{description}</p>}
          </div>
          {actions && <Row gap="sm">{actions}</Row>}
        </div>
      )}
      {children}
    </section>
  );
}

/* ---------- Card ---------- */

export interface CardProps {
  title?: ComponentChildren;
  actions?: ComponentChildren;
  /** No inner padding — use for a List or Table that runs edge to edge. */
  flush?: boolean;
  class?: string;
  children?: ComponentChildren;
}

export function Card({ title, actions, flush, class: className, children }: CardProps) {
  return (
    <div class={cx("fl-card", flush && "fl-card--flush", className)}>
      {(title || actions) && (
        <div class="fl-card__head">
          {title ? <h3 class="fl-heading fl-heading--3">{title}</h3> : <span />}
          {actions && <Row gap="sm">{actions}</Row>}
        </div>
      )}
      {children}
    </div>
  );
}

/* ---------- Stack, Row, Grid ---------- */

export interface StackProps {
  /** Space between children. Default `md` (16px). */
  gap?: Gap;
  align?: "stretch" | "start" | "center" | "end";
  class?: string;
  children?: ComponentChildren;
}

/** Children in a vertical column with even spacing. */
export function Stack({ gap, align, class: className, children }: StackProps) {
  return (
    <div
      class={cx("fl-stack", className)}
      style={{ ...gapStyle(gap), alignItems: align && flexAlign(align) }}
    >
      {children}
    </div>
  );
}

export interface RowProps {
  /** Space between children. Default `md` (16px). */
  gap?: Gap;
  align?: "center" | "start" | "end" | "baseline" | "stretch";
  justify?: "start" | "center" | "end" | "between";
  /** Wrap onto new lines when narrow. Default true. */
  wrap?: boolean;
  class?: string;
  children?: ComponentChildren;
}

/** Children side by side, vertically centered, wrapping on small screens. */
export function Row({ gap, align, justify, wrap = true, class: className, children }: RowProps) {
  return (
    <div
      class={cx("fl-row", !wrap && "fl-row--nowrap", className)}
      style={{
        ...gapStyle(gap),
        alignItems: align && flexAlign(align),
        justifyContent: justify && (justify === "between" ? "space-between" : flexAlign(justify)),
      }}
    >
      {children}
    </div>
  );
}

export interface GridProps {
  /** Columns on wide screens; collapses automatically on narrow ones. Default 3. */
  columns?: 1 | 2 | 3 | 4 | 5 | 6;
  /** Smallest a column may get before wrapping. Default `md` (220px). */
  min?: "sm" | "md" | "lg";
  gap?: Gap;
  class?: string;
  children?: ComponentChildren;
}

const gridMin = { sm: "150px", md: "220px", lg: "300px" } as const;

/** A responsive grid of equal columns — great for Stat and Card. */
export function Grid({ columns = 3, min = "md", gap, class: className, children }: GridProps) {
  return (
    <div
      class={cx("fl-grid", className)}
      style={{ ...gapStyle(gap), "--fl-cols": String(columns), "--fl-grid-min": gridMin[min] }}
    >
      {children}
    </div>
  );
}

function flexAlign(value: string): string {
  return value === "start" ? "flex-start" : value === "end" ? "flex-end" : value;
}

/** Pushes the following Row children to the far end. */
export function Spacer() {
  return <div class="fl-spacer" />;
}

export function Divider() {
  return <hr class="fl-divider" />;
}

/* ---------- Text ---------- */

export interface HeadingProps {
  /** 2 for section titles, 3 for smaller titles. Page renders the level-1 title. */
  level?: 2 | 3;
  class?: string;
  children?: ComponentChildren;
}

export function Heading({ level = 2, class: className, children }: HeadingProps) {
  const Tag = level === 3 ? "h3" : "h2";
  return <Tag class={cx("fl-heading", `fl-heading--${level}`, className)}>{children}</Tag>;
}

export interface TextProps {
  tone?: "default" | "muted" | "danger";
  size?: "sm" | "md" | "lg";
  /** Monospace, for IDs, code, and numbers. */
  mono?: boolean;
  /** Keep line breaks and wrap long words — use for user-entered text. */
  pre?: boolean;
  /** Render inline (`span`) instead of a paragraph. */
  inline?: boolean;
  class?: string;
  children?: ComponentChildren;
}

export function Text({
  tone = "default",
  size = "md",
  mono,
  pre,
  inline,
  class: className,
  children,
}: TextProps) {
  const Tag = inline ? "span" : "p";
  return (
    <Tag
      class={cx(
        "fl-text",
        tone !== "default" && `fl-text--${tone}`,
        size !== "md" && `fl-text--${size}`,
        mono && "fl-text--mono",
        pre && "fl-text--pre",
        className,
      )}
    >
      {children}
    </Tag>
  );
}

/* ---------- Badge & Stat ---------- */

export type Tone = "neutral" | "success" | "warning" | "danger";

export interface BadgeProps {
  tone?: Tone;
  class?: string;
  children?: ComponentChildren;
}

/** A small status pill. */
export function Badge({ tone = "neutral", class: className, children }: BadgeProps) {
  return <span class={cx("fl-badge", `fl-badge--${tone}`, className)}>{children}</span>;
}

export interface StatProps {
  label: ComponentChildren;
  value: ComponentChildren;
  hint?: ComponentChildren;
  /** Subtle purple Bayer dither along the bottom edge. Default true. */
  dither?: boolean;
  class?: string;
}

/** A labeled number. Put several in a Grid. */
export function Stat({ label, value, hint, dither = true, class: className }: StatProps) {
  return (
    <div class={cx("fl-stat", className)}>
      {dither && <Dither class="fl-stat__dither" direction="up" cell={3} opacity={0.22} />}
      <span class="fl-stat__label">{label}</span>
      <span class="fl-stat__value">{value}</span>
      {hint && <span class="fl-stat__hint">{hint}</span>}
    </div>
  );
}
