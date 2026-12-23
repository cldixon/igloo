import { fail } from "@sveltejs/kit";
import { isDid, isSlug } from "@igloo/lexicon";
import type { Actions, PageServerLoad, RequestEvent } from "./$types";

const TABS = ["publishers", "reports", "hidden", "log", "system"] as const;
type Tab = (typeof TABS)[number];

/** hooks.server.ts lets only admins get here. */
export const load: PageServerLoad = async ({ locals, url }) => {
  const { moderation: m } = locals.site;
  const asked = url.searchParams.get("tab") as Tab;
  const tab = TABS.includes(asked) ? asked : "publishers";
  const did = url.searchParams.get("did");
  return {
    tab,
    publisher: did && isDid(did) ? await m.publisher(did) : null,
    stats: await locals.site.stats(),
    pending: tab === "publishers" ? await m.pending() : [],
    reports: tab === "reports" ? await m.openReports() : [],
    hidden: tab === "hidden" ? await m.hidden() : [],
    blocked: tab === "hidden" ? await m.blocked() : [],
    log: tab === "log" ? await m.log() : [],
  };
};

/** A form handler: reads the subject and reason, runs the change, reports a problem in place. */
function act(
  needs: "publisher" | "dataset" | "nothing",
  run: (
    m: App.Locals["site"]["moderation"],
    actor: string,
    form: { did: string; slug: string; reason: string; id: number },
  ) => Promise<void>,
) {
  return async ({ locals, request }: RequestEvent) => {
    const data = await request.formData();
    const text = (name: string) => String(data.get(name) ?? "").trim();
    const form = {
      did: text("did"),
      slug: text("slug"),
      reason: text("reason"),
      id: Number(text("id")),
    };
    if (needs !== "nothing" && !isDid(form.did)) return fail(400, { problem: "Which account?" });
    if (needs === "dataset" && !isSlug(form.slug)) return fail(400, { problem: "Which dataset?" });
    try {
      await run(locals.site.moderation, locals.viewer!.did, form);
    } catch (error) {
      if (error instanceof Error && error.name === "ModerationError") {
        return fail(400, { problem: error.message });
      }
      throw error;
    }
    return { done: true };
  };
}

export const actions: Actions = {
  approve: act("publisher", (m, actor, f) => m.approve(actor, f.did, f.reason)),
  block: act("publisher", (m, actor, f) => m.block(actor, f.did, f.reason)),
  unblock: act("publisher", (m, actor, f) => m.unblock(actor, f.did, f.reason)),
  hide: act("dataset", (m, actor, f) => m.hide(actor, f.did, f.slug, f.reason)),
  unhide: act("dataset", (m, actor, f) => m.unhide(actor, f.did, f.slug, f.reason)),
  close: act("nothing", (m, actor, f) => m.closeReport(actor, f.id, f.reason)),
  rebuild: act("nothing", (m, actor) => m.rebuild(actor)),
};
