import {fixedHttps} from '../io/local-client.mjs';
import {digest} from '../io/reviewed.mjs';
import {account} from './identity.mjs';
import {validateMedia} from './media.mjs';
import {safeText} from '../sensitive.js';

const fail=()=>{throw Error('STICKER_ACCOUNT_DENIED');};
const allowed=new Set(['gchat.qpic.cn','c2cpicdw.qpic.cn','p.qpic.cn','multimedia.nt.qq.com.cn']);
const alias=value=>safeText(String(value??'')).replace(/[\p{C}]/gu,' ').trim().slice(0,100);
const count=120;

// A reference denotes one item on one verified account. Only this adapter
// sees the source URL or gateway file identifier. Neither is a tool input.
export function accountStickers({config,verified,request}) {
  const self=String(config.self);
  return async(input,signal)=>{
    const check=()=>{signal?.throwIfAborted();if (!account(self)||!verified()||config.stickers!==true) fail();};
    async function login() {
      check();
      const data=await request('get_login_info',{});
      check();
      if (String(data?.user_id)!==self) fail();
    }
    await login();
    const rows=await request('fetch_custom_face_detail',{count});
    check();
    if (!Array.isArray(rows)||rows.length>count) fail();
    const seen=new Set();
    const index=rows.map(row=>{
      const raw=row?.emoji_id??row?.resId??row?.id;
      if (!(typeof raw==='string'||Number.isSafeInteger(raw))||!/^[\w.+=/-]{1,200}$/.test(String(raw))) fail();
      const id='qq-'+digest([self,String(raw)]).slice(0,16);
      if (seen.has(id)) fail();
      seen.add(id);
      const revision=digest([id,String(row.md5??'').toLowerCase(),String(row.url??'').split('?')[0]]);
      return {id,revision,official:alias(row.desc)};
    });
    await login();
    if (input.action==='list') return {items:index,complete:rows.length<count};
    const i=index.findIndex(e=>e.id===input.id&&e.revision===input.revision);
    if (i<0) fail();
    const row=rows[i];
    if (input.action==='read' && config.stickerImages===true) {
      const limit=524288;
      let buffer;
      if (typeof row.base64==='string'&&row.base64.length<=699052) {
        buffer=Buffer.from(row.base64,'base64');
        if (row.base64!==buffer.toString('base64')) fail();
      } else {
        if (typeof row.url!=='string'||row.url.length>4096) fail();
        const fetchImage=fixedHttps({endpoint:row.url,timeoutMs:7000},url=>allowed.has(url.hostname));
        buffer=await fetchImage(null,{method:'GET',signal,raw:true,limit});
      }
      validateMedia({kind:'image',buffer},limit);
      await login();
      return {buffer};
    }
    if (input.action==='remark' && config.stickerRemarks===true && input.before===index[i].official &&
        typeof input.text==='string'&&input.text&&input.text.length<=50&&alias(input.text)===input.text&&!/\[CQ:/i.test(input.text)) {
      check();
      await request('modify_custom_face',{emoji_id:row.emoji_id??row.resId??row.id,desc:input.text});
      check();
      return {ok:true,id:input.id};
    }
    fail();
  };
}
