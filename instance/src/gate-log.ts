import type { SqlDatabase } from "@igloo/platform";
import type { GateDecision } from "./gate/index.ts";
import type { GateLogEntry } from "./shared/types.ts";

/**
 * Kept per owner, so that noise about one owner can't push out another's, and
 * separately with and without a known reader: anyone can make the second kind,
 * and must not be able to push out who read a private dataset.
 */
const KEEP = 10_000;
const FLUSH_MS = 1000;
const MAX_WAITING = 5000;

/**
 * The gate's decisions, for the owner to look through. Written in batches: a
 * reader fetching many ranges shouldn't cost a disk write each.
 */
export class GateLog {
  private waiting: (GateDecision & { at: string })[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly db: SqlDatabase) {}

  add(decision: GateDecision): void {
    if (this.waiting.length >= MAX_WAITING && !decision.reader) return;
    this.waiting.push({ ...decision, at: new Date().toISOString() });
    this.timer ??= setTimeout(() => {
      this.flush().catch((error) => console.error("Couldn't write the gate log", error));
    }, FLUSH_MS);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const entries = this.waiting.splice(0);
    if (entries.length === 0) return;
    const owners = new Set(entries.map((e) => e.owner));
    await this.db.batch([
      // Requests about owners who aren't here are nobody's to look through.
      ...entries.map((e) =>
        this.db
          .prepare(
            `INSERT INTO gate_log (at, owner, dataset, action, reader, version, files, allowed, reason)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM accounts WHERE did = ?)`,
          )
          .bind(
            e.at,
            e.owner,
            e.dataset,
            e.action,
            e.reader ?? null,
            e.version ?? null,
            e.files ?? null,
            e.allowed,
            e.reason ?? null,
            e.owner,
          ),
      ),
      ...[...owners].flatMap((owner) =>
        ["IS NULL", "IS NOT NULL"].map((reader) =>
          this.db
            .prepare(
              `DELETE FROM gate_log WHERE owner = ? AND reader ${reader} AND id <=
                 (SELECT id FROM gate_log WHERE owner = ? AND reader ${reader}
                  ORDER BY id DESC LIMIT 1 OFFSET ${KEEP})`,
            )
            .bind(owner, owner),
        ),
      ),
    ]);
  }

  /** Newest first. */
  async list(
    owner: string,
    { before, limit = 100, dataset }: { before?: number; limit?: number; dataset?: string } = {},
  ): Promise<{ entries: GateLogEntry[]; cursor?: string }> {
    await this.flush();
    const { results } = await this.db
      .prepare(
        `SELECT * FROM gate_log WHERE owner = ? AND id < ? AND (? = '' OR dataset = ?)
         ORDER BY id DESC LIMIT ?`,
      )
      .bind(owner, before ?? Number.MAX_SAFE_INTEGER, dataset ?? "", dataset ?? "", limit)
      .all<Record<string, string | number | null>>();
    const last = results.at(-1);
    return {
      entries: results.map(
        ({ id: _id, owner: _owner, allowed, ...rest }) =>
          ({
            ...Object.fromEntries(Object.entries(rest).filter(([, value]) => value !== null)),
            allowed: allowed === 1,
          }) as GateLogEntry,
      ),
      ...(results.length === limit && last && { cursor: String(last.id) }),
    };
  }
}
