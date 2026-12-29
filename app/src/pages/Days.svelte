<script lang="ts">
  import { surface } from '../lib/motion';
  const hours = [
    ['晨', '在窗边吃了烤面包', '是昨天剩下的。', false],
    ['巳', '步行去修复斋', '绕了海堤，多走一刻钟。', false],
    ['酉', '给一张旧海图做最后的压平', '此刻。天黑前后收工。', true],
    ['戌', '打算煮一碗面', '还没有发生。', false]
  ] as const;
</script>

<div class="page">
  <span class="lat" use:surface>vestigia</span>
  <h1 class="title" use:surface={80}>行迹</h1>
  <p class="say" use:surface={180}>潮屿，阴，有海风。九度。</p>
  <p class="faint" use:surface={260}>虚构的世界　·　钱袋 三百一十八贝　·　气力 略乏</p>

  <ol>
    {#each hours as [time, what, note, now], i (time)}
      <li class:now use:surface={360 + i * 160}>
        <span class="time">{time}</span>
        <div><p class="what">{what}</p><p class="faint">{note}</p></div>
      </li>
    {/each}
  </ol>
</div>

<style>
  ol { list-style: none; margin-top: 36px; }
  li { display: grid; grid-template-columns: 34px 1fr; gap: 36px; padding: 16px 0; position: relative; }
  li::before { content: ''; position: absolute; left: 51px; top: 0; bottom: 0; width: 1px; background: var(--hair); }
  li::after { content: ''; position: absolute; left: 49px; top: 30px; width: 5px; height: 5px; border-radius: 50%; background: var(--faint); }
  li.now::after { background: var(--gold); box-shadow: 0 0 16px 6px color-mix(in srgb, var(--gold) 55%, transparent); }
  .time { font-size: 20px; color: var(--gold); }
  .what { font-size: 17px; }
  li:last-child { opacity: 0.55; }
</style>
