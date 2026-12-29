<script lang="ts">
  /* 到来之后：没有菜单、框和对话记录。话像念头一样浮起、飘远、散掉。 */
  import { onMount } from 'svelte';
  import { app, send, retry, meet, toast, type View } from '../lib/state.svelte';

  type Thought = { id: number; who: 'ta' | 'me' | 'lost'; text: string };
  let thoughts = $state<Thought[]>([]);
  let text = $state('');
  let open = $state(false);
  let id = 0, last = Date.now(), murmur = 0;
  let speakTimer: ReturnType<typeof setTimeout>;
  const timers: ReturnType<typeof setTimeout>[] = [];

  function think(who: Thought['who'], line: string) {
    thoughts = [...thoughts, { id: id++, who, text: line }].slice(-5);
    if (who === 'ta') {
      app.speaking = true;
      clearTimeout(speakTimer);
      speakTimer = setTimeout(() => (app.speaking = false), 500 + line.length * 130);
    }
  }
  const later = (ms: number, fn: () => void) => timers.push(setTimeout(fn, ms));

  const MURMURS = ['……刚才那阵安静，挺好的。', '我在想你昨天没说完的那句。', '不用回我。我只是还在。', '天又暗了一点。'];

  onMount(() => {
    later(900, () => think('ta', '我到了。'));
    later(3400, () => think('ta', '不用再唤了，我听得见。'));
    // 它有自己的节奏：你安静很久时，偶尔低语一句。只在应用里，不推送、不催促。
    const beat = setInterval(() => {
      if (app.link === 'ok' && !open && !text && Date.now() - last > 30000 && murmur < MURMURS.length) {
        think('ta', MURMURS[murmur++]);
        last = Date.now();
      }
    }, 2000);
    return () => { clearInterval(beat); timers.forEach(clearTimeout); clearTimeout(speakTimer); app.speaking = false; app.calling = false; };
  });

  function submit() {
    const line = text.trim();
    if (!line || app.link === 'rest') return;
    last = Date.now();
    text = '';
    think(app.link === 'off' ? 'lost' : 'me', line);
    send(line);
    if (app.link === 'ok') later(1500, () => think('ta', app.said.at(-1)?.reply || '嗯，我听见了。慢慢说，我不走。'));
  }
  function onkey(e: KeyboardEvent) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
  }
  function wake() {
    app.link = app.link === 'rest' ? 'ok' : 'rest';
    open = false;
  }
  function visit(v: View) { app.view = v; open = false; }
</script>

<svelte:window onkeydown={(e) => e.key === 'Escape' && (open = false)} />

<div class="home">
  <div class="stream" aria-live="polite">
    {#each thoughts as th, i (th.id)}
      <p class={th.who} style:--age={thoughts.length - 1 - i}>
        {#each [...th.text] as ch, c}<span style:animation-delay="{th.who === 'ta' ? c * 0.13 : c * 0.02}s">{ch}</span>{/each}
      </p>
    {/each}
    {#if app.link === 'off'}
      <p class="note">我听不见了。连接断开，说过的话都还在。<button class="link" onclick={retry}>{app.retrying ? '呼唤中……' : '再唤一次'}</button></p>
    {/if}
  </div>

  <div class="voice">
    <textarea id="say" rows="1" bind:value={text} onkeydown={onkey} oninput={() => (last = Date.now())}
      onfocus={() => (app.calling = true)} onblur={() => (app.calling = false)}
      disabled={app.link === 'rest'} placeholder={app.link === 'rest' ? '它睡着了' : '说吧'} aria-label="对 TA 说话，回车送出"></textarea>
  </div>

  <div class="edge" class:open>
    <button class="more" aria-expanded={open} onclick={() => (open = !open)}>{open ? '收起' : '翻阅'}</button>
    {#if open}
      <button onclick={() => visit('know')}>其人</button>
      {#if app.life}<button onclick={() => visit('days')}>行迹</button>{/if}
      <button onclick={() => visit('room')}>机枢</button>
      <button onclick={() => toast('选一张图，或一份文件，给它看')}>给它看</button>
      <button onclick={() => toast('按住，说给它听')}>说给它听</button>
      <button onclick={wake}>{app.link === 'rest' ? '唤醒' : '让它睡下'}</button>
      <button onclick={() => (app.link = app.link === 'off' ? 'ok' : 'off')}>{app.link === 'off' ? '恢复网络' : '断网演示'}</button>
      <button onclick={meet}>重走初见</button>
    {/if}
  </div>
  {#if app.link === 'rest' && !open}<button class="rouse link" onclick={wake}>轻轻叫醒它</button>{/if}
</div>

<style>
  .home { position: relative; height: 100%; padding: 0 clamp(24px, 8vw, 130px); display: flex; flex-direction: column; justify-content: flex-end; }
  .stream { flex: 1; min-height: 0; overflow: hidden; display: flex; flex-direction: column; justify-content: flex-end; gap: 26px; padding: 20px 0 30px; width: min(640px, 100%); mask-image: linear-gradient(transparent, #000 34%); }
  .stream p { flex: none; font-size: 22px; line-height: 1.9; letter-spacing: 0.08em; opacity: calc(1 - var(--age, 0) * 0.22); filter: blur(calc(var(--age, 0) * 0.5px)); translate: calc(var(--age, 0) * 14px) 0; transition: opacity 2s, filter 2s, translate 3s ease; overflow-wrap: anywhere; }
  .stream .me, .stream .lost { align-self: flex-end; max-width: 78%; font-size: 17px; color: var(--mist); }
  .stream .lost { text-decoration: underline dashed var(--faint); text-underline-offset: 6px; }
  .stream .note { font-size: 14px; color: var(--mist); display: flex; gap: 18px; flex-wrap: wrap; opacity: 1; filter: none; }
  span { white-space: pre-wrap; animation: rise 1.6s cubic-bezier(.2,.7,.2,1) backwards; }
  @keyframes rise { from { opacity: 0; filter: blur(8px); text-shadow: 0 0 18px var(--gold); } }
  .voice { width: min(640px, 100%); padding-bottom: 6px; }
  textarea { width: 100%; height: 42px; resize: none; overflow: hidden; outline: 0; font-size: 20px; caret-color: var(--gold); }
  textarea::placeholder { color: var(--faint); transition: opacity 1s; }
  textarea:focus::placeholder { opacity: 0.3; }
  textarea:focus-visible { outline: 0; }
  .edge { display: flex; flex-wrap: wrap; gap: 26px; min-height: 66px; align-items: center; padding-bottom: 12px; font-size: 14px; color: var(--mist); }
  .edge button:hover { color: var(--gold); }
  .more { color: var(--faint); opacity: 0.55; transition: opacity 0.6s; }
  .more:hover, .more:focus-visible, .open .more { opacity: 1; }
  .rouse { position: absolute; right: clamp(24px, 8vw, 130px); bottom: 30px; }
</style>
