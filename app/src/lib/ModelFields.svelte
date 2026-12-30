<script lang="ts">
  import { post, explain, Problem, type Model } from './client';

  let { draft = $bindable(), checked = $bindable(), busy = $bindable(), onedit }: {
    draft: Model; checked: Model | null; busy: boolean;
    onedit?: (model: Model) => void;
  } = $props();

  let error = $state('');
  let probeButton: HTMLButtonElement;
  const tooLong = $derived(draft.endpoint.length > 2048 || draft.name.length > 128);

  $effect(() => {
    if (error && !busy) probeButton?.focus();
  });
  // The preview accepts the most recent successful connection check for ten minutes.
  $effect(() => {
    if (!checked) return;
    const timer = setTimeout(() => {
      checked = null;
      error = '上次试连已超过 10 分钟，请重新试连。';
    }, 10 * 60_000);
    return () => clearTimeout(timer);
  });
  function invalidate() {
    checked = null;
    error = '';
  }
  function update(key: keyof Model, value: string) {
    draft[key] = value;
    invalidate();
    onedit?.(draft);
  }

  async function probe() {
    if (busy || tooLong) return;
    const model = { endpoint: draft.endpoint.trim(), name: draft.name.trim() };
    invalidate();
    busy = true;
    try {
      const value = await post<{ ok: boolean }>('probe', model);
      if (!value.ok) throw new Problem('没有收到有效的模型回复。');
      checked = model;
    } catch (e) {
      error = explain(e);
    } finally {
      busy = false;
    }
  }
</script>

<div class="model">
  <label>服务地址
    <input type="url" placeholder="http://127.0.0.1:8080/v1/chat/completions"
      autocomplete="off" spellcheck="false" autocapitalize="none" disabled={busy}
      value={draft.endpoint} oninput={e => update('endpoint', e.currentTarget.value)} />
  </label>
  <label>模型名称
    <input placeholder="填写服务中可用的模型名"
      autocomplete="off" spellcheck="false" autocapitalize="none" disabled={busy}
      value={draft.name} oninput={e => update('name', e.currentTarget.value)} />
  </label>
  <div class="row probe">
    <button class="link" bind:this={probeButton} disabled={busy || tooLong || !draft.name.trim() || !draft.endpoint.trim()} onclick={probe}>
      {busy ? '试连中……' : '试连'}
    </button>
    {#if tooLong}<span role="alert">地址最多 2048 字，模型名最多 128 字。原文未截断。</span>
    {:else if error}<span role="alert">{error} 试连未通过，设置未改变。</span>
    {:else if checked}<span class="soft" role="status">试连成功，尚未保存。{onedit ? '请点「保存模型」。' : '创建角色时一并保存。'}</span>
    {:else}<span class="faint">仅限本机回环地址，请勿填写密钥。</span>{/if}
  </div>
</div>

<style>
  .model { margin-top: 22px; }
  .probe { margin-top: 14px; gap: 8px 18px; font-size: 14px; }
  .probe span { flex: 1 1 170px; }
</style>
