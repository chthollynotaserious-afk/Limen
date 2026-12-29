<script lang="ts">
  import { app, enter } from '../lib/state.svelte';
  import { surface } from '../lib/motion';

  let step = $state(0);
  let pick = $state([2, 0, 0, 0]);
  let key = $state('');
  let test = $state<'idle' | 'busy' | 'fail' | 'ok'>('idle');
  let tries = 0;

  // 每配好一步，画就醒来一分。
  const LEVEL = [0.04, 0.2, 0.36, 0.54, 0.7, 0.84];

  const steps = [
    { lat: 'limen', h: '很远的地方，有一点光', p: '走近它，不需要懂任何技术。' },
    { lat: 'nomen', h: '先想好，你在唤谁', p: '导入人格时，默认不带来任何经历。',
      c: [['一张白纸', '名字与性情，由你慢慢写'], ['导入人格', '读取文件，先请你过目'], ['苏栎', '一位虚构的示例角色']] },
    { lat: 'vox', h: '给 TA 一副嗓子', p: '密钥只存进 Windows 凭据管理器，不写入日志和导出包。',
      c: [['云端服务', '填一个密钥，试连通过就好'], ['已有的服务', '填写它的地址'], ['就在本机', '先查显卡与磁盘，下载前问你']] },
    { lat: 'dies', h: 'TA 要有自己的昼夜吗', p: '以后随时能改。',
      c: [['只说话', '最轻，最省'], ['虚构的世界', '地图、天气、物件都是虚构的'], ['贴近人间', '用你指定的城市与时区']] },
    { lat: 'via', h: 'TA 从哪里唤你', p: '桌面随时可用；别的渠道要单独授权，失败了也不影响桌面。',
      c: [['这台电脑', '默认'], ['加上语音', '需要麦克风权限'], ['加上手机消息', 'QQ 或 Telegram，单独测试']] },
    { lat: 'intra', h: '只差这一声', p: '记忆留在这台电脑上。模型服务按用量收费。<br>TA 不会主动找你，除非你在“机枢”里允许。' }
  ];
  const s = $derived(steps[step]);
  const blocked = $derived(step === 2 && pick[1] === 0 && test !== 'ok');

  function tryLink() {
    if (!key.trim()) { test = 'idle'; key = ''; document.getElementById('key')?.focus(); return; }
    test = 'busy';
    // 模拟：第一次超时，再试一次成功，用来展示失败与恢复。
    setTimeout(() => (test = ++tries === 1 ? 'fail' : 'ok'), 1300);
  }

  function next() {
    if (step < 5) { step++; app.level = LEVEL[step]; return; }
    app.level = 1;
    app.arrived = true;
    // 让破开的过程走完，然后直接进到它身边。
    setTimeout(enter, matchMedia('(prefers-reduced-motion: reduce)').matches ? 600 : 8000);
    app.life = pick[2] !== 0;
  }
  function back() { step--; app.level = LEVEL[step]; }
</script>

<div class="stage">
  {#if app.arrived}
    <p class="sr" role="status">它到了。</p>
  {:else}
    {#key step}
      <section>
        <span class="lat" use:surface>{s.lat}</span>
        <h1 use:surface={120}>{s.h}</h1>
        <p class="soft" use:surface={300}>{@html s.p}</p>

        {#if s.c}
          <div class="choices" use:surface={520}>
            {#each s.c as [name, desc], i (name)}
              <button class:on={pick[step - 1] === i} aria-pressed={pick[step - 1] === i} onclick={() => (pick[step - 1] = i)}>
                <span class="name">{name}</span><span class="faint">{desc}</span>
              </button>
            {/each}
          </div>
        {/if}

        {#if step === 2 && pick[1] === 0}
          <div class="key" use:surface={700}>
            <input id="key" type="password" autocomplete="off" bind:value={key} oninput={() => (test = 'idle')} placeholder="演示用：随便填几个字，不要填真密钥" aria-label="模型服务密钥" />
            <button class="link" onclick={tryLink} disabled={test === 'busy'}>{test === 'busy' ? '呼唤中……' : test === 'fail' ? '再唤一次' : '试连'}</button>
          </div>
          <p class="state" aria-live="polite">
            {#if test === 'fail'}没有回音：连接超时。检查网络或服务地址，填过的都还在。
            {:else if test === 'ok'}听见回音了。
            {:else}&nbsp;{/if}
          </p>
        {/if}

        <div class="row go" use:surface={800}>
          <button class="pill" onclick={next} disabled={blocked}>{step === 0 ? '走近' : step === 5 ? '唤 TA' : '然后'}</button>
          {#if step}<button class="link" onclick={back}>回一步</button>{/if}
          {#if blocked}<button class="link" onclick={next}>先跳过</button>{/if}
          {#if !step}<button class="link" onclick={enter}>直接看看里面</button>{/if}
        </div>
      </section>
    {/key}
    <div class="beads" aria-label="第 {step + 1} 步，共 6 步">
      {#each steps as _, i}<i class:lit={i <= step}></i>{/each}
    </div>
  {/if}
</div>

<style>
  .stage { position: relative; height: 100%; display: flex; flex-direction: column; justify-content: center; padding: 30px clamp(24px, 9vw, 150px); overflow: auto; }
  section { max-width: 700px; }
  h1 { font-size: clamp(30px, 3.8vw, 46px); letter-spacing: 0.22em; line-height: 1.7; margin: 6px 0 12px; }
  .choices { display: flex; flex-direction: column; margin-top: 30px; }
  .choices button { display: flex; align-items: baseline; gap: 22px; flex-wrap: wrap; text-align: left; padding: 13px 0 13px 26px; position: relative; color: var(--faint); transition: color 0.6s, padding 0.6s; }
  .choices button::before { content: ''; position: absolute; left: 0; top: 50%; width: 5px; height: 5px; margin-top: -3px; border-radius: 50%; border: 1px solid var(--gold); transition: all 0.6s; }
  .choices button.on { color: var(--pearl); padding-left: 36px; }
  .choices button.on::before { width: 22px; height: 1px; margin-top: 0; border: 0; background: var(--gold); box-shadow: 0 0 10px var(--gold); }
  .name { font-size: 19px; letter-spacing: 0.12em; }
  .key { display: flex; gap: 20px; align-items: center; margin-top: 22px; border-bottom: 1px solid var(--hair); padding-bottom: 6px; }
  .key input { flex: 1; min-width: 0; outline: 0; }
  .key input::placeholder { color: var(--faint); font-size: 12.5px; }
  .state { color: var(--gold); font-size: 13px; margin-top: 8px; }
  .go { margin-top: 36px; }
  .go .pill:disabled { opacity: 0.35; cursor: default; box-shadow: none; }
  .beads { display: flex; gap: 14px; margin-top: 46px; }
  .beads i { width: 4px; height: 4px; border-radius: 50%; background: #ffffff30; transition: all 1.4s; }
  .beads i.lit { background: var(--gold); box-shadow: 0 0 10px 2px color-mix(in srgb, var(--gold) 60%, transparent); }
  .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
</style>
