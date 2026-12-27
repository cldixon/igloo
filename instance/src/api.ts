/** `/api/v1` (docs/spec.md, section 4). The console uses it too, with its cookie. */
import {
  completeUpload,
  connection,
  createBucket,
  createDataset,
  createShare,
  createToken,
  deviceAnswer,
  deviceRequest,
  deviceTokenRequest,
  loginRequest,
  passwordRequest,
  requestUploads,
  setupRequest,
  updateBucket,
  updateDataset,
  updateInstance,
  type AuthState,
  type BucketObjects,
  type CreatedShare,
  type DeviceStart,
  type DeviceToken,
} from "@igloo/api";
import { isFolder, StorageError, type Store } from "@igloo/storage";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { requireScope, requireSession, requireWrite } from "./auth/caller.ts";
import { listTokens, makeToken, revokeToken } from "./auth/tokens.ts";
import { suggest } from "./counting.ts";
import { setSetting } from "./db.ts";
import { invalid, notFound } from "./errors.ts";
import type { Instance } from "./instance.ts";
import { formatOf } from "./preview/format.ts";
import { readOnly, storageFailed, type Opened } from "./reading.ts";
import { clearSession, setSession, type HonoEnv } from "./request.ts";
import { datasetOfShare, listShares, makeShare, revokeShare } from "./shares.ts";
import { finishUpload, startUploads } from "./uploads.ts";
import { check, present, readJson } from "./util.ts";

const filesQuery = z.object({
  folder: z.string().max(1024).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  limit: z.coerce.number().int().min(1).max(1000).default(1000),
});
const previewQuery = z.object({
  path: z.string().min(1).max(1024),
  rows: z.coerce.number().int().min(1).max(200).default(20),
});

export function apiRoutes(inst: Instance): Hono<HonoEnv> {
  const { db, owner, buckets, datasets, reading, devices } = inst;
  const api = new Hono<HonoEnv>({ strict: false });
  type C = Context<HonoEnv>;
  const body = <T extends z.ZodType>(c: C, schema: T) => readJson(c.req.raw, schema);
  const query = <T extends z.ZodType>(c: C, schema: T) => check(schema, c.req.query());

  // --- Instance ---

  api.get("/", async (c) => c.json(await inst.info(c.get("caller"))));
  api.patch("/", async (c) => {
    requireScope(c.get("caller"), "admin");
    const change = await body(c, updateInstance);
    if (change.name !== undefined) await setSetting(db, "name", change.name).run();
    if (change.description !== undefined) {
      await setSetting(db, "description", change.description || null).run();
    }
    return c.json(await inst.info(c.get("caller")));
  });

  // --- Datasets ---

  api.get("/datasets", async (c) =>
    c.json({ datasets: await datasets.list(c.get("caller"), c.req.query("q")) }),
  );
  api.post("/datasets", async (c) => {
    requireScope(c.get("caller"), "write");
    const input = await body(c, createDataset);
    const row = await datasets.create(input).catch(async (error) => {
      throw error instanceof StorageError
        ? await storageFailed(buckets, input.bucket, error)
        : error;
    });
    return c.json(await datasets.show(row, c.get("caller")), 201);
  });

  const writable = async (c: C): Promise<Opened> => {
    const caller = c.get("caller");
    return { row: requireWrite(caller, await datasets.find(c.req.param("slug")!)), caller };
  };
  api.patch("/datasets/:slug", async (c) => {
    const { row, caller } = await writable(c);
    return c.json(
      await datasets.show(await datasets.update(row, await body(c, updateDataset)), caller),
    );
  });
  api.delete("/datasets/:slug", async (c) => {
    await datasets.forget((await writable(c)).row);
    return c.body(null, 204);
  });
  api.post("/datasets/:slug/refresh", async (c) => {
    const { row, caller } = await writable(c);
    return c.json(await datasets.show(await datasets.refresh(row), caller));
  });

  // --- Reading, the same for a dataset and a share of one ---

  const readRoutes = (base: string, open: (c: C) => Promise<Opened>) => {
    api.get(base, async (c) => c.json(await reading.detail(await open(c))));
    api.get(`${base}/files`, async (c) => {
      const opened = await open(c);
      return c.json(await reading.files(opened, query(c, filesQuery)));
    });
    api.get(`${base}/preview`, async (c) => {
      const opened = await open(c);
      const { path, rows } = query(c, previewQuery);
      return c.json(await reading.preview(opened, path, rows));
    });
  };
  readRoutes("/datasets/:slug", (c) => reading.dataset(c.req.param("slug")!, c.get("caller")));
  readRoutes("/shares/:share", (c) => reading.share(c.req.param("share")!));

  // --- Uploads ---

  const uploadable = async (c: C): Promise<Opened> => {
    const opened = await writable(c);
    const bucket = await buckets.get(opened.row.bucket);
    if (bucket && bucket.access !== "write") throw readOnly(bucket.name);
    return opened;
  };
  api.post("/datasets/:slug/uploads", async (c) => {
    const opened = await uploadable(c);
    const input = await body(c, requestUploads);
    return c.json(await reading.inside(opened, ({ space }) => startUploads(space, input)));
  });
  api.post("/datasets/:slug/uploads/complete", async (c) => {
    const opened = await uploadable(c);
    const input = await body(c, completeUpload);
    await reading.inside(opened, ({ space }) => finishUpload(space, input));
    void datasets.counter.count(opened.row);
    return c.body(null, 204);
  });

  // --- Share links ---

  api.get("/datasets/:slug/shares", async (c) =>
    c.json({ shares: await listShares(db, (await writable(c)).row) }),
  );
  api.post("/datasets/:slug/shares", async (c) => {
    const opened = await writable(c);
    const input = await body(c, createShare);
    const { path } = input;
    if (path !== undefined) await reading.inside(opened, ({ space }) => space.head(path));
    const { share, secret } = await makeShare(db, opened.row, input);
    const created: CreatedShare = { share, url: `${c.get("origin")}/s/${secret}` };
    return c.json(created, 201);
  });
  api.delete("/shares/:id", async (c) => {
    requireWrite(c.get("caller"), await datasetOfShare(db, c.req.param("id")));
    await revokeShare(db, c.req.param("id"));
    return c.body(null, 204);
  });

  // --- Buckets ---

  api.get("/buckets", async (c) => {
    requireScope(c.get("caller"), "admin");
    return c.json({ buckets: await buckets.list() });
  });
  api.post("/buckets/check", async (c) => {
    requireScope(c.get("caller"), "admin");
    return c.json(await buckets.tryOut(await body(c, connection), c.get("origin")));
  });
  api.post("/buckets", async (c) => {
    requireScope(c.get("caller"), "admin");
    return c.json(await buckets.create(await body(c, createBucket), c.get("origin")), 201);
  });
  api.patch("/buckets/:name", async (c) => {
    requireScope(c.get("caller"), "admin");
    const change = await body(c, updateBucket);
    return c.json(await buckets.update(c.req.param("name"), change, c.get("origin")));
  });
  api.post("/buckets/:name/check", async (c) => {
    requireScope(c.get("caller"), "admin");
    const name = c.req.param("name");
    try {
      return c.json(await buckets.recheck(name, c.get("origin")));
    } catch (error) {
      throw error instanceof StorageError ? await storageFailed(buckets, name, error) : error;
    }
  });
  api.delete("/buckets/:name", async (c) => {
    requireScope(c.get("caller"), "admin");
    await buckets.forget(c.req.param("name"), c.req.query("datasets") === "forget");
    return c.body(null, 204);
  });

  const inBucket = async <T>(c: C, work: (store: Store) => Promise<T>): Promise<T> => {
    requireScope(c.get("caller"), "write");
    const name = c.req.param("name")!;
    if (!(await buckets.get(name))) throw notFound();
    try {
      return await work((await buckets.open(name)).store);
    } catch (error) {
      throw error instanceof StorageError ? await storageFailed(buckets, name, error) : error;
    }
  };
  api.get("/buckets/:name/objects", async (c) => {
    const { folder = "", cursor, limit } = query(c, filesQuery);
    if (!isFolder(folder)) throw invalid('folder: A folder ends in "/".');
    const page = await inBucket(c, (store) => store.list({ folder, level: true, cursor, limit }));
    const answer: BucketObjects = {
      folders: page.folders,
      files: page.objects.map(({ key, size, lastModified }) =>
        present({ key, size, format: formatOf(key), lastModified: lastModified?.toISOString() }),
      ),
      ...(page.cursor && { cursor: page.cursor }),
    };
    return c.json(answer);
  });
  api.get("/buckets/:name/suggestions", async (c) => {
    const name = c.req.param("name");
    return c.json(
      await inBucket(c, async (store) => {
        const [bucket, all] = await Promise.all([buckets.get(name), datasets.all()]);
        const mine = all.filter((d) => d.bucket === name);
        return suggest(
          store,
          bucket!.bucket,
          mine,
          all.map((d) => d.slug),
        );
      }),
    );
  });

  // --- Signing in ---

  const authState = async (signedIn: boolean): Promise<AuthState> => {
    const passwordFrom = await owner.passwordFrom();
    return { setup: passwordFrom === null, signedIn, passwordFrom };
  };
  api.get("/auth", async (c) => c.json(await authState(c.get("caller").kind === "owner")));
  api.post("/auth/setup", async (c) => {
    const { code, password } = await body(c, setupRequest);
    setSession(c, await owner.setUp(code, password, c.get("client")));
    return c.json(await authState(true));
  });
  api.post("/auth/login", async (c) => {
    const { password } = await body(c, loginRequest);
    setSession(c, await owner.signIn(password, c.get("client")));
    return c.json(await authState(true));
  });
  api.post("/auth/logout", async (c) => {
    const caller = c.get("caller");
    if (caller.kind === "owner") await owner.signOut(caller.session);
    clearSession(c);
    return c.json(await authState(false));
  });
  api.post("/auth/password", async (c) => {
    const session = requireSession(c.get("caller"));
    const { current, password } = await body(c, passwordRequest);
    await owner.changePassword(current, password, c.get("client"), session);
    return c.json(await authState(true));
  });

  api.post("/auth/device", async (c) => {
    const { client, scope } = await body(c, deviceRequest);
    const started = devices.start(client, scope, c.get("client"));
    const answer: DeviceStart = {
      ...started,
      url: `${c.get("origin")}/connect?code=${started.userCode}`,
    };
    return c.json(answer);
  });
  api.post("/auth/device/token", async (c) => {
    const allowed = devices.collect((await body(c, deviceTokenRequest)).deviceCode);
    if (!allowed) return c.json({ status: "pending" }, 202);
    const { token, secret } = await makeToken(db, { ...allowed, datasets: ["*"] });
    const answer: DeviceToken = { token: secret, info: await inst.info({ kind: "token", token }) };
    return c.json(answer);
  });
  api.get("/auth/device", (c) => {
    requireSession(c.get("caller"));
    return c.json(devices.pending(c.req.query("code") ?? ""));
  });
  api.post("/auth/device/answer", async (c) => {
    requireSession(c.get("caller"));
    const { code, allow, scope } = await body(c, deviceAnswer);
    devices.answer(code, allow, scope);
    return c.body(null, 204);
  });

  api.get("/tokens", async (c) => {
    requireSession(c.get("caller"));
    return c.json({ tokens: await listTokens(db) });
  });
  api.post("/tokens", async (c) => {
    requireSession(c.get("caller"));
    return c.json(await makeToken(db, await body(c, createToken)), 201);
  });
  api.delete("/tokens/:id", async (c) => {
    requireSession(c.get("caller"));
    if (!(await revokeToken(db, c.req.param("id")))) throw notFound();
    return c.body(null, 204);
  });

  return api;
}
