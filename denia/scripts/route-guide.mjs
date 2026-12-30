import assert from 'node:assert/strict';
import {classify} from '../src/runtime/operator.mjs';

const direct=['GET','POST','GET/POST','TWO-STEP'];
const names={PREFIX:'路径前缀',MCP:'工具',VIEW:'管理视图',COMMAND:'主人命令',PANEL:'工作台',POLICY:'授权规则',VISUAL:'绘图端口',
  'TWO-STEP':'POST 两步确认'};
export function routeGuide(read,routes,features) {
  const data=JSON.parse(read('tests/contracts/route-map.json'));
  const tools=JSON.parse(read('tests/contracts/tool-requests.json'));
  assert.deepEqual(data.map(r=>r[0]),routes);
  const grouped=Object.fromEntries(features.flatMap(f=>f.http.map(path=>[path,f])));
  const lines=data.map(row=>{
    const [path,kind,target,note]=row;
    assert.ok(row.length===4 && row.every(x=>typeof x==='string'&&!/[|\n`]/.test(x)),path);
    assert.equal(kind==='PREFIX',/[-/]$/.test(path),path);
    assert.ok(direct.includes(kind)||Object.hasOwn(names,kind),kind);
    assert.equal(!!target,!direct.includes(kind)&&kind!=='PREFIX',path);
    if (kind==='MCP') assert.ok(Object.hasOwn(tools,target),target);
    if (kind==='COMMAND') assert.ok(classify(target),target);
    if (kind==='PANEL') assert.ok(read('src/channels/admin.mjs').includes("'"+target+"'"),target);
    if (kind==='VISUAL') assert.ok(read('scripts/visual-worker.mjs').includes("request('"+target.split('/').pop()+"'"),target);
    if (kind==='POLICY') assert.ok(note,path);
    const scope=grouped[path];
    const entry=target?'`'+target+'`':'';
    return '| `'+path+'` | '+scope.area+' | '+(names[kind]??kind)+' | '+entry+(entry&&note?' · ':'')+note+' |';
  });
  const counts=types=>data.filter(row=>types.includes(row[1])).length;
  return ['# 旧版路径与独立版入口','',
    '离线快照共 '+routes.length+' 条路径字面量。'+counts(direct)+' 条在私有管理端有同名入口，'+
      counts(['PREFIX'])+' 条是前缀，'+counts(['MCP','COMMAND','VIEW','PANEL','VISUAL'])+' 条改用其他入口，'+
      counts(['POLICY'])+' 条由独立授权规则处理。目录覆盖不代表旧版请求体、响应或账号效果完全兼容。',
    '',
    '- GET、POST 使用同一行左侧路径和独立版管理员凭证。管理端需要已启用对应插件、权限和提供方。语音包读取需显式配置音色。额度按已激活音色读取，也可在 GET 加 `?id=音色编号`。',
    '- 写操作需 `confirm:true`。插件参数放在 `params` 中，专用接口和两步确认参见 [通道说明](CHANNELS.md)。',
    '- 管理视图使用 POST `/manage/view`，参数包括 `name` 和可选的 `params`。主人命令可在私聊或工作台使用。工具需配置对应范围，修改提案仍由主人审核。',
    '- 绘图工作端使用单独的端口和凭证。路径前缀不可直接调用。旧版宿主的凭证、进程和控制端无需接入。',
    '- [路径测试](../tests/route-inventory.test.mjs) 逐条在回环端口检查鉴权、读取、未确认请求和已取消的地址。各写操作及替代功能的行为测试见[按领域验收表](PARITY.md)。',
    '',
    '| 离线路径 | 能力 | 方式 | 独立入口或使用条件 |',
    '| --- | --- | --- | --- |',...lines,''].join('\n');
}
