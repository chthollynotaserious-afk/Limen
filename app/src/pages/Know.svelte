<script lang="ts">
  import { app, change, toast } from '../lib/state.svelte';
  import { explain, type Memory, type Removed } from '../lib/client';
  import { surface, focusOnEntry } from '../lib/motion';

  const role = $derived(app.profile.role!);
  const edit = $derived(app.edits.find(m => m.role === role));
  let newNote = $state('');
  let requestId = crypto.randomUUID();
  let persona = $state<{ text: string; revision: number } | null>(null);
  let noteError = $state('');
  let personaError = $state('');
  const current = $derived(edit && app.profile.memories.find(m => m.id === edit?.id && m.role === edit.role));
  const stale = $derived(edit && edit.revision !== current?.revision);

  function start(m: Memory) {
    app.edits.push({ role: m.role, id: m.id, revision: m.revision, text: m.text });
    noteError = '';
  }
  function cancel() {
    app.edits = app.edits.filter(m => m.role !== role);
    noteError = '';
  }
  async function save() {
    if (!edit || !edit.text.trim() || stale || app.changing) return;
    noteError = '';
    try {
      await change('edit', { ...edit, text: edit.text.trim() });
      cancel();
      toast('记忆已更正。');
    } catch (e) { noteError = explain(e); }
  }
  async function add() {
    if (!newNote.trim() || app.changing) return;
    noteError = '';
    try {
      await change('remember', { role, requestId, text: newNote.trim() });
      newNote = '';
      requestId = crypto.randomUUID();
      toast('已记住。');
    } catch (e) { noteError = explain(e); }
  }
  async function forget({ role, id, revision }: Memory) {
    noteError = '';
    try {
      await change('remove', { role, id, revision });
    } catch (e) { noteError = explain(e); }
  }
  async function undo({ role, id, revision }: Removed) {
    noteError = '';
    try {
      await change('undo', { role, id, revision });
      toast('已恢复这条记忆。');
    } catch (e) { noteError = explain(e); }
  }
  async function savePersona() {
    if (!persona || app.changing) return;
    personaError = '';
    try {
      await change('persona', { role, persona: persona.text.trim(), revision: persona.revision });
      persona = null;
      toast('性情已保存。');
    } catch (e) { personaError = explain(e); }
  }
</script>

<div class="page">
  <span class="lat" {@attach surface()}>de persona</span>
  <h1 class="title" tabindex="-1" {@attach focusOnEntry} {@attach surface(80)}>其人</h1>
  <section {@attach surface(200)}>
    <h3>{role}</h3>
    {#if persona}
      <label>简短性情
        <textarea bind:value={persona.text} maxlength="1000" rows="4" disabled={app.changing} {@attach focusOnEntry}></textarea>
      </label>
      <div class="row">
        <button class="link" disabled={app.changing} onclick={savePersona}>保存性情</button>
        <button class="link" disabled={app.changing} onclick={() => { persona = null; personaError = ''; }}>取消</button>
      </div>
    {:else}
      <p class="say">{app.profile.persona || '性情还未写下。'}</p>
      <button class="link" onclick={() => persona = { text: app.profile.persona, revision: app.profile.personaRevision }}>修订性情</button>
    {/if}
    {#if personaError}<p role="alert">{personaError}</p>{/if}
  </section>

  <section {@attach surface(400)}>
    <h3>我记得的</h3>
    <p class="faint">{app.profile.recall ? '对话会带上最近的 32 条有效记忆。' : '已暂停召回，记忆仍保存在这里。'}</p>
    <p class="faint">更正或忘记后，旧内容不再用于召回。已有聊天记录仍会保留。</p>
    <div class="line add">
      <textarea rows="1" aria-label="新记忆" placeholder="想让 TA 记住什么？" maxlength="500" autocomplete="off"
        bind:value={newNote} disabled={app.changing} oninput={() => requestId = crypto.randomUUID()}
        onkeydown={e => {
          if (e.key === 'Enter' && !e.isComposing && !e.shiftKey) { e.preventDefault(); void add(); }
        }}></textarea>
      <button class="link" disabled={!newNote.trim() || app.changing} onclick={add}>记住</button>
    </div>

    {#if stale && edit}
      <div class="conflict" role="alert">
        <p>{noteError || (current ? '这条记忆已被修改。' : '这条记忆已被删除。')}草稿未保存。</p>
        <p class="soft">草稿 · {edit.text}</p>
        <button class="link" onclick={cancel}>放弃草稿</button>
      </div>
    {:else if noteError}
      <p role="alert">{noteError}</p>
    {/if}
    {#each app.removed.filter(m => m.role === role) as gone (gone.role + ':' + gone.id)}
      <div class="undo" data-removed-id={gone.id}>
        <p class="faint">刚刚忘记「{gone.preview}」 · 30 秒内可撤销。</p>
        <button class="link" disabled={app.changing} onclick={() => undo(gone)}>想起来</button>
      </div>
    {/each}
    {#each app.profile.memories as m (m.role + ':' + m.id)}
      <div class="line record" data-memory-id={m.id}>
        <div class="grow">
          {#if !stale && edit?.role === m.role && edit.id === m.id}
            <textarea rows="2" aria-label="修改记忆" maxlength="500" bind:value={edit.text} disabled={app.changing}
              {@attach focusOnEntry} onkeydown={e => {
                if (e.isComposing) return;
                if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void save(); }
                if (e.key === 'Escape') cancel();
              }}></textarea>
          {:else}<p>{m.text}</p>{/if}
          <p class="faint">{m.source} · {new Date(m.createdAt).toLocaleString('zh-CN')}</p>
        </div>
        <div class="row">
          {#if !stale && edit?.role === m.role && edit.id === m.id}
            <button class="link" onclick={save} disabled={app.changing || !edit.text.trim()}>记下</button>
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
  .undo { display: flex; justify-content: space-between; align-items: center; gap: 14px; margin-top: 14px; }
  .undo p { min-width: 0; }
  .conflict, .empty { margin-top: 18px; }
  @media (max-width: 520px) {
    .record { flex-direction: column; align-items: stretch; gap: 6px; }
    .record .row { justify-content: flex-end; }
  }
</style>
