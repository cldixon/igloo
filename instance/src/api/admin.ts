/** For whoever runs a shared instance (IGLOO_ADMIN_DIDS): the accounts on it. */
import { Hono } from "hono";
import { z } from "zod";
import { getAccount, type AccountRow } from "../auth/accounts.ts";
import { ApiError, notFound } from "../errors.ts";
import type { Instance } from "../instance.ts";
import type { Account } from "../shared/types.ts";
import { connectionFor } from "../storage.ts";
import { mapLimit, readJson } from "../util.ts";
import type { ConsoleEnv } from "./session.ts";

export function adminRoutes(inst: Instance): Hono<ConsoleEnv> {
  const app = new Hono<ConsoleEnv>();
  app.use("*", async (c, next) => {
    const { mode, adminDids } = inst.settings;
    if (mode !== "multi" || !adminDids.has(c.get("owner"))) {
      throw new ApiError(403, "NotAllowed", "Only this instance's admins can do that");
    }
    await next();
  });

  const describeAccount = async (row: AccountRow): Promise<Account> => {
    const counts = await inst.db
      .prepare(
        `SELECT (SELECT count(*) FROM datasets WHERE owner = ?) AS datasets,
                (SELECT coalesce(sum(size), 0) FROM objects WHERE owner = ?) AS usedBytes`,
      )
      .bind(row.did, row.did)
      .first<{ datasets: number; usedBytes: number }>();
    const handle = await inst.identity.handleOf(row.did);
    return {
      did: row.did,
      ...(handle && { handle }),
      createdAt: row.created_at,
      hidden: row.hidden !== 0,
      admin: inst.settings.adminDids.has(row.did),
      ...counts!,
    };
  };
  const find = async (did: string) => {
    const account = await getAccount(inst.db, did);
    if (!account) throw notFound("such account");
    return account;
  };

  app.get("/accounts", async (c) => {
    const { results } = await inst.db
      .prepare("SELECT * FROM accounts ORDER BY created_at DESC LIMIT 1000")
      .all<AccountRow>();
    return c.json({ accounts: await mapLimit(results, 8, describeAccount) });
  });

  /** A hidden account can't sign in or publish, and nothing of theirs is served. */
  app.patch("/accounts/:did", async (c) => {
    const { did } = await find(c.req.param("did"));
    const { hidden } = await readJson(c.req.raw, z.object({ hidden: z.boolean() }));
    if (hidden && did === c.get("owner")) {
      throw new ApiError(409, "Yourself", "You can't hide your own account");
    }
    await inst.db.prepare("UPDATE accounts SET hidden = ? WHERE did = ?").bind(hidden, did).run();
    return c.json({ account: await describeAccount(await find(did)) });
  });

  /**
   * Delete everything an account stored here, and hide it. The records stay in
   * the person's own account, which isn't ours to change.
   */
  app.delete("/accounts/:did/files", async (c) => {
    const { did } = await find(c.req.param("did"));
    if (inst.settings.adminDids.has(did)) {
      throw new ApiError(409, "IsAdmin", "Admins' files can't be deleted this way");
    }
    await inst.db.prepare("UPDATE accounts SET hidden = 1 WHERE did = ?").bind(did).run();
    // The account's own connection may be read-only because uploads are off.
    const { readOnly } = inst.settings.bucket;
    const store = await inst.storage.open({ ...connectionFor(inst.settings, did), readOnly });
    const lister = (await inst.storage.listerForOwner(did))!;
    let deleted = 0;
    for (;;) {
      const { objects } = await lister.list("");
      if (objects.length === 0) break;
      await mapLimit(objects, 16, ({ key }) => store.delete(key));
      deleted += objects.length;
    }
    await inst.db.batch([
      inst.db.prepare("DELETE FROM objects WHERE owner = ?").bind(did),
      inst.db.prepare("DELETE FROM datasets WHERE owner = ?").bind(did),
      inst.db.prepare("DELETE FROM tokens WHERE owner = ?").bind(did),
    ]);
    return c.json({ deleted, account: await describeAccount(await find(did)) });
  });
  return app;
}
