import { redirect } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

export const load: PageServerLoad = async ({ locals }) => {
  const { viewer, site } = locals;
  if (!viewer) redirect(303, "/login");
  const published = (await site.moderation.publisher(viewer.did)).datasets.length;
  const state = await site.moderation.state(viewer.did);
  return { published, listing: state === "blocked" ? "not listed" : state } as const;
};
