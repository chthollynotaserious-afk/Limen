import {safeText} from '../../sensitive.js';
import {buildRaw,headerMap,summarizeMeta,extractBody,isValidAddress,UNTRUSTED_NOTE} from './gmail-parse.mjs';
import {createPending,DRAFT_LIMIT_PER_HOUR,recentCount} from './gmail-store.mjs';

export const mailboxHelp='/邮件 search <搜索条件> | read <编号> | draft <地址> <主题> | <正文> | reply <编号> <正文> | labels | mark <编号> read|unread|star|unstar|archive';
const id=s=>typeof s==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(s);
const clean=s=>typeof s==='string' && s.trim() && safeText(s)===s && !/[\u0000\r\n]|\[CQ:/i.test(s);

export function mailbox({client,dir,now,config}) {
  async function draft(to,subject,body,thread={}) {
    if (!config.drafts) return '未开放创建草稿。';
    if (!isValidAddress(to) || !clean(subject) || !clean(body) || subject.length>160 || body.length>1700 ||
        (config.recipients?.length && !config.recipients.includes(to.toLowerCase()))) return '请检查收件人、主题和正文。';
    if (recentCount(dir,'createdAt',3600000,now())>=DRAFT_LIMIT_PER_HOUR) return '已达到草稿创建上限。';
    const raw=buildRaw({to,subject,body,inReplyTo:thread.replyTo});
    const result=await client.createDraft(raw,thread.id);
    if (!id(result?.id)) return '草稿创建结果未知，请核对邮箱。';
    const saved=createPending(dir,{gmailDraftId:result.id,threadId:thread.id,inReplyTo:thread.replyTo,to,subject,body},now());
    return '已创建待确认草稿 '+saved.id+'，预览 /邮件 预览 '+saved.id;
  }
  return async function handle(words) {
    const [action,value,...args]=words;
    if (['draft','起草'].includes(action)) {
      const parts=args.join(' ').split('|').map(v=>v.trim());
      return parts.length===2?draft(value,parts[0],parts[1]):mailboxHelp;
    }
    if (['search','搜索','收件箱'].includes(action) && config.read) {
      const query=words.slice(1).join(' ')||'in:inbox';
      if (!clean(query) || query.length>256) return '无效搜索条件。';
      const data=await client.list(query,6),lines=[];
      for (const msg of (data?.messages??[]).slice(0,6)) if (id(msg?.id)) {
        const item=summarizeMeta(await client.meta(msg.id));
        lines.push(msg.id+' '+item.date+' '+item.from+' '+item.subject);
      }
      return lines.length?UNTRUSTED_NOTE+'\n'+lines.join('\n'):'没有匹配邮件。';
    }
    if (['read','阅读','reply','回复'].includes(action) && config.read && id(value)) {
      const msg=await client.full(value);
      if (msg?.id!==value) return '邮件编号不匹配。';
      const item=summarizeMeta(msg),headers=headerMap(msg.payload);
      if (['read','阅读'].includes(action)) {
        const {text,attachments}=extractBody(msg.payload);
        return [UNTRUSTED_NOTE,item.from,item.subject,text.slice(0,2400),'附件数 '+(attachments?.length??0)].join('\n');
      }
      const address=(item.from.match(/<([^<>\s]+)>$/)?.[1]??item.from).trim();
      const replyTo=headers['message-id'];
      if (!id(item.threadId) || !/^<[^<>\s]+>$/.test(replyTo)) return '无法核对原始邮件。';
      return draft(address,/^re:/i.test(item.subject)?item.subject:'Re: '+item.subject,args.join(' '),{id:item.threadId,replyTo});
    }
    if (action==='labels' && config.read) return (await client.labels()).labels.slice(0,30)
      .map(l=>l.id+' '+l.name).join('\n').slice(0,2000)||'暂无标签。';
    if (action==='mark' && config.organize && id(value)) {
      const change=new Map([['read',[[],['UNREAD']]],['unread',[['UNREAD'],[]]],['star',[['STARRED'],[]]],
        ['unstar',[[],['STARRED']]],['archive',[[],['INBOX']]]]).get(args[0]);
      if (!change) return mailboxHelp;
      await client.modify(value,...change);
      return '已更新邮件标签。';
    }
  };
}
