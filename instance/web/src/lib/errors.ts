import type { ErrorBody } from "@igloo/shared";
import { formatBytes, plural } from "@igloo/ui/format";

/** A request the server refused, with its code. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: ErrorBody,
    /** Seconds to wait, when the server said. */
    readonly retryAfter?: number,
  ) {
    super(body.message);
  }
  get code() {
    return this.body.error;
  }
}

/**
 * What to tell someone about each error code of docs/console-api.md. `null`:
 * the server's own sentence says it all. A string is added after that sentence:
 * what to do next. `{ text }` replaces it.
 */
const ADVICE: Record<string, string | { text: string } | null> = {
  // Any route
  InvalidRequest: { text: "" }, // Written below, from the field the server names.
  SignedOut: "Sign out and in again to carry on. Nothing you published is affected.",
  CrossOrigin: {
    text: "The server refused this because it thinks its address is a different one. Open the console at the address in IGLOO_PUBLIC_URL, or correct that setting.",
  },
  UploadsOff: {
    text: "Uploads to this site are switched off. Publish from your own instance.",
  },
  NotFound: null,
  ReadOnly: {
    text: "This instance can only read its bucket. Publish with the igloo command instead, using a key that can write.",
  },
  TooLarge: { text: "That is more than the server takes in one request (8 MiB)." },
  Failed: null,
  StorageFailed:
    "The bucket refused or didn't answer. Try again, or run the self-test in Settings.",
  AccountServerFailed: "Your account's server refused or didn't answer. Try again in a minute.",
  NoStorage: null,
  // Signing in
  WrongSetupCode: "It is in the server's log, or in IGLOO_SETUP_CODE if you set that.",
  TooManyAttempts: "Nothing is lost, and waiting is all it needs.",
  RateLimited: { text: "" }, // Written below, with how long to wait.
  SignInFailed:
    "Check the spelling. It is the handle you use on Bluesky or any other AT Protocol app, such as maya.bsky.social.",
  // Datasets
  NameTaken: "Choose another name, or open the one you have.",
  PublicBucket: {
    text: "This instance's bucket is public, so nothing in it can be private. Publish private datasets from an instance whose bucket is private.",
  },
  VisibilityFixed: null,
  OutOfStep: {
    text: "This dataset's record is gone from your account, so there is nothing to update. Rebuild in Settings to see what is really published.",
  },
  StillPublished: null,
  NotPublished: null,
  PublishedElsewhere:
    "It was probably published from another instance. Use another name here, or publish from the instance that has the files.",
  SpacePolicyMismatch: null,
  NoSpaces: null,
  // Files and versions
  NoFiles: { text: "There is nothing to publish yet. Add at least one file." },
  NotReady: "Wait for it to finish, or remove it.",
  FileChanged: null,
  MissingFiles: "Remove those files and add them again.",
  WrongSize: "Remove the file and add it again.",
  WrongHash: null,
  NotUploaded: "Try the upload again.",
  IncompleteUpload: "Try the upload again.",
  KeyTaken: {
    text: "The bucket already has a different file where this one would go, and igloo never overwrites one. Nothing was changed. If an earlier upload broke off, delete that object in your bucket's own console, then add the file again.",
  },
  NoSuchUpload: { text: "That upload is no longer known to the server. Add the file again." },
  FileTooLarge: null,
  QuotaExceeded: "Remove files you don't need, or publish from your own instance.",
  PathTaken: null,
  AlreadyMeasured: null,
  MissingManifest: "Start the version empty, or run the self-test in Settings.",
  InvalidManifest: null,
  VersionConflict:
    "Something else published at the same time. Look at the versions, then try again.",
  TermsNeeded: { text: "Accept this site's terms before you publish." },
  TermsChanged: {
    text: "The terms changed since you opened this. Read them again, then accept them.",
  },
  LicenseNeeded: {
    text: "Choose a licence first. This site needs one, so people know what they may do with the data.",
  },
  NoDrafts: null,
  DraftFailed: "Try again, or write it yourself.",
  // Members
  NotPrivate: null,
  UnknownPerson: "Nobody was added or removed. Check the spelling.",
  // Accounts
  NotAllowed: null,
  Yourself: null,
  IsAdmin: null,
};

export const KNOWN_CODES = Object.keys(ADVICE);

/** The API's names for fields, in the words the forms use. */
const FIELDS: Record<string, string> = {
  slug: "The name",
  title: "The title",
  description: "The description",
  license: "The licence",
  tags: "Tags",
  readme: "The README",
  note: "The note",
  name: "The name",
  path: "The path",
  files: "A file's path",
  expiresAt: "The expiry date",
  datasets: "Datasets",
  actions: "What the token may do",
  add: "That location",
  remove: "That location",
};

const sentence = (s: string) => {
  const text = s.trim();
  if (!text) return "";
  const capital = text[0]!.toUpperCase() + text.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
};

/** "title: expected at most 200 characters" → "The title isn't right: expected at most…" */
function invalidRequest(message: string): string {
  const field = /^([a-zA-Z]+)[\w.[\]]*: (.+)$/s.exec(message);
  const label = field && FIELDS[field[1]!];
  if (!label) return sentence(message);
  return sentence(`${label} can't be saved like this: ${field[2]!}`);
}

function tooMany(seconds = 60): string {
  const wait =
    seconds < 90 ? plural(Math.ceil(seconds), "second") : plural(Math.ceil(seconds / 60), "minute");
  return `That was too many requests in a short time. Wait ${wait}, then try again.`;
}

/** Any failure as sentences for a person. */
export function explain(error: unknown): string {
  if (!(error instanceof ApiError)) {
    // fetch rejects with a TypeError when there was no answer at all.
    if (error instanceof TypeError) {
      return "Couldn't reach the server. Check your connection, and that the instance is running.";
    }
    return sentence(error instanceof Error ? error.message : String(error));
  }
  // The server counts in bytes.
  const said = error.message.replace(
    /\b(\d{5,}) bytes/g,
    (_, n: string) => `${formatBytes(Number(n))}B`,
  );
  if (error.code === "InvalidRequest") return invalidRequest(said);
  if (error.code === "RateLimited") return tooMany(error.retryAfter);
  const advice = ADVICE[error.code];
  if (advice && typeof advice === "object") return advice.text;
  return [sentence(said), advice].filter(Boolean).join(" ");
}

/** Why the server sent someone back to `/admin?error=…` from signing in. */
export const SIGN_IN_ERRORS: Record<string, string> = {
  sign_in_failed:
    "Signing in didn't work, or you declined on your account's page. Nothing was changed. Try again.",
  not_owner: "This instance belongs to another account. Sign in with the one that claimed it.",
  unclaimed:
    "Nobody has claimed this instance yet. Enter its setup code together with your handle.",
  blocked: "This account can't use this instance. Its admins have hidden it.",
};
