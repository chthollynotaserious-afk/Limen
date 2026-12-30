import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { viteSingleFile } from 'vite-plugin-singlefile';

// Serve the single page through the loopback preview. Keep dependency notices
// alongside it, even though the local server only needs the page itself.
export default defineConfig({
  base: './',
  build: { license: { fileName: 'THIRD-PARTY.md' } },
  plugins: [svelte(), viteSingleFile()]
});
