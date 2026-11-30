import {
  cloneElement,
  type ComponentChildren,
  isValidElement,
  type TargetedKeyboardEvent,
} from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { type ButtonSize, type ButtonVariant, useFieldProps } from "./controls.tsx";
import { cx } from "./shared.ts";

/* ---------- Menu ---------- */

export type MenuItem =
  | {
      id?: string;
      label: ComponentChildren;
      onSelect: () => void;
      tone?: "default" | "danger";
      disabled?: boolean;
      /** Optional keyboard shortcut hint shown on the right. */
      shortcut?: string;
    }
  | {
      type: "separator";
    };

export interface MenuProps {
  /** Trigger button label. */
  label: ComponentChildren;
  items: MenuItem[];
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Horizontal alignment of the menu relative to the trigger. Default `"start"`. */
  align?: "start" | "end";
  disabled?: boolean;
  "aria-label"?: string;
  class?: string;
}

/** A dropdown menu of actions anchored to a button. */
export function Menu({
  label,
  items,
  variant = "secondary",
  size = "md",
  align = "start",
  disabled,
  "aria-label": ariaLabel,
  class: className,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const [side, setSide] = useState<"bottom" | "top">("bottom");
  const wrapRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const openFocus = useRef<"first" | "last" | "menu">("menu");
  const menuId = useId();

  const close = (returnFocus = false) => {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  const getEnabledButtons = () =>
    Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not([disabled])',
      ) ?? [],
    );

  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const menu = menuRef.current;
    if (trigger && menu) {
      const triggerRect = trigger.getBoundingClientRect();
      const menuRect = menu.getBoundingClientRect();
      const spaceBelow = window.innerHeight - triggerRect.bottom;
      const spaceAbove = triggerRect.top;
      setSide(spaceBelow < menuRect.height + 12 && spaceAbove > spaceBelow ? "top" : "bottom");
    }
    const enabled = getEnabledButtons();
    if (openFocus.current === "first") enabled[0]?.focus();
    else if (openFocus.current === "last") enabled[enabled.length - 1]?.focus();
    else menu?.focus({ preventScroll: true });
    openFocus.current = "menu";
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const openWith = (target: "first" | "last" | "menu") => {
    if (disabled) return;
    openFocus.current = target;
    setOpen(true);
  };

  const onTriggerKeyDown = (event: TargetedKeyboardEvent<HTMLButtonElement>) => {
    if (disabled) return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      openWith("first");
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      openWith("last");
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      close(true);
    }
  };

  const onMenuKeyDown = (event: TargetedKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      setOpen(false);
      return;
    }
    const enabled = getEnabledButtons();
    if (enabled.length === 0) return;
    const currentIndex = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      enabled[(currentIndex + 1 + enabled.length) % enabled.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      enabled[(currentIndex - 1 + enabled.length) % enabled.length]?.focus();
    } else if (event.key === "Home") {
      event.preventDefault();
      enabled[0]?.focus();
    } else if (event.key === "End") {
      event.preventDefault();
      enabled[enabled.length - 1]?.focus();
    } else if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      const needle = event.key.toLowerCase();
      const ordered =
        currentIndex >= 0
          ? [...enabled.slice(currentIndex + 1), ...enabled.slice(0, currentIndex + 1)]
          : enabled;
      const match = ordered.find((el) => el.textContent?.trim().toLowerCase().startsWith(needle));
      if (match) {
        event.preventDefault();
        match.focus();
      }
    }
  };

  return (
    <div class={cx("fl-menu", className)} ref={wrapRef}>
      <button
        ref={triggerRef}
        type="button"
        class={cx(
          "fl-btn",
          `fl-btn--${variant}`,
          size === "sm" && "fl-btn--sm",
          "fl-menu__trigger",
        )}
        disabled={disabled}
        aria-label={ariaLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => {
          if (open) close(false);
          else openWith("menu");
        }}
        onKeyDown={onTriggerKeyDown}
      >
        <span class="fl-btn__label">{label}</span>
        <span class="fl-menu__chevron" aria-hidden="true">
          ▾
        </span>
      </button>
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          tabIndex={-1}
          class={cx("fl-menu__content", `fl-menu__content--${align}`)}
          data-side={side}
          onKeyDown={onMenuKeyDown}
        >
          {items.map((item, index) => {
            if ("type" in item) {
              return <div key={`sep-${index}`} role="separator" class="fl-menu__sep" />;
            }
            return (
              <button
                key={item.id ?? index}
                type="button"
                role="menuitem"
                class={cx("fl-menu__item", item.tone === "danger" && "fl-menu__item--danger")}
                disabled={item.disabled}
                onClick={() => {
                  if (item.disabled) return;
                  close(true);
                  item.onSelect();
                }}
              >
                <span class="fl-menu__item-label">{item.label}</span>
                {item.shortcut && <span class="fl-menu__shortcut">{item.shortcut}</span>}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ---------- Combobox ---------- */

export type ComboboxOption =
  string | { value: string; label: string; description?: string; disabled?: boolean };

interface NormalizedOption {
  value: string;
  label: string;
  description?: string;
  disabled?: boolean;
}

function normalizeOptions(options: ComboboxOption[]): NormalizedOption[] {
  return options.map((opt) => (typeof opt === "string" ? { value: opt, label: opt } : opt));
}

export interface ComboboxProps {
  id?: string;
  name?: string;
  options: ComboboxOption[];
  value?: string;
  defaultValue?: string;
  onValue?: (value: string) => void;
  placeholder?: string;
  /** Shown when no options match. Default `"No matches."`. */
  empty?: ComponentChildren;
  /** Show a button to clear the selected value. */
  clearable?: boolean;
  required?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  autoFocus?: boolean;
  class?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}

/** A searchable dropdown control. Wrap in Field for a label, hint, and error. */
export function Combobox({
  id,
  name,
  options,
  value,
  defaultValue = "",
  onValue,
  placeholder,
  empty = "No matches.",
  clearable,
  required,
  disabled,
  invalid,
  autoFocus,
  class: className,
  "aria-label": ariaLabel,
  "aria-describedby": describedBy,
}: ComboboxProps) {
  const normalized = normalizeOptions(options);
  const [innerValue, setInnerValue] = useState(defaultValue);
  const selectedValue = value ?? innerValue;
  const selectedOption = normalized.find((opt) => opt.value === selectedValue);

  const [open, setOpen] = useState(false);
  const [filtering, setFiltering] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [side, setSide] = useState<"bottom" | "top">("bottom");

  const wrapRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const field = useFieldProps(id, invalid, describedBy);
  const displayValue = open && filtering ? query : (selectedOption?.label ?? "");

  const filtered = filtering
    ? normalized.filter((opt) => {
        const needle = query.trim().toLowerCase();
        if (!needle) return true;
        return (
          opt.label.toLowerCase().includes(needle) ||
          opt.value.toLowerCase().includes(needle) ||
          (opt.description?.toLowerCase().includes(needle) ?? false)
        );
      })
    : normalized;

  const firstEnabled = () => filtered.findIndex((opt) => !opt.disabled);

  useLayoutEffect(() => {
    if (!open) return;
    const input = inputRef.current;
    const list = listRef.current;
    if (input && list) {
      const inputRect = input.getBoundingClientRect();
      const listRect = list.getBoundingClientRect();
      const spaceBelow = window.innerHeight - inputRect.bottom;
      const spaceAbove = inputRect.top;
      setSide(spaceBelow < listRect.height + 12 && spaceAbove > spaceBelow ? "top" : "bottom");
    }
  }, [open, filtered.length]);

  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const el = listRef.current?.querySelector<HTMLElement>(`[data-option-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrapRef.current?.contains(event.target as Node)) {
        setOpen(false);
        setFiltering(false);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    return () => document.removeEventListener("pointerdown", onPointerDown);
  }, [open]);

  const commit = (option: NormalizedOption) => {
    if (option.disabled) return;
    if (value === undefined) setInnerValue(option.value);
    onValue?.(option.value);
    setOpen(false);
    setFiltering(false);
    setActiveIndex(-1);
  };

  const clear = () => {
    if (disabled) return;
    if (value === undefined) setInnerValue("");
    onValue?.("");
    setQuery("");
    setFiltering(false);
    setActiveIndex(-1);
    inputRef.current?.focus();
  };

  const moveActive = (delta: 1 | -1) => {
    if (filtered.length === 0) return;
    const count = filtered.length;
    let index = activeIndex;
    for (let step = 0; step < count; step++) {
      index = index < 0 ? (delta === 1 ? 0 : count - 1) : (index + delta + count) % count;
      if (!filtered[index]?.disabled) {
        setActiveIndex(index);
        return;
      }
    }
  };

  const onKeyDown = (event: TargetedKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        const selectedIdx = filtered.findIndex(
          (opt) => opt.value === selectedValue && !opt.disabled,
        );
        setActiveIndex(selectedIdx >= 0 ? selectedIdx : firstEnabled());
      } else {
        moveActive(1);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (!open) {
        setOpen(true);
        const lastIdx = [...filtered].reverse().findIndex((opt) => !opt.disabled);
        setActiveIndex(lastIdx >= 0 ? filtered.length - 1 - lastIdx : -1);
      } else {
        moveActive(-1);
      }
    } else if (event.key === "Enter" && open) {
      const target = filtered[activeIndex];
      if (target && !target.disabled) {
        event.preventDefault();
        commit(target);
      }
    } else if (event.key === "Escape" && open) {
      event.preventDefault();
      setOpen(false);
      setFiltering(false);
    }
  };

  const activeOptionId =
    open && activeIndex >= 0 && filtered[activeIndex] ? `${listId}-opt-${activeIndex}` : undefined;

  return (
    <div class={cx("fl-combobox", className)} ref={wrapRef}>
      {name && <input type="hidden" name={name} value={selectedValue} />}
      <div class="fl-combobox__control">
        <input
          {...field}
          ref={inputRef}
          type="text"
          role="combobox"
          class={cx(
            "fl-input",
            "fl-combobox__input",
            clearable && selectedValue && "fl-combobox__input--clearable",
          )}
          value={displayValue}
          placeholder={placeholder}
          disabled={disabled}
          required={required}
          autoFocus={autoFocus}
          autoComplete="off"
          aria-label={ariaLabel}
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionId}
          onFocus={() => {
            if (!disabled && !open) {
              setOpen(true);
              if ((inputRef.current?.value ?? "") === (selectedOption?.label ?? "")) {
                setFiltering(false);
              }
            }
          }}
          onClick={() => {
            if (!disabled && !open) {
              setOpen(true);
              if ((inputRef.current?.value ?? "") === (selectedOption?.label ?? "")) {
                setFiltering(false);
              }
            }
          }}
          onInput={(event) => {
            const next = event.currentTarget.value;
            setQuery(next);
            setFiltering(true);
            setOpen(true);
            const nextNeedle = next.trim().toLowerCase();
            const nextFiltered = normalized.filter(
              (opt) =>
                !nextNeedle ||
                opt.label.toLowerCase().includes(nextNeedle) ||
                opt.value.toLowerCase().includes(nextNeedle) ||
                (opt.description?.toLowerCase().includes(nextNeedle) ?? false),
            );
            setActiveIndex(nextFiltered.findIndex((opt) => !opt.disabled));
          }}
          onKeyDown={onKeyDown}
          onBlur={(event) => {
            if (wrapRef.current?.contains(event.relatedTarget as Node)) return;
            setOpen(false);
            setFiltering(false);
          }}
        />
        {clearable && selectedValue && !disabled && (
          <button
            type="button"
            class="fl-combobox__clear"
            aria-label="Clear selection"
            onMouseDown={(event) => event.preventDefault()}
            onClick={clear}
          >
            ✕
          </button>
        )}
        <span class="fl-combobox__chevron" aria-hidden="true">
          ▾
        </span>
      </div>
      {open && (
        <div ref={listRef} id={listId} role="listbox" class="fl-combobox__list" data-side={side}>
          {filtered.length === 0 ? (
            <div class="fl-combobox__empty">{empty}</div>
          ) : (
            filtered.map((option, index) => {
              const isSelected = option.value === selectedValue;
              const isActive = index === activeIndex;
              return (
                <div
                  key={option.value}
                  id={`${listId}-opt-${index}`}
                  role="option"
                  data-option-index={index}
                  aria-selected={isSelected}
                  aria-disabled={option.disabled || undefined}
                  class={cx(
                    "fl-combobox__option",
                    isActive && "fl-combobox__option--active",
                    isSelected && "fl-combobox__option--selected",
                    option.disabled && "fl-combobox__option--disabled",
                  )}
                  onMouseDown={(event) => {
                    event.preventDefault();
                  }}
                  onMouseEnter={() => {
                    if (!option.disabled) setActiveIndex(index);
                  }}
                  onClick={() => commit(option)}
                >
                  <div class="fl-combobox__option-text">
                    <span class="fl-combobox__option-label">{option.label}</span>
                    {option.description && (
                      <span class="fl-combobox__option-desc">{option.description}</span>
                    )}
                  </div>
                  {isSelected && (
                    <span class="fl-combobox__check" aria-hidden="true">
                      ✓
                    </span>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

/* ---------- Tooltip ---------- */

export type TooltipSide = "top" | "bottom";

export interface TooltipProps {
  /** Short text shown on hover or keyboard focus. */
  content: ComponentChildren;
  /** Preferred side. Flips automatically near viewport edges. Default `"top"`. */
  side?: TooltipSide;
  /** Hover delay in milliseconds. Focus opens immediately. Default 250. */
  delay?: number;
  disabled?: boolean;
  class?: string;
  children: ComponentChildren;
}

/** A short label shown on hover or keyboard focus. */
export function Tooltip({
  content,
  side = "top",
  delay = 250,
  disabled,
  class: className,
  children,
}: TooltipProps) {
  const [open, setOpen] = useState(false);
  const [resolvedSide, setResolvedSide] = useState<TooltipSide>(side);
  const wrapRef = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLSpanElement>(null);
  const showTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const tooltipId = useId();

  const clearTimers = () => {
    if (showTimer.current !== null) {
      clearTimeout(showTimer.current);
      showTimer.current = null;
    }
    if (hideTimer.current !== null) {
      clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  useEffect(() => clearTimers, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        clearTimers();
        setOpen(false);
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const wrap = wrapRef.current;
    const tip = tipRef.current;
    if (!wrap || !tip) return;
    const wrapRect = wrap.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    if (side === "top" && wrapRect.top < tipRect.height + 12) {
      setResolvedSide("bottom");
    } else if (side === "bottom" && window.innerHeight - wrapRect.bottom < tipRect.height + 12) {
      setResolvedSide("top");
    } else {
      setResolvedSide(side);
    }
  }, [open, side]);

  if (disabled || content == null || content === false) {
    return <>{children}</>;
  }

  const scheduleShow = () => {
    clearTimers();
    if (delay <= 0) {
      setOpen(true);
      return;
    }
    showTimer.current = setTimeout(() => setOpen(true), delay);
  };

  const scheduleHide = () => {
    clearTimers();
    const active = document.activeElement;
    if (
      active instanceof HTMLElement &&
      wrapRef.current?.contains(active) &&
      active.matches(":focus-visible")
    ) {
      return;
    }
    hideTimer.current = setTimeout(() => setOpen(false), 80);
  };

  const child = isValidElement(children)
    ? cloneElement(children, {
        "aria-describedby":
          [
            (children.props as { "aria-describedby"?: string })["aria-describedby"],
            open ? tooltipId : undefined,
          ]
            .filter(Boolean)
            .join(" ") || undefined,
      })
    : children;

  return (
    <span
      ref={wrapRef}
      class={cx("fl-tooltip-wrap", className)}
      aria-describedby={!isValidElement(children) && open ? tooltipId : undefined}
      onMouseEnter={scheduleShow}
      onMouseLeave={scheduleHide}
      onFocusCapture={(event) => {
        const target = event.target;
        if (target instanceof HTMLElement && !target.matches(":focus-visible")) return;
        clearTimers();
        setOpen(true);
      }}
      onBlurCapture={() => {
        clearTimers();
        setOpen(false);
      }}
    >
      {child}
      {open && (
        <span
          ref={tipRef}
          id={tooltipId}
          role="tooltip"
          class="fl-tooltip"
          data-side={resolvedSide}
          onMouseEnter={clearTimers}
          onMouseLeave={scheduleHide}
        >
          {content}
        </span>
      )}
    </span>
  );
}
