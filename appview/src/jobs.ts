/**
 * Background work, kept as rows so it survives a restart.
 *
 * A job is a kind and a key, and there is never more than one row for the
 * same pair: asking again while it waits changes nothing, and asking while it
 * runs makes it run once more. Jobs for one repo never run at the same time,
 * so an older read of a record can't overwrite a newer one.
 */
import { formatAtUri, parseAtUri } from "@igloo/lexicon";
import type { SqlDatabase } from "@igloo/platform";

export type JobKind = "record" | "repo" | "reconcile";
/** Returns when the job should run again, for work that repeats. */
export type JobHandler = (key: string) => Promise<{ againAt: number } | void>;

export type JobOptions = {
  concurrency?: number;
  maxAttempts?: number;
  /** Wait before retry n (from 1). */
  backoffMs?: (attempt: number) => number;
  /** Hints waiting for one repo before they are folded into one walk of it. */
  maxPendingPerRepo?: number;
  /** Hints waiting in total before more are refused. */
  maxPending?: number;
  /** How soon a job asked for while running, or a folded walk, runs again. */
  settleMs?: number;
  now?: () => number;
};

const HOUR = 3_600_000;
const DEAD_KEPT_MS = 7 * 24 * HOUR;
/** Longest wait between looks at the table, in case a wake-up was missed. */
const MAX_IDLE_MS = 60_000;

type Row = { id: number; kind: JobKind; key: string; attempts: number };

export type JobStats = {
  queued: number;
  running: number;
  dead: number;
  oldestDueAt: number | null;
  done: number;
  failed: number;
  refused: number;
  recentDead: { kind: string; key: string; attempts: number; error: string | null; at: number }[];
};

export class JobQueue {
  private readonly running = new Set<Promise<void>>();
  private readonly counters = { done: 0, failed: 0, refused: 0 };
  private handlers: Record<JobKind, JobHandler> | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private filling: Promise<void> | null = null;
  private wanted = false;
  private readonly o: Required<JobOptions>;

  constructor(
    private readonly db: SqlDatabase,
    options: JobOptions = {},
  ) {
    this.o = {
      concurrency: 4,
      maxAttempts: 6,
      // 30 s, 2 min, 8 min, 32 min, 2 h.
      backoffMs: (attempt) => Math.min(30_000 * 4 ** (attempt - 1), 6 * HOUR),
      maxPendingPerRepo: 50,
      maxPending: 20_000,
      settleMs: 30_000,
      now: Date.now,
      ...options,
    };
  }

  /** Ask for one job, no later than `runAt`. A failing job keeps its backoff. */
  async add(kind: JobKind, key: string, repo: string, runAt = this.o.now()): Promise<void> {
    await this.insert(kind, key, repo, runAt).run();
    this.wake();
  }

  /**
   * Ask for records to be looked at again. Returns how many were refused
   * because too much is already waiting; the daily reconcile covers those.
   */
  async hint(uris: Iterable<string>): Promise<number> {
    const byRepo = new Map<string, Set<string>>();
    for (const uri of uris) {
      const parsed = parseAtUri(uri);
      if (!parsed) continue;
      const own = byRepo.get(parsed.did) ?? new Set();
      byRepo.set(parsed.did, own.add(formatAtUri(parsed)));
    }
    if (byRepo.size === 0) return 0;
    let room = this.o.maxPending - (await this.count("state = 'queued'"));
    let refused = 0;
    const statements = [];
    for (const [did, own] of byRepo) {
      const pending = await this.count("repo = ? AND kind = 'record' AND state = 'queued'", did);
      const fold = pending + own.size > this.o.maxPendingPerRepo;
      const needed = fold ? 1 : own.size;
      if (needed > room) {
        refused += own.size;
        continue;
      }
      room -= needed;
      if (fold) {
        statements.push(this.insert("repo", did, did, this.o.now() + this.o.settleMs));
      } else {
        for (const uri of own) statements.push(this.insert("record", uri, did, this.o.now()));
      }
    }
    if (statements.length > 0) await this.db.batch(statements);
    this.counters.refused += refused;
    this.wake();
    return refused;
  }

  /** Start working. Jobs a stopped process left half done start over. */
  async start(handlers: Record<JobKind, JobHandler>): Promise<void> {
    await this.db.prepare("UPDATE jobs SET state = 'queued' WHERE state = 'running'").run();
    this.handlers = handlers;
    this.wake();
  }

  /** Drop jobs given up on a while ago. */
  async forgetDead(): Promise<void> {
    await this.db
      .prepare("DELETE FROM jobs WHERE state = 'dead' AND updated_at < ?")
      .bind(this.o.now() - DEAD_KEPT_MS)
      .run();
  }

  /** Stop taking jobs, and wait a while for the ones under way. */
  async stop(graceMs = 10_000): Promise<void> {
    this.handlers = null;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    await this.filling;
    await Promise.race([
      Promise.allSettled([...this.running]),
      new Promise((resolve) => setTimeout(resolve, graceMs)),
    ]);
  }

  /** Wait until nothing is due or running. For tests and one-off rebuilds. */
  async idle(): Promise<void> {
    for (;;) {
      await this.filling;
      if (this.running.size > 0) await Promise.race(this.running);
      else if ((await this.count("state = 'queued' AND run_at <= ?", this.o.now())) === 0) return;
      else {
        this.wake();
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }
  }

  async stats(): Promise<JobStats> {
    const { results: dead } = await this.db
      .prepare(
        `SELECT kind, key, attempts, error, updated_at AS at FROM jobs
         WHERE state = 'dead' ORDER BY updated_at DESC LIMIT 20`,
      )
      .all<JobStats["recentDead"][number]>();
    return {
      queued: await this.count("state = 'queued'"),
      running: this.running.size,
      dead: await this.count("state = 'dead'"),
      oldestDueAt: await this.db
        .prepare("SELECT min(run_at) AS at FROM jobs WHERE state = 'queued'")
        .first<number>("at"),
      ...this.counters,
      recentDead: dead,
    };
  }

  private insert(kind: JobKind, key: string, repo: string, runAt: number) {
    return this.db
      .prepare(
        `INSERT INTO jobs (kind, key, repo, state, run_at, updated_at)
         VALUES (?1, ?2, ?3, 'queued', ?4, ?5)
         ON CONFLICT (kind, key) DO UPDATE SET
           again = CASE WHEN state = 'running' THEN 1 ELSE 0 END,
           run_at = CASE WHEN state = 'dead' THEN excluded.run_at
                         WHEN attempts = 0 THEN min(run_at, excluded.run_at)
                         ELSE run_at END,
           attempts = CASE WHEN state = 'dead' THEN 0 ELSE attempts END,
           state = CASE WHEN state = 'dead' THEN 'queued' ELSE state END,
           updated_at = excluded.updated_at`,
      )
      .bind(kind, key, repo, runAt, this.o.now());
  }

  private async count(where: string, ...values: unknown[]): Promise<number> {
    return (await this.db
      .prepare(`SELECT count(*) AS n FROM jobs WHERE ${where}`)
      .bind(...values)
      .first<number>("n"))!;
  }

  private wake(): void {
    if (!this.handlers) return;
    this.wanted = true;
    this.filling ??= this.fill()
      .catch((error) => console.error("jobs: couldn't read the table", error))
      .finally(() => {
        this.filling = null;
        if (this.wanted) this.wake();
      });
  }

  private async fill(): Promise<void> {
    this.wanted = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    let now = this.o.now();
    while (this.handlers && this.running.size < this.o.concurrency) {
      now = this.o.now();
      const { results } = await this.db
        .prepare(
          `UPDATE jobs SET state = 'running', again = 0, updated_at = ?1 WHERE id = (
             SELECT id FROM jobs j WHERE state = 'queued' AND run_at <= ?1
               AND NOT EXISTS (SELECT 1 FROM jobs r WHERE r.repo = j.repo AND r.state = 'running')
             ORDER BY run_at, id LIMIT 1
           ) RETURNING id, kind, key, attempts`,
        )
        .bind(now)
        .all<Row>();
      const job = results[0];
      if (!job) break;
      const work = this.run(job).finally(() => {
        this.running.delete(work);
        this.wake();
      });
      this.running.add(work);
    }
    if (!this.handlers) return;
    // From the moment last looked at, not from now: a job falling due in between would be missed.
    const next = await this.db
      .prepare("SELECT min(run_at) AS at FROM jobs WHERE state = 'queued' AND run_at > ?")
      .bind(now)
      .first<number>("at");
    const wait = next === null ? MAX_IDLE_MS : Math.min(next - this.o.now(), MAX_IDLE_MS);
    this.timer = setTimeout(() => this.wake(), Math.max(wait, 5));
  }

  private async run(job: Row): Promise<void> {
    try {
      const result = await this.handlers![job.kind](job.key);
      this.counters.done++;
      const now = this.o.now();
      const againAt = result?.againAt ?? null;
      await this.db.batch([
        this.db
          .prepare("DELETE FROM jobs WHERE id = ? AND again = 0 AND ? IS NULL")
          .bind(job.id, againAt),
        this.db
          .prepare(
            `UPDATE jobs SET state = 'queued', attempts = 0, error = NULL, updated_at = ?2,
               run_at = CASE WHEN again THEN ?3 ELSE ?4 END, again = 0 WHERE id = ?1`,
          )
          .bind(job.id, now, now + this.o.settleMs, againAt ?? now),
      ]);
    } catch (error) {
      this.counters.failed++;
      const attempts = job.attempts + 1;
      const now = this.o.now();
      const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
      // The reconcile must never die: it is what heals everything else.
      const dead = attempts >= this.o.maxAttempts && job.kind !== "reconcile";
      console.warn(
        `jobs: ${job.kind} ${job.key} failed (try ${attempts}${dead ? ", giving up" : ""}): ${message}`,
      );
      await this.db
        .prepare(
          `UPDATE jobs SET state = ?, attempts = ?, again = 0, error = ?, updated_at = ?,
             run_at = ? WHERE id = ?`,
        )
        .bind(
          dead ? "dead" : "queued",
          attempts,
          message,
          now,
          now + this.o.backoffMs(Math.min(attempts, 10)),
          job.id,
        )
        .run();
    }
  }
}
