// Trusted application policy. Adding a plugin folder alone never grants
// transport, credentials, external service control, or another plugin's data.
export const sensitive = Object.freeze({
  nlr:['model:text'],world:['materials:self-lifesim'],
  'local-work':['model:text','llm:local-inference','materials:self-diary','materials:self-lifesim'],
  'room-outreach':['rooms:outreach','session:owner'],
  bili:['model:text','session:owner','inbound:media','secrets'],
  twitter:['model:text'],
  'web-explore':['model:text'],
  qzone:['inbound:media','session:owner'],
  stickers:['inbound:media','session:owner','reply:media'],
  perception:['media:read'],social:['session:owner','session:rooms'],
  personality:['session:owner','model:text'],tasks:['session:owner'],
  agent:['session:owner','answer:owner','model:text'],worker:['session:owner','model:text'],purpose:['session:owner','model:text'],affect:['session:owner','model:text'],
  'memory-book':['session:owner'],desktop:['session:owner'],outbox:['session:owner'],
  workspace:['inbound:peer','inbound:media','session:owner'],
  'human-handoff':['inbound:peer','inbound:media'],
  selfie: ['fs:outside-state', 'secrets','session:owner'], gmail: ['secrets'],
  'billing-watch': ['fs:outside-state', 'secrets'], 'train-pipeline': ['fs:outside-state','session:owner'],
  voice: ['fs:outside-state','calls:owner','reply:media'], 'diary-dream': ['fs:outside-state'],
});

export const addonGrants=Object.freeze({social:['guestDraft'],qzone:['source'],agent:['tools'],worker:['jobDocument'],purpose:['reflection'],affect:['feelings'],'memory-book':['book'],desktop:['documents'],outbox:['outbox'],workspace:['pickup'],tasks:['reminders']});

export const grants = Object.freeze({
  'local-work':['background'],
  gmail:['background','notify'],
  'billing-watch':['background','notify','privateRoot'],
  'train-pipeline':['identity'],
  'wake-call':['background','notify','voice'],
  voice:['background','identity','notify','calls','recording'],
  'human-handoff':['identity','relay'],
  bili:['source','background','publish','groups'],
  twitter:['source','background','identity','publish','explore'],
  'web-explore':['source','background','identity','explore'],
  'diary-dream':['identity','briefs','night'],
  nlr:['localFetch'],
  selfie:['visual'],
});

// A persisted private relay survives restarts. The host must not silently
// resume normal chat when the plugin is removed before the relay is closed.
export const sessionGuards=Object.freeze({
  'human-handoff':Object.freeze({
    file:'state.json',
    released:state=>state?.version===1 && state.active===null,
  }),
});

export const referenceSetters=Object.freeze({
  voice:['setGsvController'],
  twitter:['setTwitterScheduler'],
  'web-explore':['setWebExploreScheduler'],
  bili:['setBiliDynamics','setBiliShare'],
});

export const readOwners=Object.freeze({
  '/api/bili/status':'bili',
  '/api/twitter/status':'twitter',
  '/api/web-explore/status':'web-explore',
  '/api/communication/status':'voice',
  '/api/socialV2/local-work/status':'local-work',
  '/api/diary/status':'diary-dream',
  '/api/dream/status':'diary-dream',
  '/api/dream/schedule':'diary-dream',
});
export const pluginReads=Object.freeze(Object.keys(readOwners));
