#!/bin/bash
set -euo pipefail
umask 077
sourceDir=$(realpath "$1")
cd "$(dirname "$0")/.."
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/home" "$tmp/denia"
run() {
  env -i PATH="$PATH" HOME="$tmp/home" DENIA_HOME="$tmp/denia" TMPDIR="$tmp" LANG=C.UTF-8 nice -n 15 node "$@"
}
run scripts/stage-voice.mjs melo "$sourceDir" > "$tmp/plan.json"
run --input-type=module - "$tmp/plan.json" <<'JS'
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createDenia} from './src/core.mjs';
import {operation} from './src/channels/operations.mjs';
const {pack,files,bytes}=JSON.parse(fs.readFileSync(process.argv[2]));
const open=()=>createDenia({plugins:{voice:{enabled:true,packs:[pack]}}},()=>{throw Error('external delivery')});
let app=await open();
const act=async(action='',extra={})=>{
  const res=await operation(app,action?'POST':'GET','/api/voice/packs'+(action?'/'+action:''),
    {id:pack.id,...extra});
  assert.equal(res.status,200,res.data.code);
  return res.data;
};
try {
  const inspect=await act('import-inspect');
  assert.equal(inspect.sha256,pack.offlineSha256);
  await act('import',{code:inspect.code});
  await act('import-delete-source',{sha256:inspect.sha256});
  await act('activate');
  const preview=async()=>{
    const {audio,mime}=await act('sample',{text:'下午三点我们在河边见。'});
    assert.equal(mime,'audio/wav');
    const buffer=Buffer.from(audio,'base64');
    assert.equal(buffer.toString('ascii',0,4),'RIFF');
    assert.ok(buffer.length>10000);
    return buffer.length;
  };
  const first=await preview();
  await act('stop');
  await act('remove');
  await app.close();
  app=await open();
  assert.equal((await act()).hasBackup,true);
  await act('restore');
  await act('start');
  const second=await preview();
  const info=await act();
  assert.equal(info.packs[0].staged,false);
  assert.ok(info.packs[0].chars>0);
  console.log(JSON.stringify({files,bytes,sha256:inspect.sha256,first,second,usage:info.packs[0].chars}));
} finally {await app.close();}
JS
