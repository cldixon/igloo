import type { DatasetSummary } from "@igloo/lexicon/api";

/** Where things live on this site. */
const authority = (o: { did: string; handle?: string | null }) =>
  encodeURIComponent(o.handle ?? o.did).replace(/%3A/g, ":");

export const ownerPath = (o: { did: string; handle?: string | null }) => `/o/${authority(o)}`;
export const datasetPath = (d: { did: string; handle?: string | null; slug: string }) =>
  `/d/${authority(d)}/${encodeURIComponent(d.slug)}`;
export const reportPath = (did: string, slug?: string) =>
  `/report?${new URLSearchParams({ did, ...(slug ? { dataset: slug } : {}) })}`;
export const searchPath = (params: Record<string, string>) =>
  `/search?${new URLSearchParams(params)}`;

/** Formats the query panel can read. */
export const QUERYABLE = ["parquet", "csv", "tsv", "json", "jsonl"];
export const canQuery = (d: Pick<DatasetSummary, "latest">) =>
  d.latest?.formats?.some((f) => QUERYABLE.includes(f)) ?? false;

/** Props for DatasetRow. */
export const row = (d: DatasetSummary, { withOwner = true } = {}) => ({
  name: d.name,
  href: datasetPath(d),
  ownerHref: withOwner ? ownerPath(d) : null,
  title: d.title,
  description: d.description,
  license: d.license,
  tags: d.tags,
  tagHref: (tag: string) => searchPath({ tag }),
  latest: d.latest,
  updatedAt: d.updatedAt,
  filesHref: d.latest ? `${datasetPath(d)}?tab=files` : null,
  queryHref: canQuery(d) ? `${datasetPath(d)}?tab=query` : null,
});
