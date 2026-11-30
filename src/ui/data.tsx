import type { ComponentChildren, TargetedSubmitEvent } from "preact";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useMutation, useQuery } from "../client.ts";
import {
  Button,
  type ButtonSize,
  type ButtonVariant,
  Checkbox,
  Field,
  Input,
  type InputProps,
  type InputType,
  Select,
  type SelectOption,
  Switch,
  Textarea,
} from "./controls.tsx";
import { EmptyState, Notice, Skeleton, toast } from "./feedback.tsx";
import { cx, errorMessage, humanize } from "./shared.ts";

function renderEmpty(empty: ComponentChildren) {
  return typeof empty === "string" ? <EmptyState title={empty} /> : empty;
}

/* ---------- QueryView ---------- */

export interface QueryViewProps<T> {
  /** Name of a query exported by server/index.ts. */
  query: string;
  input?: unknown;
  pollMs?: number | false;
  /** Shown when the result is an empty array (or `isEmpty` says so). A string becomes an EmptyState. */
  empty?: ComponentChildren;
  isEmpty?: (data: T) => boolean;
  /** Shown while the first result loads. Default: skeleton lines. */
  loading?: ComponentChildren;
  /** Renders the data once it has loaded. */
  children: (data: T) => ComponentChildren;
}

/**
 * Runs a query and handles loading, error, and empty states for you.
 * Stays live: refreshes on data changes like useQuery.
 */
export function QueryView<T = unknown>(props: QueryViewProps<T>) {
  const { query, input } = props;
  const [attempt, setAttempt] = useState(0);
  return (
    <QueryResult
      key={`${attempt}:${JSON.stringify([query, input ?? null])}`}
      {...props}
      onRetry={() => setAttempt((count) => count + 1)}
    />
  );
}

function QueryResult<T>({
  query,
  input,
  pollMs,
  empty,
  isEmpty,
  loading,
  children,
  onRetry,
}: QueryViewProps<T> & { onRetry: () => void }) {
  const { data, error } = useQuery<T>(query, input ?? null, { pollMs });
  if (data === undefined) {
    if (error) {
      return (
        <Notice tone="danger" title="Could not load">
          <div class="fl-notice__row">
            <span>{error.message}</span>
            <Button size="sm" onClick={onRetry}>
              Retry
            </Button>
          </div>
        </Notice>
      );
    }
    return <>{loading ?? <Skeleton />}</>;
  }
  const blank = isEmpty
    ? isEmpty(data)
    : data === null || (Array.isArray(data) && data.length === 0);
  return (
    <>
      {error && (
        <Notice tone="warning" title="Showing the last loaded data">
          {error.message}
        </Notice>
      )}
      {blank && empty !== undefined ? renderEmpty(empty) : children(data)}
    </>
  );
}

/* ---------- List ---------- */

export interface ListProps<T> {
  items: T[];
  /** Main line. */
  title: (item: T) => ComponentChildren;
  /** Muted second line. */
  description?: (item: T) => ComponentChildren;
  /** Small text on the right, e.g. a date or count. */
  meta?: (item: T) => ComponentChildren;
  /** Before the text, e.g. a Badge or Checkbox. */
  leading?: (item: T) => ComponentChildren;
  /** Buttons on the far right, e.g. a MutationButton. */
  actions?: (item: T) => ComponentChildren;
  /** Make each row a link. */
  href?: (item: T) => string;
  /** Make each row clickable. */
  onSelect?: (item: T) => void;
  /** Stable key per item. Defaults to `item.id`, then the index. */
  getKey?: (item: T, index: number) => string | number;
  /** Shown when `items` is empty. A string becomes an EmptyState. */
  empty?: ComponentChildren;
  class?: string;
}

function keyFor<T>(item: T, index: number, getKey?: (item: T, index: number) => string | number) {
  if (getKey) return getKey(item, index);
  const id = (item as { id?: unknown } | null)?.id;
  return typeof id === "string" || typeof id === "number" ? id : index;
}

/** Rows of items with a title, details, and actions. Put it in a flush Card for a boxed list. */
export function List<T>({
  items,
  title,
  description,
  meta,
  leading,
  actions,
  href,
  onSelect,
  getKey,
  empty,
  class: className,
}: ListProps<T>) {
  if (items.length === 0 && empty !== undefined) return <>{renderEmpty(empty)}</>;
  return (
    <ul class={cx("fl-list", className)}>
      {items.map((item, index) => {
        const link = href?.(item);
        const heading = title(item);
        return (
          <li
            key={keyFor(item, index, getKey)}
            class={cx("fl-list__item", (link || onSelect) && "fl-list__item--link")}
          >
            {leading && <div class="fl-list__leading">{leading(item)}</div>}
            <div class="fl-list__body">
              <span class="fl-list__title">
                {link ? (
                  <a class="fl-list__select" href={link}>
                    {heading}
                  </a>
                ) : onSelect ? (
                  <button type="button" class="fl-list__select" onClick={() => onSelect(item)}>
                    {heading}
                  </button>
                ) : (
                  heading
                )}
              </span>
              {description && <span class="fl-list__description">{description(item)}</span>}
            </div>
            {meta && <span class="fl-list__meta">{meta(item)}</span>}
            {actions && <div class="fl-list__actions">{actions(item)}</div>}
          </li>
        );
      })}
    </ul>
  );
}

/* ---------- DataTable ---------- */

export interface Column<T> {
  /** Property to show. Also the default label (humanized). */
  key: string;
  label?: ComponentChildren;
  /** Custom cell content. Defaults to the property value as text. */
  render?: (row: T) => ComponentChildren;
  /** Use `end` for numbers. */
  align?: "start" | "center" | "end";
}

export interface DataTableProps<T> {
  rows: T[];
  columns: Array<Column<T>>;
  getKey?: (row: T, index: number) => string | number;
  /** Shown when `rows` is empty. A string becomes an EmptyState. */
  empty?: ComponentChildren;
  /** Accessible table caption (visually hidden). */
  caption?: string;
  class?: string;
}

/** A scrollable table with column headers. Use List for simple rows. */
export function DataTable<T>({
  rows,
  columns,
  getKey,
  empty,
  caption,
  class: className,
}: DataTableProps<T>) {
  if (rows.length === 0 && empty !== undefined) return <>{renderEmpty(empty)}</>;
  const alignClass = (align?: Column<T>["align"]) =>
    align && align !== "start" ? `fl-align--${align}` : undefined;
  return (
    <div class={cx("fl-table-wrap", className)}>
      <table class="fl-table">
        {caption && <caption class="fl-visually-hidden">{caption}</caption>}
        <thead>
          <tr>
            {columns.map((column) => (
              <th key={column.key} scope="col" class={alignClass(column.align)}>
                {column.label ?? humanize(column.key)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr key={keyFor(row, index, getKey)}>
              {columns.map((column) => {
                const value = (row as Record<string, unknown> | null)?.[column.key];
                return (
                  <td key={column.key} class={alignClass(column.align)}>
                    {column.render ? column.render(row) : value == null ? "" : String(value)}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/* ---------- MutationForm ---------- */

export type FormFieldType = InputType | "textarea" | "select" | "checkbox" | "switch";

export interface FormField {
  type?: FormFieldType;
  /** Defaults to the humanized key ("dueDate" → "Due date"). */
  label?: ComponentChildren;
  placeholder?: string;
  hint?: ComponentChildren;
  /** Text-like fields are required unless this is false. */
  required?: boolean;
  /** Choices for `select`. */
  options?: SelectOption[];
  defaultValue?: string | number | boolean;
  hideLabel?: boolean;
  autoComplete?: string;
  inputMode?: InputProps["inputMode"];
  maxLength?: number;
  min?: number | string;
  max?: number | string;
  step?: number | string;
  rows?: number;
}

export type FormValues = Record<string, string | number | boolean | null>;

export interface MutationFormProps<Result = unknown> {
  /** Name of a mutation exported by server/index.ts. */
  mutation: string;
  /** Field name → type (`"text"`, `"textarea"`, `"number"`, …) or a FormField. Order is kept. */
  fields: Record<string, FormFieldType | FormField>;
  /** Submit button text. Default "Save". */
  submitLabel?: ComponentChildren;
  /** Starting values, e.g. the current record for an edit form. */
  initialValues?: Record<string, unknown>;
  /** Extra values sent with the form, e.g. `{ id }`. */
  input?: Record<string, unknown>;
  /** Reshape the values before sending. */
  transform?: (values: FormValues) => unknown;
  /** Query names to refresh afterwards (default: all). */
  invalidate?: string[] | false;
  onSuccess?: (result: Result, values: FormValues) => void;
  /** Shows a toast after a successful save. */
  successMessage?: string;
  /** Clear the form after saving. Default true. */
  reset?: boolean;
  /** One line: fields and button side by side (quick-add). */
  inline?: boolean;
  /** Shows a Cancel button that calls this. */
  onCancel?: () => void;
  class?: string;
}

function normalizeField(spec: FormFieldType | FormField): FormField & { type: FormFieldType } {
  const field = typeof spec === "string" ? { type: spec } : spec;
  return { ...field, type: field.type ?? "text" };
}

const isBoolean = (type: FormFieldType) => type === "checkbox" || type === "switch";

function startValues(
  fields: MutationFormProps["fields"],
  initial?: Record<string, unknown>,
): Record<string, string | boolean> {
  const values: Record<string, string | boolean> = Object.create(null);
  for (const [name, spec] of Object.entries(fields)) {
    const field = normalizeField(spec);
    const value = initial && Object.hasOwn(initial, name) ? initial[name] : field.defaultValue;
    values[name] = isBoolean(field.type) ? Boolean(value) : value == null ? "" : String(value);
  }
  return values;
}

/**
 * A complete form for one mutation: fields, validation, saving state,
 * errors, and reset. Values are sent as `{ [field]: value }`.
 */
export function MutationForm<Result = unknown>({
  mutation,
  fields,
  submitLabel = "Save",
  initialValues,
  input,
  transform,
  invalidate,
  onSuccess,
  successMessage,
  reset = true,
  inline,
  onCancel,
  class: className,
}: MutationFormProps<Result>) {
  const run = useMutation<Result, unknown>(mutation, { invalidate });
  const [values, setValues] = useState(() => startValues(fields, initialValues));
  const [errors, setErrors] = useState<Record<string, string>>(() => Object.create(null));
  const [failure, setFailure] = useState("");
  const [saving, setSaving] = useState(false);
  const formId = useId();
  const pending = useRef(false);
  const invalidControl = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    invalidControl.current?.focus();
    invalidControl.current = null;
  }, [errors]);
  const entries = Object.entries(fields).map(
    ([name, spec]) => [name, normalizeField(spec)] as const,
  );

  const set = (name: string, value: string | boolean) => {
    setValues((current) => ({ ...current, [name]: value }));
    if (Object.hasOwn(errors, name)) {
      setErrors((current) => {
        const next = { ...current };
        delete next[name];
        return next;
      });
    }
  };

  async function submit(event: TargetedSubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    const form = event.currentTarget;
    // A control with the name "elements" shadows the property on the form.
    const controls: HTMLFormControlsCollection = Object.getOwnPropertyDescriptor(
      HTMLFormElement.prototype,
      "elements",
    )!.get!.call(form);
    const nextErrors: Record<string, string> = Object.create(null);
    const payload: FormValues = Object.create(null);
    let firstInvalid: HTMLElement | null = null;
    for (const [name] of entries) {
      const element = controls.namedItem(name);
      if (
        element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement ||
        element instanceof HTMLSelectElement
      ) {
        if (!element.checkValidity()) {
          firstInvalid ??= element;
          nextErrors[name] = element.validity.valueMissing
            ? "Required."
            : element.validationMessage;
        }
        if (element instanceof HTMLInputElement && element.type === "checkbox") {
          payload[name] = element.checked;
        } else if (element instanceof HTMLInputElement && element.type === "number") {
          payload[name] = element.value === "" ? null : element.valueAsNumber;
        } else {
          payload[name] = element.value;
        }
      }
    }
    invalidControl.current = firstInvalid;
    setErrors(nextErrors);
    if (firstInvalid) return;
    pending.current = true;
    setSaving(true);
    setFailure("");
    let result: Result;
    try {
      result = await run(transform ? transform(payload) : { ...input, ...payload });
    } catch (error) {
      setFailure(errorMessage(error, "Could not save."));
      return;
    } finally {
      pending.current = false;
      setSaving(false);
    }
    if (reset) setValues(startValues(fields, initialValues));
    if (successMessage) toast(successMessage, { tone: "success" });
    onSuccess?.(result, payload);
  }

  return (
    <form
      class={cx("fl-form", inline && "fl-form--inline", className)}
      noValidate
      onSubmit={submit}
    >
      {entries.map(([name, field], index) => {
        const required = field.required ?? !isBoolean(field.type);
        const value = values[name];
        const error = Object.hasOwn(errors, name) ? errors[name] : undefined;
        if (isBoolean(field.type)) {
          const Control = field.type === "switch" ? Switch : Checkbox;
          const hintId = field.hint ? `${formId}-${index}-hint` : undefined;
          const errorId = error ? `${formId}-${index}-error` : undefined;
          return (
            <div class="fl-field" key={name}>
              <Control
                name={name}
                label={field.label ?? humanize(name)}
                checked={Boolean(value)}
                disabled={saving}
                required={required}
                hideLabel={field.hideLabel}
                aria-invalid={Boolean(error) || undefined}
                aria-describedby={[errorId, hintId].filter(Boolean).join(" ") || undefined}
                onChecked={(checked) => set(name, checked)}
              />
              {field.hint && (
                <p class="fl-field__hint" id={hintId}>
                  {field.hint}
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
        const common = {
          name,
          required,
          placeholder: field.placeholder,
          readOnly: saving,
        };
        return (
          <Field
            key={name}
            label={field.label ?? humanize(name)}
            hint={field.hint}
            error={error}
            optional={!required}
            hideLabel={field.hideLabel}
          >
            {field.type === "textarea" ? (
              <Textarea
                {...common}
                value={(value as string) ?? ""}
                rows={field.rows}
                maxLength={field.maxLength}
                onValue={(next) => set(name, next)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                    event.preventDefault();
                    const form = event.currentTarget.form;
                    if (form && !event.repeat) HTMLFormElement.prototype.requestSubmit.call(form);
                  }
                }}
              />
            ) : field.type === "select" ? (
              <Select
                name={name}
                required={required}
                placeholder={field.placeholder ?? "Choose…"}
                disabled={saving}
                options={field.options ?? []}
                value={(value as string) ?? ""}
                onValue={(next) => set(name, next)}
              />
            ) : (
              <Input
                {...common}
                type={field.type as InputType}
                value={(value as string) ?? ""}
                autoComplete={field.autoComplete}
                inputMode={field.inputMode}
                maxLength={field.maxLength}
                min={field.min}
                max={field.max}
                step={field.step}
                onValue={(next) => set(name, next)}
              />
            )}
          </Field>
        );
      })}
      {failure && <Notice tone="danger">{failure}</Notice>}
      <div class="fl-form__actions">
        {onCancel && (
          <Button variant="ghost" onClick={onCancel} disabled={saving}>
            Cancel
          </Button>
        )}
        <Button type="submit" variant="primary" loading={saving}>
          {submitLabel}
        </Button>
      </div>
    </form>
  );
}

/* ---------- MutationButton ---------- */

export interface MutationButtonProps<Result = unknown> {
  /** Name of a mutation exported by server/index.ts. */
  mutation: string;
  input?: unknown;
  children: ComponentChildren;
  variant?: ButtonVariant;
  size?: ButtonSize;
  full?: boolean;
  /** Ask for a second click before running. A string replaces the "Confirm?" label. */
  confirm?: boolean | string;
  invalidate?: string[] | false;
  onSuccess?: (result: Result) => void;
  /** Shows a toast after success. Errors always show a toast. */
  successMessage?: string;
  disabled?: boolean;
  title?: string;
  class?: string;
  "aria-label"?: string;
}

function confirmationTarget(mutation: string, input: unknown, confirm: boolean | string) {
  try {
    return JSON.stringify([mutation, input ?? null, confirm]);
  } catch {
    return null;
  }
}

/** A button that runs one mutation, with a loading state and error toast. */
export function MutationButton<Result = unknown>({
  mutation,
  input,
  children,
  variant = "secondary",
  size,
  full,
  confirm,
  invalidate,
  onSuccess,
  successMessage,
  disabled,
  title,
  class: className,
  "aria-label": label,
}: MutationButtonProps<Result>) {
  const run = useMutation<Result, unknown>(mutation, { invalidate });
  const [busy, setBusy] = useState(false);
  const [armedFor, setArmedFor] = useState<string | null>(null);
  const confirmation = confirm && !disabled ? confirmationTarget(mutation, input, confirm) : null;
  const armed = confirmation !== null && armedFor === confirmation;
  const pending = useRef(false);
  useLayoutEffect(() => {
    setArmedFor(null);
  }, [confirmation]);
  useEffect(() => {
    if (!armed) return;
    const timer = setTimeout(() => setArmedFor(null), 3000);
    return () => clearTimeout(timer);
  }, [armed]);

  async function click() {
    if (pending.current || disabled) return;
    let payload = input;
    if (confirm) {
      if (confirmation === null) {
        toast("This action needs valid JSON input.", { tone: "danger" });
        return;
      }
      if (!armed) {
        setArmedFor(confirmation);
        return;
      }
      // Send the same payload the user confirmed, even if the object was changed in place.
      [, payload] = JSON.parse(confirmation);
    }
    setArmedFor(null);
    pending.current = true;
    setBusy(true);
    let result: Result;
    try {
      result = await run(payload);
    } catch (error) {
      toast(errorMessage(error, "That did not work."), { tone: "danger" });
      return;
    } finally {
      pending.current = false;
      setBusy(false);
    }
    if (successMessage) toast(successMessage, { tone: "success" });
    onSuccess?.(result);
  }

  return (
    <Button
      aria-label={armed ? undefined : label}
      title={title}
      variant={variant}
      size={size}
      full={full}
      class={cx(armed && "fl-btn--confirm", className)}
      loading={busy}
      disabled={disabled}
      onClick={click}
      onBlur={() => setArmedFor(null)}
      onKeyDown={(event) => {
        if (armed && event.key === "Escape") {
          event.preventDefault();
          setArmedFor(null);
          return;
        }
        if (confirm && event.key === "Enter" && event.repeat) event.preventDefault();
      }}
    >
      {armed ? (typeof confirm === "string" ? confirm : "Confirm?") : children}
    </Button>
  );
}
