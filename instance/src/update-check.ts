import type { UpdateCheck } from "./shared/types.ts";
import { SOFTWARE } from "./instance.ts";

const LATEST = "https://api.github.com/repos/cldixon/igloo/releases/latest";
const TTL_MS = 6 * 60 * 60 * 1000;

let cached: { at: number; latest: UpdateCheck["latest"] } | undefined;

/** Compare this version with the newest release. Asks GitHub at most every six hours. */
export async function checkForUpdate(): Promise<UpdateCheck> {
  if (!cached || Date.now() - cached.at > TTL_MS) {
    cached = { at: Date.now(), latest: await latestRelease().catch(() => undefined) };
  }
  const { latest } = cached;
  return {
    current: SOFTWARE,
    ...(latest && { latest }),
    updateAvailable: !!latest && isNewer(latest.version, SOFTWARE),
  };
}

async function latestRelease(): Promise<UpdateCheck["latest"]> {
  const res = await fetch(LATEST, {
    headers: { accept: "application/vnd.github+json", "user-agent": "igloo-instance" },
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) return undefined;
  const { tag_name, html_url } = (await res.json()) as { tag_name?: unknown; html_url?: unknown };
  if (typeof tag_name !== "string" || typeof html_url !== "string") return undefined;
  if (!html_url.startsWith("https://github.com/")) return undefined;
  return { version: tag_name.replace(/^v/, ""), url: html_url };
}

/** Whether release `a` comes after `b`. Anything that isn't x.y.z doesn't. */
export function isNewer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number));
  if (!x || !y) return false;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}
