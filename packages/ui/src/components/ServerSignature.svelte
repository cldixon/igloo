<script lang="ts">
  /** The AutoIndex nod: "igloo/0.3 Server at data.example.com Port 443". */
  let { url, version }: { url: URL; version: string } = $props();
  let port = $derived(url.port || (url.protocol === "https:" ? "443" : "80"));
</script>

<p class="data text-muted">igloo/{version} Server at {url.hostname} Port {port}</p>
