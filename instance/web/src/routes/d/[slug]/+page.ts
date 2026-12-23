import { error } from "@sveltejs/kit";
import type { DatasetRecord, VersionRecord } from "@igloo/shared";
import type { PageLoad } from "./$types";

type Manifest = { files: { path: string; size: number }[] };

/** Everything here comes from the gate, like it would for anyone else. */
export const load: PageLoad = async ({ fetch, params, parent, url }) => {
  const { status } = await parent();
  const owner = url.searchParams.get("owner") ?? status.owner?.did;
  if (!owner) error(404, "There is no such dataset");
  const get = async <T>(what: string): Promise<T> => {
    const res = await fetch(what);
    if (!res.ok) error(404, "There is no such dataset");
    return (await res.json()) as T;
  };
  const name = `${encodeURIComponent(owner)}/${encodeURIComponent(params.slug)}`;
  const [{ dataset, versions }, { files }] = await Promise.all([
    get<{ dataset: DatasetRecord; versions: VersionRecord[] }>(`/igloo/v1/datasets/${name}`),
    get<Manifest>(`/igloo/v1/manifests/${name}/latest`),
  ]);
  const href = (path: string) =>
    `/igloo/v1/files/${name}/latest/${path.split("/").map(encodeURIComponent).join("/")}`;
  return { dataset, versions, files: files.map((f) => ({ ...f, href: href(f.path) })) };
};
