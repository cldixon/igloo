import { redirect } from "@sveltejs/kit";
import type { LayoutLoad } from "./$types";

export const load: LayoutLoad = async ({ parent, url }) => {
  const { auth } = await parent();
  if (auth.setup) redirect(302, "/setup");
  if (!auth.signedIn) redirect(302, `/login?next=${encodeURIComponent(url.pathname + url.search)}`);
};
