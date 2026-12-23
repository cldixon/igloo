import type { ManifestFile } from "@igloo/lexicon";
import type { DraftFile } from "@igloo/shared";

export type Change = "added" | "changed" | "unchanged" | "removed";
export type Diff = {
  changes: Map<string, Change>;
  removed: ManifestFile[];
  counts: Record<Change, number>;
};

/** How the next version's files differ from the latest version's. */
export function diffFiles(draft: DraftFile[], latest: ManifestFile[]): Diff {
  const before = new Map(latest.map((f) => [f.path, f]));
  const changes = new Map<string, Change>();
  for (const { path, sha256 } of draft) {
    const old = before.get(path);
    // Without a hash yet it isn't known, but nobody uploads a file to keep it the same.
    changes.set(path, !old ? "added" : old.sha256 === sha256 ? "unchanged" : "changed");
  }
  const removed = latest.filter((f) => !changes.has(f.path));
  const counts = { added: 0, changed: 0, unchanged: 0, removed: removed.length };
  for (const change of changes.values()) counts[change]++;
  return { changes, removed, counts };
}

/** "2 added, 1 removed", or "the same files" */
export function describeDiff({ counts }: Diff): string {
  const parts = (["added", "changed", "removed", "unchanged"] as const)
    .filter((change) => counts[change] > 0)
    .map((change) => `${counts[change]} ${change}`);
  return parts.join(", ");
}
