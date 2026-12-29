import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {boundary} from '../scripts/check-boundaries.mjs';
import {inventory,root} from '../scripts/plugins.mjs';
import {grants} from '../src/plugin-policy.mjs';

test('dependency checks reject reverse imports, plugin peers, transport binding and old roots',async()=>{
  assert.equal(boundary('src/core.mjs','src/plugins/voice/index.mjs'),'EAGER_PLUGIN_IMPORT');
  assert.equal(boundary('src/plugins/a/a.js','src/plugins/b/b.js'),'CROSS_PLUGIN_IMPORT');
  assert.equal(boundary('src/plugins/a/a.js','src/plugin-host/host.mjs'),'HOST_IMPLEMENTATION_IMPORT');
  assert.equal(boundary('src/runtime/endpoints.mjs','src/channels/admin.mjs'),'CONCRETE_TRANSPORT_IMPORT');
  assert.equal(boundary('src/runtime/session.mjs','src/onebot.mjs'),'CONCRETE_TRANSPORT_IMPORT');
  assert.equal(boundary('src/runtime/session.mjs','src/bridge/app/foo.mjs'),'LEGACY_OR_EXTERNAL_IMPORT');
  assert.equal(boundary('src/plugins/a/a.js','src/plugins/a/b.js'),undefined);
  const {entries,errors}=await inventory();
  assert.deepEqual(errors,[]);
  for (const {id,ports,type} of entries) if (type==='plugins' && Object.hasOwn(grants,id)) {
    assert.deepEqual(ports,grants[id],id);
  }
  const checked=spawnSync(process.execPath,['--experimental-vm-modules',
    fileURLToPath(new URL('../scripts/check-boundaries.mjs',import.meta.url))],
    {cwd:root,encoding:'utf8',timeout:15000});
  assert.equal(checked.status,0,checked.stdout+checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).errors,[]);
});

test('the packaged runtime has no fixed service fallback or inherited deployment directory',async()=>{
  const {inheritedDependency:check}=await import('../scripts/check-boundaries.mjs');
  assert.equal(check('src/a.mjs','http://127.0.0.1:8011'),'FIXED_LOCAL_SERVICE');
  assert.equal(check('src/a.mjs','/__sample_cloud__/app'),'INHERITED_PATH');
  assert.equal(check('src/onebot.mjs','const key=cfg.dsh.token'),'LEGACY_SERVICE');
  assert.equal(check('src/a.mjs','http://127.0.0.1:'+''),undefined);
  for (const key of ['SEALED_FILE','MEMORY_DB','STATE_DIR','LOCAL_WORKER_URL','VISION_USAGE_FILE'])
    assert.equal(check('src/a.mjs','process.env.DENIA_'+key),'INHERITED_PROFILE_OVERRIDE');
});
