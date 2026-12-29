import {endpoint,fixedHttps} from '../../io/local-client.mjs';
import {safeText} from '../../sensitive.js';
import { dataPath } from '../../paths.mjs';
// B 站只读接口封装（给 QQ 桥接的「B站记忆 / 动态同步」用）。
//
// 边界：
//   · 只读 B 站公开数据（自己的空间动态、视频公开信息），不评论、不点赞、不发私信。
//   · 凭据只从 DENIA_HOME/bili/credentials.json 读取，不写日志、不回显。
//   · 私信相关文件（dm-*.json / 私信正文）**一律不读**；本模块没有私信接口。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function resolveBiliPaths(home = os.homedir()) {
  return {
    home,
    bili: path.join(dataPath(), 'bili'),
    config: path.join(dataPath(), 'bili.config.json'),
    credentials: path.join(dataPath(), 'bili', 'credentials.json'),
  };
}

function readJson(file, fallback = null) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 读取 B 站账号配置与凭据。
 * 这里只读 bili.config.json 和 credentials.json，绝不触碰 dm-*.json。
 */
export function loadBiliAccount({ home = os.homedir() } = {}) {
  const p = resolveBiliPaths(home);
  const config = readJson(p.config, {}) ?? {};
  const cred = readJson(p.credentials, {}) ?? {};
  const mid = String(config?.self?.mid ?? '').trim();
  const name = String(config?.self?.name ?? '').trim();
  const cookie = [
    cred.sessdata ? `SESSDATA=${cred.sessdata}` : '',
    cred.bili_jct ? `bili_jct=${cred.bili_jct}` : '',
    cred.buvid3 ? `buvid3=${cred.buvid3}` : '',
  ].filter(Boolean).join('; ');
  return {
    paths: p,
    config,
    cred,
    mid,
    name,
    hasCredentials: Boolean(cred.sessdata && cred.bili_jct && cred.buvid3),
    headers: {
      'user-agent': UA,
      referer: mid ? `https://space.bilibili.com/${mid}/dynamic` : 'https://www.bilibili.com/',
      ...(cookie ? { cookie } : {}),
    },
  };
}

/** 把空间动态接口的一条 item 解析成桥接能用的形状。 */
export function parseDynamicItem(item) {
  const id = String(item?.id_str ?? item?.id ?? '').trim();
  const modules = item?.modules ?? {};
  const dynamic = modules?.module_dynamic ?? {};
  const author = modules?.module_author ?? {};
  const desc = dynamic?.desc ?? {};
  const major = dynamic?.major ?? {};
  const archive = major?.archive ?? {};
  const draw = major?.draw ?? {};
  const text = String(desc?.text ?? '').trim();
  const images = (Array.isArray(draw?.items) ? draw.items : [])
    .map((it) => String(it?.src ?? it?.url ?? '').trim())
    .filter(Boolean);
  return {
    id,
    type: String(item?.type ?? ''),
    pubTs: Number(author?.pub_ts ?? 0) || 0,
    pubText: String(author?.pub_time ?? '').trim(),
    text: safeText(text.slice(0,4000)),
    bvid: String(archive?.bvid ?? '').trim(),
    title: safeText(String(archive?.title ?? '').trim().slice(0,300)),
    images,
    url: id ? `https://t.bilibili.com/${id}` : '',
  };
}

const site='https://api.bilibili.com';

// Only the configured account's public feed and fixed video metadata paths.
// The optional local provider never receives native cookies.
function publicRequest(path,{home,gateway,mid,timeoutMs,signal}) {
  const account=gateway?{mid,headers:{},hasCredentials:true}:loadBiliAccount({home});
  if (!/^[1-9]\d{0,19}$/.test(account.mid) || (mid && account.mid!==mid)) throw Error('BILI_ACCOUNT_MISMATCH');
  const url=(gateway?.endpoint??site).replace(/\/$/,'')+path;
  const get=gateway?endpoint({...gateway,endpoint:url}):
    fixedHttps({endpoint:url,timeoutMs},u=>u.origin===site&&u.pathname===path);
  const read=query=>get(undefined,{method:'GET',headers:account.headers,query,signal,limit:4194304});
  return {account,read};
}

export async function fetchMyDynamics(options={}) {
  try {
    const {account,read}=publicRequest('/x/polymer/web-dynamic/v1/feed/space',{timeoutMs:15000,...options});
    if (!account.hasCredentials) throw Error('BILI_CREDENTIALS_REQUIRED');
    const j=await read({host_mid:account.mid});
    if (j?.code!==0 || !Array.isArray(j.data?.items)) throw Error('BILI_FEED_FAILED');
    const items=j.data.items.filter(it=>String(it?.modules?.module_author?.mid)===account.mid &&
      it.visible!==false && it.modules?.module_author?.type!=='AUTHOR_TYPE_PGC')
      .map(parseDynamicItem).filter(it=>/^[1-9]\d{0,21}$/.test(it.id) && !/\[CQ:|\*\*\*/i.test(it.text+it.title));
    return {ok:true,items:items.slice(0,60)};
  } catch {
    return {ok:false,items:[],why:'BILI_FEED_UNAVAILABLE'};
  }
}

export async function fetchVideoInfo(bv,options={}) {
  if (!/^BV[0-9A-Za-z]{10}$/.test(String(bv ?? ''))) return { ok: false, why: 'BV 号格式不对' };
  try {
    const {read}=publicRequest('/x/web-interface/view',{timeoutMs:8000,...options});
    const j=await read({bvid:bv});
    if (j?.code!==0 || !j?.data || (j.data.bvid && j.data.bvid!==bv)) throw Error('BILI_INFO_FAILED');
    const d = j.data ?? {};
    return {
      ok: true,
      bv,
      title: String(d.title ?? '').trim(),
      owner: String(d.owner?.name ?? '').trim(),
      desc: String(d.desc ?? '').trim(),
      pic: String(d.pic ?? '').trim(),
      duration: Number(d.duration ?? 0) || 0,
      pubdate: Number(d.pubdate ?? 0) || 0,
      stat: {
        view: Number(d.stat?.view ?? 0) || 0,
        danmaku: Number(d.stat?.danmaku ?? 0) || 0,
        reply: Number(d.stat?.reply ?? 0) || 0,
      },
    };
  } catch (error) {
    return { ok: false, why:'BILI_VIDEO_UNAVAILABLE' };
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(ms) || 0)));
}
