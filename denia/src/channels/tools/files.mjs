export function fileTools({add,owner,allows,has,proposal,text,word,number,id}) {
  if (!allows('workspace') || !has('workspace')) return;
  const inspect=input=>owner.view('files',input);
  const path=word,entry=word,dest=word,content=text(3200),part=number(1,5000);
  const sha={...text(64),pattern:'^[a-f0-9]{64}$'};
  add('workspace_capabilities','查看可用的虚拟目录、配额和版本策略。',{},[],()=>inspect({action:'capabilities'}));
  add('fs_list','列出允许的虚拟文件，可指定目录前缀。',{path},[],a=>{
    const rows=inspect();
    return a.path?rows.filter(f=>f.path.startsWith(a.path.replace(/\/$/,'')+'/')):rows;
  });
  add('fs_stat','查看文件大小、版本摘要和时间。',{path},['path'],a=>inspect({...a,action:'stat'}));
  for (const name of ['fs_read','workspace_read'])
    add(name,'分节读取文本或查看文件元数据。',{path,part,sha},['path'],inspect);
  add('fs_grep','按字面量检索最近的 200 个文本文件。',{query:text(120)},['query'],inspect);
  add('fs_csv_read','分页读取 CSV 或 TSV，首行为标题。',{path,start:number(1,2100000),limit:number(1,200),sha},['path'],
    a=>inspect({...a,action:'csv'}));
  add('fs_archive_list','列出收件箱中 ZIP 的内容。',{path,sha},['path'],a=>inspect({...a,action:'archive'}));
  add('fs_archive_read','读取 ZIP 中的一节文本。',{path,sha,entry,part},['path','entry'],a=>inspect({...a,action:'archive'}));
  add('denia_file_history','列出尚可恢复的文件版本。',{},[],()=>inspect({action:'history'}));
  proposal('workspace_create','新建文本文件。',{path,content},['path','content'],a=>'/files create '+a.path+' '+a.content);
  proposal('fs_write','新建文本，提供原 SHA-256 时替换。',{path,content,sha},['path','content'],
    a=>'/files '+(a.sha?'replace '+a.path+' '+a.sha:'create '+a.path)+' '+a.content);
  proposal('fs_append','追加到指定版本。',{path,sha,content},['path','sha','content'],a=>'/files append '+a.path+' '+a.sha+' '+a.content);
  proposal('fs_move','在同一虚拟根目录内移动。',{path,sha,dest},['path','sha','dest'],a=>'/files move '+a.path+' '+a.sha+' '+a.dest);
  proposal('fs_remove','移除指定版本。关闭版本保留时不可恢复。',{path,sha},['path','sha'],a=>'/files remove '+a.path+' '+a.sha);
  proposal('denia_file_restore','将留存版本恢复到新文件。',{id,dest},['id','dest'],a=>'/files restore '+a.id+' '+a.dest);
  proposal('fs_archive_extract','只把指定文本条目提取为新笔记。',{path,sha,entry,dest},['path','entry','sha','dest'],
    a=>'/files extract '+a.path+' '+a.sha+' '+a.entry+' '+a.dest);
}
