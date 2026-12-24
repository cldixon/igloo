/**
 * The console's own API (`/api`), behind the owner's session cookie.
 * docs/console-api.md describes every route; keep the two in step.
 */
import {
  datasetMeta,
  fileFormat,
  relativePath,
  sha256Hex,
  slug as slugSchema,
  versionNote,
  column,
  MAX_FILES,
  type DatasetMeta,
  type ManifestFile,
} from "@igloo/lexicon";
import { tokenAction, tokenDatasets, updateLocationsRequest } from "@igloo/lexicon/api";
import { deleteDatasetSpace } from "@igloo/spaces";
import { Hono, type Context } from "hono";
import { z } from "zod";
import { createToken, listTokens, revokeToken } from "../auth/tokens.ts";
import { draftDocs } from "../data/draft.ts";
import {
  discardDraft,
  draftFileLink,
  editFile,
  finishUpload,
  publishDraft,
  registerFiles,
  removeFile,
  startDraft,
  uploadFiles,
} from "../data/drafts.ts";
import { MAX_UPLOADS_PER_REQUEST } from "../data/uploads.ts";
import {
  draftFiles,
  fileToManifest,
  getDataset,
  getDraft,
  insertDataset,
  listDatasets,
  listVersions,
  manifestRefOf,
  rowMeta,
  toDataset,
  toDraftFile,
  toVersion,
  type DatasetRow,
} from "../db/datasets.ts";
import { ApiError, invalid, notFound } from "../errors.ts";
import { readManifest } from "../gate/manifests.ts";
import type { Instance } from "../instance.ts";
import { requireUploads } from "../limits.ts";
import { saveInstanceRecord } from "../publish/instance-record.ts";
import { getMembers, limitsOf, updateMembers } from "../publish/members.ts";
import {
  lockOf,
  refusePublicBucket,
  unpublish,
  updateLocations,
  updateMeta,
} from "../publish/publish.ts";
import { rebuild } from "../publish/rebuild.ts";
import { ownerCall } from "../publish/records.ts";
import type { BucketObject, DatasetDetail, PublicDataset, Terms } from "../shared/types.ts";
import {
  getInstanceDetail,
  getProfile,
  getStatus,
  runSelfTest,
  staleLocations,
} from "../status.ts";
import { TERMS } from "../terms.ts";
import { checkForUpdate } from "../update-check.ts";
import { check, readJson } from "../util.ts";
import { adminRoutes } from "./admin.ts";
import { authRoutes } from "./auth.ts";
import { onError } from "./errors.ts";
import { requireSession, sameOrigin, signedIn, type ConsoleEnv } from "./session.ts";

/** In a change, null clears a field and a missing one is left alone. */
const metaChange = z.object({
  title: datasetMeta.shape.title.nullable(),
  description: datasetMeta.shape.description.nullable(),
  license: datasetMeta.shape.license.nullable(),
  tags: datasetMeta.shape.tags.nullable(),
  readme: datasetMeta.shape.readme.nullable(),
});

const locationsChange = z.object({
  add: updateLocationsRequest.shape.add,
  remove: updateLocationsRequest.shape.remove,
});

const partList = z.array(
  z.object({ n: z.number().int().min(1).max(10_000), etag: z.string().min(1).max(200) }),
);

export function createConsole(inst: Instance): Hono<ConsoleEnv> {
  const app = new Hono<ConsoleEnv>().basePath("/api");
  app.onError(onError);
  app.notFound((c) => c.json({ error: "NotFound", message: "There is no such route" }, 404));
  app.use("*", async (c, next) => {
    await next();
    c.header("cache-control", "no-store");
  });

  // --- For anyone ---

  app.get("/status", async (c) => c.json(await getStatus(inst, await signedIn(c, inst))));
  app.get("/public/datasets", async (c) => c.json({ datasets: await publicDatasets(inst) }));
  app.get("/terms", (c) => c.json(TERMS satisfies Terms));
  app.route("/auth", authRoutes(inst));

  // --- For the signed-in owner ---

  app.use("*", sameOrigin(inst), requireSession(inst));
  app.route("/admin", adminRoutes(inst));

  app.get("/instance", async (c) => c.json(await getInstanceDetail(inst, c.get("owner"))));

  app.put("/instance", async (c) => {
    const owner = c.get("owner");
    requireUploads(inst, owner);
    const profile = await readJson(
      c.req.raw,
      z
        .object({ name: z.string().trim().max(100), description: z.string().trim().max(1000) })
        .partial(),
    );
    await saveInstanceRecord(inst, await ownerCall(inst.oauth(), owner), owner, profile);
    for (const slug of await staleLocations(inst, owner)) {
      await updateMeta(inst, owner, slug, (meta) => meta);
    }
    return c.json({ profile: await getProfile(inst, owner) });
  });

  app.post("/instance/self-test", async (c) => c.json(await runSelfTest(inst, c.get("owner"))));
  app.get("/instance/update", async (c) => c.json(await checkForUpdate()));
  app.post("/instance/rebuild", async (c) => {
    // It puts datasets back on show here, which is publishing.
    requireUploads(inst, c.get("owner"));
    return c.json(await rebuild(inst, c.get("owner")));
  });

  app.post("/account/terms", async (c) => {
    const { version } = await readJson(
      c.req.raw,
      z.object({ accept: z.literal(true), version: z.string() }),
    );
    if (version !== TERMS.version) {
      throw new ApiError(409, "TermsChanged", "The terms have changed. Read them again first.");
    }
    const acceptedAt = new Date().toISOString();
    await inst.db
      .prepare("UPDATE accounts SET terms_accepted_at = ?, terms_version = ? WHERE did = ?")
      .bind(acceptedAt, TERMS.version, c.get("owner"))
      .run();
    return c.json({ acceptedAt, version: TERMS.version });
  });

  app.get("/gate-log", async (c) => {
    const query = check(
      z.object({
        dataset: slugSchema.optional(),
        cursor: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
      }),
      c.req.query(),
    );
    const { cursor: before, ...rest } = query;
    return c.json(await inst.gateLog.list(c.get("owner"), { before, ...rest }));
  });

  // --- Datasets ---

  /** The dataset in the path, which must be the signed-in owner's. */
  const load = async (c: Context<ConsoleEnv>): Promise<DatasetRow> => {
    const slug = c.req.param("slug")!;
    const row = await getDataset(inst.db, c.get("owner"), slug);
    if (!row) throw notFound(`dataset called ${slug}`);
    return row;
  };
  const detail = async (owner: string, slug: string): Promise<DatasetDetail> => {
    const row = await getDataset(inst.db, owner, slug);
    if (!row) throw notFound(`dataset called ${slug}`);
    const draft = await getDraft(inst.db, owner, slug);
    return {
      dataset: await toDataset(inst.db, row),
      ...(draft && {
        draft: {
          createdAt: draft.created_at,
          files: (await draftFiles(inst.db, owner, slug)).map(toDraftFile),
        },
      }),
      versions: (await listVersions(inst.db, owner, slug)).map(toVersion),
    };
  };
  /** A version's files, from its manifest in the bucket. */
  const versionFiles = async (row: DatasetRow, number?: number): Promise<ManifestFile[]> => {
    const versions = await listVersions(inst.db, row.owner, row.slug);
    const version = number === undefined ? versions[0] : versions.find((v) => v.number === number);
    const reader = version && (await inst.storage.readers.forOwner(row.owner));
    const manifest = reader && (await readManifest(reader, manifestRefOf(version)));
    if (!manifest) throw notFound("such version");
    return manifest.value.files;
  };

  app.get("/datasets", async (c) => {
    const rows = await listDatasets(inst.db, c.get("owner"));
    return c.json({ datasets: await Promise.all(rows.map((row) => toDataset(inst.db, row))) });
  });

  app.post("/datasets", async (c) => {
    const owner = c.get("owner");
    requireUploads(inst, owner);
    const {
      slug,
      private: isPrivate,
      ...meta
    } = await readJson(
      c.req.raw,
      datasetMeta.extend({ slug: slugSchema, private: z.boolean().default(false) }),
    );
    if (isPrivate) refusePublicBucket(inst, owner);
    if (await getDataset(inst.db, owner, slug)) {
      throw new ApiError(409, "NameTaken", `You already have a dataset called ${slug}`);
    }
    await insertDataset(inst.db, owner, slug, { isPrivate, meta }).run();
    await startDraft(inst, owner, slug, "empty");
    return c.json(await detail(owner, slug), 201);
  });

  app.get("/datasets/:slug", async (c) =>
    c.json(await detail(c.get("owner"), c.req.param("slug"))),
  );

  app.patch("/datasets/:slug", async (c) => {
    const { owner, slug, state } = await load(c);
    requireUploads(inst, owner);
    const { private: isPrivate, ...change } = await readJson(
      c.req.raw,
      metaChange.extend({ private: z.boolean() }).partial(),
    );
    if (isPrivate !== undefined) {
      if (state === "published") {
        throw new ApiError(409, "VisibilityFixed", "Unpublish it before changing who can see it");
      }
      if (isPrivate) refusePublicBucket(inst, owner);
      await inst.db
        .prepare("UPDATE datasets SET private = ? WHERE owner = ? AND slug = ?")
        .bind(isPrivate, owner, slug)
        .run();
    }
    if (Object.keys(change).length > 0) {
      await updateMeta(inst, owner, slug, (meta) => {
        const next: Record<string, unknown> = { ...meta, ...change };
        for (const [key, value] of Object.entries(next)) if (value === null) delete next[key];
        return next as DatasetMeta;
      });
    }
    return c.json(await detail(owner, slug));
  });

  app.post("/datasets/:slug/locations", async (c) => {
    const { owner, slug } = await load(c);
    const change = await readJson(c.req.raw, locationsChange);
    await updateLocations(inst, owner, slug, change);
    return c.json(await detail(owner, slug));
  });

  app.delete("/datasets/:slug", async (c) => {
    const { owner, slug, state, space } = await load(c);
    if (state === "published") {
      throw new ApiError(409, "StillPublished", `Unpublish ${slug} before deleting it`);
    }
    if (space) await deleteDatasetSpace(await ownerCall(inst.oauth(), owner), space);
    await inst.locks.run(lockOf(owner, slug), async () => {
      await discardDraft(inst, owner, slug);
      await inst.db.batch([
        inst.db.prepare("DELETE FROM datasets WHERE owner = ? AND slug = ?").bind(owner, slug),
        inst.db.prepare("DELETE FROM members WHERE owner = ? AND slug = ?").bind(owner, slug),
      ]);
    });
    return c.json({ ok: true });
  });

  app.get("/datasets/:slug/versions/:number", async (c) => {
    const row = await load(c);
    const number = check(z.coerce.number().int().positive(), c.req.param("number"));
    const version = (await listVersions(inst.db, row.owner, row.slug)).find(
      (v) => v.number === number,
    );
    if (!version) throw notFound("such version");
    return c.json({ version: toVersion(version), files: await versionFiles(row, number) });
  });

  app.post("/datasets/:slug/publish", async (c) => {
    const { owner, slug } = await load(c);
    const request = await readJson(
      c.req.raw,
      z.object({ private: z.boolean().optional(), note: versionNote.optional() }),
    );
    return c.json(await publishDraft(inst, owner, slug, request));
  });

  app.post("/datasets/:slug/unpublish", async (c) => {
    const { owner, slug } = await load(c);
    await unpublish(inst, owner, slug);
    return c.json(await detail(owner, slug));
  });

  // --- The next version ---

  // Preparing a version is only good for publishing one.
  app.use("/datasets/:slug/draft/*", async (c, next) => {
    requireUploads(inst, c.get("owner"));
    await next();
  });

  app.post("/datasets/:slug/draft", async (c) => {
    const { owner, slug } = await load(c);
    const { from } = await readJson(
      c.req.raw,
      z.object({ from: z.enum(["latest", "empty"]).default("latest") }),
    );
    await startDraft(inst, owner, slug, from);
    return c.json(await detail(owner, slug));
  });

  app.delete("/datasets/:slug/draft", async (c) => {
    const { owner, slug } = await load(c);
    await discardDraft(inst, owner, slug);
    return c.json(await detail(owner, slug));
  });

  app.post("/datasets/:slug/draft/uploads", async (c) => {
    const { owner, slug } = await load(c);
    const { files } = await readJson(
      c.req.raw,
      z.object({
        files: z
          .array(
            z.object({
              path: relativePath,
              size: z
                .number()
                .int()
                .nonnegative()
                .max(5 * 1024 ** 4),
              sha256: sha256Hex.optional(),
            }),
          )
          .min(1)
          .max(MAX_UPLOADS_PER_REQUEST),
      }),
    );
    return c.json({ uploads: await uploadFiles(inst, owner, slug, files) });
  });

  app.post("/datasets/:slug/draft/uploads/:id/complete", async (c) => {
    const { owner, slug } = await load(c);
    const { parts } = await readJson(c.req.raw, z.object({ parts: partList.optional() }));
    return c.json({ file: await finishUpload(inst, owner, slug, c.req.param("id"), parts) });
  });

  app.post("/datasets/:slug/draft/register", async (c) => {
    const { owner, slug } = await load(c);
    const request = await readJson(
      c.req.raw,
      z
        .object({
          prefix: z.string().max(1024).optional(),
          keys: z.array(relativePath).min(1).max(MAX_FILES).optional(),
        })
        .refine(
          (r) => (r.prefix === undefined) !== (r.keys === undefined),
          "expected prefix or keys",
        ),
    );
    return c.json({ files: await registerFiles(inst, owner, slug, request) });
  });

  app.patch("/datasets/:slug/draft/files/:id", async (c) => {
    const { owner, slug } = await load(c);
    const change = await readJson(
      c.req.raw,
      z.object({
        path: relativePath.optional(),
        profile: z
          .object({
            format: fileFormat.optional(),
            rows: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
            schema: z.array(column).max(2000).optional(),
          })
          .optional(),
      }),
    );
    return c.json({ file: await editFile(inst, owner, slug, c.req.param("id"), change) });
  });

  app.delete("/datasets/:slug/draft/files/:id", async (c) => {
    const { owner, slug } = await load(c);
    await removeFile(inst, owner, slug, c.req.param("id"));
    return c.json({ ok: true });
  });

  app.get("/datasets/:slug/draft/files/:id/link", async (c) => {
    const { owner, slug } = await load(c);
    return c.json(await draftFileLink(inst, owner, slug, c.req.param("id")));
  });

  app.post("/datasets/:slug/ai-draft", async (c) => {
    const row = await load(c);
    requireUploads(inst, row.owner);
    const { askModel } = inst;
    if (!askModel) throw new ApiError(404, "NoDrafts", "AI drafts are not set up on this instance");
    const pending = (await draftFiles(inst.db, row.owner, row.slug)).filter(
      (f) => f.status === "ready",
    );
    const files = pending.length > 0 ? pending.map(fileToManifest) : await versionFiles(row);
    return c.json({
      draft: await draftDocs(askModel, { slug: row.slug, meta: rowMeta(row), files }),
    });
  });

  /** What is in the owner's bucket, to pick files from. Igloo's own files are left out. */
  app.get("/bucket", async (c) => {
    const owner = c.get("owner");
    requireUploads(inst, owner);
    const { prefix = "", cursor } = c.req.query();
    const lister = await inst.storage.listerForOwner(owner);
    if (!lister) throw invalid("This account has no storage here");
    const page = await lister.list(prefix, cursor);
    return c.json({
      objects: page.objects
        .filter(({ key }) => !key.startsWith("igloo/v1/"))
        .map(({ key, size, lastModified }): BucketObject => ({
          key,
          size,
          ...(lastModified && { lastModified: lastModified.toISOString() }),
        })),
      ...(page.cursor && { cursor: page.cursor }),
    });
  });

  // --- Who can read a private dataset ---

  app.get("/datasets/:slug/members", async (c) => {
    const { owner, slug } = await load(c);
    return c.json({ members: await getMembers(inst, owner, slug), limits: limitsOf(inst) });
  });

  app.post("/datasets/:slug/members", async (c) => {
    const { owner, slug } = await load(c);
    const people = z.array(z.string().trim().min(1).max(2048)).max(1000).optional();
    const change = await readJson(c.req.raw, z.object({ add: people, remove: people }));
    return c.json(await updateMembers(inst, owner, slug, change));
  });

  // --- Publishing tokens ---

  app.get("/tokens", async (c) => c.json({ tokens: await listTokens(inst.db, c.get("owner")) }));

  app.post("/tokens", async (c) => {
    const request = await readJson(
      c.req.raw,
      z.object({
        name: z.string().trim().min(1).max(100),
        datasets: tokenDatasets.refine((list) => list.length > 0, "choose at least one dataset"),
        actions: z.array(tokenAction).min(1),
        expiresAt: z.iso
          .datetime({ offset: true })
          .refine((at) => Date.parse(at) > Date.now(), "expected a time in the future")
          .optional(),
      }),
    );
    return c.json(await createToken(inst.db, c.get("owner"), request), 201);
  });

  app.delete("/tokens/:id", async (c) => {
    if (!(await revokeToken(inst.db, c.get("owner"), c.req.param("id"))))
      throw notFound("such token");
    return c.json({ ok: true });
  });

  return app;
}

/** Everything published here for everyone, for the front page. */
async function publicDatasets(inst: Instance): Promise<PublicDataset[]> {
  const { results } = await inst.db
    .prepare(
      `SELECT d.owner, d.record, v.record AS version FROM datasets d
       JOIN accounts a ON a.did = d.owner AND a.hidden = 0
       JOIN versions v ON v.owner = d.owner AND v.slug = d.slug AND v.published = 1
       WHERE d.state = 'published' AND d.private = 0
         AND v.number = (SELECT max(number) FROM versions
           WHERE owner = d.owner AND slug = d.slug AND published = 1)
       ORDER BY d.updated_at DESC LIMIT 1000`,
    )
    .all<{ owner: string; record: string; version: string }>();
  const owners = new Map<string, PublicDataset["owner"]>();
  for (const did of new Set(results.map((r) => r.owner))) {
    const handle = await inst.identity.handleOf(did);
    owners.set(did, { did, ...(handle && { handle }) });
  }
  return results.map((r) => ({
    owner: owners.get(r.owner)!,
    dataset: JSON.parse(r.record),
    version: JSON.parse(r.version),
  }));
}
