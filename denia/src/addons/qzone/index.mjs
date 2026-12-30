import {reviewedActions,reviewMessage} from '../../io/reviewed.mjs';
import {safeText} from '../../sensitive.js';

const usage='/qzone list <QQ> | like <QQ> <动态> | comment <QQ> <动态> <评论> | post|photo private|friends|public <正文> | confirm|cancel <码> | status';
export function createPlugin(ctx) {
  const p=ctx.service,cfg=ctx.config;
  const posts=new Map();
  let picture;
  const actions=reviewedActions(ctx,{event:action=>action,scope:p?.scope??'disconnected',limit:cfg.dailyLimit,
    deliver:(payload,{signal})=>p.qzone(payload,signal)});
  const valid=(s,max)=>s && s.length<=max && s===safeText(s) && !/\[CQ:|[\p{C}]|^\/|私聊记录|主人账号/iu.test(s);
  const clear=()=>{actions.clear();posts.clear();picture=undefined;};
  ctx.onDispose(clear);
  ctx.registerSessionHook('forgotten',clear);
  const prepare=(payload,preview,unique)=>reviewMessage(actions.prepare(payload,preview,{unique}),'/qzone');
  async function execute(c) {
    const [,token,v,tid,...args]=c.text.trim().split(/\s+/);
    const op=new Map([['确认','confirm'],['取消','cancel'],['状态','status'],['发布','post'],['查看','list'],
      ['点赞','like'],['评论','comment']]).get(token)??token;
    if (!op || op==='status') return JSON.stringify(actions.status());
    if (!p?.qzone) return 'QQ 空间通道未接入。';
    if (op==='confirm' && !tid) return reviewMessage(await actions.confirm(v,c.signal),'/qzone');
    if (op==='cancel') {picture=undefined;actions.discard(v);return '已取消。';}
    if (op==='post' || op==='photo') {
      const content=[tid,...args].join(' ').trim();
      if (!cfg.publish || !['private','friends','public'].includes(v) || (v==='public' && !cfg.allowPublic) ||
          !valid(content,1000)) return '请检查发布权限、可见范围和正文。';
      const payload={action:'publish',visibility:v,content};
      const preview='空间动态 ['+v+'] '+content;
      if (op==='photo') {
        if (!cfg.images) return '空间配图未授权。';
        picture={payload,preview,expires:ctx.now()+120000};
        return '两分钟内单独上传一张图片并附文字「空间配图」，之后再确认发布。';
      }
      return prepare(payload,preview);
    }
    const key='private:'+v;
    if (!cfg.targets.includes(key)) return usage;
    if (op==='list' && !tid) {
      const rows=await p.qzone({action:'list',key},c.signal);
      posts.set(key,{at:ctx.now(),rows});
      return rows.map(x=>x.tid+' '+x.content+' [图片 '+x.images+']').join('\n') || '暂无可见动态。';
    }
    const seen=posts.get(key);
    if (!['like','comment'].includes(op) || !cfg.interaction || !seen || ctx.now()-seen.at>1800000 ||
        !seen.rows.some(r=>r.tid===tid)) return '请先授权并查看对应好友的动态。';
    const content=args.join(' ');
    if (op==='comment'?!valid(content,500):!!content) return usage;
    return prepare({action:op,key,tid,content},[op,key,tid,content].join(' '),[op,key,tid]);
  }
  ctx.registerInboundHook({phase:'file',name:'qzone:photo',handler:async c=>{
    if (!c.isOwner || c.text!=='空间配图' || !picture || picture.expires<ctx.now() || c.attachments?.length!==1 ||
        c.attachments[0].kind!=='image') return;
    const {payload,preview}=picture;
    picture=undefined;
    const b=c.attachments[0].buffer;
    await c.sendOwner(b.length>1048576?'配图不能超过 1 MiB。':prepare({...payload,image:b.toString('base64')},preview+' [1 张配图]'));
    return true;
  }});
  ctx.registerOwnerCommand({name:'qzone:manage',match:(s,c)=>c.isOwner && c.kind==='private' && /^\/(?:qzone|空间)(?:\s|$)/.test(s),
    handler:async c=>{
      let reply;
      try {reply=await execute(c);} catch {reply='未取得可确认的结果。请检查空间权限和账号状态。';}
      await c.sendOwner(reply);
      return {handled:true};
    }});
  ctx.registerHelpSection({title:'QQ 空间',lines:[usage]});
  ctx.registerStatusHook('qzone',()=>({available:!!p?.qzone,...actions.status()}));
}
