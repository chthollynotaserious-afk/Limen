import {crc32,deflateRawSync} from 'node:zlib';
import {spawnSync} from 'node:child_process';
import assert from 'node:assert/strict';
export function zip(entry,content,{link=false,corrupt=false,maxSize,flags=0}={}) {
  const name=Buffer.from(entry),data=Buffer.from(content),payload=deflateRawSync(data);
  const local=Buffer.alloc(30),central=Buffer.alloc(46),end=Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50,0);local.writeUInt16LE(20,4);
  local.writeUInt16LE(flags,6);local.writeUInt16LE(8,8);
  local.writeUInt32LE(corrupt?7:crc32(data),14);
  local.writeUInt32LE(payload.length,18);local.writeUInt32LE(maxSize??data.length,22);local.writeUInt16LE(name.length,26);
  central.writeUInt32LE(0x02014b50,0);local.copy(central,6,4);
  if (link) central.writeUInt32LE(0xa0000000,38);
  end.writeUInt32LE(0x06054b50,0);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+name.length,12);end.writeUInt32LE(local.length+name.length+payload.length,16);
  return Buffer.concat([local,name,payload,central,name,end]);
}
export function sampleMedia() {
  const run=(args,input)=>{
    const r=spawnSync('ffmpeg',['-nostdin','-loglevel','error','-filter_threads','1','-filter_complex_threads','1',
      ...args,'pipe:1'],{input});
    assert.equal(r.status,0,r.stderr.toString());
    return r.stdout;
  };
  const sample=run(['-f','lavfi','-i','color=black:s=96x72:d=1:r=6','-f','lavfi','-i','color=white:s=96x72:d=1:r=6',
    '-f','lavfi','-i','anullsrc=r=16000:cl=mono:d=2','-filter_complex','[0:v][1:v]concat=n=2:v=1:a=0[vid]',
    '-map','[vid]','-map','2:a','-threads','1','-c:v','mpeg4','-c:a','aac','-f','mp4','-movflags','frag_keyframe+empty_moov']);
  const gif=run(['-i','pipe:0','-an','-threads','1','-vf','fps=3','-loop','0','-f','gif'],sample);
  const voice=run(['-f','lavfi','-i','anoisesrc=duration=1:color=pink:seed=7','-threads','1','-ar','16000','-f','wav']);
  return {sample,gif,voice};
}
