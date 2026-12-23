import { search } from "$lib/search.server.ts";
import type { PageServerLoad } from "./$types";

const FILTERS = ["q", "column", "type", "format", "tag", "owner"] as const;

export const load: PageServerLoad = async ({ locals, url }) => {
  const given = Object.fromEntries(
    FILTERS.map((name) => [name, (url.searchParams.get(name) ?? "").trim()]),
  ) as Record<(typeof FILTERS)[number], string>;
  const page = await search(locals.site.queries, {
    ...given,
    tag: given.tag.toLowerCase(),
    format: given.format.toLowerCase(),
    cursor: url.searchParams.get("cursor") ?? "",
  });
  return { ...page, given };
};
