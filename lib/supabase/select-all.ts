import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Read EVERY row of a table. PostgREST silently caps an unranged select at 1000
 * rows, so any full-table read of a growing table must page. Rows need an `id`
 * column (stable page order). Throws on error, so a failed read can never be
 * mistaken for "no rows".
 */
export async function selectAll<T>(client: SupabaseClient, table: string, columns: string): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await client.from(table).select(columns).order("id").range(from, from + PAGE - 1);
    if (error) throw new Error(`${table} read failed: ${error.message}`);
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}
