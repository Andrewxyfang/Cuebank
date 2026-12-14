import {createHash} from 'node:crypto';
import {realpathSync} from 'node:fs';
import {createServer} from 'node:net';
import {resolve} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';

// A listener is held by the OS, including during an arbitrarily slow model call.
// Crashed writers release it automatically. No lock files or expiry races.
export function resourceKey(directory, scope) {
  let path=resolve(directory);
  try { path=realpathSync.native(path); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
  if(process.platform==='win32') path=path.toLowerCase();
  return createHash('sha256').update(JSON.stringify([path,scope])).digest('hex');
}

export function endpoint(key) {
  if(process.platform==='win32') return '\\\\.\\pipe\\cuebank-'+key;
  if(process.platform==='linux') return '\0cuebank-'+key;
  // Platforms without abstract Unix sockets. Collisions serialize unrelated locks.
  return {host:'127.0.0.1',port:20000+parseInt(key.slice(0,8),16)%25000,exclusive:true};
}

export function listen(server,address) {
  return new Promise((ok,fail)=>{
    server.once('error',fail);
    server.listen(address,()=>{server.off('error',fail);ok();});
  });
}

export async function withProcessLock(directory,scope,task,signal) {
  const address=endpoint(resourceKey(directory,scope));
  const lock=createServer(socket=>socket.destroy());
  const deadline=Date.now()+600_000;
  for(let delay=15;;delay=Math.min(250,delay*2)) {
    signal?.throwIfAborted();
    try { await listen(lock,address); break; }
    catch(error) {
      if(error.code!=='EADDRINUSE') throw error;
      if(Date.now()>=deadline) throw Object.assign(new Error('等待其他 Cuebank 进程写入超时，请稍后重试。'),{status:409});
      await sleep(delay+Math.random()*15,undefined,{signal});
    }
  }
  try { signal?.throwIfAborted(); return await task(); }
  finally { await new Promise(resolve=>lock.close(resolve)); }
}
