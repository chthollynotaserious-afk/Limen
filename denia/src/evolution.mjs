import { consolidateOwner } from './dhma/consolidate.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { MemoryStore } from './recall/store.mjs';
import { createRecall, formatMemoryBlock } from './recall/recall.mjs';
import { createHiddenChecker } from './recall/sealed.mjs';
import { DHMAStore } from './dhma/store.mjs';
import { createEmotionStateManager, detectChatCue } from './emotion-state.js';
import { safeText } from './sensitive.js';
export { safeText };

const scope = 'owner_private';
// Only the owner turn handler has access to this object. No background delivery.
export function openEvolution({ stateDir, owner, self, now = Date.now, imported = true }) {
  const key = 'private:' + owner;
  const dbPath = path.join(stateDir, 'memory-v2.sqlite');
  const graphPath = path.join(stateDir, 'dhma-events.sqlite');
  for (const p of [dbPath, graphPath]) {
    if (!imported && !fs.existsSync(p)) continue;
    const stat = fs.lstatSync(p);
    if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(p) !== path.resolve(p)) throw new Error('INVALID_WORKING_DB');
  }
  const options = { stateDir, dbPath, ownerQQ: owner, memoryV2: true, timeZone: 'Europe/London' };
  const store = new MemoryStore(options);
  let graph;
  try {
    graph = new DHMAStore(graphPath, { ...options, dbPath: graphPath });
    const hidden = createHiddenChecker(options);
    const recall = createRecall({ ...options, store });
    const mood = createEmotionStateManager({ stateDir, now, config: { enabled: true } });
    const access = room => {
      if (room !== key) throw new Error('PRIVATE_SCOPE_ONLY');
      hidden.refresh();
      if (hidden.unreadable()) throw new Error('HIDDEN_RULES_UNAVAILABLE');
    };
    return {
      consolidate(room, force = false) {
        access(room);
        const at = now();
        const day = new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/London'});
        const previous = graph.db.prepare("SELECT v FROM dhma_kv WHERE k='ownerConsolidation'").get();
        if (!force && previous && day.format(JSON.parse(previous.v).nowMs) === day.format(at)) return null;
        return consolidateOwner(graph,{ nowMs:at });
      },
      preference(room, name, value, event) {
        access(room);
        if (!/^[\p{L}\p{N}_-]{1,40}$/u.test(name) || !value || value.length > 200 || safeText(value)!==value
            || hidden.isTextHidden(value,key)) return false;
        const decisionKey = 'denia.preference.' + name;
        graph.addEvent({ actor:'主人', content:name+' = '+value, scope, tsUtc:now(),
          speakerRole:'owner', speakerId:owner, platform:'qq', origin:'message',
          messageId:'denia:preference:'+event, decisionKey, decisionValue:value, prefScope:'long' });
        return graph.now(decisionKey,{scope})?.decisionValue === value;
      },
      decisions(room, name, history = false) {
        access(room);
        const decisionKey = 'denia.preference.' + name;
        const current = graph.now(decisionKey,{scope});
        if (!current || current.speaker_role !== 'owner') return [];
        const rows = history ? graph.why(decisionKey,{scope}) : [current];
        return rows.filter(x=>x.scope===scope && x.decisionValue && !hidden.isTextHidden(x.decisionValue,key))
          .map(x=>safeText(x.decisionValue).slice(0,200));
      },
      lookup(room, query) {
        access(room);
        const text = safeText(query);
        if (!text.trim()) return { memory: '', association: '' };
        const time = now();
        const found = recall.search({ key, text, now: time, maxChars: 1800, visible: [] });
        const memory = formatMemoryBlock(found.items.filter(x => !hidden.isTextHidden(x.gist,key,x.at)),1800);
        const links = graph.retrieve(text.slice(0,256), { ranking: 'ranked', scope, allowGlobal: false, associative: true, nowMs: time,
          maxHops: 2, limit: 3, maxChars: 520, cooldownMs: 0 });
        const association = links.events.every(x => x.scope === scope && !graph.isHiddenRow(x)) ? links.promptBlock : '';
        return { memory: hidden.isTextHidden(memory,key) ? '' : memory,
          association: hidden.isTextHidden(association,key) ? '' : association };
      },
      append(room, event, input, output, time = now()) {
        access(room);
        const entries = [input,output].map((value,i) => ({
          conversationKey: key, messageId: 'denia:' + event + ':' + i, at: time + i,
          senderId: i ? self : owner, isSelf: !!i, isOwner: !i, text: safeText(value),
        })).filter(x => x.text && !hidden({ key, at: x.at, messageId: x.messageId, text: x.text }));
        store.appendTurn(entries);
        for (const row of entries) {
          if (row.text.length < 4 || row.text.length > 500 || row.text.startsWith('[CQ:')) continue;
          graph.addEvent({ actor: row.isSelf ? 'Denia' : '主人', content: row.text,
            scope, tsUtc: row.at, messageId: row.messageId, speakerId: row.senderId,
            speakerRole: row.isSelf ? 'self' : 'owner', source: 'chat', platform: 'qq', origin: 'message' });
        }
      },
      visibleAll(room,items) {
        try {access(room);return items.filter(x=>!hidden.isTextHidden(x.text,key));}
        catch {return [];}
      },
      visible(room,text) {
        try {access(room);return !hidden.isTextHidden(text,key);}
        catch {return false;}
      },
      react(room,text) {
        access(room);
        return mood.recordAction({ kind: 'owner_message', cue: detectChatCue(text) });
      },
      inspectMood(room,mode) {
        access(room);
        if (mode==='status') return {mood:mood.values(),vetoUntil:mood.activeVeto()?.until??null};
        const rows=mode==='archive'?mood.listArchivedMoodEvents():mood.listMoodEvents();
        return rows.filter(r=>typeof r.trigger==='string'&&!hidden.isTextHidden(r.trigger,key)&&!hidden.isTextHidden(r.aftertaste??'',key))
          .slice(-20).map(r=>({feeling:r.feeling,source:r.source,at:r.recordedAt,trend:r.trend,
            trigger:safeText(r.trigger).slice(0,140),aftertaste:safeText(r.aftertaste??'').slice(0,140)}));
      },
      updateMood(room,op,feeling,trigger) {
        access(room);
        if (op==='veto') return mood.veto({reason:'owner'});
        if (op==='rollback') return mood.rollback();
        if (op!=='report'||mood.activeVeto()||!trigger||trigger.length>140||safeText(trigger)!==trigger||
            hidden.isTextHidden(trigger,key)) return {ok:false};
        return mood.report({feeling,trigger,eventSource:'manual'});
      },
      vetoed: () => !!mood.activeVeto(),
      tone: () => mood.promptBlock(),
      emotion: () => mood.values(),
      effect({ feeling, trigger, aftertaste, trend }) {
        return mood.report({ feeling, trigger, aftertaste, trend, eventSource: 'lifesim' });
      },
      rollback: () => mood.rollback(),
      spend: chars => mood.spendEnergy(chars),
      close() { try { graph.close(); } finally { store.close(); } },
    };
  } catch (err) { graph?.close(); store.close(); throw err; }
}
