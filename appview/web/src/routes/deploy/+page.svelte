<script lang="ts">
  import { Band, Button, PageHeader, Section, Steps } from "@igloo/ui";
</script>

<svelte:head><title>Publish a dataset · igloo</title></svelte:head>

<Band aurora>
  <PageHeader
    title="Publish a dataset"
    description="You publish from your own instance: one small container you run, connected to your own storage. This site has no uploads. It lists what instances announce, and the files stay with you."
  />
</Band>

<div class="grid gap-14">
  <Section title="How it goes">
    <Steps
      steps={[
        {
          title: "Deploy an instance",
          text: "The repository has the steps for each platform.",
        },
        {
          title: "Claim it",
          text: "Open it, sign in with your handle and enter the setup code. It is yours from then on.",
        },
        {
          title: "Publish",
          text: "Add files, describe them, press publish. The dataset can be loaded by name straight away.",
        },
      ]}
    />
    <div class="pt-3">
      <Button href="https://github.com/cldixon/igloo" variant="primary">Get the repository</Button>
    </div>
  </Section>

  <div class="grid gap-x-16 gap-y-12 lg:grid-cols-2">
    <Section title="You need">
      <ul class="grid list-disc gap-2 pl-5">
        <li>
          Somewhere to run a container with a small disk, such as Railway or your own machine.
        </li>
        <li>An S3-compatible bucket: AWS S3, Cloudflare R2, Backblaze B2 and others.</li>
        <li>An AT Protocol account, such as a Bluesky one. It becomes the owner.</li>
      </ul>
    </Section>

    <Section title="Appearing on this site">
      <p>
        The first time you publish, someone here looks at your account before your datasets are
        listed. That happens once. Until then, everything still works for anyone you give the name
        to.
      </p>
      <p>
        <a href="/account">Sign in</a> to see where that stands, and read the
        <a href="/policy">content policy</a>.
      </p>
    </Section>
  </div>
</div>
