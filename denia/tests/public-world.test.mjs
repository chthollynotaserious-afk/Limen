import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { openLifeSimDb } from '../../lifesim/src/storage/db.mjs';

test('weather cache, walking-only routes, no fallback and restricted requests',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'public-'));
  process.env.DENIA_HOME=root;
  const db=openLifeSimDb(':memory:');
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  const {publicWorld,walkingWeather}=await import('../src/public-world.mjs');
  const at=Date.parse('2026-12-03T12:30:00Z');
  let clock=at, mode='driving', online=true;
  const calls=[];
  const {maps,weather,worldConfig}=publicWorld(db,()=>clock,async(url,opts)=>{
    calls.push({url,opts});
    if(!online) throw new Error('offline');
    if(url.includes('open-meteo.com')) return Response.json({current:{time:'2026-12-03T12:30',weather_code:2,
      temperature_2m:10,wind_speed_10m:8,precipitation:0,is_day:1}});
    if(url.includes('overpass-api.de')) return Response.json({elements:[]});
    return Response.json({routes:[{distance:500,duration:410,legs:[{steps:[{mode,distance:500,duration:410}]}]}]});
  });
  const w=await weather.refreshIfNeeded();
  assert.ok(walkingWeather(w,clock));
  for(const patch of [{isDay:false},{weatherCode:95},{precipitationMm:2},{windSpeedKmh:54},{weatherCode:null}]){
    assert.ok(!walkingWeather({...w,data:{current:{...w.data.current,...patch}}},clock));
  }
  assert.equal((await weather.refreshIfNeeded()).source,'cache_fresh');
  assert.equal(calls.length,1);
  const origin=worldConfig.coarseCoordinates,destination={latitude:51.51,longitude:-0.12};
  assert.equal((await maps.searchNearbyPlaces({origin})).ok,false);
  assert.equal((await maps.computeWalkingRoute({origin,destination})).ok,false);
  mode='walking';clock+=2000;
  assert.ok((await maps.computeWalkingRoute({origin,destination})).ok);
  online=false;clock+=1900000;
  assert.ok(!walkingWeather(await weather.refreshIfNeeded({forOuting:true}),clock));
  assert.ok(calls.every(({url,opts})=>url.startsWith('https://') && opts.redirect==='error'
    && opts.credentials==='omit' && !opts.headers?.authorization));
});
