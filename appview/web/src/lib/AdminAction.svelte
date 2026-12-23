<script lang="ts">
  import { Button } from "@igloo/ui";

  /** One moderation decision: a reason and a button, as a plain form. */
  let {
    action,
    label,
    fields = {},
    reason = "optional",
  }: {
    action: string;
    label: string;
    fields?: Record<string, string>;
    reason?: "required" | "optional" | "none";
  } = $props();
</script>

<form method="post" action="?/{action}" class="flex flex-wrap items-center gap-2">
  {#each Object.entries(fields) as [name, value] (name)}
    <input type="hidden" {name} {value} />
  {/each}
  {#if reason !== "none"}
    <input
      class="input max-w-60"
      name="reason"
      maxlength="1000"
      placeholder={reason === "required" ? "reason" : "reason (optional)"}
      aria-label="Reason for {label.toLowerCase()}"
      required={reason === "required"}
    />
  {/if}
  <Button type="submit" size="sm">{label}</Button>
</form>
