import fs from 'node:fs';
import {ownerFactText} from './lifesim-fact-memory.mjs';
import {recentCompletedFacts} from './lifesim-fact-reader.mjs';
import {safeText} from './sensitive.js';
import {lifeSimModuleUrl,lifeSimPath,lifeSimDbPath} from './lifesim-paths.js';
import {dataPath} from './paths.mjs';

export async function lifeFeatures({db,controller,travel,now,walks}) {
  const {createHomeApi}=await import(lifeSimModuleUrl('src/home/home-api.mjs'));
  const {ACTIVITY_CATALOG}=await import(lifeSimModuleUrl('src/activities/activity-fsm.mjs'));
  const {UK_CITIES}=await import(lifeSimModuleUrl('src/world/uk-geo-registry.mjs'));
  const {readWorldState}=await import(lifeSimModuleUrl('src/world/state-source.mjs'));
  const wardrobePath=fs.existsSync(dataPath('wardrobe.json'))?dataPath('wardrobe.json'):lifeSimPath('config/wardrobe.json');
  const dbPath=lifeSimDbPath();
  let home;
  const world=()=>readWorldState(db);
  const cities=Object.values(UK_CITIES);
  function position() {
    const {regionalLocation,activeTrip:trip,activeWalk:outing,positionUncertain,localPosition}=world();
    return {simulated:true,city:regionalLocation.cityZh??regionalLocation.city,home:!!localPosition && !outing && !positionUncertain,
      uncertain:positionUncertain,outing:outing?.status,
      trip:trip?{status:trip.status,from:trip.fromCityZh,to:trip.toCityZh,mode:trip.mode,
        departAt:trip.departAt,arriveAt:trip.arriveAt,operator:trip.operator}:null};
  }
  const deny=code=>({ok:false,code});
  function homeCommand(action,args) {
    const [a,b,c]=args;
    const params=new Map([
      ['view',{}],['shop',{category:a}],['wallet',{}],['buy',{itemId:a,quantity:Number(b??1)}],
      ['place',{itemId:a,zone:b,position:c}],['move',{objectId:a,zone:b,position:c}],
      ['remove',{objectId:a,mode:b}],['grant',{amount:Number(a)}],['savings',{}],
      ['deposit',{amount:Number(a)}],['withdraw',{amount:Number(a)}],['wardrobe',{category:a==='-'?undefined:a,season:b}],
    ]);
    if (!params.has(action) || args.length>3) return deny('INVALID_HOME_ACTION');
    if (!['shop','wallet','savings','wardrobe','view'].includes(action) && !position().home) return deny('WORLD_NOT_HOME');
    if (['grant','deposit','withdraw'].includes(action) && (!/^[1-9]\d{0,4}$/.test(a) || b)) return deny('INVALID_AMOUNT');
    if (action==='grant' && Number(a)>2000) return deny('INVALID_AMOUNT');
    if (action==='buy' && b!==undefined && !/^[1-9]\d?$/.test(b)) return deny('INVALID_QUANTITY');
    home??=createHomeApi({dbPath,wardrobePath,now});
    const result=home.run(action,params.get(action));
    return result.code==='HOME_ERROR'?deny(result.code):result;
  }
  async function run(action,args,{event,signal}={}) {
    signal?.throwIfAborted();
    if (!Array.isArray(args) || !args.every(s=>typeof s==='string' && s.length<=72)) return deny('INVALID_ARGUMENT');
    const [arg,mode='train',start]=args;
    const at=now();
    if (action==='where') return position();
    if (action==='cities') return cities.map(c=>c.city+' '+c.cityZh);
    if (action==='travel') {
      if (!arg || !['train','coach'].includes(mode) || (start && start!=='now') || args.length>3) return deny('INVALID_TRIP');
      const target=cities.find(c=>[c.city.toLowerCase(),c.cityZh].includes(arg.toLowerCase()));
      const state=world();
      if (!target || target.city===state.regionalLocation.city) return deny('INVALID_DESTINATION');
      if (state.activeTrip || state.activeWalk || state.positionUncertain) return deny('WORLD_ACTIVITY_ACTIVE');
      await travel.planAndStartTrip({worldDbPath:dbPath,toCity:target.city,mode,nowMs:at,startImmediately:start==='now'});
      return position();
    }
    if (action==='cancel') {
      const {activeTrip:trip}=world();
      if (!trip || trip.status!=='upcoming' || at>=Date.parse(trip.departAt)) return deny('TRIP_NOT_CANCELLABLE');
      travel.setCurrentCity(trip.fromCity,{worldDbPath:dbPath,nowMs:at});
      return position();
    }
    if (action==='return') {
      const state=world();
      if (state.regionalLocation.city!=='London' || state.activeWalk || state.activeTrip) return deny('NOT_IN_LONDON');
      travel.setCurrentCity('London',{worldDbPath:dbPath,confirmHome:true,nowMs:at});
      return position();
    }
    if (action==='home') return homeCommand(arg??'view',args.slice(1));
    if (action==='wear') {
      if (!position().home) return deny('WORLD_NOT_HOME');
      const outfit=JSON.parse(fs.readFileSync(wardrobePath,'utf8')).items?.find(i=>i.id===arg);
      if (!outfit || !/^[a-zA-Z0-9_-]{1,48}$/.test(arg)) return deny('UNKNOWN_OUTFIT');
      db.prepare('UPDATE life_state SET outfit=? WHERE id=1').run(arg);
      return {ok:true,outfit:arg,name:outfit.name_zh};
    }
    if (action==='activities') return Object.values(ACTIVITY_CATALOG).map(a=>a.id+' '+a.label);
    if (action==='do') {
      const def=Object.values(ACTIVITY_CATALOG).find(a=>a.id===arg || a.label===arg);
      if (!def || !position().home) return deny('ACTIVITY_UNAVAILABLE');
      const {ok,code,eventId}=controller.triggerActivity({activityId:def.id,zoneId:args[1]??def.validZones[0],eventId:'owner_'+event});
      return {ok,code,eventId,activity:def.id};
    }
    if (action==='habits') return controller.habitEngine.getSummary();
    if (action==='walk') {
      if (!walks || !position().home || !['cafe','book_store','park','bakery'].includes(arg)) return deny('WALK_UNAVAILABLE');
      const result=await controller.planAndStartOuting({preferredTypes:[arg],origin:'owner_command',notAfterMs:at+60000});
      return {ok:result.ok,code:result.code,position:position()};
    }
    if (action==='weather') {
      if (!walks) return deny('WEATHER_DISABLED');
      const w=await controller.refreshWeather({});
      return {available:w.available,condition:w.condition,temperatureC:w.data?.current?.temperatureC,stale:w.stale};
    }
    if (action==='summary') return controller.generateDailySummary({force:true});
    if (action==='ledger') return controller.getEconomyState({limit:8});
    if (action==='moments') return controller.listPublicLifeCandidates({nowMs:at});
    if (action==='events') return db.prepare('SELECT event_type,occurred_at FROM life_events ORDER BY occurred_at DESC LIMIT 16').all();
    if (action==='pet') return controller.getPetSyncState();
    return deny('WORLD_ACTION_UNKNOWN');
  }
  function completed() {
    return recentCompletedFacts(now()).map(fact=>({fact,text:ownerFactText(fact)})).filter(
      ({text})=>text.length<=640 && safeText(text)===text && !/[\p{C}]|\[CQ:/iu.test(text));
  }
  return {position,run,completed,close:()=>home?.close()};
}
