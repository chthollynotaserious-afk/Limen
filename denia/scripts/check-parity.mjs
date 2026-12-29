import {routeGuide} from './route-guide.mjs';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
import {root,inventory} from './plugins.mjs';

const file=name=>path.join(root,name);
const read=name=>fs.readFileSync(file(name),'utf8');
const input=name=>read('tests/contracts/'+name+'.txt').trim().split('\n');
const escape=s=>s.replaceAll('|','\\|');
export async function verifyParity({write=false}={}) {
  const {entries}=await inventory();
  const plugins=entries.map(r=>r.id);
  const features=JSON.parse(read('tests/contracts/features.json'));
  assert.equal(new Set(features.map(r=>r.id)).size,features.length);
  const routes=input('http-routes'),tools=input('tool-names');
  for (const [key,baseline,n] of [['http',routes,217],['tools',tools,167]]) {
    assert.equal(new Set(baseline).size,n);
    assert.deepEqual(features.flatMap(x=>x[key]).sort(),[...baseline].sort(),key);
  }
  for (const f of features) {
    assert.match(f.id,/^[a-z][a-z0-9-]*$/);
    assert.ok(['本机','适配','替代','停用'].includes(f.status),f.id);
    assert.ok(f.area && f.entry && f.scope && f.tests.length,f.id);
    for (const t of f.tests) {
      assert.match(t,/^[a-z][a-z0-9-]*$/);
      assert.ok(fs.existsSync(file('tests/'+t+'.test.mjs')),t);
    }
    for (const id of f.modules) assert.ok(plugins.includes(id),id);
  }
  assert.deepEqual([...new Set(features.flatMap(x=>x.modules))].sort(),plugins.sort());
  const catalogue=features.filter(f=>f.status!=='停用')
    .map(({id,area,entry,scope,modules,status})=>[id,area,entry,scope,modules,status==='本机'?'verified':'testing']);
  const source='// Generated from tests/contracts/features.json by scripts/check-parity.mjs --write.\n'+
    'export const catalogue=[\n'+catalogue.map(row=>'  '+JSON.stringify(row)+',\n').join('')+'];\n';
  const lines=['# 独立版能力对照','',
    '查找一个旧地址对应的独立版工具、命令或管理接口，请看[逐条路径对照](ROUTES.md)。','',
    '本表以离线源码中的 '+routes.length+' 个 HTTP 路径字面量和 '+tools.length+' 个工具名为索引，另列独立版组件。路径包括前缀和多种请求方式。每个索引只归到一组，逐项映射见 [features.json](../tests/contracts/features.json)。',
    '', '数量核对仅说明清单覆盖。请结合每组的验收边界与测试判断能否满足使用条件。旧地址未必在独立版中继续开放。没有连接生产服务、真实账号或外部投递目标。','',
    '- **本机**项目有本地实现和隔离测试。按功能需要启用对应组件、授权或安装可选工具。',
    '- **适配**项目涉及账号、模型服务、设备或外部工作端，当前只能确认本地接口和已测试的模拟行为。',
    '- **替代**项目使用独立版入口，行为差异见最后一列。',
    '- **停用**项目不会操作原宿主，不能计为完全等价。','',
    '| 能力 | 范围 | 路径 / 工具 | 独立入口 | 验收边界 |','| --- | --- | --- | --- | --- |',
    ...features.map(f=>`| ${f.area} | ${f.status} | ${f.http.length} / ${f.tools.length} | ${escape(f.entry)} | ${escape(f.scope)} |`),
    '','## 对照测试','',
    ...features.map(f=>'- '+f.area+'　'+f.tests.map(t=>'['+t+'](../tests/'+t+'.test.mjs)').join(' · ')),''];
  for (const [name,expected] of [['src/runtime/catalogue.mjs',source],['docs/PARITY.md',lines.join('\n')],['docs/ROUTES.md',routeGuide(read,routes,features)]]) {
    if (write) fs.writeFileSync(file(name),expected);
    else assert.ok(read(name)===expected,name+' is out of date. Run node scripts/check-parity.mjs --write');
  }
  return {routes:routes.length,tools:tools.length,areas:features.length,modules:plugins.length};
}
if (process.argv[1]===fileURLToPath(import.meta.url)) console.log(await verifyParity({write:process.argv.includes('--write')}));
