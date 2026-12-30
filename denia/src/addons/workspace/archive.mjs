import {crc32,inflateRawSync} from 'node:zlib';
import {safeText} from '../../sensitive.js';

const fail=()=>{throw Error('INVALID_ARCHIVE');};
const decode=buffer=>new TextDecoder('utf-8',{fatal:true}).decode(buffer);
export function entryName(name) {
  if (!name||name.normalize('NFC')!==name||name.length>210||safeText(name)!==name||name.split('/').length>5||
      name.split('/').some(p=>!(/^[\p{L}\p{N}_][\p{L}\p{N}_.()-]{0,119}$/u.test(p))||p.endsWith('.')||
        /^(con|prn|aux|nul|com\d|lpt\d|cookies?|credentials?|passwords?|tokens?|secrets?|id_rsa)(\.|$)/i.test(p))) fail();
  return name;
}

// Classic single-volume ZIP only. No external decompressor, paths on disk,
// links, encrypted members, nested archives or implicit full extraction.
export function archive(buffer) {
  const end=buffer.lastIndexOf(Buffer.from([80,75,5,6]));
  const u16=n=>buffer.readUInt16LE(n),u32=n=>buffer.readUInt32LE(n);
  if (end<0||end+22>buffer.length||end+22+u16(end+20)!==buffer.length||u16(end+4)||u16(end+6)||
      u16(end+8)!==u16(end+10)||u16(end+10)>256||u32(end+16)+u32(end+12)!==end) fail();
  const entries=new Map(),seen=new Set(),ranges=[];
  let at=u32(end+16),remaining=8388608;
  for (let i=0;i<u16(end+10);i++) {
    if (at+46>end||u32(at)!==0x02014b50) fail();
    const method=u16(at+10),flags=u16(at+8),crc=u32(at+16),compressed=u32(at+20),size=u32(at+24);
    const start=u32(at+42),length=u16(at+28),type=(u32(at+38)>>>16)&0xf000;
    if (u16(at+34)||flags&~0x80e || ![0,8].includes(method)||size>2097152||size>remaining||
        (method===0&&size!==compressed)||![0,0x4000,0x8000].includes(type)||
        start+30>u32(end+16)||u32(start)!==0x04034b50||u16(start+8)!==method||u16(start+6)!==flags||
        (!(flags&8) && (u32(start+14)!==crc||u32(start+18)!==compressed||u32(start+22)!==size))||
        !length||length>768||u16(start+26)!==length) fail();
    const raw=buffer.subarray(at+46,at+46+length);
    if (!buffer.subarray(start+30,start+30+length).equals(raw)) fail();
    const from=start+30+length+u16(start+28),to=from+compressed;
    if (to>u32(end+16)||ranges.some(([a,b])=>start<b&&a<to)) fail();
    ranges.push([start,to]);remaining-=size;
    const name=decode(raw),dir=name.endsWith('/');
    const path=entryName(dir?name.slice(0,-1):name);
    if (seen.has(path.toLowerCase()) || dir && size) fail();
    seen.add(path.toLowerCase());
    if (!dir) entries.set(path,{path,from,to,size,crc,method});
    at+=46+length+u16(at+30)+u16(at+32);
  }
  if (at!==end) fail();
  return {
    list:()=>[...entries.values()].map(({path,size})=>({path,size})),
    read:path=>{
      const item=entries.get(path);
      if (!item||!item.size||!/\.(?:md|markdown|txt|csv|tsv|json|log|yaml|yml)$/i.test(path)) fail();
      const raw=buffer.subarray(item.from,item.to);
      const out=item.method?inflateRawSync(raw,{maxOutputLength:item.size}):raw;
      if (out.length!==item.size||crc32(out)!==item.crc) fail();
      return out;
    },
  };
}

export function table(text,sep=',',{start=1,limit=30}={}) {
  if (!Number.isInteger(start)||start<1||!Number.isInteger(limit)||limit<1||limit>200) throw Error('CSV_PAGE');
  const rows=[];let row=[],field='',quoted=false,after=false,header,n=0;
  function push() {
    if (row.length>=128 || field.length>16384) throw Error('CSV_LIMIT');
    row.push(field);field='';after=false;
  }
  for (let i=0;i<=text.length;i++) {
    const ch=i===text.length?'\n':text[i];
    if (quoted) {
      if (ch!=='"') field+=ch;
      else if (text[i+1]==='"') {field+='"';i++;}
      else {quoted=false;after=true;}
      continue;
    }
    if (ch===sep) push();
    else if (ch==='\n'||ch==='\r') {
      if (ch==='\r'&&text[i+1]==='\n') i++;
      if (!field.length&&!after&&!row.length) continue;
      push();
      if (!header) header=row;
      else if (++n>=start && rows.length<limit) rows.push(row);
      row=[];
    } else if (ch==='"'&&!field&&!after) quoted=true;
    else if (after||ch==='"') throw Error('CSV_MALFORMED');
    else field+=ch;
  }
  if (quoted||!header||JSON.stringify(rows).length>120000) throw Error('CSV_FORMAT');
  return {header,rows,start,total:n};
}
