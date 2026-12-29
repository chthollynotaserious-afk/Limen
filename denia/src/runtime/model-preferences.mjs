import {shareStore} from './model-shares.mjs';
import {createHash} from 'node:crypto';

// Save a route preference, never an endpoint, credential or executable.
// Changes to the configured provider identities invalidate an old pin.
export function modelPreferences(db,room) {
  db.exec(`CREATE TABLE IF NOT EXISTS model_choices (
    room TEXT NOT NULL, purpose TEXT NOT NULL, provider TEXT NOT NULL,
    effort TEXT, route TEXT NOT NULL, PRIMARY KEY(room,purpose)
  ) WITHOUT ROWID`);
  return {
    shares:shareStore(db,room),
    all:()=>db.prepare('SELECT purpose,provider,effort,route FROM model_choices WHERE room=?').all(room),
    save:(purpose,provider,effort,route)=>db.prepare('INSERT OR REPLACE INTO model_choices VALUES (?,?,?,?,?)')
      .run(room,purpose,provider,effort??null,route),
    remove:purpose=>db.prepare('DELETE FROM model_choices WHERE room=? AND purpose=?').run(room,purpose),
  };
}
export function preferredRoutes(routes,settings,preferences) {
  const original=structuredClone(routes),pins=new Map();
  const specs=new Map(settings.providers.map(p=>[p.id,p]));
  const efforts=id=>specs.get(id)?.reasoningEfforts??[];
  const fingerprint=purpose=>createHash('sha256').update(JSON.stringify(original[purpose].map(id=>{
    const p=specs.get(id);
    return [id,p?.name,p?.endpoint,efforts(id),p?.reasoningEffort];
  }))).digest('hex');
  function prefer(purpose,id) {
    if (!Object.hasOwn(original,purpose)) return false;
    const order=original[purpose];
    if (id==='reset') routes[purpose]=[...order];
    else if (order.includes(id)) routes[purpose]=[id,...order.filter(item=>item!==id)];
    else return false;
    return true;
  }
  function pin(purpose,id,effort) {
    if (!preferences||!Object.hasOwn(original,purpose)||!original[purpose].includes(id)||id==='reset'||
        effort!==undefined&&!efforts(id).includes(effort)) return false;
    preferences.save(purpose,id,effort,fingerprint(purpose));
    pins.set(purpose,{id,effort});
    return prefer(purpose,id);
  }
  function follow(purpose) {
    if (!preferences||!Object.hasOwn(original,purpose)) return false;
    preferences.remove(purpose);
    pins.delete(purpose);
    return prefer(purpose,'reset');
  }
  for (const {purpose,provider,effort,route} of preferences?.all()??[]) {
    if (Object.hasOwn(original,purpose)&&fingerprint(purpose)===route&&
        (!effort||efforts(provider).includes(effort))&&prefer(purpose,provider)) {
      pins.set(purpose,{id:provider,effort:effort??undefined});
    } else preferences.remove(purpose);
  }
  return {prefer,pin,follow,efforts,
    effortFor(purpose,id) {
      const saved=pins.get(purpose);
      return saved?.id===id&&routes[purpose]?.[0]===id?saved.effort:undefined;
    },
    status:()=>structuredClone(Object.fromEntries(pins)),
  };
}
