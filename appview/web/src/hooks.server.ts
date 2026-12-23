import { error, redirect, type Handle } from "@sveltejs/kit";
import { WEB_SESSION_COOKIE } from "@igloo/platform/web-sessions";

export const handle: Handle = async ({ event, resolve }) => {
  const { site } = event.platform!;
  event.locals.site = site;
  event.locals.viewer = await site.auth.viewer(event.cookies.get(WEB_SESSION_COOKIE));

  // One check for every admin page, its data and its forms. The moderation
  // code checks again before it changes anything.
  if (event.route.id?.startsWith("/admin")) {
    if (!event.locals.viewer) redirect(303, "/login");
    if (!event.locals.viewer.admin) error(404, "Not found");
  }

  const response = await resolve(event);
  // Pages show who is signed in, so they must never be shared.
  if (!response.headers.has("cache-control")) {
    response.headers.set("cache-control", "private, no-store");
  }
  return response;
};
