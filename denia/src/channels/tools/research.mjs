export function researchTools({add,core,allows,has,proposal,text,number,key}) {
  const get=id=>has(id)&&core.host.getPluginInstance(id)?.reader;
  const web=get('web-explore'),x=get('twitter');
  if (!allows('research')) return;
  if (web||x||allows('accounts')&&(has('bili')||has('qzone')))
    add('denia_cross_events','查看已保存的阅读标题和已受理的平台活动。账号动作另需账号查询权限。',
      {limit:number(1,100),query:text(120)},[],a=>core.owner.view('cross-events',{...a,accounts:allows('accounts')}));
  const search={query:text(260),topic:number(1,32)};
  if (web) {
    add('denia_web_sources','查看已批准的阅读页面和主题。',{},[],()=>({topics:web.topics,pages:web.pages}));
    if (web.search) add('web_search','检索已批准的主题，其他关键词需另开自由检索。',search,[],
      (a,s)=>web.request('search',a,s));
    if (web.pages.length) add('web_fetch','按编号或完整地址读取已批准的页面。',{page:number(1,32),url:text(400)},[],
      (a,s)=>web.request('fetch',a,s));
  }
  if (!x) return;
  const username={...text(16),pattern:'^@?[A-Za-z0-9_]{1,15}$'};
  const id={...text(22),pattern:'^[1-9][0-9]{0,21}$'};
  const read=(mode,name,desc,params={},required=[])=>add('twitter_'+name,desc,params,required,(a,s)=>x.request(mode,a,s));
  read('search','search','检索 X 上的已批准主题，其他关键词需另开自由检索。',search);
  read('user','get_user_tweets','查看指定公开账号的近期帖子。',{username},['username']);
  read('post','get_tweet','按编号查看一条公开帖子。',{id},['id']);
  if (allows('accounts')) {
    read('status','status','查看授权模式、阅读余额及近期关注回执。');
    read('feed','get_latest_feed','查看关注或本机观察列表的最新内容。');
    read('following','list_following','查看本机或账号的关注列表。');
    if (x.account?.followMode!=='off') for (const action of ['follow','unfollow'])
      proposal('twitter_'+action,'提出关注关系变更，主人须再次确认账号和理由。',{username,reason:text(150)},
        ['username','reason'],a=>'/twitter '+action+' '+a.username+' '+a.reason);
  }
  if (allows('delivery') && allows('media') && x.account?.media && has('outbox'))
    proposal('twitter_send_media','仅在收到明确请求后拟定已查看的 X 附件投递。',{key,id,index:number(1,4),
      requested_by_user:{type:'boolean'},request_reason:text(150)},['key','id','requested_by_user','request_reason'],a=>{
      if (!a.requested_by_user || a.request_reason.trim().length<2) throw Error('REQUEST_REQUIRED');
      return '/outbox twitter '+a.key+' '+a.id+' '+(a.index??1)+' '+a.request_reason;
    });
}
