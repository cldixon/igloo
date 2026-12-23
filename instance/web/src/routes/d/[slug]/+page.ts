import { pinnedName, type ManifestFile } from "@igloo/lexicon";
import type { DatasetRecord, VersionRecord } from "@igloo/shared";
import { error } from "@sveltejs/kit";
import type { PageLoad } from "./$types";

/** Everything here comes from the gate, like it would for anyone else. */
export const load: PageLoad = async ({ fetch, params, parent, url }) => {
  const { status } = await parent();
  const owner = url.searchParams.get("owner") ?? status.owner?.did;
  const asked = url.searchParams.get("version");
  if (!owner) error(404, "There is no such dataset here");
  const get = async <T>(what: string): Promise<T> => {
    const res = await fetch(what);
    if (res.status === 404) {
      error(404, "There is no such dataset here, or it isn't public.");
    }
    if (!res.ok) error(502, "The instance couldn't read this dataset. Try again in a minute.");
    return (await res.json()) as T;
  };
  const name = `${encodeURIComponent(owner)}/${encodeURIComponent(params.slug)}`;
  const { dataset, versions } = await get<{ dataset: DatasetRecord; versions: VersionRecord[] }>(
    `/igloo/v1/datasets/${name}`,
  );
  const newestFirst = versions
    .sort((a, b) => b.version - a.version)
    .map((record) => ({
      record,
      pinned: pinnedName(owner, dataset.name, record.manifest.sha256),
    }));
  const version = asked
    ? newestFirst.find((v) => String(v.record.version) === asked)
    : newestFirst[0];
  if (!version) error(404, "This dataset has no such version.");
  const n = version.record.version;
  const { files } = await get<{ files: ManifestFile[] }>(`/igloo/v1/manifests/${name}/${n}`);
  const href = (path: string) =>
    `/igloo/v1/files/${name}/${n}/${path.split("/").map(encodeURIComponent).join("/")}`;
  return {
    owner,
    // The gate knows accounts by their DID only.
    handle: [status.owner, status.account].find((a) => a?.did === owner)?.handle,
    dataset,
    versions: newestFirst,
    version,
    isLatest: version === newestFirst[0],
    files: files.map((f) => ({ ...f, url: href(f.path) })),
  };
};
