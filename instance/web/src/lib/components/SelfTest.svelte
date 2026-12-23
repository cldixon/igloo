<script lang="ts">
  import { Button, Checklist, Loading, Notice } from "@igloo/ui";
  import type { SelfTestResult } from "@igloo/shared";
  import { onMount } from "svelte";
  import { selfTest } from "$lib/api";
  import { explainChecks } from "$lib/text";
  import { instance } from "$lib/instance.svelte";
  import Problem from "./Problem.svelte";

  /** Runs the instance's checks of itself, and explains them. */
  let { auto = false, running = $bindable(false) }: { auto?: boolean; running?: boolean } =
    $props();

  let result = $state<SelfTestResult | null>(null);
  let error = $state<unknown>(null);

  async function run() {
    running = true;
    error = null;
    result = null;
    try {
      result = await selfTest();
    } catch (e) {
      error = e;
    }
    running = false;
  }
  onMount(() => {
    if (auto) void run();
  });

  let failed = $derived(result?.checks.filter((c) => c.status === "fail") ?? []);
  let onlyUploads = $derived(failed.length === 1 && failed[0]!.name === "browser-uploads");
  let egress = $derived(instance.warning("s3-egress"));
</script>

<div class="grid gap-4">
  {#if running}
    <Loading
      label="Testing: writing, reading and deleting a small file, and asking for private data as a stranger…"
    />
  {/if}
  <Problem {error} title="The self-test couldn't run" />
  {#if result}
    {#if result.ok}
      <Notice tone="success" title="Everything works" />
    {:else if onlyUploads}
      <Notice title="Everything works except uploading from this page">
        You can publish with the igloo command as it is. To upload here, add the CORS rule below to
        your bucket and test again.
      </Notice>
    {:else}
      <Notice
        tone="error"
        title={failed.length === 1 ? "One check failed" : `${failed.length} checks failed`}
      >
        Fix what is marked below, then test again. Publishing may not work until then.
      </Notice>
    {/if}
    <Checklist items={explainChecks(result.checks)} />
    {#if egress}<Notice title="Downloads will cost you money">{egress.message}</Notice>{/if}
  {/if}
  <div>
    <Button onclick={run} disabled={running}
      >{running ? "Testing…" : result || error ? "Test again" : "Run the self-test"}</Button
    >
  </div>
</div>
