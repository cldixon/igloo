import { getDetail, sharePlace } from "$lib/api";
import { orErrorPage } from "$lib/load";
import type { PageLoad } from "./$types";

export const load: PageLoad = async ({ params, fetch }) => {
  const at = sharePlace(params.share);
  return { at, dataset: await orErrorPage(getDetail(at, fetch)) };
};
