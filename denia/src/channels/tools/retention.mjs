import {randomBytes} from 'node:crypto';

// Limit bulky textual results without writing a second history to disk. A
// new server, an owner reset, a plugin restart or expiry revokes the handle.
export function resultCache({host,owner},cfg) {
  const rows=new Map();
  const current=()=>host.status().plugins.filter(p=>p.state==='active').map(p=>[p.id,host.getPluginInstance(p.id)]);
  const scope=()=>({epoch:owner.epoch(),plugins:current()});
  const valid=stamp=>stamp.epoch===owner.epoch() && stamp.plugins.every(([id,p])=>
    host.getPluginStatus(id)?.state==='active' && p===host.getPluginInstance(id));
  const prune=()=>{
    for (const [id,row] of rows) if (row.expires<=Date.now()||!valid(row.stamp)) rows.delete(id);
  };
  const groups=cfg.ownerData===true && cfg.scopes?.length?
    (cfg.scopes.includes('workspace')?['qq','fs']:['qq']):[];
  const group=name=>groups.find(prefix=>name.startsWith(prefix+'_') && name!==prefix+'_read_retention');
  function wrap(name,text,stamp) {
    const prefix=group(name);
    if (text.length<=12000 || !prefix) return text;
    if (text.length>500000 || !valid(stamp)) throw Error('RESULT_SIZE');
    prune();
    const id='ret_'+name+'_'+randomBytes(10).toString('hex'),expires=Date.now()+300000;
    const lines=[];
    for (const line of text.split('\n')) {
      if (!line) lines.push('');
      for (let i=0;i<line.length;i+=1600) lines.push(line.slice(i,i+1600));
      if (lines.length>10000) throw Error('RESULT_SIZE');
    }
    while (rows.size>=12 || [...rows.values()].reduce((s,r)=>s+r.size,text.length)>2000000) rows.delete(rows.keys().next().value);
    rows.set(id,{lines,stamp,expires,prefix,size:text.length});
    return JSON.stringify({retained:true,id,readWith:prefix+'_read_retention',lines:lines.length,expires,preview:text.slice(0,1200)});
  }
  function register(add) {
    const line={type:'integer',minimum:1,maximum:10000};
    const active=groups.filter(p=>p!=='fs'||owner.view('health').plugins&&host.getPluginStatus('workspace')?.state==='active');
    for (const prefix of active) add(prefix+'_read_retention','分页读取或按字面量搜索本进程暂存的大段工具输出。',{
      id:{type:'string',maxLength:120},startLine:line,endLine:line,keyword:{type:'string',maxLength:160},
    },['id'],({id,startLine=1,endLine=Math.min(startLine+59,10000),keyword})=>{
      prune();
      const row=rows.get(id);
      if (!row || row.prefix!==prefix || endLine<startLine) throw Error('RESULT_MISSING');
      const items=[];
      let next=startLine;
      const last=Math.min(row.lines.length,keyword?10000:endLine);
      while (next<=last && items.length<60) {
        const text=row.lines[next-1];
        if (!keyword||text.toLowerCase().includes(keyword.toLowerCase())) items.push({line:next,text});
        next++;
      }
      return {id,items,nextLine:next<=row.lines.length?next:null,total:row.lines.length};
    });
  }
  return {register,wrap,stamp:name=>group(name)?scope():null,close:()=>rows.clear()};
}
