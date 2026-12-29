import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {root,inventory} from '../scripts/plugins.mjs';
import {inspect} from '../scripts/check-config.mjs';
import {version} from '../src/runtime/release.mjs';

test('guides link to shipped files, name each module, and use valid standalone profiles and versions',async()=>{
  const get=file=>fs.readFileSync(path.join(root,file),'utf8');
  const guides=['README.md','CHANGELOG.md','companions/desktop/README.md',
    ...fs.readdirSync(path.join(root,'docs')).filter(name=>name.endsWith('.md')).map(name=>'docs/'+name)];
  for (const file of guides) {
    const content=get(file);
    for (const [,name] of content.matchAll(/\[[^\]\n]*\]\(([^)\n]+)\)/g)) {
      if (/^(?:https?:|#)/.test(name)) continue;
      const target=path.resolve(root,path.dirname(file),name.split('#')[0]);
      assert.ok(fs.existsSync(target),file+' links to missing file '+name);
    }
    for (const [,text] of content.matchAll(/^~~~json\n([\s\S]*?)\n~~~$/gm)) {
      const profile=JSON.parse(text);
      if (['plugins','model','routing','managedModel','tools','onebot'].some(k=>Object.hasOwn(profile,k))) {
        if (profile.plugins?.ping) continue;
        const report=await inspect(profile);
        assert.ok(report.ok,file+' '+JSON.stringify(report.errors));
      }
    }
  }
  const {entries,errors}=await inventory();
  assert.deepEqual(errors,[]);
  const list=get('docs/PLUGINS.md');
  for (const entry of entries) assert.ok(list.includes('| `'+entry.id+'` |'),entry.id);
  for (const name of ['package.json','package-lock.json']) assert.equal(JSON.parse(get(name)).version,version,name);
  const sections=JSON.parse(get('tests/contracts/features.json'));
  for(const status of ['本机','适配','替代']) {
    const count=sections.filter(row=>row.status===status).length;
    assert.ok(get('README.md').includes(count+' 组'+({本机:'为本机',适配:'包含外部适配',替代:'使用独立替代'})[status]),status);
  }
});
