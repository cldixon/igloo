import { getAuth, getInstance } from "$lib/api";
import { orErrorPage } from "$lib/load";
import type { LayoutLoad } from "./$types";

export const ssr = false;
export const prerender = false;
/** A folder's address ends in a slash and a file's doesn't, so both are kept as they are. */
export const trailingSlash = "ignore";

export const load: LayoutLoad = async ({ fetch, depends }) => {
  depends("igloo:session");
  const [instance, auth] = await orErrorPage(Promise.all([getInstance(fetch), getAuth(fetch)]));
  return { instance, auth };
};
