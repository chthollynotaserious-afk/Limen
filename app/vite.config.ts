import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { viteSingleFile } from 'vite-plugin-singlefile';

// 单文件产物仅为了演示时可直接双击打开；接入 Tauri 时去掉 viteSingleFile。
export default defineConfig({ base: './', plugins: [svelte(), viteSingleFile()] });
