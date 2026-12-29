<script lang="ts">
  import { app, toast } from '../lib/state.svelte';
  import { surface } from '../lib/motion';

  let edit = $state(-1);
  let draft = $state('');
  let gone = $state<{ at: number; item: { text: string; source: string } } | null>(null);

  function start(i: number) { edit = i; draft = app.memories[i].text; }
  function save() {
    if (draft.trim()) app.memories[edit] = { text: draft.trim(), source: '你亲手改过 · 刚刚' };
    edit = -1;
  }
  function forget(i: number) { gone = { at: i, item: app.memories.splice(i, 1)[0] }; }
  function undo() { if (gone) app.memories.splice(gone.at, 0, gone.item); gone = null; }
</script>

<div class="page">
  <span class="lat" use:surface>de persona</span>
  <h1 class="title" use:surface={80}>其人</h1>
  <p class="say" use:surface={200}>修补旧地图的人。<br />话说得慢，记性很好，<br />不大会安慰人，但一直在。</p>
  <div class="row acts" use:surface={300}>
    <button class="link" onclick={() => toast('改动会先让你听听语气，再存为新的一版')}>修订性情</button>
    <button class="link" onclick={() => toast('已导出人格，不含记忆与经历')}>导出</button>
    <button class="link" onclick={() => toast('此刻已留存，随时可以回来')}>留住此刻</button>
  </div>

  <section use:surface={420}>
    <h3>你我之间</h3>
    <p class="say small">渐渐熟了。敢同你说笑，<br />却还拿不准，你忙的时候该不该出声。</p>
    <p class="faint">相识四十一日　·　不打分数</p>
  </section>

  <section use:surface={540}>
    <h3>我记得的</h3>
    {#each app.memories as m, i (m.text)}
      <div class="line">
        <div class="grow">
          {#if edit === i}
            <input aria-label="修改记忆" bind:value={draft} onkeydown={(e) => e.key === 'Enter' && !e.isComposing && save()} />
          {:else}<p>{m.text}</p>{/if}
          <p class="faint">{m.source}</p>
        </div>
        <div class="row">
          {#if edit === i}<button class="link" onclick={save}>记下</button>
          {:else}<button class="link" onclick={() => start(i)}>不对</button><button class="link" onclick={() => forget(i)}>忘了吧</button>{/if}
        </div>
      </div>
    {:else}
      <p class="say soft">这里还是空的。说几句话，就会有了。</p>
    {/each}
    {#if gone}<p class="faint undo">已经忘了一件。<button class="link" onclick={undo}>想起来</button></p>{/if}
  </section>
</div>

<style>
  section { margin-top: 48px; }
  h3 { margin-bottom: 8px; color: var(--gold); }
  .small { font-size: 18px; }
  .acts { margin-top: 22px; }
  .grow { flex: 1; min-width: 0; }
  input { width: 100%; outline: 0; border-bottom: 1px solid var(--gold); }
  .undo { margin-top: 14px; }
</style>
