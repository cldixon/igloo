import { error, fail } from "@sveltejs/kit";
import { REPORT_REASONS } from "$server/reasons.ts";
import type { Actions, PageServerLoad } from "./$types";
import type { Site } from "$server/site.ts";

/** Only what is on the site can be reported, so the form can't be used to probe. */
async function subject(site: Site, params: URLSearchParams) {
  const did = params.get("did") ?? "";
  const slug = params.get("dataset");
  const { queries } = site;
  if (slug) {
    const found = await queries.dataset(did, slug);
    if (found) return { did: found.dataset.did, slug, name: found.dataset.name };
  } else {
    const owner = await queries.owner(did);
    if (owner) return { did: owner.did, slug: null, name: owner.handle ?? owner.did };
  }
  error(404, "There is nothing here to report.");
}

export const load: PageServerLoad = async ({ locals, url }) => ({
  subject: await subject(locals.site, url.searchParams),
  email: locals.site.settings.reportEmail,
});

export const actions: Actions = {
  default: async ({ locals, platform, request, url }) => {
    const { site } = locals;
    const { did, slug } = await subject(site, url.searchParams);
    const form = await request.formData();
    const text = (name: string) => String(form.get(name) ?? "");
    const given = { reason: text("reason"), details: text("details"), contact: text("contact") };
    if (!(REPORT_REASONS as readonly string[]).includes(given.reason)) {
      return fail(400, { ...given, problem: "Choose a reason." });
    }
    const busy = "Too many reports right now. Try again later, or write to us.";
    if (site.limiters.report.take(platform!.client) > 0)
      return fail(429, { ...given, problem: busy });
    if (!(await site.moderation.report({ did, slug, ...given }))) {
      return fail(503, { ...given, problem: busy });
    }
    return { sent: true };
  },
};
