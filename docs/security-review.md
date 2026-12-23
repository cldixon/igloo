# Security review

December 2026, before the first release. It covers the two servers (`instance/`, `appview/`) and the
packages they share. It doesn't cover the Rust client, the deploy recipes or the console's pages.
This was a review by the same project that wrote the code, not an outside audit.

Each fix has a regression test, except where it says "no test". Commits: **A** `c1ce804`, **B** `0f25f4e`,
**C** `f36269a`, **D** the commit that adds this file.

## Fixed

### High

| Finding                                       | What could happen                                                                                                                                                                                                    | Fix                                                                                                                                                                          |
| --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A README could stop the main site             | The Markdown parser takes time that grows with the cube of some inputs: 6 KB of `[a](` takes 19 seconds, 48 KB practically never ends, and nested `>` throws. One record from one publisher would freeze every page. | C: the server sends the README as plain text, and only the reader's browser formats it. See "Open" for what remains.                                                         |
| The instance fetched any address it was given | DID documents, PDS addresses and the sign-in form (which took a URL, from anyone) could point the server at cloud metadata or private networks.                                                                      | B: one `safeFetch` for all of these: `https` only, public addresses only, redirects checked one by one, 12 MiB and 60 seconds at most. Sign-in takes only a handle or a DID. |

### Medium

| Finding                                                   | What could happen                                                                                                                                                                                                                                               | Fix                                                                                                                                          |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Sign-in wasn't tied to a browser (both sites)             | Someone could send a victim a finished sign-in link and leave them signed in to the attacker's account, to publish there by mistake.                                                                                                                            | B: a cookie set when sign-in starts must come back when it ends.                                                                             |
| The gate had no limits                                    | Signing 10,000 links takes about 3 seconds of CPU, and could be asked for again and again, even with one path repeated.                                                                                                                                         | B: allowances per caller, each file signed once per request, and other requests served in between.                                           |
| A refusal for a private dataset took longer than for none | More was read before refusing, so names of private datasets could be guessed by timing.                                                                                                                                                                         | B: records are read only after permission. Measured in a test run: about 0.2 to 0.29 ms for private, 0.2 to 0.28 ms for missing.             |
| An upload could replace a published file                  | Where the bucket doesn't check hashes (multipart, some providers), a publishing token could put other bytes at a key already in use.                                                                                                                            | B: `409 KeyTaken` unless the file there is confirmed the same.                                                                               |
| A token for one dataset could publish another's files     | A manifest could name any key in Igloo's own folder, including a private dataset's file.                                                                                                                                                                        | B: only the file's own content address, or `igloo/v1/files/`.                                                                                |
| Uploads off left gaps                                     | In many-account mode, non-admins could still edit a dataset's details, change the instance's profile and start a rebuild.                                                                                                                                       | A: refused. The test goes through every changing route the server has, with forged admin headers, and fails when a new one isn't classified. |
| The setup code's limit locked out the owner               | Ten wrong guesses by a stranger stopped the owner from claiming.                                                                                                                                                                                                | B: ten per caller, 100 in all, per ten minutes.                                                                                              |
| A changed `IGLOO_SECRET` broke sign-in                    | The old signing key couldn't be decrypted, and nobody could sign in.                                                                                                                                                                                            | B: a new key and a warning in the log; people sign in again.                                                                                 |
| Strangers could fill the main site's index                | Any account could have as many datasets and versions indexed as an approved one.                                                                                                                                                                                | C: 10 datasets and 20 versions each until approved, 2,000 waiting accounts, 256 KiB per record.                                              |
| Known holes in dependencies                               | `bun audit` listed 59 advisories in what the servers ship, among them XSS in Svelte's server rendering (error boundaries, spread attributes), denial of service in `devalue` and Hono middleware skipped for some paths. None was shown to be exploitable here. | D: Hono, Svelte, SvelteKit, devalue, zod, Vite and others updated in `bun.lock` (no test).                                                   |

### Low

All B unless marked.

- The console's pages had a weak Content-Security-Policy. Now a full one, with HSTS, `nosniff` and
  `frame-ancestors`.
- Session cookies lacked the `__Host-` prefix on `https`.
- Text from another server's error could add lines to the log. Now one line, 1,000 characters at most.
- Listing records from a PDS had no end. Now at most 200,000
  (tested for private datasets' lists; no test for the public ones).
- Many large manifests at once could use up memory. They now share a byte allowance.
- Strangers' requests could push real readers out of the gate log. The two are now kept apart.
- Every page view could cause a handle lookup. Now cached for five minutes (no test).
- Some personal answers (`/login`, `/oauth/`, `/api/admin/`) didn't say `no-store`.
- `did:web` names with ports, paths or encoded characters are refused.
- A link can't last more than an hour, whatever the setting.
- Making a bucket public (`IGLOO_S3_PUBLIC_URL`) while private datasets are in it now shows a warning
  that says how many (D).

## Open

| Severity | Finding                                                                                                                                                                                                                               | What to do                                                                                                                                                                      |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Medium   | **A README can still hang its reader's own tab**, on the main site and in the console. The parser is the one in `packages/ui/src/markdown.ts`, which this review didn't change.                                                       | Limit the input before parsing, use a parser without the problem, or parse in a worker with a time limit. Slow inputs: repeats of `[a](`, `*a ` and `**a_`; nested `> ` throws. |
| Medium   | **The terms are a draft.** No lawyer has read them.                                                                                                                                                                                   | Have them read before uploads are turned on for others.                                                                                                                         |
| Low      | Private files stay readable by address if the bucket is made public later. The console warns; it can't undo it.                                                                                                                       | Move them to a private bucket.                                                                                                                                                  |
| Low      | A slow PDS can delay the main site's queue: four workers, no limit for all callers together. Nothing is lost.                                                                                                                         | Limit the time per host if it happens.                                                                                                                                          |
| Low      | Advisories remain in development tools (the local test PDS, Miniflare, esbuild) and one in zod 3, which the AT Protocol libraries still need. The zod one concerns large collections; what those libraries parse is capped at 12 MiB. | Update when they do.                                                                                                                                                            |

## Accepted

- **DNS rebinding.** A name may resolve to a public address when checked and a private one when
  used. The connection is `https`, so the private host would need a valid certificate for that name.
- **A publishing token is trusted with the bucket.** Publishing files where they already are is a
  feature, so a token holder can publish any key they can name outside Igloo's folder, and learn
  whether it exists. Give tokens only to tools you trust, for single datasets.
- **The server doesn't check the hash of a large multipart file**, nor of an outboard sent without
  one. That would mean reading every byte. Readers check, and refuse a file that doesn't match.
- **A PDS on a private network is refused** unless `IGLOO_TRUSTED_ORIGINS` names it.
- **`?stream=1` sends file bytes through the instance** for anyone who may read the file. The spec
  asks for it. Requests are limited, bytes are not.
- **In many-account mode one can tell which accounts publish there.** Their public datasets show it.
- **The main site shows a signed-in reader their handle without verifying it**, only to themselves.
- **Mirrors aren't checked when added.** They are hints, and readers check the hash.
- **Behind a proxy that isn't named, all callers share one allowance**, ten times larger, so one
  caller can use it up. Setting `IGLOO_CLIENT_IP_HEADER` fixes that.

## Checked, no change needed

- **Gate:** only files in a published manifest, checked against its hash, owner, dataset and version;
  drafts, other owners and private datasets are refused with the same answer everywhere, and the
  listing on `/` has public datasets only. Replayed tokens and tokens for another space are refused.
  The PDS too answers the same for a private space and none. Manifests are limited to 64 MiB and deep
  or `__proto__` JSON does nothing. File names can't add headers or leave the connection's folder.
- **Console:** the session and the console's own `Origin` are required on every changing route (a
  test goes through all of them). Tokens are stored as hashes, OAuth sessions encrypted, and scopes
  and datasets checked on each tool route. The update check and AI drafts go to fixed addresses.
- **Main site:** record text is escaped in pages, admin pages and MCP answers, which mark it as
  untrusted. Admin rights are checked on each page and again on each action, and SvelteKit checks the
  origin. Reports have fixed reasons and limits. Avatars come only from Bluesky's CDN. Sign-in
  returns only to the site itself. Notify calls only cause a re-fetch, and are limited.
- **Storage:** a link is for one key and one method, uploads for one size, keys can't leave the
  connection's folder, and errors never carry the provider's text, a key or a signature.
