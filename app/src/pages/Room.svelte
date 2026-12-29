<script lang="ts">
  import { untrack } from 'svelte';
  import { app, change, meet, toast } from '../lib/state.svelte';
  import { explain, type Model } from '../lib/client';
  import { surface, focusOnEntry } from '../lib/motion';
  import ModelFields from '../lib/ModelFields.svelte';

  const role = $derived(app.profile.role!);
  let draft = $state(untrack(() => ({ ...(app.profile.model ?? { endpoint: '', name: '' }) })));
  let checked = $state<Model | null>(null);
  let testing = $state(false);
  let error = $state('');
  let busy = $derived(testing || app.changing);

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
      if (!model) draft = { name: '', endpoint: '' };
      checked = null;
      toast(model ? '模型已保存。' : '已断开模型。');
    } catch (e) { error = explain(e); }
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
        <select aria-label="切换角色" value={role} disabled={busy} onchange={select}>
          {#each app.profile.roles as name (name)}<option value={name}>{name}</option>{/each}
        </select>
      </label>
      <button class="link" disabled={busy} onclick={meet}>新建角色</button>
    </div>
    <p class="faint">每个角色各有对话、记忆和模型设置。</p>
  </section>

  <section {@attach surface(260)}>
    <h3>本机模型</h3>
    {#if app.profile.model}
      <p class="soft">已配置 · {app.profile.model.name}</p>
      <p class="faint">试连只发一条测试消息。确认有回应后，保存到当前角色。</p>
    {:else}
      <p class="faint">模型未配置。填写本机服务的完整对话地址和模型名，试连后保存。</p>
    {/if}
    <fieldset disabled={app.changing}>
      <ModelFields bind:draft bind:checked bind:busy={testing} />
    </fieldset>
    <div class="row actions">
      <button class="link" disabled={!checked || busy} onclick={() => saveModel(checked)}>保存模型</button>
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
  label { flex: auto; }
  fieldset { border: 0; min-width: 0; }
  .actions { margin: 14px 0; }
  .sw { width: 46px; height: 44px; position: relative; flex: none; }
  .sw::before { content: ''; position: absolute; left: 0; right: 0; top: 22px; height: 1px; background: var(--hair); }
  .sw::after { content: ''; position: absolute; top: 18px; left: 0; width: 9px; height: 9px; border-radius: 50%; border: 1px solid var(--faint); background: #14111f; transition: all 0.6s; }
  .sw[aria-checked='true']::after { left: 37px; border-color: var(--gold); box-shadow: 0 0 14px 3px color-mix(in srgb, var(--gold) 55%, transparent); }
</style>
