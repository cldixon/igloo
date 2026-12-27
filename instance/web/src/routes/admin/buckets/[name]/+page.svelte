<script lang="ts">
  import { goto } from "$app/navigation";
  import { page } from "$app/state";
  import type { Bucket, CheckResult } from "@igloo/api";
  import {
    Badge,
    Breadcrumbs,
    Button,
    Checklist,
    CodeBlock,
    EmptyState,
    Facts,
    Field,
    Loading,
    Notice,
    PageHeader,
    Section,
    TabNav,
    formatDate,
    plural,
    timeAgo,
  } from "@igloo/ui";
  import { checkBucket, forgetBucket, listBuckets, updateBucket } from "$lib/api";
  import BucketBrowser from "$lib/components/BucketBrowser.svelte";
  import ConfirmDialog from "$lib/components/ConfirmDialog.svelte";
  import FolderPicker from "$lib/components/FolderPicker.svelte";
  import KeyFields from "$lib/components/KeyFields.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import { ApiError } from "$lib/errors";
  import { asConfig, provider } from "$lib/providers";
  import { checklist } from "$lib/steps";

  let name = $derived(page.params.name!);
  let bucket = $state<Bucket | null>(null);
  let missing = $state(false);
  let error = $state<unknown>(null);

  async function load() {
    try {
      const { buckets } = await listBuckets();
      bucket = buckets.find((b) => b.name === name) ?? null;
      missing = !bucket;
      error = null;
    } catch (e) {
      error = e;
    }
  }
  $effect(() => {
    void name;
    void load();
  });

  const TABS = [
    { id: "folders", label: "Suggested folders", href: "?" },
    { id: "browse", label: "Browse", href: "?tab=browse" },
    { id: "connection", label: "Connection", href: "?tab=connection" },
  ];
  let tab = $derived(TABS.find((t) => t.id === page.url.searchParams.get("tab"))?.id ?? "folders");

  let checking = $state(false);
  let check = $state<CheckResult | null>(null);
  let checkError = $state<unknown>(null);
  async function checkAgain() {
    checking = true;
    check = null;
    checkError = null;
    try {
      check = await checkBucket(name);
      await load();
    } catch (e) {
      if (e instanceof ApiError && e.body.check) check = e.body.check;
      else checkError = e;
    }
    checking = false;
  }

  let asking = $state<"name" | "key" | "write" | "read" | "delivery" | "forget" | null>(null);
  let newName = $state("");
  let accessKeyId = $state("");
  let secretAccessKey = $state("");
  /** What the server found wrong with a change it didn't save. */
  let refused = $state<CheckResult | null>(null);
  $effect(() => {
    if (asking) return;
    accessKeyId = "";
    secretAccessKey = "";
    refused = null;
  });

  async function change(to: Parameters<typeof updateBucket>[1]) {
    refused = null;
    const key = accessKeyId.trim() && { accessKeyId: accessKeyId.trim(), secretAccessKey };
    try {
      await updateBucket(name, { ...to, ...(key || {}) });
    } catch (e) {
      if (e instanceof ApiError && e.body.check) refused = e.body.check;
      throw e;
    }
    if (to.access === "write" && bucket?.endpoint?.startsWith("http:")) {
      // What a page may connect to is settled as it loads, and only covers https by itself.
      location.reload();
      return;
    }
    await load();
    if (to.access === "write" || key) await checkAgain();
  }
  const open = (which: typeof asking) => ({
    get: () => asking === which,
    set: (open: boolean) => {
      if (!open) asking = null;
    },
  });
  const [rename, key, write, read, delivery, forget] = (
    ["name", "key", "write", "read", "delivery", "forget"] as const
  ).map(open) as [Binding, Binding, Binding, Binding, Binding, Binding];
  type Binding = ReturnType<typeof open>;
</script>

<svelte:head><title>{name}</title></svelte:head>

{#snippet refusedSteps()}{#if refused}<Checklist
      items={checklist(refused).filter((i) => i.status !== "skip")}
    />{/if}{/snippet}

<Problem {error} />
{#if missing}
  <EmptyState title="No bucket called {name}">
    It may have been renamed or forgotten.
    {#snippet action()}<Button href="/admin/buckets">See your buckets</Button>{/snippet}
  </EmptyState>
{:else if !bucket}
  {#if !error}<Loading />{/if}
{:else}
  {const b = $derived(bucket)}
  <PageHeader title={b.name}>
    {#snippet crumbs()}<Breadcrumbs
        items={[{ label: "buckets", href: "/admin/buckets" }, { label: b.name }]}
      />{/snippet}
    {#snippet status()}<Badge>{b.access === "read" ? "read-only" : "allows uploads"}</Badge
      >{/snippet}
    {#snippet meta()}{provider(b.provider).name} · {plural(b.datasets, "dataset")}{/snippet}
  </PageHeader>
  {#if b.lastCheck && !b.lastCheck.ok && tab !== "connection"}
    <Notice tone="error" title={b.lastCheck.problem?.message ?? "This bucket can't be read"}>
      {b.lastCheck.problem?.hint}
      {#snippet actions()}<Button size="sm" href="?tab=connection">See the connection</Button
        >{/snippet}
    </Notice>
  {/if}
  <TabNav items={TABS} current={tab} label="Bucket" />

  {#if tab === "folders"}
    <div class="grid max-w-reading gap-5">
      <p class="text-muted">
        These folders hold data files. Tick the ones that should become datasets.
      </p>
      {#key b.name}<FolderPicker bucket={b.name} />{/key}
    </div>
  {:else if tab === "browse"}
    <BucketBrowser bucket={b.name} folder={page.url.searchParams.get("folder") ?? ""} />
  {:else}
    <div class="grid gap-10 lg:grid-cols-[minmax(0,1fr)_21rem] lg:items-start lg:gap-16">
      <div class="grid gap-10">
        <Section title="Is it working?">
          <div class="grid gap-4">
            {#if checking || check}
              <div role="status"><Checklist items={checklist(check, b.access === "write")} /></div>
            {:else if b.lastCheck}
              <p>
                {b.lastCheck.ok
                  ? `Yes. It was checked ${timeAgo(b.lastCheck.at)}.`
                  : `Not when it was checked ${timeAgo(b.lastCheck.at)}. ${b.lastCheck.problem?.message ?? ""}`}
              </p>
              {#if b.lastCheck.problem?.hint}<p class="text-meta text-muted">
                  {b.lastCheck.problem.hint}
                </p>{/if}
            {/if}
            <Problem error={checkError} />
            {#if check?.corsRule}
              <Notice title="Uploads from this page need one more setting">
                Your bucket has rules of its own about which websites may use it. Add this one to
                them at {provider(b.provider).name}, under CORS.
              </Notice>
              <CodeBlock label="CORS rule" code={JSON.stringify(check.corsRule, null, 2)} />
            {/if}
            <div>
              <Button onclick={checkAgain} disabled={checking}
                >{checking ? "Checking…" : "Check again"}</Button
              >
            </div>
          </div>
        </Section>
        {#if b.managed}
          <Notice title="This connection is set where Igloo runs">
            Its settings come from {b.name === "default"
              ? "the IGLOO_S3 variables"
              : "IGLOO_CONFIG"}, so change them there and restart Igloo.
          </Notice>
        {:else}
          <Section title="Name">
            <p class="max-w-reading text-muted">
              Igloo calls it <span class="data text-fg">{b.name}</span>. Only you see this name.
            </p>
            <div>
              <Button
                onclick={() => {
                  newName = b.name;
                  asking = "name";
                }}>Rename it</Button
              >
            </div>
          </Section>
          <Section title="Key">
            <p class="max-w-reading text-muted">
              Igloo uses the key that starts with <span class="data text-fg">{b.keyHint}</span>. If
              you made a new one, put it in place of this one. Your datasets stay as they are.
            </p>
            <div><Button onclick={() => (asking = "key")}>Replace the key</Button></div>
          </Section>
          <Section title="Uploads">
            {#if b.access === "read"}
              <p class="max-w-reading text-muted">
                This connection is read-only, so Igloo never sends anything to the bucket. If you
                want to add files to your datasets from here, you can allow that.
              </p>
              <div><Button onclick={() => (asking = "write")}>Allow uploads</Button></div>
            {:else}
              <p class="max-w-reading text-muted">
                Files can be added to datasets in this bucket. Igloo still never deletes one.
              </p>
              <div><Button onclick={() => (asking = "read")}>Make it read-only</Button></div>
            {/if}
          </Section>
          <Section title="Downloads">
            <p class="max-w-reading text-muted">
              {b.delivery === "redirect"
                ? "People download straight from your storage, through links that work for 5 minutes. If they can't reach it, files can pass through this instance instead."
                : "Files pass through this instance on their way to people. If your storage can be reached from the internet, downloading straight from it is faster."}
            </p>
            <div>
              <Button onclick={() => (asking = "delivery")}
                >{b.delivery === "redirect"
                  ? "Send files through this instance"
                  : "Download straight from storage"}</Button
              >
            </div>
          </Section>
          <Section title="Set it up from a file">
            <p class="max-w-reading text-muted">
              To keep this connection with the rest of your setup, put this in a file, name the file
              in IGLOO_CONFIG, and set the two variables to the key. The next start takes it from
              there, and your datasets stay as they are.
            </p>
            <CodeBlock label="igloo.yaml" code={asConfig(b)} />
          </Section>
          <Section title="Forget this bucket">
            <p class="max-w-reading text-muted">
              Igloo forgets the connection and its key. Your files stay in the bucket.
            </p>
            <div><Button onclick={() => (asking = "forget")}>Forget this bucket</Button></div>
          </Section>
        {/if}
      </div>
      <Facts
        facts={[
          { label: "Provider", value: provider(b.provider).name },
          { label: "Bucket", value: b.bucket },
          ...(b.prefix ? [{ label: "Only this folder", value: b.prefix }] : []),
          ...(b.endpoint ? [{ label: "Endpoint", value: b.endpoint.replace("https://", "") }] : []),
          { label: "Region", value: b.region },
          { label: "Connected", value: formatDate(b.createdAt) },
        ]}
      />
    </div>
  {/if}

  <ConfirmDialog
    bind:open={rename.get, rename.set}
    title="Rename {b.name}"
    action="Rename it"
    onconfirm={async () => {
      const to = newName.trim();
      if (to === name) return;
      await updateBucket(name, { name: to });
      await goto(`/admin/buckets/${to}?tab=connection`);
    }}
  >
    <Field
      label="Name in Igloo"
      hint="Lowercase letters, digits, - and _. Your datasets and their addresses stay as they are."
    >
      <input
        class="input data"
        name="name"
        bind:value={newName}
        autocapitalize="none"
        spellcheck="false"
      />
    </Field>
  </ConfirmDialog>
  <ConfirmDialog
    bind:open={key.get, key.set}
    title="Replace the key"
    action="Check and replace"
    onconfirm={async () => {
      if (!accessKeyId.trim() || !secretAccessKey) throw new Error("Enter both halves of the key.");
      await change({});
    }}
  >
    <p class="text-muted">Igloo checks the new key before it lets go of the old one.</p>
    <KeyFields of={b.provider} bind:accessKeyId bind:secretAccessKey />
    {@render refusedSteps()}
  </ConfirmDialog>
  <ConfirmDialog
    bind:open={write.get, write.set}
    title="Allow uploads to {b.bucket}?"
    action="Check and allow"
    onconfirm={() => change({ access: "write" })}
  >
    <p>
      You will be able to add files to your datasets from here, the command line and with tokens
      that may write. Igloo still never deletes a file.
    </p>
    <p class="text-meta text-muted">
      To see that it works, Igloo adds one empty file under .igloo-check/ and removes it again.
    </p>
    <details>
      <summary class="text-meta">My key can only read. Use another one</summary>
      <div class="grid gap-4 pt-4">
        <KeyFields of={b.provider} bind:accessKeyId bind:secretAccessKey />
      </div>
    </details>
    {@render refusedSteps()}
  </ConfirmDialog>
  <ConfirmDialog
    bind:open={read.get, read.set}
    title="Make this connection read-only?"
    action="Make it read-only"
    onconfirm={() => change({ access: "read" })}
  >
    <p>Files that were uploaded stay. New uploads are refused until you allow them again.</p>
  </ConfirmDialog>
  <ConfirmDialog
    bind:open={delivery.get, delivery.set}
    title={b.delivery === "redirect"
      ? "Send files through this instance?"
      : "Download straight from storage?"}
    action="Change it"
    onconfirm={() => change({ delivery: b.delivery === "redirect" ? "stream" : "redirect" })}
  >
    <p>
      {b.delivery === "redirect"
        ? "Everything people download then counts towards this instance's traffic."
        : "This only works if the people who use your data can reach the storage themselves."}
    </p>
  </ConfirmDialog>
  <ConfirmDialog
    bind:open={forget.get, forget.set}
    title="Forget {b.name}?"
    action={b.datasets > 0 ? `Forget it and ${plural(b.datasets, "dataset")}` : "Forget it"}
    onconfirm={async () => {
      await forgetBucket(name, b.datasets > 0);
      await goto("/admin/buckets");
    }}
  >
    {#if b.datasets > 0}
      <p>
        {plural(b.datasets, "dataset")} from this bucket will be forgotten too, with {b.datasets ===
        1
          ? "its name, description"
          : "their names, descriptions"} and share links. Their addresses stop working.
      </p>
    {/if}
    <p>All files stay in {b.bucket}. You can connect it again later.</p>
  </ConfirmDialog>
{/if}
