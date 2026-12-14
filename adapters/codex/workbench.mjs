import {spawn} from 'node:child_process';
import {mkdirSync} from 'node:fs';
import {createConnection,createServer} from 'node:net';
import {setTimeout as sleep} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {endpoint,listen,resourceKey} from '../../src/core/process-lock.js';

// A socket is both discovery and a lease. It carries only the local web URL.
// The HTTP service outlives the first stdio connection, not the last one.
export function sharedWorkbench(root,entry) {
  mkdirSync(root,{recursive:true});
  const key=resourceKey(root,'codex-workbench-v1');
  const address=endpoint(key);
  let lease,opening,closed=false;
  function connect() {
    return new Promise((resolve,reject)=>{
      const socket=createConnection(address);
      let buffer='';
      const fail=error=>{socket.destroy();reject(error);};
      socket.setTimeout(3000,()=>fail(Error('Cuebank 工作台握手超时')));
      socket.on('error',fail);
      socket.on('close',()=>{
        if(lease?.socket===socket)lease=undefined;
        reject(Object.assign(Error('工作台连接已关闭'),{code:'ECONNRESET'}));
      });
      socket.setEncoding('utf8');
      function receive(chunk) {
        buffer+=chunk;
        if(buffer.length>256)return fail(Error('无效的工作台响应'));
        if(!buffer.includes('\n'))return;
        const [identity,url]=buffer.trim().split(' ');
        if(identity!==key||!/^http:\/\/127\.0\.0\.1:\d{1,5}\/$/.test(url))
          return fail(Error('本地端点与 Cuebank 数据目录不匹配'));
        if(closed)return fail(Error('Cuebank 连接已关闭'));
        socket.off('data',receive);
        socket.setTimeout(0);
        lease={socket,url};
        resolve(url);
      }
      socket.on('data',receive);
    });
  }
  async function discover() {
    let child,launchError;
    const deadline=Date.now()+15000;
    while(!closed&&Date.now()<deadline) {
      if(launchError)throw launchError;
      try {return await connect();}
      catch(error){
        if(!['ENOENT','ECONNREFUSED','ECONNRESET','EBUSY'].includes(error.code))throw error;
      }
      if(!child){
        // Simultaneous starters race for one OS listener. Only its owner opens HTTP.
        child=spawn(process.execPath,[fileURLToPath(entry),'--shared-workbench'],{
          env:{...process.env,CUEBANK_CODEX_DATA_DIR:root},stdio:'ignore',windowsHide:true,
          // On Windows attached descendants can be killed with the first MCP client.
          detached:true,
        });
        child.once('error',error=>{launchError=error;});
        child.unref();
      }
      await sleep(80);
    }
    throw Error('无法连接到共享 Cuebank 工作台');
  }
  return {
    async open(){
      if(!lease||lease.socket.destroyed)opening??=discover().finally(()=>{opening=undefined;});
      const url=opening?await opening:lease.url;
      return {url,dataDir:root};
    },
    close(){closed=true;lease?.socket.destroy();},
    async serve(start,shutdown) {
      const peers=new Set();
      let timer,ready;
      function idle(){
        if(!peers.size)timer=setTimeout(()=>{broker.close();void shutdown();},5000);
      }
      const broker=createServer(socket=>{
        clearTimeout(timer);
        peers.add(socket);
        socket.once('close',()=>{peers.delete(socket);idle();});
        socket.on('error',()=>socket.destroy());
        socket.on('data',()=>socket.destroy());
        ready.then(url=>socket.write(key+' '+url+'\n'),()=>socket.destroy());
      });
      try {await listen(broker,address);}
      catch(error){
        if(error.code!=='EADDRINUSE')throw error;
        return shutdown();
      }
      ready=start();
      await ready;
      if(!peers.size)idle();
    },
  };
}
