<script lang="ts">
  import { Button, Field, Notice } from "@igloo/ui";
  import { REPORT_REASONS } from "$server/reasons.ts";

  let { data, form } = $props();
  let given = $derived(form && "reason" in form ? form : null);
</script>

<svelte:head>
  <title>Report · igloo</title>
  <meta name="robots" content="noindex" />
</svelte:head>

<div class="grid max-w-reading gap-6">
  <div class="grid gap-2">
    <h1 class="text-page font-semibold">
      Report {data.subject.slug ? "a dataset" : "a publisher"}
    </h1>
    <p class="data break-all">{data.subject.name}</p>
  </div>

  {#if form && "sent" in form}
    <Notice tone="success" title="Thank you. Your report was received.">
      A person will read it. <a href="/">Back to the front page</a>
    </Notice>
  {:else}
    <form method="post" class="grid gap-4">
      <Field label="What's wrong?">
        <select class="input" name="reason" required value={given?.reason ?? ""}>
          <option value="" disabled>Choose a reason</option>
          {#each REPORT_REASONS as reason (reason)}<option value={reason}>{reason}</option>{/each}
        </select>
      </Field>
      <Field label="Details" hint="What should we look at, and why?">
        <textarea class="input" name="details" maxlength="4000" rows="6"
          >{given?.details ?? ""}</textarea
        >
      </Field>
      <Field label="Contact (optional)" hint="Only used to follow up on this report.">
        <input class="input" name="contact" maxlength="200" value={given?.contact ?? ""} />
      </Field>
      {#if given}<Notice tone="error">{given.problem}</Notice>{/if}
      <div><Button type="submit" variant="primary">Send report</Button></div>
    </form>
  {/if}

  <p class="text-meta text-muted">
    {#if data.email}You can also write to <a href="mailto:{data.email}">{data.email}</a>.{/if}
    This site can hide a dataset from its pages, but the files stay with their owner:
    <a href="/policy#hiding">what hiding means</a>.
  </p>
</div>
