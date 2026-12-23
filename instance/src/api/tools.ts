/**
 * The API for the CLI, the local MCP server and CI (docs/spec/format.md,
 * section 5). Each request carries a publishing token, and each route checks
 * both the action and the dataset the token is limited to.
 */
import {
  completeUploadRequest,
  membersQuery,
  nextVersionQuery,
  publishRequest,
  updateLocationsRequest,
  updateMembersRequest,
  updateMetadataRequest,
  uploadsRequest,
  versionsQuery,
  type MembersResponse,
  type NextVersionResponse,
  type TokenAction,
  type ToolDatasetsResponse,
  type VersionsResponse,
  type WhoamiResponse,
} from "@igloo/lexicon/api";
import { Hono, type Context } from "hono";
import { verifyToken, type TokenGrant } from "../auth/tokens.ts";
import { completeUpload, startUploads } from "../data/uploads.ts";
import {
  getDataset,
  lastVersion,
  listDatasets,
  listVersions,
  manifestRefOf,
} from "../db/datasets.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Instance } from "../instance.ts";
import { requireUploads } from "../limits.ts";
import { locationsFor } from "../publish/locations.ts";
import { getMembers, updateMembers } from "../publish/members.ts";
import {
  publishedDataset,
  publishVersion,
  updateLocations,
  updateMeta,
  withoutEmpty,
} from "../publish/publish.ts";
import { connectionFor } from "../storage.ts";
import { check, readJson } from "../util.ts";
import { onError } from "./errors.ts";

type Env = { Variables: { token: TokenGrant } };

/** The paths this app answers. Everything else under /igloo/v1 is the gate's. */
export const TOOL_ROUTES: ReadonlySet<string> = new Set(
  [
    "whoami",
    "uploads",
    "uploads/complete",
    "publish",
    "next-version",
    "datasets",
    "versions",
    "metadata",
    "locations",
    "members",
  ].map((path) => `/igloo/v1/${path}`),
);

export function createTools(inst: Instance): Hono<Env> {
  const app = new Hono<Env>().basePath("/igloo/v1");
  app.onError(onError);
  app.notFound((c) => c.json({ error: "NotFound", message: "There is no such route" }, 404));

  app.use("*", async (c, next) => {
    c.header("cache-control", "no-store");
    const token = await verifyToken(inst.db, c.req.header("authorization"));
    if (!token) {
      throw new ApiError(401, "InvalidToken", "The publishing token is missing, wrong or expired");
    }
    c.set("token", token);
    await next();
  });

  /** Check the token's action, and its dataset when the request names one. */
  const allow = (
    c: Context<Env>,
    actions: TokenAction | TokenAction[],
    dataset?: string,
  ): string => {
    const token = c.get("token");
    const any = [actions].flat();
    if (!any.some((action) => token.actions.includes(action))) {
      throw new ApiError(403, "NotAllowed", `This token doesn't allow "${any.join('" or "')}"`);
    }
    if (dataset !== undefined && !covers(token, dataset)) {
      throw new ApiError(403, "NotAllowed", `This token is not for ${dataset}`);
    }
    return token.owner;
  };

  app.get("/whoami", async (c) => {
    const { owner, name, datasets, actions, expiresAt } = c.get("token");
    const handle = await inst.identity.handleOf(owner);
    const { readOnly, bucket, prefix } = connectionFor(inst.settings, owner);
    return c.json({
      owner,
      ...(handle && { handle }),
      token: {
        name,
        datasets: datasets as WhoamiResponse["token"]["datasets"],
        actions,
        ...(expiresAt && { expiresAt }),
      },
      readOnly,
      root: { bucket, ...(prefix && { prefix }) },
      locations: locationsFor(inst, owner, false),
    } satisfies WhoamiResponse);
  });

  app.post("/uploads", async (c) => {
    const { dataset, objects } = await readJson(c.req.raw, uploadsRequest);
    return c.json(await startUploads(inst, allow(c, "publish", dataset), dataset, objects));
  });

  app.post("/uploads/complete", async (c) => {
    const request = await readJson(c.req.raw, completeUploadRequest);
    await completeUpload(inst, allow(c, "publish", request.dataset), request);
    return c.json({ key: request.key });
  });

  app.post("/publish", async (c) => {
    const request = await readJson(c.req.raw, publishRequest);
    return c.json(await publishVersion(inst, allow(c, "publish", request.dataset), request));
  });

  app.get("/next-version", async (c) => {
    const { dataset } = check(nextVersionQuery, c.req.query());
    const owner = allow(c, "publish", dataset);
    requireUploads(inst, owner);
    const last = await lastVersion(inst.db, owner, dataset);
    return c.json({
      version: (last?.number ?? 0) + 1,
      ...(last && { previous: { manifest: manifestRefOf(last) } }),
    } satisfies NextVersionResponse);
  });

  app.get("/datasets", async (c) => {
    const owner = allow(c, "read");
    const token = c.get("token");
    const rows = await listDatasets(inst.db, owner);
    return c.json({
      datasets: rows.flatMap((row) =>
        row.state === "published" && row.record && covers(token, row.slug)
          ? [{ dataset: JSON.parse(row.record), private: row.private !== 0 }]
          : [],
      ),
    } satisfies ToolDatasetsResponse);
  });

  app.get("/versions", async (c) => {
    const { dataset } = check(versionsQuery, c.req.query());
    const owner = allow(c, ["read", "publish"], dataset);
    const row = await getDataset(inst.db, owner, dataset);
    if (!row) throw notFound(`dataset called ${dataset}`);
    const versions = await listVersions(inst.db, owner, dataset);
    return c.json({
      versions: versions.map(({ record }) => JSON.parse(record)),
      private: row.private !== 0,
    } satisfies VersionsResponse);
  });

  app.post("/metadata", async (c) => {
    const { dataset, meta } = await readJson(c.req.raw, updateMetadataRequest);
    const owner = allow(c, "publish", dataset);
    requireUploads(inst, owner);
    await publishedDataset(inst, owner, dataset);
    await updateMeta(inst, owner, dataset, (now) => withoutEmpty({ ...now, ...meta }));
    return c.json(await publishedDataset(inst, owner, dataset));
  });

  app.post("/locations", async (c) => {
    const { dataset, add, remove } = await readJson(c.req.raw, updateLocationsRequest);
    const owner = allow(c, "publish", dataset);
    return c.json(await updateLocations(inst, owner, dataset, { add, remove }));
  });

  app.get("/members", async (c) => {
    const { dataset } = check(membersQuery, c.req.query());
    const members = await getMembers(inst, allow(c, "share", dataset), dataset);
    return c.json({ members } satisfies MembersResponse);
  });

  app.post("/members", async (c) => {
    const { dataset, add, remove } = await readJson(c.req.raw, updateMembersRequest);
    return c.json(await updateMembers(inst, allow(c, "share", dataset), dataset, { add, remove }));
  });
  return app;
}

const covers = (token: TokenGrant, dataset: string) =>
  token.datasets.includes("*") || token.datasets.includes(dataset);
