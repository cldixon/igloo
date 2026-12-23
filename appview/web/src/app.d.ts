import type { Viewer } from "$server/auth.ts";
import type { PagesPlatform } from "$server/pages.ts";

declare global {
  namespace App {
    interface Platform extends PagesPlatform {}
    interface Locals {
      site: PagesPlatform["site"];
      viewer: Viewer;
    }
  }
}

export {};
