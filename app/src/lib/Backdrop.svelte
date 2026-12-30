<script lang="ts">
  /* 整幅画就是那个生命：实时流动、呼吸、偏向你。不画任何点、线、形状。 */
  import { onMount } from 'svelte';
  import { app, enter } from './state.svelte';
  import { summons, arrived, film } from './assets';

  let canvas: HTMLCanvasElement;
  let video = $state<HTMLVideoElement>();
  let fallback = $state(false);
  const motion = matchMedia('(prefers-reduced-motion: reduce)');
  let calm = $state(motion.matches);
  onMount(() => {
    const update = () => { calm = motion.matches; };
    motion.addEventListener('change', update);
    return () => motion.removeEventListener('change', update);
  });

  const VS = 'attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}';
  const FS = `precision mediump float;
  uniform sampler2D a,b;uniform vec2 res,ptr;uniform float t,mixv,level,burst,energy,dim,gray;
  float h(vec2 p){return fract(sin(dot(p,vec2(41.3,289.1)))*43758.5453);}
  float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
    return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
  float fbm(vec2 p){float v=0.,s=.5;for(int i=0;i<4;i++){v+=s*n(p);p=p*2.03+7.1;s*=.5;}return v;}
  void main(){
    vec2 s=gl_FragCoord.xy/res; s.y=1.-s.y;
    float asp=res.x/res.y, img=16./9.;
    vec2 sc=asp>img?vec2(1.,img/asp):vec2(asp/img,1.);
    vec2 uv=(s-.5)*sc+.5; uv.x+=(1.-sc.x)*.22;
    vec2 f=vec2(.74,.39)+ptr*.025;
    float breath=sin(t*mix(.45,.85,1.-dim));
    uv=f+(uv-f)*(1.-.018*breath*mixv-.03*energy)*(.93+.07*(1.-level));
    vec2 q=vec2(fbm(uv*2.4+t*.035),fbm(uv*2.4-t*.028+5.2));
    vec2 r=vec2(fbm(uv*3.1+q*1.7+t*.05),fbm(uv*3.1+q*1.7-t*.04+1.7));
    float amp=(.012+.05*mixv+.03*energy+.32*burst)*(1.-.6*dim);
    vec2 w=uv+(r-.5)*amp-ptr*.012*exp(-3.*distance(uv,f));
    float soft=(1.-level)*.03;
    vec3 ca=vec3(0.),cb=vec3(0.);
    for(int i=0;i<5;i++){float an=float(i)*1.2566;vec2 o=vec2(cos(an),sin(an))*soft;
      ca+=texture2D(a,w+o).rgb;cb+=texture2D(b,w+o+(q-.5)*.02*mixv).rgb;}
    ca/=5.;cb/=5.;
    float d=distance(w*vec2(img,1.),f*vec2(img,1.));
    float front=mixv*2.6-d+(r.x-.5)*.9;
    float k=smoothstep(-.12,.28,front);
    vec3 c=mix(ca,cb,k);
    c+=vec3(1.,.78,.6)*burst*exp(-pow((front-.05)*4.,2.))*.55;
    c+=vec3(1.,.82,.66)*exp(-d*d*3.2)*(.07*mixv*(.5+.5*breath)+.2*energy);
    float l=dot(c,vec3(.3,.59,.11));
    c=mix(c,vec3(l),gray);
    c=mix(vec3(l*.3),c,.2+.8*level)*(.05+.95*level)*(1.-.62*dim);
    gl_FragColor=vec4(c,1.);
  }`;

  onMount(() => {
    if (calm) { fallback = true; return; }
    try { return startCanvas(); }
    catch { fallback = true; }
  });

  function startCanvas() {
    const gl = canvas.getContext('webgl', { antialias: false });
    if (!gl) { fallback = true; return; }
    const prog = gl.createProgram()!;
    for (const [type, src] of [[gl.VERTEX_SHADER, VS], [gl.FRAGMENT_SHADER, FS]] as const) {
      const sh = gl.createShader(type)!;
      gl.shaderSource(sh, src); gl.compileShader(sh); gl.attachShader(prog, sh);
    }
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) { fallback = true; return; }
    gl.useProgram(prog);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'p');
    gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    [summons, arrived].forEach((url, unit) => {
      const tex = gl.createTexture();
      const image = new Image();
      image.onerror = () => (fallback = true);
      image.onload = () => {
        gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, image);
        for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.texParameteri(gl.TEXTURE_2D, p, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      };
      image.src = url;
    });

    const u = (name: string) => gl.getUniformLocation(prog, name);
    gl.uniform1i(u('a'), 0); gl.uniform1i(u('b'), 1);
    const ids = { res: u('res'), ptr: u('ptr'), t: u('t'), mixv: u('mixv'), level: u('level'), burst: u('burst'), energy: u('energy'), dim: u('dim'), gray: u('gray') };

    const cur = { mixv: 0, level: app.level, energy: 0, dim: 0, gray: 0, x: 0, y: 0 };
    let px = 0, py = 0, t = 0, last = performance.now(), raf = 0, burstAt = -1;
    const move = (e: PointerEvent) => { px = e.clientX / innerWidth - 0.5; py = e.clientY / innerHeight - 0.5; };
    addEventListener('pointermove', move);

    const draw = (now: number) => {
      const dt = Math.min((now - last) / 1000, 0.05); last = now;
      if (fallback || gl.isContextLost()) { fallback = true; return; }
      if (calm) { raf = requestAnimationFrame(draw); return; }
      t += dt;
      const ease = (from: number, to: number, speed: number) => from + (to - from) * Math.min(1, dt * speed);
      const here = app.arrived || !app.first;
      if (app.arrived && burstAt < 0) burstAt = now;
      if (!here) burstAt = -1;
      const since = burstAt < 0 ? -1 : (now - burstAt) / 1000;
      const burst = since >= 0 && since < 7 ? Math.sin((since / 7) * Math.PI) ** 2 : 0;
      cur.mixv = ease(cur.mixv, here ? 1 : 0, here ? 0.55 : 3);
      cur.level = ease(cur.level, app.level, 1.3);
      cur.energy = ease(cur.energy, app.speaking ? 0.8 + 0.2 * Math.sin(now / 110) : app.calling ? 0.55 : 0, 3);
      cur.dim = ease(cur.dim, app.profile.rest ? 0.75 : 0, 1.2);
      cur.gray = ease(cur.gray, app.profile.rest ? 0.5 : 0, 1.2);
      cur.x = ease(cur.x, px, 1.4); cur.y = ease(cur.y, py, 1.4);

      const scale = Math.min(devicePixelRatio || 1, 1.5);
      const W = Math.round(canvas.clientWidth * scale), H = Math.round(canvas.clientHeight * scale);
      if (canvas.width !== W || canvas.height !== H) { canvas.width = W; canvas.height = H; gl.viewport(0, 0, W, H); }
      gl.uniform2f(ids.res, W, H); gl.uniform2f(ids.ptr, cur.x, cur.y);
      gl.uniform1f(ids.t, t); gl.uniform1f(ids.mixv, cur.mixv); gl.uniform1f(ids.level, cur.level);
      gl.uniform1f(ids.burst, burst); gl.uniform1f(ids.energy, cur.energy);
      gl.uniform1f(ids.dim, cur.dim); gl.uniform1f(ids.gray, cur.gray);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); removeEventListener('pointermove', move); };
  }

  // 有影片时，破开的那一刻播影片，播完停在末帧，随后溶回实时流动的画。
  let filming = $state(false);
  $effect(() => {
    if (!app.arrived) return;
    if (!video || calm) { enter(); return; }
    const player = video;
    let active = true;
    // The film itself is just over eight seconds. Only time out a stalled
    // player, so normal playback and a slow start both get the final frame.
    let stalled: ReturnType<typeof setTimeout>;
    let lastTime = -1;
    function progress() {
      if (!active || player.currentTime === lastTime) return;
      lastTime = player.currentTime;
      clearTimeout(stalled);
      stalled = setTimeout(() => { if (active) enter(); }, 5000);
    }
    player.addEventListener('timeupdate', progress);
    progress();
    async function play() {
      try {
        player.currentTime = 0;
        await player.play();
        if (active) filming = true;
      } catch {
        if (active) enter();
      }
    }
    void play();
    return () => {
      active = false;
      clearTimeout(stalled);
      player.removeEventListener('timeupdate', progress);
      filming = false;
      player.pause();
    };
  });
</script>

<div class="bg" aria-hidden="true">
  {#if fallback || calm}<img src={app.first && !app.arrived ? summons : arrived} alt="" style:filter="brightness({(0.1 + 0.9 * app.level) * (app.profile.rest ? 0.6 : 1)})" />{/if}
  <canvas bind:this={canvas} hidden={fallback || calm}></canvas>
  {#if film}<video bind:this={video} src={film} muted playsinline preload="auto" class={{ on: filming }}
    onended={() => { if (app.arrived) enter(); }} onerror={() => { if (app.arrived) enter(); }}></video>{/if}
  <div class="shade"></div>
</div>

<style>
  .bg { position: fixed; inset: 0; overflow: hidden; }
  img, canvas, video { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: 72% 50%; }
  video { opacity: 0; transition: opacity 2.4s ease; pointer-events: none; }
  video.on { opacity: 1; transition-duration: 0.9s; }
  .shade { position: absolute; inset: 0; background: linear-gradient(90deg, #0b0911de 0%, #0b0911a8 36%, transparent 68%), linear-gradient(0deg, #0b0911c7, transparent 36%); }
  @media (min-width: 981px) and (max-width: 1280px) {
    .shade { background: linear-gradient(90deg, #0b0911de, #0b0911a8 52%, #0b091178 67%, transparent 83%), linear-gradient(0deg, #0b0911c7, transparent 36%); }
  }
  @media (max-width: 980px) {
    .shade { background: linear-gradient(90deg, #0b0911dc, #0b091194), linear-gradient(0deg, #0b0911b0, transparent 42%); }
  }
</style>
