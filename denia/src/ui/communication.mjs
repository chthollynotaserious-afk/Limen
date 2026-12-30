export async function voicePolicyPanel(ui,signal) {
  const {h,chip,card,title,field,input,select,muted,row,small,details,show,notice,confirmChange,call}=ui;
  const state=await call('/api/voice/rules');
  const cfg=state.rules;
  const modes={text:'文字回复',voice:'优先录音',rules:'按规则回复'};
  const flag=(name,value)=>select([['on','开启'],['off','关闭']],value?'on':'off',name);
  const enabled=flag('启用语音规则',cfg.enabled),explicit=flag('接受语音请求',cfg.explicitRequest);
  const integer=(hint,value,min,max)=>{
    const field=input(hint,value);
    Object.assign(field,{type:'number',required:true,min,max,step:1});
    return field;
  };
  const ratio=integer('自动语音比例',Math.round(cfg.voiceRatio.reply*100),0,80);
  const hourly=integer('每小时上限',cfg.limits.maxPerHour,1,30);
  const quiet=flag('免打扰',cfg.dnd.enabled);
  const start=input('免打扰开始',cfg.dnd.start.padStart(5,'0'));
  const end=input('免打扰结束',cfg.dnd.end.padStart(5,'0'));
  start.type=end.type='time';start.required=end.required=true;
  const allow=flag('免打扰期间接受明确请求',cfg.dnd.allowExplicit);
  const offset=input('UTC 偏移分钟',cfg.dnd.timezoneOffsetMinutes);
  Object.assign(offset,{type:'number',min:-720,max:840,step:1});
  const save=async()=>{
    if (![ratio,hourly,start,end,offset].every(el=>el.reportValidity())) return;
    const patch={enabled:enabled.value==='on',explicitRequest:explicit.value==='on',
      voiceRatio:{reply:Number(ratio.value)/100},limits:{maxPerHour:Number(hourly.value)},
      dnd:{enabled:quiet.value==='on',start:start.value,end:end.value,allowExplicit:allow.value==='on',
        timezoneOffsetMinutes:offset.value===''?null:Number(offset.value)}};
    if (!await confirmChange('保存语音回复规则？在已授权的规则回复模式中会立即生效。')) return;
    signal.throwIfAborted();
    await call('/api/voice/rules',{confirm:true,params:patch});
    await show();notice('已保存语音回复规则。');
  };
  const sample=input('测试回复正文','今天也辛苦了。');
  const result=h('div','stack tight');
  const preview=async()=>{
    signal.throwIfAborted();
    const {decision}=await call('/api/communication/dispatch',{confirm:true,params:{dryRun:true,text:sample.value,explicitVoice:true}});
    result.replaceChildren(muted((decision.modality==='QQ_VOICE'?'预判为语音':'预判为文字')+' · 未发送'),
      muted(decision.reasons.map(x=>x.note).filter(Boolean).join('。')),details('判断详情',decision));
  };
  const ready=state.mode==='rules'&&state.voiceDelivery;
  return card(title('语音回复规则',chip(modes[state.mode]??'文字回复',ready)),
    muted(ready?'过去一小时已尝试 '+state.attempts+' 次语音回复。':'需在配置中授权语音通道并选择规则回复模式后才会用于投递。'),
    row(field('语音规则',enabled),field('接受语音请求',explicit),field('自动语音比例（%）',ratio),field('每小时上限',hourly)),
    row(field('免打扰',quiet),field('开始',start),field('结束',end),
      field('明确请求可例外',allow),field('UTC 偏移分钟',offset)),
    muted('偏移量留空时使用运行主机的时区。自动比例只用于概率判断。模拟时按已保存规则处理明确语音请求。'),
    row(small('保存语音规则',save),sample,small('模拟语音请求',preview)),result);
}
