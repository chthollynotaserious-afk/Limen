<script lang="ts">
  /* 话像念头一样浮起、飘远、散掉。离开主页不会重发请求。 */
  import { onDestroy, tick } from 'svelte';
  import { app, change, dismiss, send, submit, syncProfile, toast, visit } from '../lib/state.svelte';
  import { explain } from '../lib/client';

  let open = $state(false);
  let stream: HTMLDivElement;
  let more: HTMLButtonElement;
  let say: HTMLTextAreaElement;
  const entered = Date.now();
  const role = $derived(app.profile.role!);
  const rest = $derived(app.profile.rest);
  onDestroy(() => app.calling = false);

  $effect(() => {
    // A late reply can update any line, not just the last one.
    app.messages.forEach(m => { void m.pending; });
    tick().then(() => { if (stream) stream.scrollTop = stream.scrollHeight; });
  });

  function onkey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      send();
    }
  }
  async function action(next: 'rest' | 'session') {
    try {
      if (next === 'rest') await change('settings', { role, rest: !rest });
      else {
        await change('session', { role });
        toast('已开新对话。当前角色的记忆仍会保留。');
      }
      open = false;
      await tick();
      if (rest) more?.focus();
      else say?.focus();
    } catch (e) { toast(explain(e)); }
  }
</script>

<svelte:window onkeydown={e => {
  if (e.key === 'Escape' && open) { open = false; more.focus(); }
}} />

{#snippet thought(content: string, at: number, pace: number)}
  {#if at >= entered && content.length <= 260}
    {#each [...content] as ch, index (index)}<span style:animation-delay="{index * Math.min(pace, 3 / content.length)}s">{ch}</span>{/each}
  {:else}{content}{/if}
{/snippet}

<div class="home">
  <p class="name faint">{role}{rest ? '　·　休息中' : ''}</p>
  <div class="stream" aria-live="polite" bind:this={stream}>
    {#each app.messages as m, i (m.requestId)}
      <div class={['thought', { fading: m.fading }]} style:--age={m.answeredAt ? Math.min(4, app.messages.length - 1 - i) : 0}>
        <p class={m.error ? 'lost' : 'me'} data-request-id={m.requestId}>{@render thought(m.text, m.sentAt, 0.02)}</p>
        {#if m.pending}
          <p class="note">{m.note !== null ? '正在记下……' : '等候回应……'}</p>
        {:else if m.error}
          <div class="note" role="alert">
            <p>{m.error}</p>
            {#if m.refresh}
              <button class="link" disabled={app.changing} onclick={() => syncProfile(m.requestId)}>同步当前角色</button>
            {:else}
              <button class="link" disabled={rest || app.opening} onclick={() => submit(m.requestId)}>重试</button>
            {/if}
            <button class="link" onclick={() => dismiss(m.requestId)}>收起这句</button>
          </div>
        {:else if m.note !== null}
          <p class="note" role="status">{m.reply}</p>
        {:else if m.reply}
          <p class="ta" data-request-id={m.requestId}>{@render thought(m.reply, m.answeredAt, 0.13)}</p>
        {/if}
      </div>
    {/each}
  </div>

  <div class="voice">
    {#if !app.profile.model}
      <div class="note">模型未配置，仍可记事。<button class="link" onclick={() => visit('room')}>配置模型</button></div>
    {/if}
    <div class="compose">
      <textarea id="say" rows="1" maxlength="8192" bind:this={say} bind:value={app.draft} onkeydown={onkey}
        onfocus={() => (app.calling = true)} onblur={() => (app.calling = false)}
        disabled={rest || app.opening} placeholder={rest ? '它睡着了' : '说吧'} aria-label="对 TA 说话，回车送出"></textarea>
      {#if rest}
        <button class="link" disabled={app.changing} onclick={() => action('rest')}>轻轻叫醒它</button>
      {:else}
        <button class="link" onclick={send} disabled={app.opening || !app.draft.trim()}>送出</button>
      {/if}
    </div>
    {#if !rest && !app.messages.length}<p class="faint">写下「记住：……」，让 TA 把这件事记在心里。</p>{/if}
  </div>

  <div class="edge">
    <button class="more" bind:this={more} aria-expanded={open} onclick={() => open = !open}>{open ? '收起' : '翻阅'}</button>
    {#if open}
      <button onclick={() => visit('know')}>其人</button>
      {#if app.life}<button onclick={() => visit('days')}>行迹</button>{/if}
      <button onclick={() => visit('room')}>机枢</button>
      <button disabled={app.changing || rest} onclick={() => action('session')}>新对话</button>
      <button disabled={app.changing} onclick={() => action('rest')}>{rest ? '唤醒' : '让它睡下'}</button>
    {/if}
  </div>
</div>

<style>
  .home { position: relative; height: 100%; padding: 0 clamp(24px, 8vw, 130px); display: flex; flex-direction: column; justify-content: flex-end; }
  .name { margin: 30px 0 0; color: var(--gold); letter-spacing: 0.24em; overflow-wrap: anywhere; width: min(640px, 100%); }
  .stream { flex: 1; min-height: 0; overflow: auto; display: flex; flex-direction: column; gap: 26px; padding: 20px 8px 30px 0; scrollbar-width: thin; scrollbar-color: var(--hair) transparent; width: min(640px, 100%); }
  .thought { flex: none; display: flex; flex-direction: column; gap: 16px; }
  .thought:first-child { margin-top: auto; }
  .fading { opacity: 0; filter: blur(7px); transition: opacity 2s, filter 2s; }
  .thought > p { font-size: 22px; line-height: 1.9; letter-spacing: 0.08em; white-space: pre-wrap; opacity: calc(1 - var(--age) * 0.18); filter: blur(calc(var(--age) * 0.35px)); transition: opacity 2s, filter 2s; overflow-wrap: anywhere; }
  .thought .me, .thought .lost { align-self: flex-end; max-width: 78%; font-size: 17px; color: var(--mist); }
  .thought .lost { text-decoration: underline dashed var(--faint); text-underline-offset: 6px; }
  .note, .thought .note { font-size: 14px; color: var(--mist); display: flex; align-items: center; gap: 8px 18px; flex-wrap: wrap; }
  span { animation: rise 1.6s cubic-bezier(.2,.7,.2,1) backwards; }
  @keyframes rise { from { opacity: 0; filter: blur(8px); text-shadow: 0 0 18px var(--gold); } }
  .voice { width: min(640px, 100%); padding-bottom: 6px; }
  .compose { display: flex; align-items: flex-end; gap: 20px; }
  textarea { flex: 1; min-width: 0; height: 42px; field-sizing: content; max-height: min(22vh, 160px); min-height: 42px; resize: none; font-size: 20px; padding-block: 2px; line-height: 1.75; }
  @supports (field-sizing: content) { textarea { height: auto; } }
  .edge { display: flex; flex-wrap: wrap; gap: 4px 26px; min-height: 66px; align-items: center; padding-bottom: 12px; font-size: 15px; color: var(--mist); width: min(660px, 100%); }
  .edge button:hover { color: var(--gold); }
  .more { color: var(--pearl); }
  @media (prefers-reduced-motion: reduce) {
    .thought > p, .fading { opacity: 1; filter: none; }
  }
  @media (max-width: 640px), (max-height: 580px) {
    .name { margin-top: 14px; }
    .stream { padding: 12px 5px 16px 0; gap: 18px; }
    .thought { gap: 8px; }
    .thought > p { font-size: 18px; }
    .edge { gap: 0 18px; min-height: 54px; padding-bottom: 6px; }
  }
</style>
