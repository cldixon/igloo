/** Who is asking, and what they may do. Every permission decision is made with these. */
import type { InstanceInfo, Scope, Token } from "@igloo/api";
import type { SqlDatabase } from "@igloo/platform";
import { ApiError, notFound } from "../errors.ts";
import type { Owner } from "./owner.ts";
import { verifyToken } from "./tokens.ts";

export type Caller =
  { kind: "anyone" } | { kind: "owner"; session: string } | { kind: "token"; token: Token };

/** Anything in `authorization` has to be good: a bad token never becomes a visitor or the cookie's owner. */
export async function callerOf(
  db: SqlDatabase,
  owner: Owner,
  authorization: string | null,
  cookie: string | undefined,
): Promise<Caller> {
  if (authorization !== null) {
    const secret = /^Bearer +(igloo_[\w-]{43})$/i.exec(authorization.trim())?.[1];
    const token = secret ? await verifyToken(db, secret) : null;
    if (token) return { kind: "token", token };
    throw new ApiError(401, "InvalidToken", "This token isn't valid.", {
      hint: "It may have expired or been revoked. Sign in again, or make a new one.",
    });
  }
  const session = cookie ? await owner.session(cookie) : null;
  return session ? { kind: "owner", session } : { kind: "anyone" };
}

export const youAre = (caller: Caller): InstanceInfo["you"] => {
  if (caller.kind !== "token") return { kind: caller.kind };
  const { name, scope, datasets } = caller.token;
  return { kind: "token", name, scope, datasets };
};

const RANK: Record<Scope, number> = { read: 0, write: 1, admin: 2 };
export const withinScope = (scope: Scope, limit: Scope) => RANK[scope] <= RANK[limit];

export const hasScope = (caller: Caller, scope: Scope): boolean =>
  caller.kind === "owner" || (caller.kind === "token" && withinScope(scope, caller.token.scope));

const covers = (caller: Caller, slug: string): boolean =>
  caller.kind === "owner" ||
  (caller.kind === "token" &&
    (caller.token.datasets[0] === "*" || caller.token.datasets.includes(slug)));

type Named = { slug: string; public: number };
export const canRead = (caller: Caller, dataset: Named) =>
  dataset.public === 1 || covers(caller, dataset.slug);
export const canWrite = (caller: Caller, dataset: Named) =>
  hasScope(caller, "write") && covers(caller, dataset.slug);

const signInNeeded = () =>
  new ApiError(401, "SignInNeeded", "Sign in to do this.", {
    hint: "Send a token as “authorization: Bearer igloo_…”, or sign in on the instance's page.",
  });

/** For what isn't about one dataset. A token limited to some datasets never may. */
export function requireScope(caller: Caller, scope: Scope): void {
  if (caller.kind === "anyone") throw signInNeeded();
  if (!hasScope(caller, scope)) throw tooSmall(caller, scope);
  if (caller.kind === "token" && caller.token.datasets[0] !== "*") {
    throw new ApiError(403, "NotAllowed", "This token is limited to some datasets.", {
      hint: "Use one that covers everything.",
    });
  }
}

export function requireRead<T extends Named>(caller: Caller, dataset: T | null): T {
  if (!dataset || !canRead(caller, dataset)) throw notFound();
  return dataset;
}

/** What the caller can't read is missing; what they can read but not change says so. */
export function requireWrite<T extends Named>(caller: Caller, row: T | null): T {
  const dataset = requireRead(caller, row);
  if (caller.kind === "anyone") throw signInNeeded();
  if (!hasScope(caller, "write")) throw tooSmall(caller, "write");
  if (!covers(caller, dataset.slug)) {
    throw new ApiError(403, "NotAllowed", "This token is for other datasets.", {
      hint: "Use one that covers this dataset.",
    });
  }
  return dataset;
}

/** For the browser's owner alone: tokens, sessions and the password. */
export function requireSession(caller: Caller): string {
  if (caller.kind === "anyone") throw signInNeeded();
  if (caller.kind === "token") {
    throw new ApiError(403, "NotAllowed", "A token can't do this.", {
      hint: "Sign in on the instance's page.",
    });
  }
  return caller.session;
}

function tooSmall(caller: Caller, scope: Scope): ApiError {
  const has = caller.kind === "token" ? caller.token.scope : "read";
  return new ApiError(
    403,
    "NotAllowed",
    has === "read" ? "This token can only read." : "This token can't manage buckets.",
    { hint: `Make one with the ${scope} scope.` },
  );
}
