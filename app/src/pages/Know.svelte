<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { app, change, draftsFor, toast } from '../lib/state.svelte';
  import { explain, type Memory, type Removed } from '../lib/client';
  import { surface, focusOnEntry } from '../lib/motion';

  const role = untrack(() => app.profile.role!);
  const recallLimit = 32;
  const drafts = draftsFor(role);
  let page: HTMLDivElement;
  let personaButton = $state<HTMLButtonElement>();
  let noteInput: HTMLTextAreaElement;
  let now = $state(Date.now());
  const removed = $derived(app.removed.filter(m => m.role === role));
  $effect(() => {
    if (!removed.length) return;
    now = Date.now();
    const timer = setInterval(() => now = Date.now(), 1000);
    return () => clearInterval(timer);
  });
  const edit = $derived(app.edits.find(m => m.role === role));
  let noteError = $state('');
  let personaError = $state('');
  const stalePersona = $derived(drafts.persona && drafts.persona.revision !== app.profile.personaRevision);
  const current = $derived(edit && app.profile.memories.find(m => m.id === edit?.id && m.role === edit.role));
  const stale = $derived(edit && edit.revision !== current?.revision);

  function start(m: Memory) {
    app.edits.push({ role: m.role, id: m.id, revision: m.revision, text: m.text });
    noteError = '';
  }
  async function cancel() {
    const id = edit?.id;
    app.edits = app.edits.filter(m => m.role !== role);
    noteError = '';
    await tick();
    const button = page?.querySelector<HTMLButtonElement>(`[data-memory-id="${id}"] button`);
    (button ?? noteInput)?.focus();
  }
  async function cancelPersona() {
    drafts.persona = null;
    personaError = '';
    await tick();
    personaButton?.focus();
  }
  async function save() {
    if (!edit || !edit.text.trim() || edit.text.length > 500 || stale || app.changing) return;
    noteError = '';
    try {
      await change('edit', { ...edit, text: edit.text.trim() });
      cancel();
      toast('记忆已更正。');
    } catch (e) { noteError = explain(e); }
  }
  async function add() {
    if (!drafts.note.trim() || drafts.note.length > 500 || app.changing) return;
    noteError = '';
    const text = drafts.note.trim();
    if (drafts.noteRequest?.text !== text) {
      drafts.noteRequest = { text, requestId: crypto.randomUUID() };
    }
    try {
      await change('remember', { role, ...drafts.noteRequest });
      drafts.note = '';
      drafts.noteRequest = null;
      toast('已记住。');
      await tick();
      noteInput?.focus();
    } catch (e) { noteError = explain(e) + ' 保留原文再点「记住」可核对回执。'; }
  }
  async function forget({ role, id, revision }: Memory) {
    noteError = '';
    try {
      await change('remove', { role, id, revision });
      await tick();
      page?.querySelector<HTMLButtonElement>(`[data-removed-id="${id}"] button`)?.focus();
    } catch (e) { noteError = explain(e); }
  }
  async function undo({ role, id, revision }: Removed) {
    noteError = '';
    try {
      await change('undo', { role, id, revision });
      toast('已恢复这条记忆。');
      await tick();
      page?.querySelector<HTMLButtonElement>(`[data-memory-id="${id}"] button`)?.focus();
    } catch (e) { noteError = explain(e); }
  }
  async function savePersona() {
    const persona = drafts.persona;
    if (!persona || stalePersona || persona.text.length > 1000 || app.changing) return;
    personaError = '';
    try {
      await change('persona', { role, persona: persona.text.trim(), revision: persona.revision });
      await cancelPersona();
      toast('性情已保存。');
    } catch (e) { personaError = explain(e); }
  }
  function continuePersona() {
    if (!drafts.persona) return;
    drafts.persona.revision = app.profile.personaRevision;
    personaError = '';
    page.querySelector<HTMLTextAreaElement>('#persona')?.focus();
  }
</script>

<div class="page" bind:this={page}>
  <span class="lat" {@attach surface()}>de persona</span>
  <h1 class="title" tabindex="-1" {@attach focusOnEntry} {@attach surface(80)}>其人</h1>
  <section {@attach surface(200)}>
    <h3>{role}</h3>
    {#if drafts.persona}
      <label>简短性情
        <textarea id="persona" bind:value={drafts.persona.text}
          onkeydown={e => { if (!e.isComposing && e.key === 'Escape' && !app.changing) void cancelPersona(); }} rows="4" disabled={app.changing} {@attach focusOnEntry}></textarea>
      </label>
      {#if drafts.persona.text.length > 1000}<p role="alert">请将性情精简到 1000 字以内，原文未截断。</p>{/if}
      {#if stalePersona}
        <p role="alert">别处已保存新版本。上方草稿还在，请先核对下面的性情。</p>
        <p class="say">{app.profile.persona || '性情还未写下。'}</p>
        <button class="link" disabled={app.changing} onclick={continuePersona}>按新版本继续修订</button>
      {/if}
      <div class="row">
        <button class="link" disabled={app.changing || !!stalePersona || drafts.persona.text.length > 1000} onclick={savePersona}>保存性情</button>
        <button class="link" disabled={app.changing} onclick={cancelPersona}>取消</button>
      </div>
    {:else}
      <p class="say">{app.profile.persona || '性情还未写下。'}</p>
      <button class="link" bind:this={personaButton} onclick={() => drafts.persona = { text: app.profile.persona, revision: app.profile.personaRevision }}>修订性情</button>
    {/if}
    {#if personaError && !stalePersona}<p role="alert">{personaError}</p>{/if}
  </section>

  <section {@attach surface(400)}>
    <h3>我记得的</h3>
    <p class="faint">{app.profile.recall ? `对话会带上最近新增的 ${recallLimit} 条有效记忆。更正不改变顺序。` : '已暂停召回，记忆仍保存在这里。'}</p>
    <p class="faint">更正或忘记后，旧内容不再用于召回。已有聊天记录仍会保留。</p>
    <div class="line add">
      <textarea rows="1" aria-label="新记忆" placeholder="想让 TA 记住什么？" bind:this={noteInput} autocomplete="off"
        bind:value={drafts.note} disabled={app.changing}
        onkeydown={e => {
          if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.shiftKey) { e.preventDefault(); void add(); }
        }}></textarea>
      <button class="link" disabled={!drafts.note.trim() || drafts.note.length > 500 || app.changing} onclick={add}>记住</button>
    </div>

    {#if drafts.note.length > 500}<p role="alert">每条记忆最多 500 字，原文未截断。请分开记下。</p>{/if}
    {#if stale && edit}
      <div class="conflict" role="alert">
        <p>{noteError || (current ? '这条记忆已被修改。' : '这条记忆已被删除。')}草稿未保存。</p>
        <p class="soft">草稿 · {edit.text}</p>
        <button class="link" onclick={cancel}>放弃草稿</button>
      </div>
    {:else if noteError}
      <p role="alert">{noteError}</p>
    {/if}
    {#each removed as gone (gone.role + ':' + gone.id)}
      <div class="undo" data-removed-id={gone.id}>
        <p class="faint">已停止召回「{gone.preview}」。仅本窗口可撤销，刷新后入口消失。还剩 {Math.max(0, Math.ceil((gone.undoUntil - now) / 1000))} 秒。</p>
        <button class="link" disabled={app.changing} onclick={() => undo(gone)}>想起来</button>
      </div>
    {/each}
    {#each app.profile.memories as m, index (m.role + ':' + m.id)}
      {#if app.profile.recall && index === recallLimit}
        <p class="outside-recall">以下记忆仍保留，暂不随对话发送。</p>
      {/if}
      <div class="line record" data-memory-id={m.id}>
        <div class="grow">
          {#if !stale && edit?.role === m.role && edit.id === m.id}
            <textarea rows="2" aria-label="修改记忆" bind:value={edit.text} disabled={app.changing}
              {@attach focusOnEntry} onkeydown={e => {
                if (e.isComposing || e.keyCode === 229 || app.changing) return;
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void save(); }
                if (e.key === 'Escape') cancel();
              }}></textarea>
            {#if edit.text.length > 500}<p role="alert">最多 500 字，原文未截断。</p>{/if}
          {:else}<p>{m.text}</p>{/if}
          <p class="faint">{m.source} · {new Date(m.createdAt).toLocaleString('zh-CN')}</p>
        </div>
        <div class="row">
          {#if !stale && edit?.role === m.role && edit.id === m.id}
            <button class="link" onclick={save} disabled={app.changing || !edit.text.trim() || edit.text.length > 500}>记下</button>
            <button class="link" onclick={cancel} disabled={app.changing}>取消</button>
          {:else}
            <button class="link" disabled={app.changing || !!edit} onclick={() => start(m)}>不对</button>
            <button class="link" disabled={app.changing} onclick={() => forget(m)}>忘了吧</button>
          {/if}
        </div>
      </div>
    {:else}
      <p class="soft empty">这里还是空的。也可以在对话里写下「记住：……」。</p>
    {/each}
  </section>
</div>

<style>
  section + section { margin-top: 38px; }
  h3 { margin-bottom: 8px; color: var(--gold); }
  .grow { flex: 1; min-width: 0; }
  .grow p, .say { white-space: pre-wrap; }
  .add textarea { flex: 1; min-width: 0; border: none; }
  .outside-recall { margin-top: 18px; color: var(--gold); font-size: 14px; }
  .undo { display: flex; justify-content: space-between; align-items: center; gap: 14px; margin-top: 14px; }
  .undo p { min-width: 0; }
  .conflict, .empty { margin-top: 18px; }
  @media (max-width: 520px) {
    .record { flex-direction: column; align-items: stretch; gap: 6px; }
    .record .row { justify-content: flex-end; }
  }
</style>
