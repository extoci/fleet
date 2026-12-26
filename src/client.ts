import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { invalidateQueries, poll, send, subscribe, wireEvents } from "./client-queries.ts";

export async function call<T = unknown>(
  kind: "queries" | "mutations",
  name: string,
  input: unknown = null,
  { keepalive }: { keepalive?: boolean } = {},
): Promise<T> {
  return (await send<T>(kind, name, JSON.stringify(input), keepalive)).value;
}

export function useQuery<T = unknown>(
  name: string,
  input: unknown = null,
  { pollMs = false }: { pollMs?: number | false } = {},
): { data: T | undefined; error: Error | null } {
  const [state, setState] = useState<{ data: T | undefined; error: Error | null }>({
    data: undefined,
    error: null,
  });
  const shown = useRef<string | undefined>(undefined);
  const encoded = JSON.stringify(input);
  useEffect(() => {
    const unsubscribe = subscribe(name, encoded, (query) => {
      const { text, error } = query;
      if (error) {
        setState((s) => ({ ...s, error }));
      } else if (text !== undefined && text !== shown.current) {
        shown.current = text;
        // Parse per component so one that edits its data cannot affect another.
        setState({ data: (JSON.parse(text) as { value: T }).value, error: null });
      } else {
        // Unchanged data keeps its identity and does not render again.
        setState((s) => (s.error ? { ...s, error: null } : s));
      }
    });
    // Every query in this render goes out before the event stream takes a connection.
    queueMicrotask(wireEvents);
    const timer = pollMs && pollMs > 0 ? setInterval(() => poll(name, encoded), pollMs) : undefined;
    return () => {
      clearInterval(timer);
      unsubscribe();
    };
  }, [name, encoded, pollMs]);
  return state;
}

export function useMutation<T = unknown, Input = unknown>(
  name: string,
  { invalidate }: { invalidate?: string[] | false } = {},
): (input?: Input) => Promise<T> {
  const names = JSON.stringify(invalidate);
  return useCallback(
    async (input?: Input) => {
      const { value, version } = await send<T>("mutations", name, JSON.stringify(input ?? null));
      invalidateQueries(names === undefined ? undefined : JSON.parse(names), version);
      return value;
    },
    [name, names],
  );
}
