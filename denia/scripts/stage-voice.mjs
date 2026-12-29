import {stageVoice} from '../src/plugins/voice/offline-pack.mjs';
import {createOwnStatePort} from '../src/ports/state.mjs';
import {STATE_DIR} from '../src/paths.mjs';

const [id,directory,...extra]=process.argv.slice(2);
if (!id || !directory || extra.length) throw Error('Usage: node scripts/stage-voice.mjs <id> <trusted Melo directory>');
const state=createOwnStatePort({stateDir:STATE_DIR,pluginId:'voice',stateSubdir:'voice'});
const {bytes,files,sha256}=await stageVoice(state,id,directory);
console.log(JSON.stringify({bytes,files,pack:{id,name:id,offlineSha256:sha256,provider:{protocol:'melo'}}},null,2));
