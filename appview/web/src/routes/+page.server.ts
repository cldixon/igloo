import { search } from "$lib/search.server.ts";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, url }) => {
  const cursor = url.searchParams.get("cursor") ?? "";
  const { queries } = locals.site;
  const [page, tags, instances] = await Promise.all([
    search(queries, { cursor }),
    queries.tags(),
    queries.instances(),
  ]);
  return { ...page, tags, instances: instances.slice(0, 5), first: !cursor };
};
