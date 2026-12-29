// Test-only profile. The caller supplies an ephemeral local HTTP fixture.
// No credentials, real QQ connection or background schedulers are needed.
import fs from 'node:fs';
export const allScopes=['diary','messages','memory','activity','delivery','media','mail','accounts','desktop',
  'workspace','research','worker'];
export const allModules=()=>['plugins','addons'].flatMap(kind=>fs.readdirSync(new URL('../src/'+kind+'/',import.meta.url),
  {withFileTypes:true}).filter(e=>e.isDirectory()).map(e=>e.name)).sort();

export function fullProfile(base) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw Error('FIXTURE_REQUIRED');
  const all=Object.fromEntries(allModules().map(id=>[id,{enabled:true}]));
  const targets=['group:40004','private:30003'];
  Object.assign(all,{
    'room-outreach':{enabled:true,targets,delivery:true},social:{enabled:true,targets},
    workspace:{enabled:true,create:true,capture:true,revisions:true},
    outbox:{enabled:true,targets:['owner',...targets],kinds:['text','burst','twitter','image']},
    perception:{enabled:true,videoTools:true,speech:{endpoint:base+'/speech'}},
    'web-explore':{enabled:true,reader:{topics:['local'],endpoint:base+'/web',pages:['https://example.org/'],
      fetchEndpoint:base+'/page'}},
    twitter:{enabled:true,reader:{topics:['local'],endpoint:base+'/posts',followMode:'local',media:true}},
    selfie:{enabled:true,generation:{endpoint:base+'/image',useLife:true}},
    'diary-dream':{enabled:true,manual:true},'local-work':{enabled:true,useRouter:true},
  });
  return {onebot:{self:'20002',owner:'10001',peers:['30003'],groups:['40004'],qzone:true,actions:true},
    pluginCommands:true,pluginControl:true,evolution:true,life:true,plugins:all,
    tools:{ownerData:true,conversation:true,proposals:true,scopes:[...allScopes]}};
}
