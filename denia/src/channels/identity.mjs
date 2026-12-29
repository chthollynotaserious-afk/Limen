export const account = value => ['string','number'].includes(typeof value) &&
  /^[1-9]\d{4,15}$/.test(String(value)) && Number.isSafeInteger(Number(value));

export function allowedRooms({owner,self,peers=[],groups=[]}) {
  if (!account(self) || !account(owner) || String(self)===String(owner)) throw new Error('INVALID_CHANNEL_ACCOUNT');
  if (![peers,groups].every(list=>Array.isArray(list) && list.every(account)) ||
      peers.some(n=>[String(owner),String(self)].includes(String(n)))) throw new Error('INVALID_CHANNEL_ROOMS');
  return new Set([...peers.map(id=>'private:'+id),...groups.map(id=>'group:'+id)]);
}

// Preserve the 0.4 room keys. Programmatic transports get their own namespace.
export function identityFor(config,custom) {
  if (config.ownerBinding!==undefined && (!config.ownerBinding || config.onebot || custom || !config.continuity)) throw Error('INVALID_PROFILE_BINDING');
  if (custom && config.onebot) throw new Error('AMBIGUOUS_CHANNEL');
  let owner='local',self='',namespace='stdio',allowed=new Set();
  if (config.onebot) {
    allowed=allowedRooms(config.onebot);
    owner=String(config.onebot.owner);
    self=String(config.onebot.self);
    namespace='qq:'+self;
  } else if (config.ownerBinding) {
    // Select the migrated identity without starting any account transport.
    const pair=config.ownerBinding;
    allowedRooms({owner:pair.owner,self:pair.self});
    self=String(pair.self);owner=String(pair.owner);namespace='qq:'+self;
  } else if (custom) {
    const safe=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(x);
    if (![custom.provider,custom.self,custom.owner].every(safe) || ['qq','stdio'].includes(custom.provider) ||
        custom.self===custom.owner) throw new Error('INVALID_CHANNEL');
    ({self,owner}=custom);
    namespace=custom.provider+':'+self;
    for (const [kind,list] of [['private',custom.peers ?? []],['group',custom.groups ?? []]]) {
      if (!Array.isArray(list) || !list.every(safe)) throw new Error('INVALID_CHANNEL_ROOMS');
      for (const id of list) {
        if (kind==='private' && (id===self || id===owner)) throw new Error('INVALID_CHANNEL_ROOMS');
        allowed.add(kind+':'+id);
      }
    }
  }
  const key='private:'+owner;
  const scope=destination=>namespace+':'+destination;
  const access=config.onebot?accountAccess(config.onebot):undefined;
  return {owner,self,key,allowed,scope,room:scope(key),restrict:access?.restrict,
    permits:access?.permits??(destination=>destination===key || allowed.has(destination)),
    member:user=>!access?.ignored.has(String(user))};
}

// A running transport may lose access, never gain it. New grants are only
// considered when a fresh, locally verified connection starts the process.
export function accountAccess(initial) {
  const home='private:'+initial.owner,blocked=new Set(),ignored=new Set();
  const allowed=allowedRooms(initial);
  function restrict(config) {
    if (String(config.owner)!==String(initial.owner)||String(config.self)!==String(initial.self))
      throw Error('INVALID_CHANNEL_ACCOUNT');
    const active=allowedRooms(config);
    for (const field of ['denyPeers','denyGroups','ignore']) {
      const values=config[field]??[];
      if (!Array.isArray(values)||!values.every(account)) throw Error('ONEBOT_POLICY');
      if (field!=='denyGroups'&&values.map(String).includes(String(initial.owner))) throw Error('ONEBOT_POLICY');
    }
    for (const key of allowed) if (!active.has(key)) blocked.add(key);
    for (const id of config.ignore??[]) ignored.add(String(id));
    for (const id of config.denyPeers??[]) blocked.add('private:'+id);
    for (const id of config.denyGroups??[]) blocked.add('group:'+id);
  }
  restrict(initial);
  function permits(key) {
    if (key===home) return true;
    return allowed.has(key)&&!blocked.has(key)&&(!key.startsWith('private:')||!ignored.has(key.slice(8)));
  }
  return {permits,restrict,ignored,blocked};
}
