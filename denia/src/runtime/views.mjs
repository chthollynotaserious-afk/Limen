import {version} from './release.mjs';
export function readViews({host,store,room,state,profile,evolving,chat,router,life,config}) {
  return Object.freeze({
      '/api/standalone/social-drafts': () => state.routines?.drafts() ?? [],
      '/api/standalone/routines': () => state.routines?.status() ?? [],
      '/api/standalone/sessions':()=>({current:store.threads.current(room),items:store.threads.all(room)}),
      '/api/standalone/timeline':()=>store.threads.timeline(room),
      ...Object.fromEntries(['summary','series','daily','recent','turns'].map(kind=>
        ['/api/tokens/'+kind,()=>store.usage.report(kind)])),
      '/api/socialV2/tool-log':()=>store.audit.list(room,{tools:true}),
      '/api/owner-audit':()=>store.audit.list(room),
      '/api/status': () => host.status(),
      '/api/socialV2/state': () => ({ life: life?.snapshot(), emotion: evolving ? state.evolution?.emotion() : profile?.emotion(), migrated: !!profile }),
      '/api/socialV2/history': () => store.messages(room),
      '/api/socialV2/owner/history': () => store.messages(room),
      '/api/socialV2/recent': () => store.messages(room).slice(-6),
      '/api/socialV2/memory': () => ({ notes: store.notes(room), cards: profile?.cards, recall: store.limen?.recall()??(!!(profile || state.evolution) && store.recallEnabled(room)) }),
      '/api/emotion-shadow/usage':()=>state.routines?.shadowSummary()??{enabled:false},
      '/api/providers/status': () => ({ localModelConfigured: !!chat, onebotConfigured: !!config.onebot,...(router?{routing:router.status()}:{}) }),
      '/api/socialV2/owner/version': () => ({ name: 'denia-standalone', version }),
  });
}
