export function prefixUpperBound(prefix: string): string | null {
  const chars = [...prefix];
  while (chars.length) {
    const last = chars.pop()!;
    const codepoint = last.codePointAt(0)!;
    if (codepoint < 0x10ffff) return chars.join("") + String.fromCodePoint(codepoint + 1);
  }
  return null;
}

export function listQuery(prefix: string): { sql: string; params: string[] } {
  if (!prefix) {
    return {
      sql: "SELECT key,value FROM kv ORDER BY key LIMIT 1000",
      params: [],
    };
  }
  const end = prefixUpperBound(prefix);
  if (end === null) {
    return {
      sql: "SELECT key,value FROM kv WHERE key>=? ORDER BY key LIMIT 1000",
      params: [prefix],
    };
  }
  return {
    sql: "SELECT key,value FROM kv WHERE key>=? AND key<? ORDER BY key LIMIT 1000",
    params: [prefix, end],
  };
}

export interface PageOptions {
  limit?: number;
  cursor?: string | null;
}

export function readPage(
  db: import("node:sqlite").DatabaseSync,
  prefix: string,
  { limit = 50, cursor = null }: PageOptions = {},
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
    throw new Error("Page limit must be an integer from 1 to 1000.");
  }
  if (
    cursor !== null &&
    (typeof cursor !== "string" || cursor.length > 512 || !cursor.startsWith(prefix))
  ) {
    throw new Error("Use a page cursor from the same prefix.");
  }

  // Seek directly into the primary key index. Prefix matches are contiguous,
  // so stop at the first other key, even for prefixes with no upper bound.
  const scan = db.prepare(
    `SELECT key,value FROM kv WHERE key ${cursor === null ? ">=" : ">"} ? ORDER BY key LIMIT ?`,
  );
  const items: Array<{ key: string; value: unknown }> = [];
  let bytes = Buffer.byteLength('{"items":[],"cursor":null}');
  for (const row of scan.iterate(cursor ?? prefix, limit + 1)) {
    const name = row.key as string;
    if (!name.startsWith(prefix)) break;
    if (items.length === limit) return { items, cursor: items.at(-1)!.key };
    const item = { key: name, value: JSON.parse(row.value as string) };
    bytes += Buffer.byteLength(JSON.stringify(item)) + (items.length ? 1 : 0);
    // Allow space for the cursor even when the next row does not fit.
    if (bytes + Buffer.byteLength(JSON.stringify(name)) > 2_000_000) {
      if (!items.length)
        throw new Error(
          "A single entry exceeds the page size. Use ctx.db.get or store smaller values.",
        );
      return { items, cursor: items.at(-1)!.key };
    }
    items.push(item);
  }
  return { items, cursor: null };
}
