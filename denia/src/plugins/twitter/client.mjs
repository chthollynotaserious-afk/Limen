import {fixedHttps,endpoint} from '../../io/local-client.mjs';
import {reviewedActions,reviewMessage} from '../../io/reviewed.mjs';
import {clean} from '../../io/reader.mjs';
import {evaluateTweetSafety,evaluateUserSafety,sanitizeSearchQuery} from './twitter-safety-filter.js';

const check=value=>{if (!value) throw Error('ACCOUNT_DENIED');};
const digits=n=>typeof n==='string'&&/^[1-9]\d{0,21}$/.test(n);
function username(name) {
  const key=String(name??'').replace(/^@/,'').toLowerCase();
  check(/^\w{1,15}$/.test(key));
  return key;
}
function profile(user) {
  check(user && digits(user.id));
  const key=username(user.username);
  return {id:user.id,username:key,screenName:key,name:clean(user.name,64),description:clean(user.description,220),
    possiblySensitive:!!(user.possibly_sensitive||user.possiblySensitive),protected:!!user.protected};
}
const tweets={'tweet.fields':'id,text,created_at,author_id,possibly_sensitive,attachments',
  'expansions':'author_id,attachments.media_keys','user.fields':'username,name,description,protected',
  'media.fields':'media_key,type,url,variants'};
const users={'user.fields':'username,name,description,protected'};
const safe=(user,recent=[])=>!user.protected && evaluateUserSafety(user,recent).allowed;

export function accountReader(ctx,memory) {
  const spec=ctx.config.reader;
  if (!spec) return null;
  const {accountId,watchlist,followMode,timeoutMs,tokenEnv,media}=spec;
  const local=spec.endpoint && endpoint(spec);
  check(local||ctx.config.network && tokenEnv);
  check(followMode!=='account'||digits(accountId));
  const file='following.json';
  const prefs=ctx.state.readJson(file)??{revision:0,changes:[]};
  const watch=()=>{
    const current=new Set(watchlist.map(username));
    for (const item of prefs.changes) if (item.added) current.add(item.name);else current.delete(item.name);
    return [...current].slice(0,64);
  };
  const capabilities={followMode,media,account:!!accountId};
  const allowedMedia=new Map();
  const root='https://api.x.com/2/';
  function call(action,path,signal,{method='GET',query={},body}={}) {
    check(/^[\w/-]+$/.test(path));
    const remote=local??fixedHttps({endpoint:root+path,tokenEnv,timeoutMs},url=>url.href===root+path);
    return remote(body,{method,signal,query:local?{action,...query}:query});
  }
  async function verify(signal) {
    check(digits(accountId));
    const reply=await call('me','users/me',signal);
    check(reply?.data?.id===accountId);
  }
  async function lookup(name,signal) {
    const key=username(name);
    const reply=await call('profile','users/by/username/'+key,signal,{query:{...users,...local&&{username:key}}});
    const user=profile(reply?.data);
    check(user.username===key);
    return user;
  }
  function byUser(user,signal) {
    return call('user','users/'+user.id+'/tweets',signal,{query:{...tweets,max_results:10,...local&&{id:user.id}}});
  }
  async function vetted(name,signal) {
    const user=await lookup(name,signal);
    check(!user.protected&&!user.possiblySensitive);
    const reply=await byUser(user,signal);
    const recent=reply?.data;
    check(Array.isArray(recent)&&recent.length>0 && recent.every(item=>item.author_id===user.id&&!item.possibly_sensitive));
    check(safe(user,recent));
    return {user,reply};
  }
  function parse(reply,signal,filter=()=>true) {
    signal.throwIfAborted();
    const people=new Map((reply?.includes?.users??[]).map(u=>[u.id,u]));
    const files=new Map((reply?.includes?.media??[]).map(x=>[x.media_key,x]));
    const rows=Array.isArray(reply?.data)?reply.data:reply?.data?[reply.data]:[];
    const posts=[];
    for (const post of rows.slice(0,30)) {
      if (digits(post?.id)) allowedMedia.delete(post.id);
      if (!post || !digits(post.id)||post.possibly_sensitive||typeof post.text!=='string'||
          !post.text.trim()||!evaluateTweetSafety(post).allowed) continue;
      let user;
      try {user=profile(people.get(post.author_id));} catch {continue;}
      if (!safe(user,[post])||!filter(post,user)) continue;
      const title='@'+user.username;
      const assets=(post.attachments?.media_keys??[]).slice(0,4).map(k=>files.get(k)).filter(asset=>
        asset && ['photo','video','animated_gif'].includes(asset.type));
      if (media && assets.length) {
        allowedMedia.set(post.id,{assets,author:user.id,expires:ctx.now()+300000});
        while (allowedMedia.size>40) allowedMedia.delete(allowedMedia.keys().next().value);
      }
      posts.push({id:post.id,text:clean(post.text,600),createdAt:clean(post.created_at,40),
        author:{screenName:user.username,name:user.name},url:'https://x.com/'+user.username+'/status/'+post.id,title,
        media:assets.map(({type},i)=>({type,index:i+1}))});
    }
    if (posts.length) memory.ingestTweets(posts,{sourceChannel:'reader'});
    return posts;
  }
  async function search(query,signal) {
    check(sanitizeSearchQuery(query).ok);
    const reply=await call('search','tweets/search/recent',signal,{query:{query,max_results:10,...tweets}});
    return parse(reply,signal).slice(0,6);
  }
  async function download({id,index=1},signal) {
    const recent=allowedMedia.get(id),asset=recent?.assets?.[index-1];
    check(media&&digits(id)&&recent?.expires>ctx.now()&&asset&&Number.isInteger(index));
    const fresh=await call('post','tweets/'+id,signal,{query:{...tweets,...local&&{id}}});
    const post=parse(fresh,signal,(p,u)=>p.id===id&&u.id===recent.author)[0];
    const current=allowedMedia.get(id)?.assets[index-1];
    check(post && asset.media_key && current?.media_key===asset.media_key && current.type===asset.type);
    const kind=asset.type==='photo'?'image':'video';
    let buffer;
    if (local) buffer=await local(undefined,{method:'GET',signal,query:{action:'media',id,index},raw:true,limit:2097152});
    else {
      const url=kind==='image'?current.url:current.variants?.filter(v=>v.content_type==='video/mp4')
        .sort((a,b)=>(a.bit_rate??0)-(b.bit_rate??0))[0]?.url;
      const get=fixedHttps({endpoint:url,timeoutMs},u=>u.hostname===(kind==='image'?'pbs.twimg.com':'video.twimg.com'));
      buffer=await get(undefined,{method:'GET',raw:true,limit:2097152,signal});
    }
    check(buffer?.length && (kind==='image'||buffer.toString('ascii',4,8)==='ftyp'));
    return {buffer,kind};
  }

  const review=followMode!=='off' && reviewedActions(ctx,{
    event:action=>followMode==='account'?action:action==='follow'?'watch':'unwatch',
    scope:{accountId,mode:followMode,endpoint:spec.endpoint??root},prefix:'follow-'+followMode,limit:10,
    deliver:async({action,name,target,revision},{signal})=>{
      const added=action==='follow';
      check(revision===prefs.revision);
      const user=added?(await vetted(name,signal)).user:await lookup(name,signal);
      check(user.id===target);
      if (followMode==='account') {
        await verify(signal);
        const result=await call(action,'users/'+accountId+'/following'+(added?'':'/'+target),signal,{
          method:added?'POST':'DELETE',query:local?{id:target,account:accountId}:{},body:added?{target_user_id:target}:undefined});
        check(result?.data?.following===added&&!result?.data?.pending_follow);
      } else {
        prefs.changes=prefs.changes.filter(item=>item.name!==name);
        prefs.changes.push({name,added});
      }
      signal.throwIfAborted();
      prefs.revision++;
      ctx.state.writeJsonAtomic(file,prefs);
      return {ok:true,id:target};
    },
  });
  function status() {
    return {...capabilities,watching:watch().length,receipts:review?review.status().receipts:[]};
  }
  async function request(mode,args,signal) {
    const {username:name,id,reason,code}=args;
    if (mode==='user') {
      const user=await lookup(name,signal);
      check(!user.protected&&!user.possiblySensitive);
      return parse(await byUser(user,signal),signal,p=>p.author_id===user.id);
    }
    if (mode==='post') {
      check(digits(id));
      const reply=await call(mode,'tweets/'+id,signal,{query:{...tweets,...local&&{id}}});
      return parse(reply,signal,p=>p.id===id);
    }
    if (mode==='media') return download(args,signal);
    if (mode==='following') {
      if (followMode!=='account') return watch().map(username=>({username,source:'local'}));
      await verify(signal);
      const reply=await call(mode,'users/'+accountId+'/following',signal,{query:{...users,max_results:100}});
      return (reply?.data??[]).slice(0,100).map(profile).filter(user=>safe(user));
    }
    if (mode==='feed') {
      if (followMode==='account') {
        await verify(signal);
        return parse(await call(mode,'users/'+accountId+'/timelines/reverse_chronological',signal,
          {query:{...tweets,max_results:30}}),signal);
      }
      const keys=watch();
      if (!keys.length) return [];
      const result=[];
      for (let i=0;i<keys.length;i+=16) {
        const batch=keys.slice(i,i+16),query=batch.map(k=>'from:'+k).join(' OR ');
        const reply=await call('search','tweets/search/recent',signal,{query:{query,max_results:30,...tweets}});
        result.push(...parse(reply,signal,(_,u)=>batch.includes(u.username)));
      }
      return result.sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).slice(0,30);
    }
    check(review);
    if (mode==='confirm') {
      if (followMode==='account') {
        try {await verify(signal);}
        catch {review.discard(code);return '账号核验失败，已撤销确认，未发出变更请求。';}
      }
      return reviewMessage(await review.confirm(code,signal),'/twitter');
    }
    check(['follow','unfollow'].includes(mode)&&reason?.trim()&&reason.length<=160&&reason===clean(reason,160));
    const added=mode==='follow',key=username(name);
    if (followMode==='local') check(watch().includes(key)!==added && (!added||watch().length<64) && prefs.changes.length<500);
    const user=added?(await vetted(key,signal)).user:await lookup(key,signal);
    const preview=(followMode==='account'?'账号 '+accountId:'本机关注列表')+' · '+(added?'关注':'取消关注')+
      ' @'+key+' ('+user.id+')\n'+reason;
    return reviewMessage(review.prepare({action:mode,name:key,target:user.id,revision:prefs.revision},preview),'/twitter');
  }
  ctx.onDispose(()=>allowedMedia.clear());
  return {request,search,capabilities,status};
}
