import fs from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

export const MANAGED_AREAS = ['audio','attachments','work','renders'];
export const REFERENCE_MEDIA = ['image','video','audio'];
const uuidPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const ownedNames = {
  audio: /^source\.[a-z0-9]{1,12}$/,
  attachments: new RegExp(`^${uuidPattern}(?:\\.[a-z0-9]{1,12})?$`),
  work: new RegExp(`^${uuidPattern}$`),
  renders: new RegExp(`^render-${uuidPattern}\\.[a-z0-9]{1,12}$`),
};

export function managedParts(value,area) {
  if(typeof value!=='string')return null;
  const parts=value.split('/');
  if(parts.length<2||!MANAGED_AREAS.includes(parts[0])||(area&&parts[0]!==area))return null;
  if(parts.some(part=>!part||part==='.'||part==='..'||/[\\:\x00-\x1f<>|?*"\x7f]|[. ]$/.test(part)||/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part)))return null;
  return parts;
}

export function ownedPath(value,area) {
  const parts=managedParts(value,area);
  return parts?.length===2&&ownedNames[parts[0]].test(parts[1]);
}

export function externalUrl(value) {
  if(typeof value!=='string'||!/^https?:\/\//i.test(value))return false;
  try {
    const parsed=new URL(value);
    return !!parsed.hostname&&!parsed.username&&!parsed.password;
  } catch { return false; }
}

export function localAbsolute(value) {
  return typeof value==='string'&&(process.platform==='win32'
    ? /^[a-z]:[\\/][^:\0]*$/i.test(value)
    : path.isAbsolute(value)&&!value.startsWith('//')&&!value.includes('\0'));
}

export async function assertDirectory(dir) {
  if(!(await fs.lstat(dir)).isDirectory())throw new Error('项目目录不是普通目录');
}

export async function ensureArea(dir,area) {
  await assertDirectory(dir);
  const folder=path.join(dir,area);
  await fs.mkdir(folder).catch(error=>{ if(error.code!=='EEXIST')throw error; });
  await assertDirectory(folder);
  return folder;
}

export async function checkedManaged(dir,parts,directory=false) {
  await assertDirectory(dir);
  const filename=path.join(dir,...parts);
  let current=dir;
  for(const part of parts.slice(0,-1)) {
    current=path.join(current,part);
    await assertDirectory(current);
  }
  const info=await fs.lstat(filename);
  if(directory?!info.isDirectory():!info.isFile())throw new Error('引用须为普通文件或目录');
  return filename;
}

export async function copyTree(source,target) {
  const stack=[source];
  while(stack.length) {
    const current=stack.pop();
    const info=await fs.lstat(current);
    if(!info.isDirectory()&&!info.isFile())throw new Error('工作目录包含链接或特殊文件');
    if(info.isDirectory()) {
      for(const name of await fs.readdir(current)) {
        if(!managedParts(`work/root/${name}`)||name.includes('/'))throw new Error('工作目录包含无效文件名');
        stack.push(path.join(current,name));
      }
    }
  }
  await fs.cp(source,target,{recursive:true,force:false,errorOnExist:true,filter:async item=>{
    const entry=await fs.lstat(item);
    if(!entry.isDirectory()&&!entry.isFile())throw new Error('工作目录包含链接或特殊文件');
    return true;
  }});
}

export async function copyLocal(dir,area,value,created) {
  const source=await fs.realpath(value);
  if(!localAbsolute(source))throw new Error('请选择本机文件或目录');
  const directory=area==='work';
  const info=await fs.lstat(source);
  if(directory?!info.isDirectory():!info.isFile())throw new Error(directory?'请选择工作目录':'请选择普通文件');
  const targetDir=await ensureArea(dir,area);
  if(directory) {
    const relative=path.relative(source,await fs.realpath(targetDir));
    if(relative===''||(!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith(`..${path.sep}`))) {
      throw new Error('工作目录不能包含项目存储目录');
    }
  }
  const ext=path.extname(value).toLowerCase();
  const name=randomUUID()+(!directory&&/^\.[a-z0-9]{1,12}$/.test(ext)?ext:'');
  const target=path.join(targetDir,name);
  if(directory) {
    await fs.mkdir(target);
    created.push(`${area}/${name}`);
    await copyTree(source,target);
  } else {
    // Reserve a unique path so rollback can remove a partially written copy.
    await (await fs.open(target,'wx')).close();
    created.push(`${area}/${name}`);
    await fs.copyFile(source,target);
  }
  return `${area}/${name}`;
}

export async function removeOwned(dir,value) {
  if(!ownedPath(value))return;
  const [area,name]=managedParts(value);
  await assertDirectory(dir);
  await assertDirectory(path.join(dir,area));
  const filename=path.join(dir,area,name);
  const info=await fs.lstat(filename);
  if(info.isSymbolicLink())return;
  if(area==='work'?info.isDirectory():info.isFile())await fs.rm(filename,{recursive:area==='work',force:true});
}
