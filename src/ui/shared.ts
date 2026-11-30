import { createContext } from "preact";

export type Gap = "none" | "xs" | "sm" | "md" | "lg" | "xl";

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function gapStyle(gap: Gap | undefined): Record<string, string> | undefined {
  if (!gap) return undefined;
  return { "--fl-gap": gap === "none" ? "0px" : `var(--fl-space-${gap})` };
}

export function errorMessage(error: unknown, fallback = "Something went wrong."): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === "string" && error) return error;
  return fallback;
}

/** "dueDate" / "due_date" → "Due date". */
export function humanize(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export interface FieldState {
  id: string;
  describedBy?: string;
  invalid: boolean;
}

export const FieldContext = createContext<FieldState | null>(null);
