// All path-dependent modules must be loaded after selecting this process's home.
import {selectLimen} from './src/limen.mjs';

process.umask(0o077);
try {
  const profile=selectLimen(process.argv.slice(2));
  // Both legacy path modules inspect argv at import time, including --offline.
  process.argv.length=2;
  const {launch}=await import('./src/launch.mjs');
  await launch(profile);
} catch (error) {
  const code=/^LIMEN_[A-Z_]+$/.test(error.message)?error.message:'LIMEN_START_FAILED';
  process.stderr.write(code+'\n');
  process.exitCode=1;
}
