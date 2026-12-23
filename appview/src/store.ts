/** Writes to the index. Nothing here reads or writes a moderation decision. */
import type { DatasetRecord, InstanceRecord, VersionRecord } from "@igloo/lexicon";
import type { SqlDatabase, SqlStatement } from "@igloo/platform";
import type { Limits } from "./settings.ts";

export type Owner = {
  did: string;
  /** Verified in both directions, or null. */
  handle: string | null;
  displayName: string | null;
  avatar: string | null;
  pds: string | null;
};

export class IndexStore {
  constructor(
    private readonly db: SqlDatabase,
    /** How much of an account is kept. Depends on what admins decided about it. */
    private readonly limitsFor: (did: string) => Promise<Limits>,
  ) {}

  async owner(did: string): Promise<(Owner & { refreshedAt: number }) | null> {
    return this.db
      .prepare(
        `SELECT did, handle, display_name AS displayName, avatar, pds, refreshed_at AS refreshedAt
         FROM owners WHERE did = ?`,
      )
      .bind(did)
      .first();
  }

  async ownerDids(): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT did FROM owners").all<{ did: string }>();
    return results.map((r) => r.did);
  }

  async saveOwner(owner: Owner, now = Date.now()): Promise<void> {
    const before = await this.owner(owner.did);
    await this.db.batch([
      // A handle belongs to whoever was verified last.
      this.db
        .prepare("UPDATE owners SET handle = NULL WHERE handle = ? AND did <> ?")
        .bind(owner.handle, owner.did),
      this.db
        .prepare(
          `INSERT INTO owners (did, handle, display_name, avatar, pds, first_seen_at, refreshed_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)
           ON CONFLICT (did) DO UPDATE SET handle = excluded.handle,
             display_name = excluded.display_name, avatar = excluded.avatar, pds = excluded.pds,
             refreshed_at = excluded.refreshed_at`,
        )
        .bind(owner.did, owner.handle, owner.displayName, owner.avatar, owner.pds, now),
      ...(before && before.handle !== owner.handle
        ? [
            this.db
              .prepare(
                `UPDATE dataset_text SET handle = ?
                 WHERE rowid IN (SELECT id FROM datasets WHERE did = ?)`,
              )
              .bind(owner.handle ?? "", owner.did),
          ]
        : []),
    ]);
  }

  /** Forget an owner with nothing left in the index. */
  async pruneOwner(did: string): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM owners WHERE did = ?1
           AND NOT EXISTS (SELECT 1 FROM datasets WHERE did = ?1)
           AND NOT EXISTS (SELECT 1 FROM versions WHERE did = ?1)
           AND NOT EXISTS (SELECT 1 FROM instances WHERE did = ?1)`,
      )
      .bind(did)
      .run();
  }

  /** False when the owner is at the limit and this would be one more. */
  async saveDataset(
    did: string,
    cid: string,
    record: DatasetRecord,
    now = Date.now(),
  ): Promise<boolean> {
    const slug = record.name;
    const known = await this.db
      .prepare("SELECT cid FROM datasets WHERE did = ? AND slug = ?")
      .bind(did, slug)
      .first<{ cid: string }>();
    if (!known) {
      const count = await this.db
        .prepare("SELECT count(*) AS n FROM datasets WHERE did = ?")
        .bind(did)
        .first<number>("n");
      if ((count ?? 0) >= (await this.limitsFor(did)).datasetsPerOwner) return false;
    }
    // A record can claim any date; one in the future must not lead the feed for good.
    const claimed = Date.parse(record.updatedAt ?? record.createdAt);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO datasets
             (did, slug, cid, record, latest_version, latest_manifest, sort_at, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (did, slug) DO UPDATE SET cid = excluded.cid, record = excluded.record,
             latest_version = excluded.latest_version, latest_manifest = excluded.latest_manifest,
             sort_at = excluded.sort_at, indexed_at = excluded.indexed_at`,
        )
        .bind(
          did,
          slug,
          cid,
          JSON.stringify(record),
          record.latest?.version ?? null,
          record.latest?.manifest.sha256 ?? null,
          Math.min(Number.isFinite(claimed) ? claimed : now, now),
          now,
        ),
      ...this.derive(did, slug),
    ]);
    return true;
  }

  /**
   * False when the owner is at the limit and this version isn't worth a place.
   * At the limit a newer version pushes out the oldest one of the dataset with
   * the most versions, so an owner who publishes daily keeps a current entry.
   */
  async saveVersion(
    did: string,
    cid: string,
    record: VersionRecord,
    now = Date.now(),
  ): Promise<boolean> {
    const { dataset: slug, version } = record;
    const evict: SqlStatement[] = [];
    const known = await this.db
      .prepare("SELECT 1 FROM versions WHERE did = ? AND slug = ? AND version = ?")
      .bind(did, slug, version)
      .first();
    if (!known) {
      const { results } = await this.db
        .prepare(
          `SELECT slug, count(*) AS n, min(version) AS oldest FROM versions
           WHERE did = ? GROUP BY slug ORDER BY n DESC, slug`,
        )
        .bind(did)
        .all<{ slug: string; n: number; oldest: number }>();
      const { versionsPerOwner } = await this.limitsFor(did);
      if (results.reduce((sum, r) => sum + r.n, 0) >= versionsPerOwner) {
        const own = results.find((r) => r.slug === slug);
        const largest = results[0]!;
        if ((own && version < own.oldest) || (!own && largest.n < 2)) return false;
        evict.push(
          this.db
            .prepare("DELETE FROM versions WHERE did = ? AND slug = ? AND version = ?")
            .bind(did, largest.slug, largest.oldest),
        );
      }
    }
    await this.db.batch([
      ...evict,
      this.db
        .prepare(
          `INSERT INTO versions (did, slug, version, cid, manifest, record, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (did, slug, version) DO UPDATE SET cid = excluded.cid,
             manifest = excluded.manifest, record = excluded.record,
             indexed_at = excluded.indexed_at`,
        )
        .bind(did, slug, version, cid, record.manifest.sha256, JSON.stringify(record), now),
      ...this.derive(did, slug),
    ]);
    return true;
  }

  async saveInstance(
    did: string,
    host: string,
    cid: string,
    record: InstanceRecord,
    now = Date.now(),
  ): Promise<boolean> {
    // A handful is plenty for a person; no setting needed.
    const count = await this.db
      .prepare("SELECT count(*) AS n FROM instances WHERE did = ? AND host <> ?")
      .bind(did, host)
      .first<number>("n");
    if ((count ?? 0) >= 20) return false;
    await this.db
      .prepare(
        `INSERT INTO instances (did, host, cid, record, indexed_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (did, host) DO UPDATE SET cid = excluded.cid, record = excluded.record,
           indexed_at = excluded.indexed_at`,
      )
      .bind(did, host, cid, JSON.stringify(record), now)
      .run();
    return true;
  }

  async deleteDataset(did: string, slug: string): Promise<void> {
    await this.db.prepare("DELETE FROM datasets WHERE did = ? AND slug = ?").bind(did, slug).run();
  }

  async deleteVersion(did: string, slug: string, version: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare("DELETE FROM versions WHERE did = ? AND slug = ? AND version = ?")
        .bind(did, slug, version),
      ...this.derive(did, slug),
    ]);
  }

  async deleteInstance(did: string, host: string): Promise<void> {
    await this.db.prepare("DELETE FROM instances WHERE did = ? AND host = ?").bind(did, host).run();
  }

  /** The account is gone: drop everything it published. */
  async deleteOwner(did: string): Promise<void> {
    await this.db.batch(
      ["datasets", "versions", "instances", "owners"].map((table) =>
        this.db.prepare(`DELETE FROM ${table} WHERE did = ?`).bind(did),
      ),
    );
  }

  /** What is indexed for one owner: record key to CID, per collection. */
  async indexed(did: string): Promise<{
    datasets: Map<string, string>;
    versions: Map<string, string>;
    instances: Map<string, string>;
  }> {
    const keys = async (sql: string) =>
      new Map(
        (await this.db.prepare(sql).bind(did).all<{ rkey: string; cid: string }>()).results.map(
          (r) => [r.rkey, r.cid],
        ),
      );
    return {
      datasets: await keys("SELECT slug AS rkey, cid FROM datasets WHERE did = ?"),
      versions: await keys(
        "SELECT slug || ':' || version AS rkey, cid FROM versions WHERE did = ?",
      ),
      instances: await keys("SELECT host AS rkey, cid FROM instances WHERE did = ?"),
    };
  }

  async hasDataset(did: string, slug: string): Promise<boolean> {
    return !!(await this.db
      .prepare("SELECT 1 FROM datasets WHERE did = ? AND slug = ?")
      .bind(did, slug)
      .first());
  }

  async hasVersion(did: string, slug: string, version: number): Promise<boolean> {
    return !!(await this.db
      .prepare("SELECT 1 FROM versions WHERE did = ? AND slug = ? AND version = ?")
      .bind(did, slug, version)
      .first());
  }

  /**
   * Rebuild a dataset's search rows from its record and latest version record,
   * whichever of the two arrived last. Does nothing without a dataset. The
   * version counts only if it names the manifest the dataset says is latest.
   */
  private derive(did: string, slug: string): SqlStatement[] {
    const dataset = "SELECT id FROM datasets WHERE did = ?1 AND slug = ?2";
    const latest = `FROM datasets d JOIN versions v ON v.did = d.did AND v.slug = d.slug
      AND v.version = d.latest_version AND v.manifest = d.latest_manifest`;
    return [
      `DELETE FROM dataset_columns WHERE dataset_id IN (${dataset})`,
      `DELETE FROM dataset_formats WHERE dataset_id IN (${dataset})`,
      `DELETE FROM dataset_tags WHERE dataset_id IN (${dataset})`,
      `DELETE FROM dataset_text WHERE rowid IN (${dataset})`,
      `INSERT INTO dataset_columns (dataset_id, name, type)
         SELECT d.id, json_extract(c.value, '$.name'), json_extract(c.value, '$.type')
         ${latest}, json_each(v.record, '$.columns') c WHERE d.did = ?1 AND d.slug = ?2`,
      `INSERT OR IGNORE INTO dataset_formats (dataset_id, format)
         SELECT d.id, f.value ${latest}, json_each(v.record, '$.formats') f
         WHERE d.did = ?1 AND d.slug = ?2`,
      `INSERT OR IGNORE INTO dataset_tags (dataset_id, tag)
         SELECT d.id, t.value FROM datasets d, json_each(d.record, '$.tags') t
         WHERE d.did = ?1 AND d.slug = ?2`,
      `INSERT INTO dataset_text (rowid, slug, title, handle, tags, description, readme)
         SELECT d.id, d.slug, json_extract(d.record, '$.title'),
           (SELECT handle FROM owners WHERE did = d.did),
           (SELECT group_concat(t.value, ' ') FROM json_each(d.record, '$.tags') t),
           json_extract(d.record, '$.description'), json_extract(d.record, '$.readme')
         FROM datasets d WHERE d.did = ?1 AND d.slug = ?2`,
    ].map((sql) => this.db.prepare(sql).bind(did, slug));
  }
}
