/** Where to go after signing in, which leads through another site and back to /admin. */
const KEY = "igloo:after-sign-in";

export const afterSignIn = {
  remember(path: string) {
    // /admin itself may carry ?error= from the last try.
    if (path.startsWith("/admin/")) sessionStorage.setItem(KEY, path);
    else sessionStorage.removeItem(KEY);
  },
  take(): string | null {
    const path = sessionStorage.getItem(KEY);
    sessionStorage.removeItem(KEY);
    return path?.startsWith("/admin/") ? path : null;
  },
};
