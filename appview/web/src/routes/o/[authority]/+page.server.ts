import { error } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals, params }) => {
  const { queries } = locals.site;
  const owner = await queries.owner(params.authority);
  if (!owner) error(404, "There is no such owner here.");
  return {
    owner,
    datasets: await queries.ownerDatasets(owner.did),
    instances: await queries.instances(owner.did),
  };
};
