import { search } from "$lib/search.server.ts";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const cursor = url.searchParams.get("cursor") ?? "";
  const { queries } = locals.site;
  return { ...(await search(queries, { cursor })), tags: await queries.tags(), first: !cursor };
};
