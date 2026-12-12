import {build} from 'esbuild';
import {cp,mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
process.chdir(fileURLToPath(new URL('../../',import.meta.url)));
const {scripts, ...manifest}=JSON.parse(await readFile('package.json','utf8'));
const {version}=manifest;
const market=process.env.CUEBANK_BUILD_DIR||'dist/cuebank-marketplace',plugin=market+'/plugins/cuebank',out=plugin+'/adapters/codex';
async function json(file,value){
  await mkdir(join(file,'..'),{recursive:true});
  await writeFile(file,JSON.stringify(value,null,2)+'\n');
}
await json(market+'/.agents/plugins/marketplace.json',{name:'cuebank-local',plugins:[{
  name:'cuebank',source:{source:'local',path:'./plugins/cuebank'},
  policy:{installation:'AVAILABLE',authentication:'ON_INSTALL'},category:'Productivity'
}]});
await json(plugin+'/.codex-plugin/plugin.json',{name:'cuebank',version,description:'视频设计工作台、音乐时间轴和独立设计审核',
  skills:'./skills/',mcpServers:'./.mcp.json',requires_local_executor:true,
  interface:{displayName:'Cuebank',shortDescription:'编辑时间轴、管理视频项目和设计模式',category:'Productivity',defaultPrompt:['打开 Cuebank 工作台']}});
await json(plugin+'/.mcp.json',{mcpServers:{cuebank:{command:'node',args:['./adapters/codex/server.mjs'],cwd:'.',tool_timeout_sec:600}}});
for(const file of ['install.mjs','install.cmd']){
  await cp('adapters/codex/'+file,market+'/'+file);
}
for(const file of ['package.json','package-lock.json']){
  await cp('adapters/experts/'+file,market+'/experts/'+file);
}
for(const file of ['README.md','LICENSE','docs/workbench.png']){
  await cp(file,join(market,file));
}
await json(plugin+'/package.json',manifest);
for(const path of [...manifest.files.map(p=>p.replace(/\/\*\.json$/,'')),'adapters/codex/index.html']){
  await cp(path,join(plugin,path),{recursive:true,filter:p=>!p.includes('__pycache__')});
}
const workflow=plugin+'/skills/cuebank-video-workflow/SKILL.md';
await writeFile(workflow,(await readFile(workflow,'utf8')).replace('# Cuebank 功能说明',`# Cuebank 功能说明

在 Codex 中，用户要求打开、查看或手工编辑工作台时，先调用 cuebank_workbench，把返回的 url 作为可点击链接提供给用户。需要内置浏览器时可在其中打开。会话重启后重新获取链接。工具名称可能带 MCP 前缀。项目写入前先读取最新 revision。独立专家服务不可用时明确告知未审核。`));
const browser=await build({metafile:true,entryPoints:['adapters/codex/browser.jsx'],outfile:out+'/browser.js',bundle:true,minify:true,legalComments:'eof'});
const server=await build({metafile:true,entryPoints:['adapters/codex/server.mjs'],outfile:out+'/server.mjs',platform:'node',target:'node22',format:'esm',bundle:true,
  external:['../../src/index.js'],banner:{js:"import {createRequire} from 'node:module'; const require=createRequire(import.meta.url);"},legalComments:'eof'});
const packages=new Set();
for(const file of Object.keys({...browser.metafile.inputs,...server.metafile.inputs})){
  const folder=file.match(/^.*node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0];
  if(folder)packages.add(folder);
}
const notices=[];
for(const folder of [...packages].sort()){
  const info=JSON.parse(await readFile(join(folder,'package.json'),'utf8'));
  const license=(await readdir(folder)).find(f=>/^licen[cs]e(\..*)?$/i.test(f));
  notices.push(info.name+' '+info.version+' ('+info.license+')',license?await readFile(join(folder,license),'utf8'):info.homepage);
}
await writeFile(plugin+'/THIRD-PARTY-NOTICES.txt',notices.join('\n\n'));
console.log(market);
