<script lang="ts">
  import { untrack } from 'svelte';
  import { app, change, draftsFor, meet, toast } from '../lib/state.svelte';
  import { explain, type Model } from '../lib/client';
  import { surface, focusOnEntry } from '../lib/motion';
  import ModelFields from '../lib/ModelFields.svelte';

  const role = untrack(() => app.profile.role!);
  const drafts = draftsFor(role);
  let draft = $state(untrack(() => ({ ...(drafts.model ?? app.profile.model ?? { endpoint: '', name: '' }) })));
  let checked = $state<Model | null>(null);
  let testing = $state(false);
  let error = $state('');
  let busy = $derived(testing || app.changing);
  let saveButton: HTMLButtonElement;

  $effect(() => {
    if (checked && !busy) saveButton?.focus();
  });

  function keepDraft(model: Model) {
    error = '';
    const saved = app.profile.model;
    const changed = model.endpoint !== (saved?.endpoint ?? '') || model.name !== (saved?.name ?? '');
    drafts.model = changed ? { ...model } : null;
  }

  async function select(event: Event & { currentTarget: HTMLSelectElement }) {
    const next = event.currentTarget.value;
    event.currentTarget.value = role;
    error = '';
    try {
      await change('switch', { role: next });
      toast(`已切换到 ${next}`);
    } catch (e) { error = explain(e); }
  }

  async function saveModel(model: Model | null) {
    error = '';
    try {
      await change('model', { role, model });
      drafts.model = null;
      if (!model) draft = { name: '', endpoint: '' };
      checked = null;
      toast(model ? '模型已保存。' : '已断开模型。');
    } catch (e) {
      checked = null;
      error = explain(e);
    }
  }

  async function toggleRecall() {
    error = '';
    try {
      await change('settings', { role, recall: !app.profile.recall });
      toast(app.profile.recall ? '已开启长期记忆召回。' : '已暂停长期记忆召回。');
    } catch (e) { error = explain(e); }
  }
</script>

<div class="page">
  <span class="lat" {@attach surface()}>machina</span>
  <h1 class="title" tabindex="-1" {@attach focusOnEntry} {@attach surface(80)}>机枢</h1>
  <section {@attach surface(160)}>
    <div class="line">
      <label>切换角色
        <span class="picker">
          <select aria-label="切换角色" value={role} disabled={busy} onchange={select}>
            {#each app.profile.roles as name (name)}<option value={name}>{name}</option>{/each}
          </select>
          <span class="current" aria-hidden="true">{role}</span>
        </span>
      </label>
      <button class="link" disabled={busy} onclick={meet}>新建角色</button>
    </div>
    <p class="faint">每个角色各有对话、记忆和模型设置。</p>
  </section>

  <section {@attach surface(260)}>
    <h3>本机模型</h3>
    {#if app.profile.model}
      <p class="soft">已配置 · {app.profile.model.name}</p>
    {:else if !checked}
      <p class="faint">模型未配置。填写完整的本机对话地址和模型名，试连后保存。</p>
    {/if}
    {#if drafts.model && !checked}<p class="faint">下方是未保存的设置，请先试连。</p>{/if}
    <fieldset disabled={app.changing}>
      <ModelFields bind:draft bind:checked bind:busy={testing} onedit={keepDraft} />
    </fieldset>
    <div class="row actions">
      <button class="link" bind:this={saveButton} disabled={!checked || busy} onclick={() => saveModel(checked)}>保存模型</button>
      {#if app.profile.model}
        <button class="link" disabled={busy} onclick={() => saveModel(null)}>断开模型</button>
      {/if}
    </div>
  </section>

  {#if error}<p role="alert">{error}</p>{/if}
  <section {@attach surface(400)}>
    <div class="line">
      <div>
        <h3>长期记忆召回</h3>
        <p class="faint">{app.profile.recall ? '已开启。对话时会带上有效的记忆。' : '已暂停。记忆保留在本机，不随对话发送。'}</p>
      </div>
      <button class="sw" role="switch" aria-label="长期记忆召回" aria-checked={app.profile.recall}
        disabled={app.changing} onclick={toggleRecall}></button>
    </div>
    <div class="line">
      <div><h3>生活模拟</h3><p class="faint">未启用。「行迹」暂时合上。</p></div>
    </div>
    <div class="line">
      <div><h3>联系与权限</h3>
        <p class="faint">主动联系关闭。夜间静默尚未接入，任何时段都不会主动发消息。</p>
        <p class="faint">文件、麦克风和手机消息均未启用。</p>
      </div>
    </div>
  </section>
</div>

<style>
  h3 { color: var(--gold); }
  h3 + p { margin-top: 3px; }
  section + section { margin-top: 30px; }
  @media (max-height: 760px) {
    .title { margin-bottom: 10px; font-size: 38px; }
    section + section { margin-top: 18px; }
  }
  label { flex: auto; }
  /* The native picker handles focus and selection. Its closed value cannot wrap. */
  .picker { display: block; position: relative; }
  .picker select { position: absolute; inset: 0; height: 100%; opacity: 0; }
  .current {
    display: block; padding: 5px 22px 5px 0; border-bottom: 1px solid var(--hair);
    font-size: 16px; color: var(--pearl); overflow-wrap: anywhere;
  }
  .current::after {
    content: ''; position: absolute; right: 5px; top: calc(50% - 5px);
    width: 7px; height: 7px; border: solid currentColor; border-width: 0 2px 2px 0;
    transform: rotate(45deg); pointer-events: none;
  }
  select:focus-visible + .current { box-shadow: inset 0 -2px var(--gold); }
  fieldset { border: 0; min-width: 0; }
  .actions { margin: 14px 0; }
  .sw { width: 46px; height: 44px; position: relative; flex: none; }
  .sw::before { content: ''; position: absolute; left: 0; right: 0; top: 22px; height: 1px; background: var(--hair); }
  .sw::after { content: ''; position: absolute; top: 18px; left: 0; width: 9px; height: 9px; border-radius: 50%; border: 1px solid var(--faint); background: #14111f; transition: all 0.6s; }
  .sw[aria-checked='true']::after { left: 37px; border-color: var(--gold); box-shadow: 0 0 14px 3px color-mix(in srgb, var(--gold) 55%, transparent); }
</style>
