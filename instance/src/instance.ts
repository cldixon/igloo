/** Everything the routes work with, made once at start. */
import type { InstanceInfo } from "@igloo/api";
import { sealer, type SqlDatabase } from "@igloo/platform";
import pkg from "../package.json";
import { youAre, type Caller } from "./auth/caller.ts";
import { DeviceRequests } from "./auth/device.ts";
import { Owner } from "./auth/owner.ts";
import { Buckets } from "./buckets.ts";
import { Counter } from "./counting.ts";
import { Datasets } from "./datasets.ts";
import { getSetting, prepareDatabase } from "./db.ts";
import { Reading } from "./reading.ts";
import type { Settings } from "./settings.ts";

export const VERSION: string = pkg.version;

export type Instance = Awaited<ReturnType<typeof createInstance>>;

export async function createInstance(settings: Settings, secret: string, db: SqlDatabase) {
  await prepareDatabase(db);
  const owner = new Owner(db, { ...settings, secret });
  const counter = new Counter(db, () => buckets);
  const buckets: Buckets = new Buckets(db, sealer(secret), (name) => void counter.retry(name));
  const datasets = new Datasets(db, buckets, counter);
  return {
    settings,
    db,
    owner,
    buckets,
    datasets,
    counter,
    reading: new Reading(db, datasets, buckets),
    devices: new DeviceRequests(),
    async start(): Promise<void> {
      await owner.start();
      await buckets.start(settings.buckets, settings.publicUrl);
      await counter.resume();
    },
    async stop(): Promise<void> {
      buckets.stop();
      await counter.stop();
    },
    async info(caller: Caller): Promise<InstanceInfo> {
      const description = await getSetting(db, "description");
      return {
        igloo: 1,
        version: VERSION,
        name: (await getSetting(db, "name")) ?? "Igloo",
        ...(description && { description }),
        you: youAre(caller),
      };
    },
  };
}
