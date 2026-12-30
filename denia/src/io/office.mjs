import {inflateRawSync} from 'node:zlib';
// Read text parts in memory. Never unpack archives to disk or load
// relationships, macros, links, external entities or embedded objects.
function parts(bytes,match) {
  const end=bytes.lastIndexOf(Buffer.from([0x50,0x4b,5,6]));
  if (end<0 || end+22>bytes.length) throw Error('INVALID_OFFICE');
  const u16=i=>bytes.readUInt16LE(i),u32=i=>bytes.readUInt32LE(i);
  const count=u16(end+10);
  if (count>4096 || u16(end+4)!==0 || u16(end+6)!==0) throw Error('INVALID_ARCHIVE');
  let offset=u32(end+16),budget=4194304;
  const out=[];
  for(let i=0;i<count;i++) {
    if (u32(offset)!==0x02014b50) throw Error('INVALID_DIRECTORY');
    const name=bytes.toString('utf8',offset+46,offset+46+u16(offset+28));
    if (match.test(name)) {
      const method=u16(offset+10),size=u32(offset+24),compressed=u32(offset+20),local=u32(offset+42);
      if (u32(local)!==0x04034b50 || (u16(offset+8)&1) || size>budget || ![0,8].includes(method)) throw Error('OFFICE_LIMIT');
      const from=local+30+u16(local+26)+u16(local+28);
      if (from+compressed>bytes.length || (!method && compressed!==size)) throw Error('INVALID_PART');
      const raw=bytes.subarray(from,from+compressed);
      const text=method?inflateRawSync(raw,{maxOutputLength:Math.max(1,size)}):raw;
      if (text.length!==size) throw Error('SIZE_MISMATCH');
      out.push([name,text.toString('utf8')]);budget-=size;
    }
    offset+=46+u16(offset+28)+u16(offset+30)+u16(offset+32);
  }
  return out.sort(([a],[b])=>a.localeCompare(b,'en',{numeric:true}));
}
const plain=s=>s.replace(/<\/(?:w:p|a:p|row|c)>/g,'\n').replace(/<[^>]{0,2048}>/g,'')
  .replaceAll('&lt;','<').replaceAll('&gt;','>').replaceAll('&quot;','"').replaceAll('&apos;',"'").replaceAll('&amp;','&');
// Move only forward even on malformed streams of unclosed XML tags.
function* elements(xml,tag) {
  const start=new RegExp('<'+tag+'\\b([^>]{0,2048})>','g');
  const close='</'+tag+'>';
  let hit;
  while ((hit=start.exec(xml))) {
    if (hit[1].trimEnd().endsWith('/')) continue;
    const end=xml.indexOf(close,start.lastIndex);
    if (end<0) throw Error('INVALID_XML');
    yield {attrs:hit[1],body:xml.slice(start.lastIndex,end)};
    start.lastIndex=end+close.length;
  }
}
export function office(bytes,ext) {
  if (ext==='.docx') return parts(bytes,/^word\/document\.xml$/).map(([,x])=>plain(x)).join('\n');
  if (ext==='.pptx') return parts(bytes,/^ppt\/slides\/slide\d+\.xml$/).map(([,x])=>plain(x)).join('\n');
  const files=parts(bytes,/^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/);
  const strings=files.find(([k])=>k==='xl/sharedStrings.xml')?.[1]??'';
  const dict=Array.from(elements(strings,'si'),x=>plain(x.body));
  let result='';
  for(const [name,xml] of files) if (name.startsWith('xl/worksheets/')) {
    for (const row of elements(xml,'row')) {
      for (const c of elements(row.body,'c')) {
        const v=plain(elements(c.body,'v').next().value?.body??(c.body.includes('<f')?'':c.body));
        result+=(/\bt="s"/.test(c.attrs)?String(dict[Number(v)]??'').slice(0,2000):v)+'\t';
        if (result.length>32000) return result;
      }
      result+='\n';
    }
  }
  return result;
}
