import type { ComponentChildren } from "preact";
import { useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { Spinner } from "./controls.tsx";
import { Dither } from "./dither.tsx";
import { cx } from "./shared.ts";

/* ---------- Notice ---------- */

export interface NoticeProps {
  tone?: "info" | "success" | "warning" | "danger";
  title?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}

/** An inline message box. `danger` is announced to screen readers. */
export function Notice({ tone = "info", title, class: className, children }: NoticeProps) {
  return (
    <div
      class={cx("fl-notice", `fl-notice--${tone}`, className)}
      role={tone === "danger" ? "alert" : undefined}
    >
      {title && <strong>{title}</strong>}
      {children && <div>{children}</div>}
    </div>
  );
}

/* ---------- Empty & loading ---------- */

export interface EmptyStateProps {
  title: ComponentChildren;
  children?: ComponentChildren;
  /** Usually a primary Button that creates the first item. */
  action?: ComponentChildren;
  class?: string;
}

/** What to show when a list has nothing in it yet. */
export function EmptyState({ title, children, action, class: className }: EmptyStateProps) {
  return (
    <div class={cx("fl-empty", className)}>
      <Dither class="fl-empty__dither" direction="radial" cell={3} opacity={0.34} />
      <p class="fl-empty__title">{title}</p>
      {children && <p class="fl-empty__body">{children}</p>}
      {action && <div class="fl-empty__action">{action}</div>}
    </div>
  );
}

export interface LoadingProps {
  /** Default "Loading…". */
  label?: ComponentChildren;
}

export function Loading({ label = "Loading…" }: LoadingProps) {
  return (
    <div class="fl-loading" role="status">
      <Spinner />
      <span>{label}</span>
    </div>
  );
}

export interface SkeletonProps {
  /** Number of placeholder lines. Default 3. */
  lines?: number;
}

/** Shimmering placeholder lines while content loads. */
export function Skeleton({ lines = 3 }: SkeletonProps) {
  return (
    <div role="status">
      <span class="fl-visually-hidden">Loading…</span>
      <div class="fl-stack" style={{ "--fl-gap": "10px" }} aria-hidden="true">
        {Array.from({ length: lines }, (_, index) => (
          <span
            key={index}
            class="fl-skeleton"
            style={{ width: index === lines - 1 && lines > 1 ? "60%" : "100%" }}
          />
        ))}
      </div>
    </div>
  );
}

/* ---------- Dialog & Sheet ---------- */

function useModalDialog(open: boolean, onClose: () => void) {
  const ref = useRef<HTMLDialogElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const startedInside = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      const focused = document.activeElement;
      returnFocus.current = focused instanceof HTMLElement ? focused : null;
      dialog.showModal();
    } else if (!open) {
      if (dialog.open) dialog.close();
      returnFocus.current?.focus({ preventScroll: true });
      returnFocus.current = null;
    }
  }, [open]);
  useLayoutEffect(
    () => () => {
      returnFocus.current?.focus({ preventScroll: true });
      returnFocus.current = null;
    },
    [],
  );
  return {
    ref,
    onCancel(event: Event) {
      event.preventDefault();
      onClose();
    },
    onClose(event: Event & { currentTarget: HTMLDialogElement }) {
      if (open && !event.currentTarget.open) onClose();
    },
    onPointerDown(event: Event & { currentTarget: HTMLDialogElement }) {
      startedInside.current = event.target !== event.currentTarget;
    },
    onClick(event: Event & { currentTarget: HTMLDialogElement }) {
      const inside = startedInside.current;
      startedInside.current = false;
      if (!inside && event.target === event.currentTarget) onClose();
    },
  };
}

export interface DialogProps {
  open: boolean;
  /** Called on Escape, backdrop click, or when a `close` action runs. */
  onClose: () => void;
  title: ComponentChildren;
  /** Buttons at the bottom, e.g. Cancel + a primary action. */
  actions?: ComponentChildren;
  children?: ComponentChildren;
}

/** A centered modal. Control it with `open` and `onClose`. */
export function Dialog({ open, onClose, title, actions, children }: DialogProps) {
  const modal = useModalDialog(open, onClose);
  const titleId = useId();
  return (
    <dialog {...modal} class="fl-dialog" aria-labelledby={titleId}>
      {open && (
        <div class="fl-dialog__body">
          <h2 class="fl-heading fl-heading--2" id={titleId}>
            {title}
          </h2>
          {children}
          {actions && <div class="fl-dialog__actions">{actions}</div>}
        </div>
      )}
    </dialog>
  );
}

export type SheetSide = "bottom" | "right" | "left";

export interface SheetProps {
  open: boolean;
  /** Called on Escape, backdrop click, or the close button. */
  onClose: () => void;
  title: ComponentChildren;
  /** Optional subtitle under the title. */
  description?: ComponentChildren;
  /** Edge the sheet slides from. Default `"bottom"`. */
  side?: SheetSide;
  /** Buttons pinned at the bottom, e.g. Cancel + a primary action. */
  actions?: ComponentChildren;
  class?: string;
  children?: ComponentChildren;
}

/** A slide-over panel or mobile bottom sheet. Control it with `open` and `onClose`. */
export function Sheet({
  open,
  onClose,
  title,
  description,
  side = "bottom",
  actions,
  class: className,
  children,
}: SheetProps) {
  const modal = useModalDialog(open, onClose);
  const titleId = useId();
  const descriptionId = description ? `${titleId}-desc` : undefined;
  return (
    <dialog
      {...modal}
      class={cx("fl-sheet", `fl-sheet--${side}`, className)}
      aria-labelledby={titleId}
      aria-describedby={descriptionId}
    >
      {open && (
        <div class="fl-sheet__panel">
          {side === "bottom" && <div class="fl-sheet__handle" aria-hidden="true" />}
          <div class="fl-sheet__head">
            <div class="fl-sheet__intro">
              <h2 class="fl-heading fl-heading--2" id={titleId}>
                {title}
              </h2>
              {description && (
                <p class="fl-sheet__description" id={descriptionId}>
                  {description}
                </p>
              )}
            </div>
            <button type="button" class="fl-sheet__close" aria-label="Close" onClick={onClose}>
              ✕
            </button>
          </div>
          <div class="fl-sheet__content">{children}</div>
          {actions && <div class="fl-sheet__actions">{actions}</div>}
        </div>
      )}
    </dialog>
  );
}

/* ---------- Tabs ---------- */

export interface TabItem {
  id: string;
  label: ComponentChildren;
  content: ComponentChildren;
}

export interface TabsProps {
  tabs: TabItem[];
  /** Accessible name of the tab list. */
  label?: string;
  /** Controlled selected tab id. */
  value?: string;
  /** Initially selected tab id when uncontrolled. Defaults to the first tab. */
  defaultValue?: string;
  onChange?: (id: string) => void;
  class?: string;
}

export function Tabs({ tabs, label, value, defaultValue, onChange, class: className }: TabsProps) {
  const [inner, setInner] = useState(defaultValue ?? tabs[0]?.id);
  const selected = value ?? inner;
  const base = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const select = (id: string, focus = false) => {
    if (value === undefined) setInner(id);
    onChange?.(id);
    if (focus) {
      listRef.current?.querySelector<HTMLElement>(`[data-tab="${CSS.escape(id)}"]`)?.focus();
    }
  };
  const current = tabs.find((tab) => tab.id === selected) ?? tabs[0];
  if (!current) return null;
  return (
    <div class={cx("fl-tabs", className)}>
      <div
        class="fl-tabs__list"
        role="tablist"
        aria-label={label}
        ref={listRef}
        onKeyDown={(event) => {
          const index = tabs.indexOf(current);
          const step = { ArrowRight: 1, ArrowLeft: -1 }[event.key];
          let next: number | undefined;
          if (step) next = (index + step + tabs.length) % tabs.length;
          if (event.key === "Home") next = 0;
          if (event.key === "End") next = tabs.length - 1;
          if (next === undefined) return;
          event.preventDefault();
          select(tabs[next]!.id, true);
        }}
      >
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            class="fl-tabs__tab"
            data-tab={tab.id}
            id={`${base}-${tab.id}-tab`}
            aria-selected={tab === current}
            aria-controls={`${base}-${tab.id}-panel`}
            tabIndex={tab === current ? 0 : -1}
            onClick={() => select(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          class="fl-tabs__panel"
          role="tabpanel"
          id={`${base}-${tab.id}-panel`}
          aria-labelledby={`${base}-${tab.id}-tab`}
          hidden={tab !== current}
          tabIndex={0}
        >
          {tab.content}
        </div>
      ))}
    </div>
  );
}

/* ---------- Toasts ---------- */

export type ToastTone = "neutral" | "success" | "danger";

interface ToastItem {
  id: number;
  message: ComponentChildren;
  tone: ToastTone;
}

let toasts: ToastItem[] = [];
let nextToast = 1;
const toastListeners = new Set<() => void>();
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

function clearToastTimer(id: number) {
  const timer = toastTimers.get(id);
  if (timer !== undefined) {
    clearTimeout(timer);
    toastTimers.delete(id);
  }
}

function setToasts(next: ToastItem[]) {
  toasts = next;
  for (const listener of toastListeners) listener();
}

export function dismissToast(id: number): void {
  clearToastTimer(id);
  const next = toasts.filter((item) => item.id !== id);
  if (next.length !== toasts.length) setToasts(next);
}

/**
 * Show a message in the app's Toaster. AppShell includes a Toaster.
 * Returns an id for dismissToast.
 */
export function toast(
  message: ComponentChildren,
  { tone = "neutral", duration }: { tone?: ToastTone; duration?: number } = {},
): number {
  const id = nextToast++;
  if (toasts.length >= 4) {
    for (const evicted of toasts.slice(0, toasts.length - 3)) clearToastTimer(evicted.id);
  }
  setToasts([...toasts.slice(-3), { id, message, tone }]);
  const ms = duration ?? (tone === "danger" ? 7000 : 4000);
  if (ms > 0)
    toastTimers.set(
      id,
      setTimeout(() => dismissToast(id), ms),
    );
  return id;
}

/** Renders toasts. AppShell includes one; add it yourself only when not using AppShell. */
export function Toaster() {
  const [, setVersion] = useState(0);
  useLayoutEffect(() => {
    const listener = () => setVersion((version) => version + 1);
    toastListeners.add(listener);
    return () => {
      toastListeners.delete(listener);
    };
  }, []);
  return (
    <div class="fl-toaster">
      {toasts.map((item) => (
        <div
          key={item.id}
          class={cx("fl-toast", `fl-toast--${item.tone}`)}
          role={item.tone === "danger" ? "alert" : "status"}
        >
          <span>{item.message}</span>
          <button type="button" aria-label="Dismiss" onClick={() => dismissToast(item.id)}>
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}
