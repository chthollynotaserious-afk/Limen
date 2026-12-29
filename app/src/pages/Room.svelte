<script lang="ts">
  import { app, retry, toast } from '../lib/state.svelte';
  import { surface } from '../lib/motion';

  const switches = [
    { k: 'proactive', name: '许 TA 主动唤你', desc: '一天至多两回。默认不许。' },
    { k: 'quiet', name: '夜里静默', desc: '夜里十一点到早上八点，不出声。' },
    { k: 'life', name: '生活模拟', desc: '关掉后，“行迹”整卷合上。' }
  ] as const;
  const more = [['本地模型与 LoRA', '尚未安装'], ['Harness', '内置'], ['插件与通信渠道', '仅桌面'], ['权限', '读你的文件之前先问'], ['更新与回滚', '1.0.0，可退回上一版'], ['日志与诊断', '导出时不含密钥与对话']];
  const spend = [22, 35, 19, 44, 27, 56, 31];
</script>

<div class="page">
  <span class="lat" use:surface>machina</span>
  <h1 class="title" use:surface={80}>机枢</h1>
  <p class="soft" use:surface={160}>让 TA 运转的东西。平日不必理会。</p>

  <div class="spend" use:surface={260} aria-label="最近七日花费">
    {#each spend as v}<i style:height="{v}px"></i>{/each}
  </div>
  <p use:surface={300}>近七日 ¥8.64　<span class="faint">本月上限 ¥30</span></p>

  <div use:surface={400}>
    <div class="line">
      <div><h3>模型</h3><p class="faint">{app.link === 'off' ? '连接超时' : '云端服务，应答约 0.8 秒'}</p></div>
      {#if app.link === 'off'}<button class="link" onclick={retry}>{app.retrying ? '呼唤中……' : '重新连接'}</button>
      {:else}<button class="link" onclick={() => toast('云端、本地或混合；换之前先试连')}>更换</button>{/if}
    </div>
    {#each switches as s (s.k)}
      <div class="line">
        <div><h3>{s.name}</h3><p class="faint">{s.desc}</p></div>
        <button class="sw" role="switch" aria-label={s.name} aria-checked={app[s.k]} onclick={() => (app[s.k] = !app[s.k])}></button>
      </div>
    {/each}
    {#each more as [name, state] (name)}
      <div class="line">
        <div><h3>{name}</h3><p class="faint">{state}</p></div>
        <button class="link" onclick={() => toast(`${name}：这次演示没有展开`)}>查看</button>
      </div>
    {/each}
  </div>
</div>

<style>
  .spend { display: flex; align-items: flex-end; justify-content: space-between; height: 76px; margin: 28px 0 8px; border-bottom: 1px solid var(--hair); }
  .spend i { width: 1px; background: linear-gradient(transparent, var(--gold)); position: relative; }
  .spend i::after { content: ''; position: absolute; top: -2px; left: -2px; width: 5px; height: 5px; border-radius: 50%; background: var(--gold); box-shadow: 0 0 10px var(--gold); }
  .sw { width: 46px; height: 20px; position: relative; flex: none; }
  .sw::before { content: ''; position: absolute; left: 0; right: 0; top: 10px; height: 1px; background: var(--hair); }
  .sw::after { content: ''; position: absolute; top: 6px; left: 0; width: 9px; height: 9px; border-radius: 50%; border: 1px solid var(--faint); background: #14111f; transition: all 0.6s; }
  .sw[aria-checked='true']::after { left: 37px; border-color: var(--gold); background: var(--gold); box-shadow: 0 0 14px 3px color-mix(in srgb, var(--gold) 60%, transparent); }
</style>
