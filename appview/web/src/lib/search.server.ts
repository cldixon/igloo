import { error } from "@sveltejs/kit";
import { searchQuery, type SearchQuery } from "@igloo/lexicon/api";
import type { Queries } from "$server/queries.ts";

/** The same search the API runs, with its errors as pages. */
export async function search(queries: Queries, params: Record<string, string>) {
  const query = searchQuery.safeParse(params);
  if (!query.success) {
    const fields = [...new Set(query.error.issues.map((i) => i.path.join(".")))].join(", ");
    return { datasets: [], cursor: undefined, problem: `That isn't a valid ${fields}.` };
  }
  try {
    const page = await queries.search(query.data as SearchQuery);
    return { datasets: page.datasets, cursor: page.cursor, problem: null };
  } catch (e) {
    if (e instanceof Error && e.name === "BadCursorError") error(400, e.message);
    throw e;
  }
}
