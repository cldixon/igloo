<script lang="ts">
  import { SignInForm } from "@igloo/ui";

  let { data } = $props();
</script>

<svelte:head><title>Sign in · igloo</title></svelte:head>

<div class="grid max-w-form gap-4">
  <h1 class="text-page font-semibold">Sign in</h1>
  <p>
    You only need this to see whether your own datasets are listed here. Searching and loading need
    no account.
  </p>
  <SignInForm action="/login" handle={data.handle} error={data.error}>
    {#snippet note()}
      Uses your AT Protocol account. Igloo learns who you are, and can't read or change anything in
      the account.
    {/snippet}
  </SignInForm>
</div>
