<script lang="ts">
  import { Section } from "@igloo/ui";
</script>

<svelte:head><title>Publish a dataset · igloo</title></svelte:head>

<div class="grid max-w-reading gap-8">
  <div class="grid gap-2">
    <h1 class="text-page font-semibold">Publish a dataset</h1>
    <p>
      You publish from your own instance: one small container you run, connected to your own
      storage. This site has no uploads. It lists what instances announce, and the files stay with
      you.
    </p>
  </div>

  <Section title="You need">
    <ul class="grid list-disc gap-1 pl-5">
      <li>Somewhere to run a container with a small disk, such as Railway or your own machine.</li>
      <li>An S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2 and others.</li>
      <li>An AT Protocol account, such as a Bluesky one. It becomes the owner.</li>
    </ul>
  </Section>

  <Section title="Then">
    <ol class="grid list-decimal gap-2 pl-5">
      <li>
        Deploy an instance. <a href="https://github.com/cldixon/igloo">The repository</a> has the steps
        for each platform.
      </li>
      <li>Open it, sign in with your handle and claim it with the setup code.</li>
      <li>Publish. The dataset can be loaded by name straight away.</li>
    </ol>
  </Section>

  <Section title="Appearing on this site">
    <p>
      The first time you publish, someone here looks at your account before your datasets are
      listed. That happens once. Until then, everything still works for anyone you give the name to.
    </p>
    <p>
      <a href="/account">Sign in</a> to see where that stands, and read the
      <a href="/policy">content policy</a>.
    </p>
  </Section>
</div>
