#!/usr/bin/env bun
/**
 * Runs Igloo from an owner's folder. Settings are environment variables; two of
 * them have a place in the folder: igloo.yaml for IGLOO_CONFIG, and data/ (or
 * the volume Railway attached) for IGLOO_DATA_DIR.
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { main } from "./src/server.js";

const { env } = process;
const volume = env.RAILWAY_VOLUME_MOUNT_PATH;
if (env.RAILWAY_ENVIRONMENT_ID && !volume && !env.IGLOO_DATA_DIR) {
  console.warn(
    "This service has no volume, so Igloo forgets everything at the next deploy. Attach one at /data.",
  );
}
await main({
  ...env,
  IGLOO_DATA_DIR: env.IGLOO_DATA_DIR || volume || resolve("data"),
  IGLOO_CONFIG: env.IGLOO_CONFIG || (existsSync("igloo.yaml") ? "igloo.yaml" : undefined),
});
