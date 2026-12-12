import {spawnSync} from 'node:child_process';
import {existsSync,readFileSync,realpathSync} from 'node:fs';
import {copyFile,mkdir,mkdtemp,rename,rm} from 'node:fs/promises';
import {homedir,tmpdir} from 'node:os';
import {join,isAbsolute} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {createRequire} from 'node:module';

const market=fileURLToPath(new URL('.',import.meta.url));
const plugin=join(market,'plugins','cuebank');
const specs=join(market,'experts');
const base=join(homedir(),'.cuebank-experts');
const managed=join(base,'runtime');
const windows=process.platform==='win32';

// Only fixed commands go through cmd.exe. User-controlled paths are passed as cwd.
function run(command,args,cwd=market,capture=false){
  const result=spawnSync(windows?'cmd.exe':command,windows?['/d','/c',command,...args]:args,{
    cwd,encoding:'utf8',stdio:capture?['ignore','pipe','inherit']:'inherit',windowsHide:true,
  });
  if(result.error||result.status!==0)throw Error(command+' '+args.join(' ')+' 执行失败。请检查命令是否可用及上方错误信息。');
  return result.stdout;
}

async function probe(dir){
  const require=createRequire(join(dir,'package.json'));
  const {dependencies}=JSON.parse(readFileSync(join(specs,'package.json'),'utf8'));
  for(const name of Object.keys(dependencies))require.resolve(name);
  const {createExpertModels}=await import(pathToFileURL(join(plugin,'src/design/expert-models.js')));
  const directory=await mkdtemp(join(tmpdir(),'cuebank-provider-test-'));
  try{
    const models=createExpertModels({directory,installDir:dir});
    try{
      await models.listProviders();
      await models.catalog();
    }finally{await models.close();}
  }finally{await rm(directory,{recursive:true,force:true,maxRetries:3});}
}

async function ensureExperts(){
  if(process.env.DSH_INSTALL_DIR){
    const dir=process.env.DSH_INSTALL_DIR;
    if(!isAbsolute(dir))throw Error('请将 DSH_INSTALL_DIR 设为绝对路径或取消该变量。');
    try{await probe(dir);}catch{throw Error('DSH_INSTALL_DIR 指向的运行库不可用。请修正或取消该变量后重试。');}
    console.log('已验证 DSH_INSTALL_DIR 指定的运行库。');
    return;
  }
  const existing=existsSync(managed)?managed:base;
  if(existsSync(join(existing,'node_modules'))){
    try{
      await probe(existing);
      console.log('已验证并复用专家运行库：',existing);
      return;
    }catch{console.log('原运行库未通过检查，将在独立目录安装。');}
  }
  await mkdir(base,{recursive:true});
  const stage=await mkdtemp(join(base,'.install-'));
  try{
    for(const file of ['package.json','package-lock.json'])await copyFile(join(specs,file),join(stage,file));
    console.log('正在安装 Cuebank 专家运行库…');
    run('npm',['ci','--ignore-scripts','--no-audit','--no-fund','--prefer-offline'],stage);
    await probe(stage);
    let backup;
    if(existsSync(managed)){
      backup=managed+'.backup-'+Date.now();
      await rename(managed,backup);
      console.log('原运行库已保留在',backup);
    }
    try{await rename(stage,managed);}
    catch(error){if(backup)await rename(backup,managed);throw error;}
    console.log('专家运行库已就绪，模型供应商服务检查通过。');
  }finally{await rm(stage,{recursive:true,force:true,maxRetries:3});}
}

function registerPlugin(version){
  const list=JSON.parse(run('codex',['plugin','marketplace','list','--json'],market,true));
  const previous=list.marketplaces.find(row=>row.name==='cuebank-local')?.root;
  const move=previous&&realpathSync(previous)!==realpathSync(market);
  if(move){
    // Only replace the local, single-plugin source created by Cuebank.
    const old=JSON.parse(readFileSync(join(previous,'.agents/plugins/marketplace.json'),'utf8'));
    const spec=old.plugins?.[0];
    if(old.name!=='cuebank-local'||old.plugins.length!==1||spec.name!=='cuebank'||
       spec.source?.source!=='local'||spec.source.path!=='./plugins/cuebank')
      throw Error('已有同名市场且内容不同，已保留原配置。');
    console.log('更新 Cuebank 本地市场位置：',previous,'→',market);
    run('codex',['plugin','marketplace','remove','cuebank-local']);
  }
  let added=false;
  try{
    run('codex',['plugin','marketplace','add','.']);
    added=true;
    const installed=JSON.parse(run('codex',['plugin','add','cuebank@cuebank-local','--json'],market,true));
    if(installed.version!==version)throw Error('Codex 返回的版本与安装包不符。');
  }catch(error){
    if(move){
      if(added)run('codex',['plugin','marketplace','remove','cuebank-local']);
      run('codex',['plugin','marketplace','add','.'],previous);
      run('codex',['plugin','add','cuebank@cuebank-local'],previous);
    }
    throw error;
  }
}

try{
  if(Number(process.versions.node.split('.')[0])<22)throw Error('请安装 Node.js 24 LTS 后重试。');
  const version=JSON.parse(readFileSync(join(plugin,'package.json'),'utf8')).version;
  run('codex',['plugin','add','--help'],market,true);
  await ensureExperts();
  registerPlugin(version);
  console.log('Cuebank '+version+' 安装成功。请重新启动 Codex，在新会话中打开 Cuebank 工作台。');
}catch(error){
  console.error('安装未完成：'+error.message);
  process.exitCode=1;
}
