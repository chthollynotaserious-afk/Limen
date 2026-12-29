import {workflowTools,scopes} from '../channels/tools/index.mjs';
import {validate} from '../io/tool-schema.mjs';
import {safeText} from '../sensitive.js';

// Share the checked tool definitions with MCP, without using the HTTP
// listener, network authentication, or the conversational tool recursively.
export function toolset({live,ctx,toolContext}) {
  const allowed=new Set(ctx.config.tools);
  if (allowed.size!==ctx.config.tools.length) throw Error('DUPLICATE_TOOL');
  const cfg={ownerData:true,proposals:ctx.config.proposals===true,scopes};
  function catalogue() {
    live();
    const core=toolContext?.(),tools=new Map();
    if (core) workflowTools(core,cfg,(name,description,properties,required,execute,readOnly=true,proposal=false)=>{
      if (!allowed.has(name) || !(readOnly||proposal) || /^vw_|_image$|_images$|^qq_wait_for_messages$/.test(name)) return;
      tools.set(name,{info:{name,description,parameters:{type:'object',properties,required,additionalProperties:false},proposal},execute});
    });
    return tools;
  }
  return {
    availableTools:()=>[...catalogue().values()].map(t=>structuredClone(t.info)),
    async callTool(name,args) {
      const signal=live(),tool=catalogue().get(name);
      if (!tool||!validate(tool.info.parameters,args)) throw Error('TOOL_DENIED');
      const value=await tool.execute(args,signal);
      signal.throwIfAborted();
      if (tool.info.proposal && value?.approvalRequired===true && value?.executed===false) return {proposal:true,id:value.id,preview:value.preview};
      const text=safeText(typeof value==='string'?value:JSON.stringify(value));
      return {text:text.slice(0,2200),truncated:text.length>2200};
    },
  };
}
