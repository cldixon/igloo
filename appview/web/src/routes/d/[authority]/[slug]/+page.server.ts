import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, params }) => {
  const { queries } = locals.site;
  const found = await queries.dataset(params.authority, params.slug);
  if (!found) error(404, "There is no such dataset here.");
  return { ...found, owner: (await queries.owner(found.dataset.did))! };
};
