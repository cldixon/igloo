<script lang="ts">
  import { Section } from "@igloo/ui";

  let { data } = $props();
</script>

<svelte:head><title>Content policy · igloo</title></svelte:head>

<div class="grid max-w-reading gap-8">
  <div class="grid gap-2">
    <h1 class="text-page font-semibold">Content policy</h1>
    <p>
      This site is an index. Publishers keep their files on their own storage and are responsible
      for them. This site decides only what it lists.
    </p>
  </div>

  <Section title="What isn't listed">
    <ul class="grid list-disc gap-1 pl-5">
      <li>Anything illegal, including any sexual content involving minors.</li>
      <li>Personal information published without the consent or right to publish it.</li>
      <li>Data the publisher has no right to share.</li>
      <li>Malware, spam, and datasets that pretend to be something or someone they aren't.</li>
      <li>Harassment, or data collected to target people.</li>
    </ul>
  </Section>

  <Section title="How it works">
    <p>
      Each publisher is looked at once before their datasets appear. After that, datasets appear on
      their own, and anything reported is looked at by a person. A dataset can be hidden, or a
      publisher blocked. Each decision is recorded privately with its reason.
    </p>
  </Section>

  <Section title="What hiding means" id="hiding">
    <p>
      Hiding removes a dataset from this site's pages, search, API and MCP. It does not delete
      anything: this site never had the files. The owner still has them, their public record is
      still on the network, and anyone who knows the name can still load the dataset from its owner.
    </p>
    <p>
      To have the data itself taken down, contact its publisher, or whoever hosts the address shown
      under Locations on the dataset's page.
    </p>
    <p>
      If you delete your own record, your dataset is removed from this site shortly after, usually
      within seconds.
    </p>
  </Section>

  <Section title="Pictures">
    <p>
      Images in READMEs are shown as links, so reading a page doesn't contact servers its author
      chose. Profile pictures are the one exception. They load from Bluesky's image service.
    </p>
  </Section>

  <Section title="Reporting">
    <p>
      Every dataset and publisher page has a report link.
      {#if data.email}You can also write to <a href="mailto:{data.email}">{data.email}</a>.{/if}
    </p>
  </Section>
</div>
