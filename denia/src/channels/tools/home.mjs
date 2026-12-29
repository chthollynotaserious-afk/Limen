export function homeTools(t) {
  const {text,number,choice,owner,command}=t;
  const read=['view','wallet','shop','savings','wardrobe'];
  const change=['buy','place','move','remove','deposit','withdraw'];
  const token={...text(72),pattern:'^[\\p{L}\\p{N}_.-]+$'};
  const fields={
    view:[],wallet:[],savings:[],wardrobe:['category','season'],shop:['category'],
    buy:['itemId','quantity'],place:['itemId','zone','position'],move:['objectId','zone','position'],
    remove:['objectId','mode'],deposit:['amount'],withdraw:['amount'],
  };
  const canChange=t.proposals&&t.core.host.getStatusHook('world')?.changes===true;
  const name='qq_home';
  t.add(name,'查询模拟住所、商店、衣橱和虚拟钱包。变动需经主人确认，仅影响模拟世界。',{
    action:choice(...read,...(canChange?change:[])),
    category:token,season:choice('春','夏','秋','冬','spring','summer','autumn','winter'),
    ...(canChange?{itemId:token,objectId:token,quantity:number(1,20),mode:choice('store','sell'),
      zone:token,position:token,amount:number(1,99999)}:{}),
  },[],({action='view',...args},signal)=>{
    const valid=fields[action];
    if (Object.keys(args).some(k=>!valid.includes(k))) throw Error('INVALID_HOME_ACTION');
    if (action==='wardrobe'&&args.season&&!args.category) args.category='-';
    const line='/home '+[action,...valid.map(k=>args[k]).filter(v=>v!==undefined)].join(' ');
    if (read.includes(action)) return command(line,signal);
    if (!canChange||!args[valid[0]]||['place','move'].includes(action)&&!args.zone) throw Error('INVALID_HOME_ACTION');
    return owner.propose(line,name,signal);
  },!canChange,canChange);
}
