import type { InstanceDetail, Warning } from "@igloo/shared";
import { explain, getInstance } from "./api.ts";

/**
 * What the server says about itself and the account, shared by the console's
 * pages. It asks the account's PDS, so it can come a second after the page.
 */
class Instance {
  detail = $state<InstanceDetail | null>(null);
  error = $state<string | null>(null);

  async load() {
    try {
      this.detail = await getInstance();
      this.error = null;
    } catch (error) {
      this.error = explain(error);
    }
  }

  clear() {
    this.detail = null;
    this.error = null;
  }

  warning(code: Warning["code"]): Warning | undefined {
    return this.detail?.warnings.find((w) => w.code === code);
  }
}

export const instance = new Instance();
