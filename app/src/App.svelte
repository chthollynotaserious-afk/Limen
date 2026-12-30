<script lang="ts">
  import { onMount } from 'svelte';
  import { app, boot, visit, warnBeforeLeaving, type View } from './lib/state.svelte';
  import Backdrop from './lib/Backdrop.svelte';
  import Home from './pages/Home.svelte';
  import Know from './pages/Know.svelte';
  import Days from './pages/Days.svelte';
  import Room from './pages/Room.svelte';
  import FirstRun from './pages/FirstRun.svelte';

  onMount(() => { void boot(); });
  const pages: [View, string][] = [['know', '其人'], ['days', '行迹'], ['room', '机枢']];
</script>

<svelte:window onbeforeunload={warnBeforeLeaving} />
<Backdrop />

{#if app.loading || app.loadError}
  <main class="startup">
    <span class="lat">limen</span>
    {#if app.loadError}
      <p role="alert">{app.loadError}</p>
      <p class="faint">请从启动终端显示的本机地址进入。</p>
      <button class="link" onclick={boot}>重试连接</button>
    {:else}
      <p class="soft" role="status">正在打开本机档案……</p>
    {/if}
  </main>
{:else if app.first}
  <FirstRun />
{:else if app.view === 'home'}
  <Home />
{:else}
  <div class="shell">
    <header>
      <button class="back" onclick={() => visit('home')}>回到它身边</button>
      <nav>
        {#each pages as [key, label] (key)}
          {#if key !== 'days' || app.life}
            <button class={{ on: app.view === key }} aria-current={app.view === key ? 'page' : undefined} onclick={() => visit(key)}>{label}</button>
          {/if}
        {/each}
      </nav>
    </header>
    <main>
      {#key app.view + ':' + app.profile.role}
        {#if app.view === 'know'}<Know />{:else if app.view === 'days'}<Days />{:else}<Room />{/if}
      {/key}
    </main>
  </div>
{/if}

{#if app.toast}<div class="toast" role="status">{app.toast}</div>{/if}

<style>
  .startup { position: relative; height: 100%; flex-direction: column; align-items: flex-start; justify-content: center; gap: 12px; padding-inline: 9vw; }
  .shell::before { content: ''; position: absolute; inset: 0 0 auto; height: 160px; background: linear-gradient(#0b0911eb, #0b0911a6 48%, transparent); pointer-events: none; }
  .shell { position: relative; height: 100%; display: grid; grid-template-rows: auto minmax(0, 1fr); padding: 0 clamp(20px, 6vw, 92px); }
  header { position: relative; display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; padding: 30px 0 16px; }
  .back { color: var(--faint); font-size: 14px; }
  .back:hover { color: var(--gold); }
  nav { display: flex; gap: clamp(20px, 3.4vw, 52px); }
  nav button { text-shadow: 0 1px 3px #0b0911, 0 0 14px #0b0911; color: var(--mist); font-size: 17px; letter-spacing: 0.3em; text-indent: 0.4em; position: relative; transition: color 0.6s; }
  nav button::after { content: ''; position: absolute; left: 0; right: 0; bottom: -8px; height: 1px; background: linear-gradient(90deg, transparent, var(--gold), transparent); transform: scaleX(0); transition: transform 0.9s; }
  nav button:hover, nav button.on { color: var(--pearl); }
  nav button.on::after { transform: scaleX(1); }
  main { position: relative; min-width: 0; min-height: 0; display: flex; }
  .toast { position: fixed; left: 50%; top: 24px; translate: -50%; padding: 8px 26px; border: 1px solid var(--hair); border-radius: 24px; background: #0b0911f5; width: max-content; max-width: 94vw; overflow-wrap: anywhere; text-align: center; z-index: 30; pointer-events: none; }
  @media (max-width: 860px) { .shell ~ .toast { top: 84px; } }
  @media (max-width: 640px), (max-height: 620px) {
    header { padding: 10px 0; gap: 2px 18px; }
    nav button::after { bottom: 0; }
    .toast { font-size: 14px; top: 8px; }
    .shell ~ .toast { top: 60px; }
  }
</style>
