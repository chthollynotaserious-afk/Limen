import {createHash} from 'node:crypto';
import {dataPath} from '../paths.mjs';
import {readLocalMedia,validateMedia} from './media.mjs';

export function avatarBytes(buffer,source,sha) {
  validateMedia({buffer,kind:'image'},2*1024*1024);
  const sha256=createHash('sha256').update(buffer).digest('hex');
  const mediaType=buffer[0]===137?'image/png':buffer[0]===255?'image/jpeg':
    buffer[0]===71?'image/gif':'image/webp';
  return sha===sha256?{ok:true,unchanged:true,sha256,source}:
    {ok:true,sha256,source,mediaType,data:buffer.toString('base64')};
}
export function localAvatar(sha) {
  const {buffer}=readLocalMedia(dataPath('private'),'avatar.png','image',1024*1024);
  return avatarBytes(buffer,'local-profile',sha);
}
