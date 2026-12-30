import {workerTools} from './worker.mjs';
import {researchTools} from './research.mjs';
import {videoTools} from './video.mjs';
import {fileTools} from './files.mjs';
import {contextTools} from './context.mjs';
import {ownerTools} from './owner.mjs';
import {actionTools} from './actions.mjs';
import {validateMedia} from '../media.mjs';

export const scopes=Object.freeze(['diary','messages','memory','activity','delivery','media','mail','accounts','desktop','workspace','research','worker']);
const text=maxLength=>({type:'string',minLength:1,maxLength});
const number=(minimum,maximum)=>({type:'integer',minimum,maximum});
const choice=(...values)=>({...text(80),enum:values});
const word={...text(240),pattern:'^[^\\s]+$'};
const key={...text(76),pattern:'^(?:owner|(?:group|private):[a-zA-Z0-9_-]{1,64})$'};
const room={...text(76),pattern:'^(?:group|private):[a-zA-Z0-9_-]{1,64}$'};
const group={...text(16),pattern:'^[1-9][0-9]{4,15}$'};
const id={...text(90),pattern:'^[a-zA-Z0-9_.-]+$'};
export const imageResponse=Symbol('tool-images');
function images(items) {
  if (!items?.length) throw Error('TOOL_NO_IMAGES');
  let size=0;
  const content=items.map(buffer=>{
    validateMedia({buffer,kind:'image'});
    size+=buffer.length;
    if (size>4194304) throw Error('TOOL_IMAGES_LIMIT');
    const mimeType=buffer[0]===137?'image/png':buffer[0]===255?'image/jpeg':buffer[0]===71?'image/gif':'image/webp';
    return {type:'image',data:buffer.toString('base64'),mimeType};
  });
  return {[imageResponse]:content};
}
export function validateToolSettings(cfg) {
  if (!cfg || typeof cfg!=='object' || Array.isArray(cfg) || ['ownerData','proposals','conversation'].some(k=>
    Object.hasOwn(cfg,k)&&typeof cfg[k]!=='boolean') || cfg.scopes!==undefined &&
    (!Array.isArray(cfg.scopes)||!cfg.scopes.every(key=>scopes.includes(key)))) throw Error('INVALID_TOOL_SETTINGS');
}
export function workflowTools(core,cfg,add) {
  if (cfg.ownerData!==true||!cfg.scopes?.length) return;
  const {owner,reads,host}=core;
  const allows=scope=>cfg.scopes.includes(scope);
  const enabled=owner.view('health').plugins;
  const has=id=>enabled && host.getPluginStatus(id)?.state==='active';
  const command=async(input,signal)=>(await owner.command(input,{source:'tools',signal,confirm:true})).reply;
  function proposal(name,description,properties,required,format) {
    if (!cfg.proposals || !enabled) return;
    add(name,'仅提案，须主人审核。'+description,properties,required,
      (args,signal)=>owner.propose(format(args),name,signal),false,true);
  }
  const t={core,proposals:cfg.proposals===true,add,owner,reads,has,allows,command,proposal,text,number,word,key,room,group,id,choice,images,
    image:entry=>images([Buffer.from(entry.bytes,'base64')])};
  contextTools(t);ownerTools(t);actionTools(t);fileTools(t);videoTools(t,imageResponse);researchTools(t);workerTools(t);
}
