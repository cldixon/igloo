import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = ({ locals }) => ({ email: locals.site.settings.reportEmail });
