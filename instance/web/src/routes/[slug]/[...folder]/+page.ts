import { datasetPlace, getDetail } from "$lib/api";
import { orErrorPage } from "$lib/load";
import type { PageLoad } from "./$types";

export const load: PageLoad = async ({ params, fetch, depends }) => {
  depends("igloo:session");
  const at = datasetPlace(params.slug);
  return { at, dataset: await orErrorPage(getDetail(at, fetch)) };
};
