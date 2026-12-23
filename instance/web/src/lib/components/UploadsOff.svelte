<script lang="ts">
  import { Notice } from "@igloo/ui";
  import type { Status } from "@igloo/shared";

  /** Why nothing can be uploaded or published here, once, instead of the forms that would. */
  let { status }: { status: Status } = $props();
</script>

{#if !status.account?.uploads}
  <Notice title="Uploads to this site are switched off">
    Publish from your own instance. What is already here can still be looked at.
  </Notice>
{:else if status.account.readOnly}
  <Notice title="This instance only reads its bucket">
    <p>
      Its key can't write, so nothing can be uploaded or published from this page. Publish with the
      igloo command and a key of yours that can write; the files stay where they are:
    </p>
    <pre
      class="mt-1 overflow-x-auto bg-sunken p-2 data">igloo publish s3://bucket/folder --as {status
        .account.handle ?? status.account.did}/name</pre>
  </Notice>
{/if}
