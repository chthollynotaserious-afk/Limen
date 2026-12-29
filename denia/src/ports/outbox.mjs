import {safeText} from '../sensitive.js';
import {mediaPolicy,validateMedia} from '../channels/media.mjs';

const mediaKinds={voice:'record',sticker:'image',selfie:'image',file:'file',image:'image',record:'record',video:'video'};
const deny=()=>{throw Error('OUTBOX_DENIED');};
const plain=text=>typeof text==='string' && text.trim() && text.length<=2000 && safeText(text)===text &&
  !/[\u0000-\u0008\u000b-\u001f\u007f]|\[CQ:/i.test(text);

// Resolve independent asset providers at use time. A stopped source cannot
// prepare new proposals. Delivery always rechecks the live destination.
export function outboxPort({ctx,live,config,allowed,ownerKey,guardedSend,sendMedia,channel,host,background}) {
  const {targets,kinds,delivery,scheduled}=ctx.config;
  if (!targets.length || !targets.every(k=>k==='owner'||allowed.has(k))) deny();
  const destination=k=>k==='owner'?ownerKey:k;
  const active=id=>host()?.getPluginInstance(id);
  const media=config.onebot?mediaPolicy(config.onebot.media):null;
  // Reject known local denials before synthesis, reservation or any send.
  // Forwarded and timeline assets also require the current underlying kind.
  function available(kind,part) {
    live();
    if (kind==='text'||kind==='burst') return true;
    if (kind==='reply'||kind==='poke') return (!config.onebot||config.onebot.actions===true) &&
      typeof channel?.()?.action==='function';
    if (!sendMedia) return false;
    const indirect=kind==='forward'||kind==='twitter';
    const type=indirect?part?.kind:mediaKinds[kind];
    const allowedType=t=>kinds.includes(t)&&(!media||media.enabled(t)) &&
      (kind!=='twitter'||t==='image'||t==='video');
    if (indirect && !part) return ['image','record','file','video'].some(allowedType);
    if (!type || media&&!media.enabled(type) || indirect&&!allowedType(type)) return false;
    if (!part) return true;
    const size=part.buffer?.length??(typeof part.bytes==='string'?Buffer.byteLength(part.bytes,'base64'):0);
    return part.kind===type && size>0 && size<=Math.min(media?.maxBytes??2097152,2097152);
  }
  const permits=(key,kind,automatic=false)=>{
    live();
    const target=destination(key);
    return config.pluginCommands===true && targets.includes(key) && kinds.includes(kind) &&
      (target===ownerKey||allowed.has(target)) && (!automatic || background&&scheduled&&host()?.roomSpeech(target,'check')) &&
      !host()?.isConversationSilenced(target) && !host()?.isConversationSilenced(ownerKey);
  };
  async function material(type,ref) {
    const signal=live();
    if (!kinds.includes(type)) deny();
    let item;
    if (type==='voice') {
      if (!plain(ref) || ref.length>240) deny();
      item={kind:'record',buffer:await active('voice')?.render?.(ref,signal)};
    } else if (type==='selfie' || type==='sticker') {
      const image=type==='selfie'?active('selfie')?.pictures?.image(ref):active('stickers')?.image(ref);
      if (!image?.bytes) deny();
      item={kind:'image',buffer:Buffer.from(image.bytes,'base64')};
    } else if (type==='twitter') {
      const [id,index,...reason]=ref.split(/\s+/);
      if (!/^[1-9]\d{0,21}$/.test(id) || !/^[1-4]$/.test(index) || reason.join(' ').length<2) deny();
      item=await active('twitter')?.reader?.request('media',{id,index:Number(index)},signal);
      if (!item || !['image','video'].includes(item.kind) || !kinds.includes(item.kind)) deny();
    } else if (type==='forward') {
      const [key,id,index,extra]=ref.split(/\s+/);
      if (!targets.includes(key)||key==='owner'||extra||!/^[1-4]$/.test(index??'1')) deny();
      const items=await channel?.()?.inspect(destination(key),id,'media',signal);
      item=items?.[Number(index??1)-1];
      if (!item || !kinds.includes(item.kind)) deny();
    } else {
      if (!['file','image','record','video'].includes(type)||!ref.startsWith('outbox/')) deny();
      const file=active('workspace')?.download({path:ref});
      if (!file || (type==='record'&&!/\.(?:wav|mp3|m4a|ogg)$/i.test(ref)) ||
          (type==='video'&&!/\.mp4$/i.test(ref))) deny();
      item={kind:type,name:file.name,buffer:Buffer.from(file.bytes,'base64')};
    }
    signal.throwIfAborted();
    return validateMedia(item,2097152);
  }
  async function submit(key,kind,part,automatic) {
    const signal=live();
    if (!delivery || !permits(key,kind,automatic) || !available(kind,part)) deny();
    const dest=destination(key);
    if (['text','burst'].includes(kind) && plain(part.text)) return guardedSend(dest,part.text);
    if (['poke','reply'].includes(kind) && channel?.()?.action) {
      if (kind==='reply'&&!plain(part.text)) deny();
      if (kind==='reply' && !host()?.roomSpeech(dest,'reserve')) deny();
      const act=()=>channel().action(dest,{kind,id:part.id,text:part.text},signal);
      return kind==='reply'?guardedSend(dest,part.text,act):act();
    }
    if (sendMedia && mediaKinds[kind]===part.kind && part.kind)
      return sendMedia(dest,validateMedia(part,2097152));
    if (['forward','twitter'].includes(kind) && kinds.includes(part.kind) && sendMedia) return sendMedia(dest,validateMedia(part,2097152));
    deny();
  }
  function stickerAvailable(part) {
    live();
    const current=active('stickers')?.image(part?.stickerId);
    return !!current?.bytes && current.bytes===part.bytes;
  }
  return {permits,available,material,submit,stickerAvailable,scheduled:background&&scheduled};
}
