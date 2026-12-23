import { redirect } from "@sveltejs/kit";
import type { PageServerLoad } from "./$types";

const PROBLEMS: Record<string, string> = {
  handle: "That isn't a handle. It looks like you.bsky.social or example.com.",
  authorize: "Couldn't start signing in with that handle. Check it and try again.",
  callback: "Signing in didn't finish. Try again.",
  busy: "Too many tries. Wait a few minutes.",
};

/** The form posts to /login, which the API answers. */
export const load: PageServerLoad = async ({ locals, url }) => {
  if (locals.viewer) redirect(303, "/account");
  const error = url.searchParams.get("error");
  return {
    handle: url.searchParams.get("handle") ?? "",
    error: error ? (PROBLEMS[error] ?? "Signing in failed.") : null,
  };
};
