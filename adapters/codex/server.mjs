import {Server} from '@modelcontextprotocol/sdk/server/index.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {CallToolRequestSchema,ListToolsRequestSchema} from '@modelcontextprotocol/sdk/types.js';
import {createServer} from 'node:http';
import {readFileSync,existsSync} from 'node:fs';
import {homedir} from 'node:os';
import {join,resolve} from 'node:path';
import {createCuebank,prefix} from '../../src/index.js';
import {sharedWorkbench} from './workbench.mjs';

const root=resolve(process.env.CUEBANK_CODEX_DATA_DIR||join(homedir(),'.cuebank-codex'));
const base=join(homedir(),'.cuebank-experts');
const experts=existsSync(join(base,'runtime'))?join(base,'runtime'):base;
if(!process.env.DSH_INSTALL_DIR&&existsSync(join(experts,'node_modules/@deepseek-ai/dsh-llm')))
  process.env.DSH_INSTALL_DIR=experts;
const assets=new Map([['/',['text/html; charset=utf-8','index.html']],['/browser.js',['text/javascript','browser.js']]]);
let origin;
const shared=sharedWorkbench(root,import.meta.url);
const runtime=createCuebank(root,()=>origin);
const http=createServer((req,res)=>{
  const finish=status=>{res.writeHead(status);res.end();};
  if(!origin||req.headers.host!==new URL(origin).host||
    (req.headers.origin&&req.headers.origin!==origin))return finish(403);
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('X-Content-Type-Options','nosniff');
  if(req.url.startsWith(prefix+'/'))return runtime.handler(req,res);
  const asset=assets.get(req.url.split('?')[0]);
  if(!asset||req.method!=='GET')return finish(404);
  res.setHeader('Content-Security-Policy',"script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'");
  try{
    const data=readFileSync(new URL(asset[1],import.meta.url));
    res.writeHead(200,{'Content-Type':asset[0],'Cache-Control':'no-store'});
    res.end(data);
  }catch{finish(500);}
});
async function startWeb(){
  await new Promise((ok,fail)=>{
    http.once('error',fail);
    http.listen(0,'127.0.0.1',()=>{
      origin='http://127.0.0.1:'+http.address().port;
      ok();
    });
  });
  return origin+'/';
}
const tools=new Map(runtime.tools.map(tool=>[tool.name,tool]));
tools.set('cuebank_workbench',{name:'cuebank_workbench',description:'打开当前数据目录的共享工作台，返回可点击的本机 URL。',parameters:{type:'object',properties:{},additionalProperties:false},execute:shared.open});
const {version}=JSON.parse(readFileSync(new URL('../../package.json',import.meta.url),'utf8'));
const server=new Server({name:'cuebank',version},{capabilities:{tools:{}}});
server.setRequestHandler(ListToolsRequestSchema,()=>({tools:Array.from(tools.values(),({name,description,parameters})=>({name,description,inputSchema:parameters}))}));
server.setRequestHandler(CallToolRequestSchema,async ({params},extra)=>{
  try{
    const tool=tools.get(params.name);
    if(!tool)throw Error('未知 Cuebank 工具');
    const result=await tool.execute(params.arguments??{},{signal:extra.signal});
    return {content:[{type:'text',text:JSON.stringify(result)}]};
  }catch(error){
    const hint=error.message.includes('@deepseek-ai/')?' 请按 README 安装独立专家依赖或配置 DSH_INSTALL_DIR。':'';
    return {isError:true,content:[{type:'text',text:error.message+hint}]};
  }
});
let closing;
function close(){
  return closing??=Promise.resolve().then(async()=>{
    shared.close();
    if(http.listening){http.close();http.closeAllConnections();}
    await runtime.close();
  });
}
server.onclose=close;
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,async()=>{await close();process.exit(0);});
if(process.argv.includes('--shared-workbench'))await shared.serve(startWeb,close);
else if(process.argv.includes('--web'))console.log((await shared.open()).url);
else {
  process.stdin.once('end',close);
  await server.connect(new StdioServerTransport());
}
