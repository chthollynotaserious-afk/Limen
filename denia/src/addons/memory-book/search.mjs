import {createHash} from 'node:crypto';
import {memoryStrength} from './chapters.mjs';
import {estimateRecordEmotion,moodCongruenceScore} from './feeling.mjs';
import {endpoint} from '../../io/local-client.mjs';

const tokenize=text=>{
  const result=[];
  for (const word of text.normalize('NFKC').toLowerCase().match(/[\p{Script=Han}]+|[a-z0-9_+-]+|[\p{L}\p{N}]+/gu)??[]) {
    if (word.length>1 && /\p{Script=Han}/u.test(word)) {
      for (let i=1;i<word.length;i++) result.push(word.slice(i-1,i+1));
    } else result.push(word);
  }
  return result;
};
function vector(data) {
  if (!Array.isArray(data)||!data.length||data.length>4096||!data.every(Number.isFinite)) throw Error('VECTOR_INVALID');
  const size=Math.sqrt(data.reduce((n,v)=>n+v*v,0));
  if (!Number.isFinite(size)||!size) throw Error('VECTOR_EMPTY');
  return data.map(x=>Number((x/size).toFixed(6)));
}
function cosine(a,b) {
  if (!a || !b || a.length!==b.length) return 0;
  return a.reduce((n,v,i)=>n+b[i]*v,0);
}
export function encoder(config) {
  if (!config) return null;
  const call=endpoint(config);
  const revision=createHash('sha256').update(JSON.stringify([config.endpoint,config.model])).digest('hex');
  return {revision,threshold:config.threshold,async run(input,signal) {
    const response=await call({model:config.model,input,encoding_format:'float'},{signal,limit:4194304});
    const items=response?.data;
    if (!Array.isArray(items)||items.length!==input.length) throw Error('VECTOR_COUNT');
    const result=items.sort((a,b)=>a.index-b.index).map((item,i)=>{
      if (item.index!==i) throw Error('VECTOR_ORDER');
      return vector(item.embedding);
    });
    if (!result.every(v=>v.length===result[0].length)) throw Error('VECTOR_DIMENSIONS');
    return result;
  }};
}

// Lexical BM25 and optional cosine similarity. Salience, recency and mood
// break ties but never make an unrelated record eligible for recall.
export function rank(records,query,{now,mood,model,embedding,limit=10}) {
  if (!records.length||!query.trim()) return [];
  const q=query.trim().slice(0,300).toLowerCase();
  const terms=new Set(tokenize(q).slice(0,80)),df=new Map();
  const docs=records.map(r=>{
    const tf=new Map();
    const tokens=tokenize([r.text,...r.tags].join(' '));
    for (const token of tokens) if (terms.has(token)) tf.set(token,(tf.get(token)??0)+1);
    for (const t of tf.keys()) df.set(t,(df.get(t)??0)+1);
    return {r,tf,length:tokens.length};
  });
  const n=docs.length,avg=Math.max(1,docs.reduce((s,d)=>s+d.length,0)/n);
  const candidates=[];
  for (const {r,tf,length} of docs) {
    let lexical=r.text.toLowerCase().includes(q)?3:0;
    for (const [t,count] of tf) {
      const f=df.get(t);
      const idf=Math.log(1+(n-f+0.5)/(f+0.5));
      lexical+=idf*count*2.2/(count+1.2*(0.25+0.75*length/avg));
    }
    const similarity=model && r.vector?.revision===model.revision?cosine(r.vector.data,embedding):0;
    const semantic=similarity>=(model?.threshold??1)?similarity:0;
    if (!(lexical||semantic)) continue;
    const strength=memoryStrength(r,now);
    const congruence=moodCongruenceScore(r.feeling??estimateRecordEmotion(r),mood);
    candidates.push({id:r.id,text:r.text,kind:r.kind,source:r.source,at:r.createdAt,
      reason:lexical&&semantic?'both':semantic?'semantic':'lexical',
      score:Number((lexical+semantic*3+strength+0.18*congruence).toFixed(3))});
  }
  return candidates.sort((a,b)=>b.score-a.score || b.at.localeCompare(a.at)).slice(0,limit);
}
