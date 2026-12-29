import { useCallback, useEffect, useReducer, useRef } from "preact/hooks";
import {
  invalidateQueries,
  peek,
  poll,
  preview,
  send,
  subscribe,
  wireEvents,
} from "./client-queries.ts";

export async function call<T = unknown>(
  kind: "queries" | "mutations",
  name: string,
  input: unknown = null,
  options: { keepalive?: boolean; idempotencyKey?: string } = {},
): Promise<T> {
  return (await send<T>(kind, name, JSON.stringify(input), options)).value;
}

interface Shown<T> {
  key: string;
  text: string | undefined;
  state: { data: T | undefined; error: Error | null };
}

// Parse per component so one that edits its data cannot affect another.
function show<T>(key: string, text: string | undefined): Shown<T> {
  const data = text === undefined ? undefined : (JSON.parse(text) as { value: T }).value;
  return { key, text, state: { data, error: null } };
}

export function useQuery<T = unknown>(
  name: string,
  input: unknown = null,
  { pollMs = false }: { pollMs?: number | false } = {},
): { data: T | undefined; error: Error | null } {
  const [, render] = useReducer((count: number) => count + 1, 0);
  const encoded = JSON.stringify(input);
  const key = `${name}:${encoded}`;
  const shown = useRef<Shown<T> | null>(null);
  if (shown.current?.key !== key) {
    const last = peek(name, encoded);
    // Without a result for the new input, keep showing the previous one until it loads.
    shown.current =
      last === undefined && shown.current
        ? { key, text: undefined, state: shown.current.state }
        : show(key, last);
  }
  useEffect(() => {
    const unsubscribe = subscribe(name, encoded, ({ text, error }) => {
      const current = shown.current;
      if (current?.key !== key) return;
      if (error) {
        shown.current = { ...current, state: { data: current.state.data, error } };
      } else if (text !== current.text) {
        shown.current = show(key, text);
      } else if (current.state.error) {
        shown.current = { ...current, state: { data: current.state.data, error: null } };
      } else {
        // Unchanged data keeps its identity and does not render again.
        return;
      }
      render(undefined);
    });
    // Every query in this render goes out before the event stream takes a connection.
    queueMicrotask(wireEvents);
    const timer = pollMs && pollMs > 0 ? setInterval(() => poll(name, encoded), pollMs) : undefined;
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [name, encoded, pollMs]);
  return shown.current.state;
}

export function useMutation<T = unknown, Input = unknown>(
  name: string,
  { invalidate }: { invalidate?: string[] | false } = {},
): <Data = unknown>(
  input?: Input,
  options?: {
    idempotencyKey?: string;
    optimistic?: { query: string; input?: unknown; update: (current: Data) => Data };
  },
) => Promise<T> {
  const names = JSON.stringify(invalidate);
  return useCallback(
    async <Data = unknown>(
      input?: Input,
      options?: {
        idempotencyKey?: string;
        optimistic?: { query: string; input?: unknown; update: (current: Data) => Data };
      },
    ) => {
      const finish = preview(options?.optimistic);
      try {
        const { value, version } = await send<T>("mutations", name, JSON.stringify(input ?? null), {
          idempotencyKey: options?.idempotencyKey,
        });
        finish?.(true);
        invalidateQueries(names === undefined ? undefined : JSON.parse(names), version);
        return value;
      } catch (error) {
        finish?.(false);
        throw error;
      }
    },
    [name, names],
  );
}
