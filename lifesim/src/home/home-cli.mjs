#!/usr/bin/env node
// 用法：node home-cli.mjs <op> '<json 参数>'  →  stdout 一行 JSON。
// op 的 grant（赠送）只给主人命令用；工具层不暴露。
import { createHomeApi } from './home-api.mjs';

const op = String(process.argv[2] || '');
let args = {};
try { args = process.argv[3] ? JSON.parse(process.argv[3]) : {}; } catch { /* 空参数 */ }
const dbPath = process.env.LIFESIM_DB || undefined;
const api = createHomeApi({ dbPath });
try {
  // 看储蓄/存取款时先按需刷新 HSBC 利率（12 小时内不重复去抓；失败沿用旧数字，不影响操作）
  if (['savings', 'deposit', 'withdraw', 'wallet', 'view'].includes(op) && process.env.LIFESIM_NO_NET !== '1') {
    try { await api.refreshRatesIfStale(); } catch { /* 沿用旧数字 */ }
  }
  console.log(JSON.stringify(api.run(op, args)));
} finally {
  api.close();
}
