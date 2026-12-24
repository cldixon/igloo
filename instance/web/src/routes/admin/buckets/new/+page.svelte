<script lang="ts">
  import type { CheckResult, Provider } from "@igloo/api";
  import {
    Breadcrumbs,
    Button,
    Checklist,
    CodeBlock,
    Field,
    PageHeader,
    PasswordInput,
  } from "@igloo/ui";
  import { tick } from "svelte";
  import { checkConnection, createBucket, listBuckets } from "$lib/api";
  import FolderPicker from "$lib/components/FolderPicker.svelte";
  import PasteBox from "$lib/components/PasteBox.svelte";
  import Problem from "$lib/components/Problem.svelte";
  import Step from "$lib/components/Step.svelte";
  import { ApiError } from "$lib/errors";
  import type { Found } from "$lib/paste";
  import {
    PROVIDERS,
    choose,
    emptyForm,
    problems,
    provider,
    readOnlyPolicy,
    tidy,
    toConnection,
    toForm,
    type Form,
    type PasteAnswer,
  } from "$lib/providers";
  import { checklist } from "$lib/steps";
  import { toSlug, unused } from "$lib/text";

  let picked = $state<Provider | null>(null);
  let p = $derived(picked && provider(picked));
  /** Only ever here and in the check and save requests, and emptied once saved. */
  let form = $state<Form>(emptyForm());

  let said = $state<PasteAnswer>(null);
  let tried = $state(false);
  let wrong = $derived(p && tried ? problems(p, form) : {});
  let checking = $state(false);
  let check = $state<CheckResult | null>(null);
  let error = $state<unknown>(null);
  /** The saved connection's name. From then on there are only folders to choose. */
  let saved = $state<{ name: string; bucket: string } | null>(null);

  let offered = $derived(check && !saved ? (check.buckets ?? []) : []);

  function pick(id: Provider) {
    picked = id;
    changed();
  }
  function changed() {
    check = null;
    error = null;
  }
  async function found(what: Found) {
    const first = !picked;
    picked = choose(picked, what);
    Object.assign(form, toForm(what));
    changed();
    if (!first || !picked) return;
    // The box that was pasted into has moved to step 3.
    await tick();
    document.getElementById("step-3")?.focus();
  }

  async function connect(event?: SubmitEvent) {
    event?.preventDefault();
    if (!p || checking) return;
    form = tidy(form);
    tried = true;
    const [first] = Object.keys(problems(p, form));
    if (first) {
      await tick();
      document.querySelector<HTMLElement>(`[name="${first}"]`)?.focus();
      return;
    }
    changed();
    checking = true;
    try {
      let connection = toConnection(p, form);
      let result = await checkConnection(connection);
      // It was in the address, or there is only one it could be.
      const only =
        result.use.bucket ?? (result.buckets?.length === 1 ? result.buckets[0] : undefined);
      if (!connection.bucket && only) {
        form.bucket = only;
        connection = toConnection(p, form);
        result = await checkConnection(connection);
      }
      check = result;
      if (result.ok && connection.bucket) {
        const { endpoint, region } = result.use;
        const { buckets } = await listBuckets();
        const name = unused(
          toSlug(connection.bucket) || "bucket",
          // An instance keeps "default" for a bucket set from outside.
          ["default", ...buckets.map((b) => b.name)],
        );
        await createBucket({
          ...connection,
          ...(endpoint && { endpoint }),
          region,
          bucket: connection.bucket,
          name,
        });
        saved = { name, bucket: connection.bucket };
        form = emptyForm();
        await tick();
        document.getElementById("step-4")?.focus();
      }
    } catch (e) {
      if (e instanceof ApiError && e.body.check) check = e.body.check;
      else error = e;
    }
    checking = false;
  }

  /** The names a provider's page uses are between stars. */
  const words = (text: string) => text.split("*");
</script>

<svelte:head><title>Connect a bucket</title></svelte:head>

<PageHeader
  title="Connect a bucket"
  description="Igloo only reads from it. Nothing in your bucket is copied, moved or changed."
>
  {#snippet crumbs()}<Breadcrumbs
      items={[{ label: "buckets", href: "/admin/buckets" }, { label: "connect" }]}
    />{/snippet}
</PageHeader>

<div class="max-w-reading">
  <Step n={1} title="Where is it?" done={saved && p ? p.name : undefined}>
    <div
      role="radiogroup"
      aria-label="Storage provider"
      class="grid grid-cols-2 gap-2 sm:grid-cols-3"
    >
      {#each PROVIDERS as option (option.id)}
        <label
          class="flex cursor-pointer items-center rounded-panel border px-4 py-3 text-meta font-medium has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-(--focus) {picked ===
          option.id
            ? 'border-primary bg-sunken'
            : 'border-line-soft hover:border-edge hover:bg-sunken/50'}"
        >
          <input
            type="radio"
            name="provider"
            class="sr-only"
            value={option.id}
            checked={picked === option.id}
            onchange={() => pick(option.id)}
          />
          {option.name}
        </label>
      {/each}
    </div>
    {#if !p}
      <p class="text-meta text-muted">
        Already have a key? Paste it here, and Igloo works out where it belongs.
      </p>
      <PasteBox onfound={found} bind:said />
    {/if}
  </Step>

  {#if p}
    <Step
      n={2}
      title="Make a key that can only read"
      done={saved ? "You can withdraw it at your provider at any time." : undefined}
    >
      <ol class="grid list-decimal gap-2 pl-5 marker:text-muted">
        {#each p.steps as step (step)}
          <li class="pl-1">
            {#each words(step) as part, i (i)}{#if i % 2}<strong class="font-semibold"
                  >{part}</strong
                >{:else}{part}{/if}{/each}
          </li>
        {/each}
      </ol>
      {#if p.link}
        <p>
          <a href={p.link.href} target="_blank" rel="noopener noreferrer">{p.link.label} ↗</a>
        </p>
      {/if}
      {#if p.policy}
        <Field label="Your bucket's name, for the policy">
          <input
            class="input data"
            bind:value={form.bucket}
            oninput={changed}
            autocomplete="off"
            autocapitalize="none"
            spellcheck="false"
          />
        </Field>
        <CodeBlock label="Policy" code={readOnlyPolicy(form.bucket.trim())} />
      {/if}
    </Step>

    <Step n={3} title="Enter the key" done={saved ? `Connected to ${saved.bucket}` : undefined}>
      <PasteBox onfound={found} bind:said />
      <form
        class="grid gap-5"
        onsubmit={connect}
        oninput={changed}
        novalidate
        autocomplete="off"
        data-testid="connection"
      >
        {#if p.asks.includes("account")}
          <div class="grid gap-5 sm:grid-cols-[minmax(0,1fr)_13rem]">
            <Field
              label="Account ID"
              hint="It is on the R2 page, and in the endpoint before .r2.cloudflarestorage.com."
              error={wrong.account}
            >
              <input
                class="input data"
                name="account"
                bind:value={form.account}
                autocapitalize="none"
                spellcheck="false"
              />
            </Field>
            <Field label="Bucket's jurisdiction">
              <select class="input" name="jurisdiction" bind:value={form.jurisdiction}>
                <option value="">Default</option>
                <option value="eu">European Union</option>
                <option value="us">United States</option>
                <option value="fedramp">FedRAMP</option>
              </select>
            </Field>
          </div>
        {/if}
        {#if p.asks.includes("endpoint")}
          <Field label="Endpoint" hint={p.endpointHint} error={wrong.endpoint}>
            <input
              class="input data"
              name="endpoint"
              bind:value={form.endpoint}
              placeholder={p.endpoint ?? p.endpointExample}
              inputmode="url"
              autocapitalize="none"
              spellcheck="false"
            />
          </Field>
        {/if}
        <div class="grid items-start gap-5 {p.asks.includes('region') ? 'sm:grid-cols-2' : ''}">
          <Field
            label="Bucket"
            hint="If you leave it empty, Igloo asks the key which ones it can see."
          >
            <input
              class="input data"
              name="bucket"
              bind:value={form.bucket}
              autocapitalize="none"
              spellcheck="false"
            />
          </Field>
          {#if p.asks.includes("region")}
            <Field label="Region" hint={p.regionHint} error={wrong.region}>
              <input
                class="input data"
                name="region"
                bind:value={form.region}
                autocapitalize="none"
                spellcheck="false"
              />
            </Field>
          {/if}
        </div>
        <Field label={p.keyLabel ?? "Access key ID"} error={wrong.accessKeyId}>
          <input
            class="input data"
            name="accessKeyId"
            bind:value={form.accessKeyId}
            autocapitalize="none"
            spellcheck="false"
          />
        </Field>
        <Field
          label={p.secretLabel ?? "Secret access key"}
          hint="It is stored encrypted on this instance, and never shown again."
          error={wrong.secretAccessKey}
        >
          <PasswordInput
            name="secretAccessKey"
            bind:value={form.secretAccessKey}
            autocomplete="new-password"
          />
        </Field>
        <details class="text-meta" open={!!form.prefix}>
          <summary class="justify-self-start text-muted hover:text-fg">Use only one folder</summary>
          <div class="pt-3">
            <Field
              label="Folder"
              hint="Igloo then sees nothing outside this folder. Leave it empty for the whole bucket."
            >
              <input
                class="input data"
                name="prefix"
                bind:value={form.prefix}
                placeholder="datasets/"
                autocapitalize="none"
                spellcheck="false"
              />
            </Field>
          </div>
        </details>
        <div>
          <Button type="submit" variant="primary" disabled={checking}
            >{checking
              ? "Checking…"
              : check && !check.ok
                ? "Try again"
                : "Check and connect"}</Button
          >
        </div>
      </form>
      <div role="status" class="grid gap-5">
        {#if checking || check}<Checklist items={checklist(check)} />{/if}
        {#if offered.length > 0}
          <div class="grid gap-2" data-testid="buckets">
            <p class="font-medium">Which bucket?</p>
            <div class="flex flex-wrap gap-2">
              {#each offered as name (name)}
                <Button
                  size="sm"
                  onclick={() => {
                    form.bucket = name;
                    void connect();
                  }}><span class="data">{name}</span></Button
                >
              {/each}
            </div>
          </div>
        {/if}
      </div>
      <Problem {error} />
    </Step>
  {/if}

  {#if saved}
    {#if check}<div class="pb-10 pl-11 sm:pl-13"><Checklist items={checklist(check)} /></div>{/if}
    <Step n={4} title="Choose your datasets">
      <p class="text-muted">
        Each folder you tick becomes a dataset. Rename any of them first if you like.
      </p>
      <FolderPicker bucket={saved.name} />
      <p class="text-meta">
        <a href="/admin">Go to your datasets</a>
      </p>
    </Step>
  {/if}
</div>
