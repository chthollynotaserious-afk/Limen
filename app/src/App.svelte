<script lang="ts">
  import { app, type View } from './lib/state.svelte';
  import Backdrop from './lib/Backdrop.svelte';
  import Home from './pages/Home.svelte';
  import Know from './pages/Know.svelte';
  import Days from './pages/Days.svelte';
  import Room from './pages/Room.svelte';
  import FirstRun from './pages/FirstRun.svelte';

  const pages: [View, string][] = [['know', '其人'], ['days', '行迹'], ['room', '机枢']];
</script>

<Backdrop />

{#if app.first}
  <FirstRun />
{:else if app.view === 'home'}
  <Home />
{:else}
  <div class="shell">
    <header>
      <button class="back" onclick={() => (app.view = 'home')}>回到它身边</button>
      <nav>
        {#each pages as [key, label] (key)}
          {#if key !== 'days' || app.life}
            <button class:on={app.view === key} aria-current={app.view === key ? 'page' : undefined} onclick={() => (app.view = key)}>{label}</button>
          {/if}
        {/each}
      </nav>
    </header>
    <main>
      {#key app.view}
        {#if app.view === 'know'}<Know />{:else if app.view === 'days'}<Days />{:else}<Room />{/if}
      {/key}
    </main>
  </div>
{/if}

{#if app.toast}<div class="toast" role="status">{app.toast}</div>{/if}

<style>
  .shell { position: relative; height: 100%; display: grid; grid-template-rows: auto minmax(0, 1fr); padding: 0 clamp(20px, 6vw, 92px); }
  header { display: flex; justify-content: space-between; align-items: center; gap: 16px; flex-wrap: wrap; padding: 30px 0 16px; }
  .back { color: var(--faint); font-size: 14px; }
  .back:hover { color: var(--gold); }
  nav { display: flex; gap: clamp(20px, 3.4vw, 52px); }
  nav button { text-shadow: 0 1px 3px #0b0911, 0 0 14px #0b0911; color: var(--mist);font-size: 17px; letter-spacing: 0.3em; text-indent: 0.4em; position: relative; transition: color 0.6s; }
  nav button::after { content: ''; position: absolute; left: -10px; right: -10px; bottom: -8px; height: 1px; background: linear-gradient(90deg, transparent, var(--gold), transparent); transform: scaleX(0); transition: transform 0.9s; }
  nav button:hover, nav button.on { color: var(--pearl); }
  nav button.on::after { transform: scaleX(1); }
  main { min-height: 0; display: flex; }
  .toast { position: fixed; left: 50%; bottom: 64px; translate: -50%; padding: 8px 26px; border: 1px solid var(--hair); border-radius: 99px; background: #0b0911e6; max-width: 94vw; white-space: nowrap; overflow: hidden; z-index: 30; }
</style>
