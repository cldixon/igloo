import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => ({
  instances: await locals.site.queries.instances(),
});
