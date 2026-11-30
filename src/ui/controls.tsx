import type {
  ComponentChildren,
  TargetedFocusEvent,
  TargetedKeyboardEvent,
  TargetedMouseEvent,
} from "preact";
import { useContext, useId, useLayoutEffect, useRef } from "preact/hooks";
import {
  type DitherBloom,
  DitherButtonSurface,
  type DitherFill,
  type DitherTone,
} from "./dither.tsx";
import { cx, FieldContext } from "./shared.ts";

/* ---------- Button ---------- */

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "md" | "sm";

interface ButtonBaseProps {
  /** `primary` for the main action on a screen, `secondary` (default) for the rest. */
  variant?: ButtonVariant;
  size?: ButtonSize;
  /** Stretch to the container width. */
  full?: boolean;
  /** Dither-kit ordered-dither fill. Default true except `ghost`. */
  dither?: boolean;
  /** Dither fill texture (`gradient`, `dotted`, `hatched`, `solid`). Default `gradient`. */
  ditherPattern?: DitherFill;
  /** Glow preset on the dither fill (`off`, `low`, `high`, `aura`). Default `off`. */
  bloom?: DitherBloom;
  class?: string;
  children?: ComponentChildren;
  title?: string;
  "aria-label"?: string;
}

function buttonDitherTone(variant: ButtonVariant): DitherTone {
  if (variant === "primary") return "brand";
  if (variant === "danger") return "danger";
  return "neutral";
}

export interface ButtonProps extends ButtonBaseProps {
  type?: "button" | "submit" | "reset";
  disabled?: boolean;
  /** Shows a spinner, keeps the width, and blocks clicks. */
  loading?: boolean;
  onClick?: (event: TargetedMouseEvent<HTMLButtonElement>) => void;
  onBlur?: (event: TargetedFocusEvent<HTMLButtonElement>) => void;
  onKeyDown?: (event: TargetedKeyboardEvent<HTMLButtonElement>) => void;
  form?: string;
  name?: string;
  value?: string;
  autoFocus?: boolean;
}

export function Button({
  variant = "secondary",
  size = "md",
  full,
  dither,
  ditherPattern = "gradient",
  bloom,
  loading,
  disabled,
  type = "button",
  class: className,
  children,
  onClick,
  ...rest
}: ButtonProps) {
  const showDither = dither ?? variant !== "ghost";
  return (
    <button
      {...rest}
      type={type}
      class={cx(
        "fl-btn",
        `fl-btn--${variant}`,
        showDither && "fl-btn--dither",
        size === "sm" && "fl-btn--sm",
        full && "fl-btn--full",
        className,
      )}
      disabled={disabled}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      onClick={(event) => {
        if (loading) {
          event.preventDefault();
          return;
        }
        onClick?.(event);
      }}
    >
      {showDither && (
        <DitherButtonSurface
          tone={buttonDitherTone(variant)}
          pattern={ditherPattern}
          bloom={bloom ?? "off"}
          disabled={disabled || loading}
        />
      )}
      {loading && <Spinner />}
      <span class="fl-btn__label">{children}</span>
    </button>
  );
}

export interface ButtonLinkProps extends ButtonBaseProps {
  href: string;
  /** Open in a new tab. */
  external?: boolean;
}

/** A link that looks like a button. */
export function ButtonLink({
  href,
  external,
  variant = "secondary",
  size = "md",
  full,
  dither,
  ditherPattern = "gradient",
  bloom,
  class: className,
  children,
  ...rest
}: ButtonLinkProps) {
  const showDither = dither ?? variant !== "ghost";
  return (
    <a
      {...rest}
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      class={cx(
        "fl-btn",
        `fl-btn--${variant}`,
        showDither && "fl-btn--dither",
        size === "sm" && "fl-btn--sm",
        full && "fl-btn--full",
        className,
      )}
    >
      {showDither && (
        <DitherButtonSurface
          tone={buttonDitherTone(variant)}
          pattern={ditherPattern}
          bloom={bloom ?? "off"}
        />
      )}
      <span class="fl-btn__label">{children}</span>
    </a>
  );
}

/* ---------- Spinner ---------- */

export interface SpinnerProps {
  size?: "md" | "lg";
  /** Accessible label. Omit when the surrounding text already says what is loading. */
  label?: string;
}

export function Spinner({ size = "md", label }: SpinnerProps) {
  return (
    <span
      class={cx("fl-spinner", size === "lg" && "fl-spinner--lg")}
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
    />
  );
}

/* ---------- Field ---------- */

export interface FieldProps {
  /** The control ID. Field generates one by default. */
  id?: string;
  label: ComponentChildren;
  /** Helper text under the control. */
  hint?: ComponentChildren;
  /** Error text; also marks the control invalid. */
  error?: ComponentChildren;
  /** Adds a quiet "(optional)" after the label. */
  optional?: boolean;
  /** Visually hide the label (it stays available to screen readers). */
  hideLabel?: boolean;
  class?: string;
  /** One control: Input, Textarea, or Select. */
  children: ComponentChildren;
}

/** Label + control + hint/error, wired for accessibility. Wrap Input, Textarea, or Select. */
export function Field({
  id: explicitId,
  label,
  hint,
  error,
  optional,
  hideLabel,
  class: className,
  children,
}: FieldProps) {
  const generatedId = useId();
  const id = explicitId ?? generatedId;
  const hintId = hint ? `${id}-hint` : undefined;
  const errorId = error ? `${id}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;
  return (
    <div class={cx("fl-field", className)}>
      <label class={cx("fl-field__label", hideLabel && "fl-visually-hidden")} for={id}>
        {label}
        {optional && <span class="fl-field__optional">(optional)</span>}
      </label>
      <FieldContext.Provider value={{ id, describedBy, invalid: Boolean(error) }}>
        {children}
      </FieldContext.Provider>
      {hint && (
        <p class="fl-field__hint" id={hintId}>
          {hint}
        </p>
      )}
      {error && (
        <p class="fl-field__error" id={errorId}>
          {error}
        </p>
      )}
    </div>
  );
}

export function useFieldProps(
  id: string | undefined,
  invalid: boolean | undefined,
  describedBy: string | undefined,
) {
  const field = useContext(FieldContext);
  return {
    id: field?.id ?? id,
    "aria-describedby": [field?.describedBy, describedBy].filter(Boolean).join(" ") || undefined,
    "aria-invalid": invalid || field?.invalid || undefined,
  };
}

/* ---------- Inputs ---------- */

interface ControlProps {
  id?: string;
  name?: string;
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  readOnly?: boolean;
  autoFocus?: boolean;
  invalid?: boolean;
  class?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}

export type InputType =
  | "text"
  | "email"
  | "url"
  | "tel"
  | "password"
  | "search"
  | "number"
  | "date"
  | "time"
  | "datetime-local";

export interface InputProps extends ControlProps {
  type?: InputType;
  value?: string | number;
  defaultValue?: string | number;
  /** Called with the new string value on every keystroke. */
  onValue?: (value: string) => void;
  onKeyDown?: (event: TargetedKeyboardEvent<HTMLInputElement>) => void;
  onBlur?: (event: TargetedFocusEvent<HTMLInputElement>) => void;
  autoComplete?: string;
  inputMode?: "none" | "text" | "decimal" | "numeric" | "tel" | "search" | "email" | "url";
  min?: number | string;
  max?: number | string;
  step?: number | string;
  maxLength?: number;
}

export function Input({
  id,
  invalid,
  "aria-describedby": describedBy,
  class: className,
  type = "text",
  onValue,
  ...rest
}: InputProps) {
  const field = useFieldProps(id, invalid, describedBy);
  return (
    <input
      {...rest}
      {...field}
      // Preact types the input union by `type`; every InputType is a text-like control.
      type={type as "text"}
      class={cx("fl-input", className)}
      onInput={onValue ? (event) => onValue(event.currentTarget.value) : undefined}
    />
  );
}

export interface TextareaProps extends ControlProps {
  value?: string;
  defaultValue?: string;
  onValue?: (value: string) => void;
  onKeyDown?: (event: TargetedKeyboardEvent<HTMLTextAreaElement>) => void;
  onBlur?: (event: TargetedFocusEvent<HTMLTextAreaElement>) => void;
  rows?: number;
  maxLength?: number;
}

export function Textarea({
  id,
  invalid,
  "aria-describedby": describedBy,
  class: className,
  onValue,
  ...rest
}: TextareaProps) {
  const field = useFieldProps(id, invalid, describedBy);
  return (
    <textarea
      {...rest}
      {...field}
      class={cx("fl-input", className)}
      onInput={onValue ? (event) => onValue(event.currentTarget.value) : undefined}
    />
  );
}

export type SelectOption = string | { value: string; label: string; disabled?: boolean };

export interface SelectProps extends Omit<ControlProps, "readOnly"> {
  options: SelectOption[];
  value?: string;
  defaultValue?: string;
  onValue?: (value: string) => void;
  onBlur?: (event: TargetedFocusEvent<HTMLSelectElement>) => void;
}

export function Select({
  id,
  invalid,
  "aria-describedby": describedBy,
  class: className,
  options,
  placeholder,
  onValue,
  value,
  defaultValue,
  ...rest
}: SelectProps) {
  const field = useFieldProps(id, invalid, describedBy);
  const ref = useRef<HTMLSelectElement>(null);
  const initialValue = useRef(
    value === undefined ? (defaultValue ?? (placeholder ? "" : undefined)) : undefined,
  ).current;
  const hasChanged = useRef(false);
  useLayoutEffect(() => {
    const select = ref.current;
    if (!select || value !== undefined || initialValue === undefined) return;
    // Native selects take their defaults from their options.
    const initialOption = Array.from(select.options).find(
      (option) => option.value === initialValue,
    );
    if (!initialOption || initialOption.defaultSelected) return;
    const selected = select.value;
    initialOption.defaultSelected = true;
    select.value = hasChanged.current ? selected : initialValue;
  }, [initialValue, options, placeholder, value]);
  return (
    <select
      {...rest}
      {...field}
      ref={ref}
      class={cx("fl-input", className)}
      value={value}
      onChange={(event) => {
        hasChanged.current = true;
        onValue?.(event.currentTarget.value);
      }}
    >
      {placeholder && (
        <option value="" disabled={rest.required}>
          {placeholder}
        </option>
      )}
      {options.map((option) => {
        const item = typeof option === "string" ? { value: option, label: option } : option;
        return (
          <option key={item.value} value={item.value} disabled={item.disabled}>
            {item.label}
          </option>
        );
      })}
    </select>
  );
}

export interface CheckboxProps {
  label: ComponentChildren;
  checked?: boolean;
  defaultChecked?: boolean;
  onChecked?: (checked: boolean) => void;
  name?: string;
  disabled?: boolean;
  required?: boolean;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  /** Visually hide the label (it stays available to screen readers). */
  hideLabel?: boolean;
  class?: string;
}

function CheckControl({
  label,
  onChecked,
  hideLabel,
  class: className,
  switchControl,
  ...rest
}: CheckboxProps & { switchControl?: boolean }) {
  return (
    <label class={cx("fl-check", className)}>
      <input
        {...rest}
        type="checkbox"
        role={switchControl ? "switch" : undefined}
        class={switchControl ? "fl-switch" : undefined}
        onChange={onChecked ? (event) => onChecked(event.currentTarget.checked) : undefined}
      />
      <span class={hideLabel ? "fl-visually-hidden" : undefined}>{label}</span>
    </label>
  );
}

export function Checkbox(props: CheckboxProps) {
  return <CheckControl {...props} />;
}

/** An on/off toggle. Same props as Checkbox. */
export function Switch(props: CheckboxProps) {
  return <CheckControl {...props} switchControl />;
}
