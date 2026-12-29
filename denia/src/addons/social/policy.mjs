const london=new Intl.DateTimeFormat('en-GB',{timeZone:'Europe/London',dateStyle:'short'});
const date=ms=>london.format(new Date(ms));
const tiers=['auto','small','large'];

// Keep counts separate from transcripts. A retry never consumes a second
// inbound activity slot. A delivery attempt consumes its slot before I/O.
export function roomLimits(config) {
  const {largeThreshold,activeMessageThreshold,activeWindowMs,dailyLimit}=config;
  function view(data,now) {
    const rules=data.rules??{};
    const limit=rules.dailyLimit??dailyLimit;
    const today=rules.day===date(now)?rules.used:0;
    const used=Number.isInteger(today)?today:0;
    const recent=(rules.times??[]).filter(t=>t>now-activeWindowMs&&t<=now).length;
    const count=Math.max(rules.members??0,Object.keys(data.people).length);
    const tier=rules.tier??'auto';
    const reason=tier!=='auto'?'override':count>=largeThreshold?'members':recent>=activeMessageThreshold?'activity':'default';
    return {tier,probability:rules.probability??100,large:tier==='large'||reason==='members'||reason==='activity',reason,
      members:count,recent,limit,used,remaining:limit?Math.max(0,limit-used):null,
      exceeded:!!limit&&used>=limit,guide:rules.guide??''};
  }
  function note(data,now,size) {
    const rules=data.rules??={};
    if (Number.isInteger(size)&&size>0&&size<=100000) rules.members=size;
    rules.times=[...(rules.times??[]).filter(t=>t>now-activeWindowMs&&t<=now),now].slice(-activeMessageThreshold);
  }
  function reserve(data,now) {
    const rules=data.rules??={};
    const day=date(now);
    rules.used=(rules.day===day?rules.used??0:0)+1;
    rules.day=day;
  }
  function configure(data,now,action,value) {
    const rules=data.rules??={};
    if (action==='tier'&&tiers.includes(value)) {
      rules.tier=value;
      return '已更新群分层。';
    }
    if (action==='quota'&&/^(?:[1-9]\d{0,3}|0)$/.test(value)&&Number(value)<=5000) {
      rules.dailyLimit=Number(value);
      return rules.dailyLimit?'已更新每日发言上限，达到上限后仅回应真实 @。':'已取消群聊每日发言上限。';
    }
    if (action==='quota'&&value==='reset') {
      rules.day=date(now);rules.used=0;
      return '今日发言计数已重置。';
    }
    if (action==='rate'&&/^(?:[1-9]\d?|0|100)$/.test(value)) {
      rules.probability=Number(value);
      return '非点名消息参与判断的概率已设为 '+value+'%。';
    }
    if (action==='guide'&&value&&value.length<=500&&!/[\0-\x1f]|\[CQ:/i.test(value)) {
      if (value==='clear') delete rules.guide;
      else rules.guide=value;
      return '已更新本群发言指引。';
    }
  }
  function permits(data,now,mode,mentioned) {
    if (mode==='silent') return false;
    if (mentioned) return true;
    const limits=view(data,now);
    return mode!=='mention'&&limits.probability>0&&!limits.large&&!limits.exceeded;
  }
  return {view,note,reserve,configure,permits};
}
