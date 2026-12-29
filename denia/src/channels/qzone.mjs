import {account} from './identity.mjs';
import {safeText} from '../sensitive.js';

export function zonePort({config,request,rules,verified}) {
  const permit=()=>{
    if (config.qzone!==true || !verified()) throw Error('QZONE_DISABLED');
  };
  const recent=new Map();
  async function check(key,signal) {
    permit();
    if (!key.startsWith('private:') || !rules.permits(key) || rules.muted(key)) throw Error('QZONE_NOT_ALLOWED');
    const id=key.slice(8);
    if (!account(id)) throw Error('QZONE_NOT_ALLOWED');
    const list=await request('get_friend_list',{});
    signal.throwIfAborted();
    permit();
    if (!Array.isArray(list) || !list.some(item=>String(item?.user_id)===id) || rules.muted(key)) throw Error('QZONE_NOT_FRIEND');
    return Number(id);
  }
  return async function qzone({action,key,tid,content,visibility,image},signal) {
    permit();
    signal.throwIfAborted();
    if (action==='publish') {
      const rights={private:64,friends:4,public:1};
      if (!Object.hasOwn(rights,visibility) || !content || safeText(content)!==content) throw Error('QZONE_REJECTED');
      const login=await request('get_login_info',{});
      signal.throwIfAborted();
      if (String(login?.user_id)!==String(config.self)) throw Error('QZONE_ACCOUNT_MISMATCH');
      const result=await request('send_qzone_msg',{content,images:image?['base64://'+image]:[],
        ugc_right:rights[visibility],target_uins:[]});
      return {ok:true,id:String(result?.tid??'')};
    }
    const target_uin=await check(key,signal);
    if (action==='list') {
      const list=await request('get_qzone_msg_list',{target_uin,pos:0,num:5});
      const posts=(Array.isArray(list?.msglist)?list.msglist:[]).slice(0,5).flatMap(x=>{
        if (!/^[\w-]{1,96}$/.test(String(x?.tid??'')) || !Number.isFinite(Number(x?.time))) return [];
        return [{tid:String(x.tid),time:Number(x.time),content:safeText(String(x.content??'').slice(0,600)),
          images:Array.isArray(x.images)?x.images.length:0}];
      });
      recent.set(key,{posts,at:Date.now()});
      return posts;
    }
    const listed=recent.get(key);
    const post=listed && Date.now()-listed.at<1800000 && listed.posts.find(p=>p.tid===tid);
    if (!post || !['like','comment'].includes(action)) throw Error('QZONE_READ_FIRST');
    if (action==='like') await request('like_qzone',{tid,target_uin,abstime:post.time});
    else await request('comment_qzone',{tid,target_uin,content,images:[]});
    return {ok:true};
  };
}
