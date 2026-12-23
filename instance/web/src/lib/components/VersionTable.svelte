<script lang="ts">
  import { CopyButton, formatBytes, formatDate } from "@igloo/ui";
  import type { VersionRecord } from "@igloo/shared";

  /** Every version that was published, newest first. */
  let {
    versions,
    href,
  }: {
    versions: { record: VersionRecord; pinned: string }[];
    href: (version: number) => string;
  } = $props();
</script>

<div class="table-scroll">
  <table class="table">
    <thead>
      <tr>
        <th scope="col">version</th>
        <th scope="col">published</th>
        <th scope="col" class="num">files</th>
        <th scope="col" class="num">size</th>
        <th scope="col" class="num">rows</th>
        <th scope="col">pinned name</th>
        <th scope="col">note</th>
      </tr>
    </thead>
    <tbody>
      {#each versions as { record: v, pinned }, i (v.version)}
        <tr>
          <td class="data nowrap"
            ><a href={href(v.version)}>{v.version}</a>{i === 0 ? " (latest)" : ""}</td
          >
          <td class="data nowrap">{formatDate(v.createdAt)}</td>
          <td class="num data">{v.files.toLocaleString("en-US")}</td>
          <td class="num data">{formatBytes(v.bytes)}</td>
          <td class="num data">{v.rows?.toLocaleString("en-US") ?? "-"}</td>
          <td class="nowrap" title={pinned}><CopyButton value={pinned} /></td>
          <td class="min-w-40 break-words">{v.note ?? ""}</td>
        </tr>
      {/each}
    </tbody>
  </table>
</div>
