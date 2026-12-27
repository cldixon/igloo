/** The connections Igloo keeps: saving, checking and opening them. Keys go in sealed and never come out. */
import type {
  Bucket,
  CheckResult,
  createBucket,
  Delivery,
  Problem,
  Provider,
  updateBucket,
} from "@igloo/api";
import { hashToken, type Sealer, type SqlDatabase } from "@igloo/platform";
import {
  allowUploads,
  checkConnection,
  openStore,
  problemOf,
  StorageError,
  type CheckInput,
  type Checked,
  type Connection,
  type Store,
} from "@igloo/storage";
import type { z } from "zod";
import { DEFAULT_BUCKET, type ManagedBucket } from "./config.ts";
import { getSetting, setSetting } from "./db.ts";
import { ApiError, notFound } from "./errors.ts";
import { describe, present } from "./util.ts";

/** Where a connection that can't be changed here comes from. */
const setBy = (name: string) => (name === DEFAULT_BUCKET ? "IGLOO_S3_*" : "IGLOO_CONFIG");

export type BucketRow = {
  name: string;
  provider: Provider;
  endpoint: string | null;
  region: string;
  bucket: string;
  prefix: string;
  path_style: number;
  access: "read" | "write";
  delivery: Delivery;
  key_hint: string;
  sealed_key: string;
  managed: number;
  created_at: string;
  last_check: string | null;
};
type Key = { accessKeyId: string; secretAccessKey: string };

export class Buckets {
  private stopped = false;
  private readonly stores = new Map<string, { row: string; store: Store }>();

  constructor(
    private readonly db: SqlDatabase,
    private readonly sealer: Sealer,
    /** Called when a bucket that may have been out of reach works. */
    private readonly onWorking: (name: string) => void,
  ) {}

  /**
   * Take the buckets that are set from outside, and forget those that no longer
   * are. Answers right away; new settings are checked and corrected after.
   */
  async start(inputs: ManagedBucket[], publicUrl?: string): Promise<void> {
    const { results } = await this.db
      .prepare("SELECT name FROM buckets WHERE managed = 1")
      .all<{ name: string }>();
    for (const { name } of results) {
      if (inputs.some((input) => input.name === name)) continue;
      await this.db.batch([
        this.db.prepare("DELETE FROM buckets WHERE name = ?").bind(name),
        setSetting(this.db, keyFor("env_bucket", name), null),
      ]);
    }
    for (const input of inputs) {
      const { name, endpoint, region = "auto", bucket = "", pathStyle = false } = input;
      const mark = hashToken(JSON.stringify(input));
      const known = await this.get(name);
      await this.keepPrivateIfMoved(name, placeOf(input), known);
      await setSetting(this.db, keyFor("env_place", name), placeOf(input)).run();
      if (!known?.managed || (await getSetting(this.db, keyFor("env_bucket", name))) !== mark) {
        const connection = { ...input, endpoint, region, bucket, pathStyle };
        const { delivery = "redirect" } = input;
        await this.save(name, connection, {
          delivery,
          managed: true,
          createdAt: known?.created_at,
        });
        await setSetting(this.db, keyFor("env_bucket", name), mark).run();
      }
      void this.settle(input, publicUrl).catch((e) => console.error(describe(e)));
    }
  }

  /**
   * Datasets outlive a connection that is set from outside. When their bucket's
   * name comes to mean another place, not just another key, nobody chose to show
   * the files there to anyone.
   */
  private async keepPrivateIfMoved(
    name: string,
    place: string,
    known: BucketRow | null,
  ): Promise<void> {
    const before =
      known && !known.managed
        ? placeOf(known)
        : await getSetting(this.db, keyFor("env_place", name));
    if (!before || before === place) return;
    const { results } = await this.db
      .prepare("UPDATE datasets SET public = 0 WHERE bucket = ? AND public = 1 RETURNING slug")
      .bind(name)
      .all<{ slug: string }>();
    await this.db
      .prepare("DELETE FROM shares WHERE dataset_id IN (SELECT id FROM datasets WHERE bucket = ?)")
      .bind(name)
      .run();
    const slugs = results.map(({ slug }) => slug).join(", ");
    console.warn(
      `The bucket ${name} is another place now, so its share links ended${slugs && ` and these datasets are private: ${slugs}`}.`,
    );
  }

  /** The same, for a name that is taken up in the console. The row says where it is from then on. */
  private async takeUp(name: string, connection: Connection): Promise<void> {
    await this.keepPrivateIfMoved(name, placeOf(connection), null);
    await setSetting(this.db, keyFor("env_place", name), null).run();
  }

  stop(): void {
    this.stopped = true;
  }

  private async settle(input: ManagedBucket, publicUrl?: string): Promise<void> {
    const { name } = input;
    const checked = await checkConnection(input);
    if (this.stopped) return;
    if (checked.connection) {
      const createdAt = (await this.get(name))?.created_at;
      const delivery = input.delivery ?? checked.result.use.delivery;
      const connection = { ...checked.connection, provider: input.provider };
      await this.save(name, connection, { delivery, managed: true, createdAt });
      if (publicUrl) await this.withCors(checked, publicUrl, true);
    }
    await this.noteCheck(name, checked.result);
    const failed = checked.result.steps.find((step) => step.problem)?.problem;
    if (failed) {
      console.warn(
        `The bucket ${name} from ${setBy(name)} doesn't work yet. ${failed.message} ${failed.hint}`,
      );
    }
  }

  get(name: string): Promise<BucketRow | null> {
    return this.db.prepare("SELECT * FROM buckets WHERE name = ?").bind(name).first<BucketRow>();
  }

  async list(): Promise<Bucket[]> {
    const { results } = await this.db
      .prepare(
        `SELECT b.*, (SELECT count(*) FROM datasets d WHERE d.bucket = b.name) AS datasets
         FROM buckets b ORDER BY b.name`,
      )
      .all<BucketRow & { datasets: number }>();
    return results.map(toBucket);
  }

  async show(name: string): Promise<Bucket> {
    const found = (await this.list()).find((bucket) => bucket.name === name);
    if (!found) throw notFound();
    return found;
  }

  /** Try what was typed in, saving nothing. */
  async tryOut(input: CheckInput, origin: string): Promise<CheckResult> {
    return this.withCors(await checkConnection(input), origin, false);
  }

  async create(input: z.output<typeof createBucket>, origin: string): Promise<Bucket> {
    if (input.name === DEFAULT_BUCKET) {
      throw new ApiError(409, "NameTaken", `The name ${DEFAULT_BUCKET} is kept for IGLOO_S3_*.`, {
        hint: "Choose another name.",
      });
    }
    if (await this.get(input.name)) throw nameTaken(input.name);
    const checked = await checkConnection(input);
    const connection = mustWork(checked);
    const result = await this.withCors(checked, origin, true);
    await this.takeUp(input.name, connection);
    await this.save(
      input.name,
      { ...connection, provider: input.provider },
      { delivery: result.use.delivery },
    );
    await this.noteCheck(input.name, result);
    return this.show(input.name);
  }

  async update(
    name: string,
    change: z.output<typeof updateBucket>,
    origin: string,
  ): Promise<Bucket> {
    const row = await this.editable(name);
    const to = change.name ?? name;
    if (to !== name && (to === DEFAULT_BUCKET || (await this.get(to)))) throw nameTaken(to);

    const { accessKeyId, secretAccessKey } = change;
    const newKey = accessKeyId && secretAccessKey ? { accessKeyId, secretAccessKey } : undefined;
    const access = change.access ?? row.access;
    if (newKey || access !== row.access) {
      const input = { ...inputOf(row, newKey ?? (await this.key(row))), access };
      const checked = await checkConnection(input);
      const connection = mustWork(checked);
      const result = await this.withCors(checked, origin, true);
      await this.save(
        name,
        { ...connection, provider: row.provider },
        { delivery: row.delivery, createdAt: row.created_at },
      );
      await this.noteCheck(name, result);
    }
    if (to !== name)
      await this.takeUp(to, connectionOf(row, { accessKeyId: "", secretAccessKey: "" }));
    await this.db.batch([
      this.db
        .prepare("UPDATE buckets SET name = ?, delivery = ? WHERE name = ?")
        .bind(to, change.delivery ?? row.delivery, name),
      this.db.prepare("UPDATE datasets SET bucket = ? WHERE bucket = ?").bind(to, name),
    ]);
    return this.show(to);
  }

  async recheck(name: string, origin: string): Promise<CheckResult> {
    const row = await this.get(name);
    if (!row) throw notFound();
    const key = await this.key(row);
    const checked = await checkConnection(inputOf(row, key));
    if (checked.connection) {
      const { region, pathStyle } = checked.connection;
      await this.db
        .prepare("UPDATE buckets SET region = ?, path_style = ? WHERE name = ?")
        .bind(region, pathStyle, name)
        .run();
    }
    const result = await this.withCors(checked, origin, true);
    await this.noteCheck(name, result);
    return result;
  }

  async forget(name: string, withDatasets: boolean): Promise<void> {
    await this.editable(name);
    const used = await this.db
      .prepare("SELECT count(*) AS n FROM datasets WHERE bucket = ?")
      .bind(name)
      .first<number>("n");
    if (used && !withDatasets) {
      throw new ApiError(
        409,
        "InUse",
        `${used} dataset${used === 1 ? " uses" : "s use"} this bucket.`,
        { hint: "Forget them too, or keep the bucket. The files stay either way." },
      );
    }
    await this.db.batch([
      this.db.prepare("DELETE FROM datasets WHERE bucket = ?").bind(name),
      this.db.prepare("DELETE FROM buckets WHERE name = ?").bind(name),
    ]);
    this.stores.delete(name);
  }

  /** A bucket's files. Fails with a StorageError when it isn't connected any more. */
  async open(name: string): Promise<{ store: Store; delivery: Delivery }> {
    const row = await this.get(name);
    if (!row) throw new StorageError("The bucket isn't connected", "NotConnected");
    const { last_check: _, delivery, ...rest } = row;
    const same = JSON.stringify(rest);
    let known = this.stores.get(name);
    if (known?.row !== same) {
      const connection = connectionOf(row, await this.key(row));
      try {
        known = { row: same, store: openStore(connection) };
      } catch {
        throw new StorageError("The connection's settings make no sense", "BadSettings");
      }
      this.stores.set(name, known);
    }
    return { store: known.store, delivery };
  }

  /** Why a request failed, for someone who may know which bucket it was. */
  async problem(name: string, error: unknown): Promise<Problem> {
    const row = await this.get(name);
    const code = error instanceof StorageError ? error.code : "";
    if (!row || code === "NotConnected") {
      return {
        code: "Other",
        message: `The bucket ${name} isn't connected any more.`,
        hint:
          name === DEFAULT_BUCKET
            ? "Set IGLOO_S3_* again and restart Igloo, or forget the dataset."
            : "Connect it again under the same name, or forget the dataset.",
      };
    }
    if (code === "SealedKey") {
      return {
        code: "Other",
        message: "The saved key can't be opened, because Igloo's secret has changed.",
        hint: "Put IGLOO_SECRET or the file /data/secret back, or enter the bucket's key again.",
      };
    }
    if (error instanceof StorageError) {
      return problemOf(error, { ...row, endpoint: row.endpoint ?? undefined });
    }
    console.error(`Bucket ${name}: ${describe(error)}`);
    return { code: "Other", message: "Something went wrong with this bucket.", hint: "Try again." };
  }

  // ---------------------------------------------------------------------------

  private async editable(name: string): Promise<BucketRow> {
    const row = await this.get(name);
    if (!row) throw notFound();
    if (row.managed) {
      throw new ApiError(409, "SetByEnvironment", `This bucket is set with ${setBy(name)}.`, {
        hint: "Change it there and restart Igloo.",
      });
    }
    return row;
  }

  private async key(row: BucketRow): Promise<Key> {
    try {
      return JSON.parse(await this.sealer.open(row.sealed_key)) as Key;
    } catch {
      throw new StorageError("The saved key can't be opened", "SealedKey");
    }
  }

  private async save(
    name: string,
    connection: Connection & { provider: Provider },
    { delivery, managed = false, createdAt }: SaveOptions,
  ): Promise<void> {
    const { accessKeyId, secretAccessKey } = connection;
    const values = {
      name,
      provider: connection.provider,
      endpoint: connection.endpoint ?? null,
      region: connection.region,
      bucket: connection.bucket,
      prefix: connection.prefix,
      path_style: connection.pathStyle,
      access: connection.access,
      delivery,
      key_hint: accessKeyId.slice(0, Math.min(6, Math.floor(accessKeyId.length / 2))),
      sealed_key: await this.sealer.seal(JSON.stringify({ accessKeyId, secretAccessKey })),
      managed,
      created_at: createdAt ?? new Date().toISOString(),
    };
    const columns = Object.keys(values);
    await this.db
      .prepare(
        `INSERT INTO buckets (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
         ON CONFLICT (name) DO UPDATE SET ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}`,
      )
      .bind(...Object.values(values))
      .run();
  }

  private async noteCheck(name: string, { ok, steps }: CheckResult): Promise<void> {
    const problem = steps.find((step) => step.problem)?.problem;
    const note: Bucket["lastCheck"] = {
      ok,
      at: new Date().toISOString(),
      ...(problem && { problem }),
    };
    await this.db
      .prepare("UPDATE buckets SET last_check = ? WHERE name = ?")
      .bind(JSON.stringify(note), name)
      .run();
    if (ok) this.onWorking(name);
  }

  private async withCors(
    { result, connection }: Checked,
    origin: string,
    set: boolean,
  ): Promise<CheckResult> {
    if (connection?.access !== "write") return result;
    const corsRule = await allowUploads(openStore(connection), origin, set);
    return { ...result, ...(corsRule && { corsRule }) };
  }
}

type SaveOptions = { delivery: Delivery; managed?: boolean; createdAt?: string };

function mustWork({ result, connection }: Checked): Connection {
  if (connection) return connection;
  const problem = result.steps.find((step) => step.problem)?.problem;
  throw new ApiError(422, "CheckFailed", problem?.message ?? "The bucket can't be used.", {
    hint: problem?.hint,
    check: result,
  });
}

const connectionOf = (row: BucketRow, key: Key): Connection => ({
  endpoint: row.endpoint ?? undefined,
  region: row.region,
  bucket: row.bucket,
  prefix: row.prefix,
  pathStyle: row.path_style === 1,
  access: row.access,
  ...key,
});
/** For checking again: the address style is worked out afresh. */
const inputOf = (row: BucketRow, key: Key): CheckInput => {
  const { pathStyle: _, ...connection } = connectionOf(row, key);
  return { ...connection, provider: row.provider };
};

/** Settings that remember what came from outside; `default` was the only one once. */
const keyFor = (what: "env_bucket" | "env_place", name: string) =>
  name === DEFAULT_BUCKET ? what : `${what}:${name}`;

/** Which files a connection shows, whatever key or region it uses. */
const placeOf = (at: { endpoint?: string | null; bucket?: string; prefix?: string }) =>
  hashToken(JSON.stringify([at.endpoint, at.bucket, at.prefix]));

const nameTaken = (name: string) =>
  new ApiError(409, "NameTaken", `There already is a bucket called ${name} here.`, {
    hint: "Choose another name.",
  });

const toBucket = (row: BucketRow & { datasets: number }): Bucket =>
  present({
    name: row.name,
    provider: row.provider,
    endpoint: row.endpoint,
    region: row.region,
    bucket: row.bucket,
    prefix: row.prefix,
    access: row.access,
    delivery: row.delivery,
    keyHint: row.key_hint,
    managed: row.managed === 1,
    datasets: row.datasets,
    createdAt: row.created_at,
    lastCheck: row.last_check && (JSON.parse(row.last_check) as Bucket["lastCheck"]),
  }) as Bucket;
