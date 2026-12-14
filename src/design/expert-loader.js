import { createRequire } from 'node:module';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';

// Use one distribution for the model adapter and session plugins. A desktop
// app.asar install may not be accessible to Node outside Electron.
const dependencies = ['cordis','dsh-llm','dsh-credentials-local','dsh-credentials','dsh-attachment-local',
  'dsh-llm-pi-ai','dsh-launch-environment','dsh-atomic-write','dsh-session','dsh-session-projection',
  'dsh-system-prompt','dsh-tools','dsh-tool-executor-native','dsh-agent','dsh-session-persistence-jsonl',
  'dsh-agent-loop','dsh-token-meter','dsh-compaction-basic','dsh-llm-retry'];
export function expertLoader(installDir) {
  let modules;
  function resolveModules() {
    const host=installDir || process.env.DSH_INSTALL_DIR;
    const base=join(homedir(),'.cuebank-experts');
    const local=[fileURLToPath(new URL('../../adapters/experts/',import.meta.url)),join(base,'runtime'),base]
      .filter(dir=>existsSync(join(dir,'node_modules','@deepseek-ai','cordis','package.json')));
    const candidates=installDir ? [installDir] : /\.asar[\\/]/i.test(host||'') ? [...local,host] : [host,...local];
    let firstError;
    for(const dir of candidates){
      const req=createRequire(dir?join(dir,'package.json'):import.meta.url);
      try {
        return new Map(dependencies.map(name=>[name,pathToFileURL(req.resolve('@deepseek-ai/'+name)).href]));
      } catch(error) {
        if(error.code!=='MODULE_NOT_FOUND')throw error;
        firstError??=error;
      }
    }
    throw firstError;
  }
  return async name=>{
    modules??=resolveModules();
    return import(modules.get(name));
  };
}
