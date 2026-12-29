export function createPlugin(ctx) {
  const file='count.json';
  let count=ctx.state.readJson(file)?.count??0;
  if (!Number.isSafeInteger(count) || count<0) throw Error('INVALID_COUNT');
  ctx.registerHelpSection({title:'插件示例',lines:['/ping']});
  ctx.registerStatusHook('ping',()=>({count}));
  ctx.registerOwnerCommand({
    name:'ping:reply',
    match:text=>text==='/ping',
    async handler({sendOwner}) {
      ctx.state.writeJsonAtomic(file,{count:count+1});
      count++;
      await sendOwner(ctx.config.label+' '+count);
    },
  });
}
