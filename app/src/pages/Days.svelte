<script lang="ts">
  import { surface, focusOnEntry } from '../lib/motion';
</script>

<div class="page">
  <span class="lat" {@attach surface()}>vestigia</span>
  <h1 class="title" tabindex="-1" {@attach focusOnEntry} {@attach surface(80)}>行迹</h1>
  <p class="say soft" {@attach surface(180)}>生活模拟尚未启用，暂无行迹。</p>
</div>
