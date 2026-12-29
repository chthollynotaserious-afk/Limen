<script lang="ts">
  import { post, explain, Problem, type Model } from './client';

  let { draft = $bindable(), checked = $bindable(), busy = $bindable() }: {
    draft: Model; checked: Model | null; busy: boolean;
  } = $props();

  let error = $state('');
  function invalidate() {
    checked = null;
    error = '';
  }

  async function probe() {
    if (busy) return;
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
    <input type="url" maxlength="2048" placeholder="http://127.0.0.1:8080/v1/chat/completions"
      autocomplete="off" spellcheck="false" autocapitalize="none" disabled={busy}
      value={draft.endpoint} oninput={e => { draft.endpoint = e.currentTarget.value; invalidate(); }} />
  </label>
  <label>模型名称
    <input placeholder="填写服务中可用的模型名" maxlength="128"
      autocomplete="off" spellcheck="false" autocapitalize="none" disabled={busy}
      value={draft.name} oninput={e => { draft.name = e.currentTarget.value; invalidate(); }} />
  </label>
  <div class="row probe">
    <button class="link" disabled={busy || !draft.name.trim() || !draft.endpoint.trim()} onclick={probe}>
      {busy ? '试连中……' : '试连'}
    </button>
    {#if error}<span role="alert">{error}</span>
    {:else if checked}<span class="soft" role="status">试连成功，收到有效回复。</span>
    {:else}<span class="faint">仅限本机回环地址，请勿填写密钥。</span>{/if}
  </div>
</div>

<style>
  .model { margin-top: 22px; }
  .probe { margin-top: 14px; gap: 8px 18px; font-size: 14px; }
  .probe span { flex: 1 1 170px; }
</style>
