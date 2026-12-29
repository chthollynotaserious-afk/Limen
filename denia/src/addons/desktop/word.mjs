import {crc32,deflateRawSync} from 'node:zlib';
import {office} from '../../io/office.mjs';

// Only package the fixed, newly composed parts. Opening an existing document
// extracts its plain text and does not retain macros or embedded links.
function archive(parts) {
  const blocks=[],directory=[];
  let cursor=0;
  for (const [path,text] of Object.entries(parts)) {
    const name=Buffer.from(path),body=Buffer.from(text),data=deflateRawSync(body);
    const local=Buffer.alloc(30),entry=Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50,0);
    local.writeUInt16LE(20,4);
    local.writeUInt16LE(8,8);
    local.writeUInt16LE(0x21,12);
    local.writeUInt32LE(crc32(body),14);
    local.writeUInt32LE(data.length,18);
    local.writeUInt32LE(body.length,22);
    local.writeUInt16LE(name.length,26);
    entry.writeUInt32LE(0x02014b50,0);
    entry.writeUInt16LE(20,4);
    local.copy(entry,6,4);
    entry.writeUInt32LE(cursor,42);
    blocks.push(local,name,data);directory.push(entry,name);
    cursor+=local.length+name.length+data.length;
  }
  const end=Buffer.alloc(22),cd=Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50,0);
  end.writeUInt16LE(directory.length/2,8);end.writeUInt16LE(directory.length/2,10);
  end.writeUInt32LE(cd.length,12);end.writeUInt32LE(cursor,16);
  return Buffer.concat([...blocks,cd,end]);
}
const xml='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const rel='http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const word='http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const styles={
  normal:['Normal',22,'273548'],title:['Title',42,'17465B'],heading1:['Heading1',32,'23556A'],
  heading2:['Heading2',26,'2B626D'],quote:['Quote',22,'5A687A'],code:['Code',20,'543B51'],
};
const escape=text=>text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
const relationship=(type,target)=>xml+`<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
const definition=([name,[id,size,color]])=>`<w:style w:type="paragraph" w:styleId="${id}"${name==='normal'?' w:default="1"':''}>
<w:name w:val="${id.replace('Heading','heading ')}"/><w:next w:val="Normal"/>
<w:pPr><w:spacing w:before="${size>24?240:60}" w:after="120" w:line="330" w:lineRule="auto"/>${name==='quote'?'<w:ind w:left="360"/>':''}${name.startsWith('heading')?'<w:outlineLvl w:val="'+(Number(name.at(-1))-1)+'"/>':''}</w:pPr>
<w:rPr><w:rFonts w:ascii="${name==='code'?'Consolas':'Calibri'}" w:eastAsia="Microsoft YaHei"/>${size>24?'<w:b/>':''}${name==='quote'?'<w:i/>':''}<w:color w:val="${color}"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
export function wordDocument(paragraphs) {
  if (!paragraphs.length || paragraphs.length>500 ||
      paragraphs.some(p=>!Object.hasOwn(styles,p.style)||typeof p.text!=='string'||/[\u0000-\u0008\u000b-\u001f\ufffe\uffff]/u.test(p.text))) throw Error('WORD_FORMAT');
  const body=paragraphs.map(p=>`<w:p><w:pPr><w:pStyle w:val="${styles[p.style][0]}"/></w:pPr><w:r><w:t xml:space="preserve">${escape(p.text)}</w:t></w:r></w:p>`).join('');
  return archive({
    '[Content_Types].xml':xml+`<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
      <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    '_rels/.rels':relationship('officeDocument','word/document.xml'),
    'word/_rels/document.xml.rels':relationship('styles','styles.xml'),
    'word/styles.xml':xml+`<w:styles xmlns:w="${word}">${Object.entries(styles).map(definition).join('')}</w:styles>`,
    'word/document.xml':xml+`<w:document xmlns:w="${word}"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1200" w:right="1440" w:bottom="1200" w:left="1440"/></w:sectPr></w:body></w:document>`,
  });
}
function bounded(paragraphs) {
  if (paragraphs.length>500 || paragraphs.reduce((n,p)=>n+p.text.length,0)>65536) throw Error('WORD_LIMIT');
  return paragraphs;
}
export function openDocument(name,bytes) {
  const raw=/\.docx$/i.test(name)?office(bytes,'.docx'):new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  if (!raw.trim() || raw.length>65536 || raw.includes('\0')) throw Error('WORD_INPUT');
  return bounded(raw.replaceAll('\r','').trimEnd().split('\n').map(line=>{
    const m=/^(#{1,2}|>) +(.+)/.exec(line);
    return m?{text:m[2],style:m[1]==='>'?'quote':'heading'+m[1].length}:{text:line,style:'normal'};
  }));
}
export function editDocument(input,op,args) {
  const rows=structuredClone(input);
  const [idx,...tail]=args;
  const i=idx==='end'?rows.length:Number(idx)-1;
  if (op==='word_insert' && Number.isInteger(i) && i>=0 && i<=rows.length && tail.length)
    rows.splice(i,0,{text:tail.join(' '),style:'normal'});
  else if (op==='word_style' && rows[i] && tail.length===1 && Object.hasOwn(styles,tail[0])) rows[i].style=tail[0];
  else if (op==='word_replace') {
    const [from,to,extra]=args.join(' ').split(' => ');
    if (!from || !to || extra!==undefined) throw Error('WORD_REPLACE');
    let total=0;
    for (const p of rows) {
      const count=p.text.split(from).length-1;
      total+=count;
      if (total>500 || total*to.length>65536) throw Error('WORD_LIMIT');
      if (count) p.text=p.text.replaceAll(from,()=>to);
    }
    if (!total) throw Error('WORD_NOT_FOUND');
  } else throw Error('WORD_EDIT');
  return bounded(rows);
}
