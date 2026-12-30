<script lang="ts">
  import { app, change, enter } from '../lib/state.svelte';
  import { explain, Problem, type Model } from '../lib/client';
  import { surface, focusOnEntry } from '../lib/motion';
  import ModelFields from '../lib/ModelFields.svelte';

  let step = $state(0);
  let stage: HTMLDivElement;
  let existing = $state('');
  let name = $state('');
  let persona = $state('');
  let draft = $state({ endpoint: '', name: '' });
  let checked = $state<Model | null>(null);
  let testing = $state(false);
  let leaving = $state(false);
  let returnButton = $state<HTMLButtonElement>();
  let error = $state('');

  $effect(() => {
    if (testing) error = '';
  });

  // 每配好一步，画就醒来一分。
  const LEVEL = [0.04, 0.2, 0.36, 0.54, 0.7, 0.84];
  const steps = [
    { lat: 'limen', h: '很远的地方，有一点光', p: '走近它，不需要懂任何技术。' },
    { lat: 'nomen', h: '先想好，你在唤谁', p: '从一张白纸开始。名字与性情，由你慢慢写。' },
    { lat: 'vox', h: '听一听，能否回应', p: '连接这台电脑上已运行的模型。先跳过也能记事，以后在「机枢」接通对话。' },
    { lat: 'dies', h: 'TA 要有自己的昼夜吗', p: '这一程，先从你们之间的对话开始。' },
    { lat: 'via', h: 'TA 从哪里唤你', p: '你来时才回应。不会主动联系，也不会读取文件或使用麦克风。' },
    { lat: 'intra', h: '只差这一声', p: '角色与记忆各自保存在这台电脑上。对话时，模型会读到性情、当前对话和开启召回的记忆。' }
  ];
  const s = $derived(steps[step]);
  const role = $derived(name.trim().normalize('NFC'));
  const invalid = $derived(!/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,39}$/u.test(role) ||
    /^(?:default|con|prn|aux|nul|com\d|lpt\d)$/i.test(role));
  const taken = $derived(app.profile.roles.includes(role));
  const blocked = $derived(testing || app.changing || (step === 1 && (invalid || taken || persona.length > 1000)) || (step === 2 && !checked));

  function move(to: number) {
    leaving = false;
    error = '';
    stage.scrollTop = 0;
    step = to;
    app.level = LEVEL[to];
  }
  function stay() {
    leaving = false;
    returnButton?.focus();
  }
  async function resume() {
    if (!existing || app.changing) return;
    error = '';
    try {
      await change('switch', { role: existing });
      enter();
    } catch (e) { error = explain(e); }
  }
  async function next() {
    if (blocked) return;
    if (step < 5) { move(step + 1); return; }
    error = '';
    try {
      await change('create', { role, persona: persona.trim(), model: checked });
      app.level = 1;
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) { enter(); return; }
      app.arrived = true;
    } catch (e) {
      // A later probe in another window can supersede this one.
      if (e instanceof Problem && e.code === 'MODEL_UNTESTED') {
        checked = null;
        move(2);
      }
      error = explain(e);
    }
  }
</script>

<svelte:window onkeydown={e => { if (leaving && e.key === 'Escape' && !e.isComposing) stay(); }} />

<div class="stage" aria-label="初见" role="region" bind:this={stage}>
  {#if app.arrived}
    <p class="sr" role="status">它到了。</p>
    <button class="link skip" onclick={enter} {@attach focusOnEntry}>跳过影片</button>
  {:else}
    {#key step}
      <section>
        <span class="lat" {@attach surface()}>{s.lat}</span>
        <h1 tabindex="-1" {@attach focusOnEntry} {@attach surface(120)}>{s.h}</h1>
        <p class="soft" {@attach surface(300)}>{s.p}</p>
        {#if !step && !app.profile.role && app.profile.roles.length}
          <div class="row fields" {@attach surface(520)}>
            <label>已有角色
              <select aria-label="已有角色" bind:value={existing} disabled={app.changing}>
                <option value="" disabled>选择一个角色</option>
                {#each app.profile.roles as name (name)}<option value={name}>{name}</option>{/each}
              </select>
            </label>
            <button class="link" disabled={app.changing || !existing} onclick={resume}>回到它身边</button>
          </div>
        {:else if step === 1}
          <div class="fields" {@attach surface(520)}>
            <label>角色名字
              <input bind:value={name} placeholder="取一个名字" autocomplete="off" required
                aria-describedby="name-tip" aria-invalid={!!role && (invalid || taken)} />
            </label>
            <p class="faint" id="name-tip">
              {#if taken}这个名字已在使用，请换一个。{:else if role && invalid}这个名字不可用。{/if}
              1 至 40 个字母、汉字或数字，也可以在中间加短横线、下划线。创建后名字固定。
            </p>
            <label>简短性情
              <textarea rows="2" bind:value={persona} placeholder="可以留空，日后在「其人」慢慢补写。"></textarea>
            </label>
            {#if persona.length > 1000}<p role="alert">请将性情精简到 1000 字以内，原文未截断。</p>{/if}
            <p class="faint">创建前，名字与性情只留在本页，刷新会清空。</p>
          </div>
        {:else if step === 2}
          <ModelFields bind:draft bind:checked bind:busy={testing} />
        {:else if step === 3 || step === 4}
          <div class="choices" {@attach surface(520)}>
            <p class="on">{step === 3 ? '只说话' : '这台电脑'}</p>
            <p class="faint">{step === 3 ? '生活模拟尚未启用，「行迹」暂不展开。' : '语音与手机消息尚未接入。'}</p>
          </div>
        {:else if step === 5}
          <div class="choices" {@attach surface(520)}>
            <p class="on">{role}</p>
            <p class="faint">{checked ? `本机模型 · ${checked.name}` : '模型未配置，可先记事。'}</p>
          </div>
        {/if}

        {#if error}<p role="alert">{error}</p>{/if}
        <div class="row go" {@attach surface(800)}>
          <button class="pill" onclick={next} disabled={blocked}>
            {step === 0 ? '走近' : step === 5 ? '唤 TA' : '然后'}
          </button>
          {#if step}
            <button class="link" disabled={app.changing || testing} onclick={() => move(step - 1)}>回一步</button>
          {/if}
          {#if step === 2}
            <button class="link" disabled={testing} onclick={() => { checked = null; move(3); }}>先跳过</button>
          {/if}
          {#if app.profile.role}
            <button class="link" bind:this={returnButton} disabled={app.changing || testing}
              onclick={() => { if (name || persona || draft.endpoint || draft.name) leaving = true; else enter(); }}>回到原角色</button>
          {/if}
        </div>
        {#if leaving}
          <div class="row" role="group" aria-label="放弃创建">
            <p class="faint">离开会丢弃这次填写的内容。</p>
            <button class="link" onclick={stay} {@attach focusOnEntry}>继续创建</button>
            <button class="link" disabled={app.changing || testing} onclick={enter}>放弃并返回</button>
          </div>
        {/if}
        <div class="beads" aria-label="第 {step + 1} 步，共 6 步" role="img">
          {#each steps as item, i (item.lat)}<i class={{ lit: i <= step }}></i>{/each}
        </div>
      </section>
    {/key}
  {/if}
</div>

<style>
  .stage { position: relative; height: 100%; overflow: auto; }
  section { display: flex; flex-direction: column; justify-content: center; min-height: 100%; padding: 32px clamp(24px, 9vw, 150px); }
  section > * { width: min(660px, 100%); }
  h1 { font-size: clamp(30px, 3.8vw, 46px); letter-spacing: 0.22em; line-height: 1.7; margin: 6px 0 12px; text-wrap: balance; }
  p { text-wrap: pretty; overflow-wrap: anywhere; }
  .fields, .choices { margin-top: 26px; }
  .choices p { display: flex; align-items: center; gap: 14px; padding: 10px 0; }
  .choices p::before { content: ''; flex: none; width: 5px; height: 5px; margin: 0 8px; border: 1px solid var(--gold); border-radius: 50%; }
  .choices .on { color: var(--pearl); font-size: 19px; }
  .choices .on::before { width: 22px; height: 1px; margin: 0; border: 0; background: var(--gold); box-shadow: 0 0 10px var(--gold); }
  .go { margin-top: 34px; }
  .beads { display: flex; gap: 14px; margin-top: 46px; }
  .beads i { width: 4px; height: 4px; border-radius: 50%; background: #ffffff40; transition: all 1.4s; }
  .beads i.lit { background: var(--gold); box-shadow: 0 0 10px 2px color-mix(in srgb, var(--gold) 60%, transparent); }
  .row.fields { align-items: flex-end; }
  .row.fields label { width: min(300px, 100%); }
  .skip { position: fixed; bottom: 32px; left: 8vw; color: var(--pearl); }
  @media (max-width: 640px), (max-height: 620px) {
    section { padding: 20px 24px; }
    .beads { margin-top: 24px; }
    .go { margin-top: 20px; }
    .fields, .choices { margin-top: 14px; }
  }
</style>
