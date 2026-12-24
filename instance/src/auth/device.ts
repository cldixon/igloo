/** Signing in from a command line: it shows a code, and the owner allows it in a browser. */
import type { DevicePending, Scope } from "@igloo/api";
import { generateToken } from "@igloo/platform";
import { ApiError, invalid, notFound, tooMany } from "../errors.ts";
import type { Client } from "./attempts.ts";
import { withinScope } from "./caller.ts";

const LIFETIME_MS = 10 * 60_000;
const PER_CLIENT = 10;
const IN_TOTAL = 100;

type Request = {
  userCode: string;
  client: string;
  scope: Scope;
  from: Client;
  expires: number;
  answer?: "allowed" | "denied";
};

/** In memory: a request lives ten minutes, and a restart only means running `igloo login` again. */
export class DeviceRequests {
  private readonly byCode = new Map<string, Request>();

  constructor(private readonly now: () => number = Date.now) {}

  start(client: string, scope: Scope, from: Client) {
    this.sweep();
    const all = [...this.byCode.values()].filter((r) => !r.answer);
    const mine = from === null ? [] : all.filter((r) => r.from === from);
    const full = mine.length >= PER_CLIENT ? mine : all.length >= IN_TOTAL ? all : undefined;
    if (full) throw tooMany(Math.max(1, Math.ceil((full[0]!.expires - this.now()) / 1000)));

    let userCode: string;
    do userCode = makeUserCode();
    while (all.some((r) => r.userCode === userCode));
    const deviceCode = `dev_${generateToken()}`;
    const expires = this.now() + LIFETIME_MS;
    this.byCode.set(deviceCode, { userCode, client, scope, from, expires });
    return { deviceCode, userCode, expiresIn: LIFETIME_MS / 1000, interval: 2 };
  }

  pending(userCode: string): DevicePending {
    const { client, scope, expires, userCode: code } = this.find(userCode);
    return { client, scope, userCode: code, expiresAt: new Date(expires).toISOString() };
  }

  /** The owner may give less than was asked for, never more. */
  answer(userCode: string, allow: boolean, scope?: Scope): void {
    const request = this.find(userCode);
    if (scope && !withinScope(scope, request.scope)) {
      throw invalid(`scope: ${request.client} only asked for ${request.scope}.`);
    }
    request.answer = allow ? "allowed" : "denied";
    request.scope = scope ?? request.scope;
  }

  /** Null while nobody has answered. What was allowed is handed out once. */
  collect(deviceCode: string): { name: string; scope: Scope } | null {
    this.sweep();
    const request = this.byCode.get(deviceCode);
    if (!request) {
      throw new ApiError(410, "Expired", "This sign-in has expired.", { hint: "Start again." });
    }
    if (!request.answer) return null;
    if (request.answer === "denied") {
      throw new ApiError(403, "Denied", "The owner didn't allow this sign-in.");
    }
    this.byCode.delete(deviceCode);
    return { name: request.client, scope: request.scope };
  }

  private find(userCode: string): Request {
    this.sweep();
    const plain = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, "");
    for (const request of this.byCode.values()) {
      if (!request.answer && plain(request.userCode) === plain(userCode)) return request;
    }
    throw notFound();
  }

  private sweep(): void {
    for (const [code, { expires }] of this.byCode) {
      if (expires <= this.now()) this.byCode.delete(code);
    }
  }
}

/** Without vowels, so no words, and without look-alikes. */
function makeUserCode(): string {
  const pick = (from: string) =>
    Array.from(
      { length: 4 },
      () => from[crypto.getRandomValues(new Uint32Array(1))[0]! % from.length],
    );
  return `${pick("BCDFGHJKLMNPQRSTVWXZ").join("")}-${pick("23456789").join("")}`;
}
