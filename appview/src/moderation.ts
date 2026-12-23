/**
 * Admins' decisions: who may appear on the site, what is hidden, and why.
 *
 * These tables are the only copy of those decisions. Indexing reads them and
 * never writes them, so a rebuild can't undo one. Every change is logged.
 */
import type { SqlDatabase, SqlStatement } from "@igloo/platform";
import type { JobQueue } from "./jobs.ts";
import { REPORT_REASONS } from "./reasons.ts";
import type { Limits } from "./settings.ts";

export type PublisherState = "pending" | "approved" | "blocked";

/** Reports waiting before new ones are refused, so nobody can fill the disk. */
const MAX_OPEN_REPORTS = 5000;

/** What is indexed of an account no admin has approved. */
const UNREVIEWED: Limits = { datasetsPerOwner: 10, versionsPerOwner: 20 };
/** Accounts not yet approved before new ones are left out until the queue is shorter. */
const MAX_UNREVIEWED = 2000;

export class ModerationError extends Error {
  override readonly name = "ModerationError";
}

export type PublisherRow = {
  did: string;
  handle: string | null;
  displayName: string | null;
  datasets: number;
  titles: string[];
  firstSeenAt: number | null;
};
export type LogRow = {
  id: number;
  at: number;
  actor: string;
  action: string;
  did: string | null;
  slug: string | null;
  reason: string;
};
export type ReportRow = {
  id: number;
  at: number;
  did: string;
  slug: string | null;
  handle: string | null;
  reason: string;
  details: string;
  contact: string | null;
};

export class Moderation {
  constructor(
    private readonly db: SqlDatabase,
    private readonly jobs: JobQueue,
    private readonly adminDids: ReadonlySet<string>,
    private readonly limits: Limits,
  ) {}

  isAdmin(did: string | null | undefined): did is string {
    return !!did && this.adminDids.has(did);
  }

  async state(did: string): Promise<PublisherState> {
    return (
      (await this.db
        .prepare("SELECT state FROM publishers WHERE did = ?")
        .bind(did)
        .first<PublisherState>("state")) ?? "pending"
    );
  }

  /**
   * How much of an account is indexed. Before anyone has looked at it, only
   * enough to decide by: accounts are free, so what a stranger can store here
   * has to be small. Approving walks the account again and fetches the rest.
   */
  async limitsFor(did: string): Promise<Limits> {
    if ((await this.state(did)) === "approved") return this.limits;
    return {
      datasetsPerOwner: Math.min(this.limits.datasetsPerOwner, UNREVIEWED.datasetsPerOwner),
      versionsPerOwner: Math.min(this.limits.versionsPerOwner, UNREVIEWED.versionsPerOwner),
    };
  }

  /** Whether a new account can join the queue. Approved ones always can. */
  async hasRoomFor(did: string): Promise<boolean> {
    if ((await this.state(did)) === "approved") return true;
    const waiting = await this.db
      .prepare(
        `SELECT count(*) AS n FROM owners o LEFT JOIN publishers p ON p.did = o.did
         WHERE ifnull(p.state, 'pending') = 'pending'`,
      )
      .first<number>("n");
    if ((waiting ?? 0) < MAX_UNREVIEWED) return true;
    console.warn(`index: ${did} not indexed: ${waiting} accounts are waiting for approval already`);
    return false;
  }

  approve(actor: string, did: string, reason = ""): Promise<void> {
    return this.setState(actor, did, "approved", "approve", reason);
  }

  async block(actor: string, did: string, reason: string): Promise<void> {
    if (!reason.trim()) throw new ModerationError("Say why");
    return this.setState(actor, did, "blocked", "block", reason);
  }

  /** Back to the queue, not back on the site: showing them again is a separate decision. */
  unblock(actor: string, did: string, reason = ""): Promise<void> {
    return this.setState(actor, did, "pending", "unblock", reason);
  }

  async hide(actor: string, did: string, slug: string, reason: string): Promise<void> {
    if (!reason.trim()) throw new ModerationError("Say why");
    await this.act(actor, "hide", did, slug, reason, [
      this.db
        .prepare(
          `INSERT INTO hidden_datasets (did, slug, reason, hidden_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (did, slug) DO UPDATE SET reason = excluded.reason`,
        )
        .bind(did, slug, reason.trim().slice(0, 1000), Date.now()),
    ]);
  }

  async unhide(actor: string, did: string, slug: string, reason = ""): Promise<void> {
    await this.act(actor, "unhide", did, slug, reason, [
      this.db.prepare("DELETE FROM hidden_datasets WHERE did = ? AND slug = ?").bind(did, slug),
    ]);
  }

  /** Anyone may report; returns false when too many reports are already waiting. */
  async report(input: {
    did: string;
    slug: string | null;
    reason: string;
    details: string;
    contact: string;
  }): Promise<boolean> {
    if (!(REPORT_REASONS as readonly string[]).includes(input.reason)) {
      throw new ModerationError("Choose a reason");
    }
    const open = await this.db
      .prepare("SELECT count(*) AS n FROM reports WHERE closed_at IS NULL")
      .first<number>("n");
    if ((open ?? 0) >= MAX_OPEN_REPORTS) return false;
    await this.db
      .prepare(
        `INSERT INTO reports (at, did, slug, reason, details, contact) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        Date.now(),
        input.did,
        input.slug,
        input.reason,
        input.details.trim().slice(0, 4000),
        input.contact.trim().slice(0, 200) || null,
      )
      .run();
    return true;
  }

  async closeReport(actor: string, id: number, reason = ""): Promise<void> {
    const report = await this.db
      .prepare("SELECT did, slug FROM reports WHERE id = ? AND closed_at IS NULL")
      .bind(id)
      .first<{ did: string; slug: string | null }>();
    if (!report) throw new ModerationError("No such open report");
    await this.act(actor, "close report", report.did, report.slug, reason, [
      this.db.prepare("UPDATE reports SET closed_at = ? WHERE id = ?").bind(Date.now(), id),
    ]);
  }

  /** Walk the whole network again now. */
  async rebuild(actor: string): Promise<void> {
    await this.act(actor, "rebuild", null, null, "", []);
    await this.jobs.add("reconcile", "daily", "*");
  }

  // --- What admins see. Never shown to anyone else. ---

  async pending(limit = 100): Promise<PublisherRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT o.did, o.handle, o.display_name AS displayName, o.first_seen_at AS firstSeenAt,
           count(*) AS datasets,
           json_group_array(ifnull(json_extract(d.record, '$.title'), d.slug)) AS titles
         FROM owners o JOIN datasets d ON d.did = o.did
         LEFT JOIN publishers p ON p.did = o.did
         WHERE ifnull(p.state, 'pending') = 'pending'
         GROUP BY o.did ORDER BY o.first_seen_at LIMIT ?`,
      )
      .bind(limit)
      .all<Omit<PublisherRow, "titles"> & { titles: string }>();
    return results.map((r) => ({
      ...r,
      titles: (JSON.parse(r.titles) as string[]).slice(0, 10),
    }));
  }

  /** A publisher's datasets as an admin must see them before deciding: all of them. */
  async publisher(did: string) {
    const owner = await this.db
      .prepare("SELECT did, handle, display_name AS displayName, pds FROM owners WHERE did = ?")
      .bind(did)
      .first<{ did: string; handle: string | null; displayName: string | null; pds: string }>();
    const { results: datasets } = await this.db
      .prepare(
        `SELECT d.slug, d.record, h.reason AS hiddenReason FROM datasets d
         LEFT JOIN hidden_datasets h ON h.did = d.did AND h.slug = d.slug
         WHERE d.did = ? ORDER BY d.sort_at DESC`,
      )
      .bind(did)
      .all<{ slug: string; record: string; hiddenReason: string | null }>();
    return {
      did,
      state: await this.state(did),
      owner,
      datasets: datasets.map((d) => ({
        slug: d.slug,
        hiddenReason: d.hiddenReason,
        record: JSON.parse(d.record) as { title?: string; description?: string; readme?: string },
      })),
    };
  }

  async blocked(): Promise<{ did: string; handle: string | null; at: number }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT p.did, o.handle, p.updated_at AS at FROM publishers p
         LEFT JOIN owners o ON o.did = p.did WHERE p.state = 'blocked'
         ORDER BY p.updated_at DESC LIMIT 500`,
      )
      .all<{ did: string; handle: string | null; at: number }>();
    return results;
  }

  async hidden(): Promise<{ did: string; slug: string; reason: string; at: number }[]> {
    const { results } = await this.db
      .prepare(
        `SELECT did, slug, reason, hidden_at AS at FROM hidden_datasets
         ORDER BY hidden_at DESC LIMIT 500`,
      )
      .all<{ did: string; slug: string; reason: string; at: number }>();
    return results;
  }

  async openReports(limit = 100): Promise<ReportRow[]> {
    const { results } = await this.db
      .prepare(
        `SELECT r.id, r.at, r.did, r.slug, r.reason, r.details, r.contact, o.handle
         FROM reports r LEFT JOIN owners o ON o.did = r.did
         WHERE r.closed_at IS NULL ORDER BY r.at LIMIT ?`,
      )
      .bind(limit)
      .all<ReportRow>();
    return results;
  }

  async log(limit = 200): Promise<LogRow[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM moderation_log ORDER BY id DESC LIMIT ?")
      .bind(limit)
      .all<LogRow>();
    return results;
  }

  private async setState(
    actor: string,
    did: string,
    state: PublisherState,
    action: string,
    reason: string,
  ): Promise<void> {
    await this.act(actor, action, did, null, reason, [
      this.db
        .prepare(
          `INSERT INTO publishers (did, state, updated_at) VALUES (?, ?, ?)
           ON CONFLICT (did) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at`,
        )
        .bind(did, state, Date.now()),
    ]);
    // A blocked owner's changes were not followed, so catch up.
    if (state !== "blocked") await this.jobs.add("repo", did, did);
  }

  /** The change and its log line happen together or not at all. */
  private async act(
    actor: string,
    action: string,
    did: string | null,
    slug: string | null,
    reason: string,
    changes: SqlStatement[],
  ): Promise<void> {
    if (!this.isAdmin(actor)) throw new ModerationError("Only an admin can do that");
    await this.db.batch([
      ...changes,
      this.db
        .prepare(
          "INSERT INTO moderation_log (at, actor, action, did, slug, reason) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(Date.now(), actor, action, did, slug, reason.trim().slice(0, 1000)),
    ]);
  }
}
