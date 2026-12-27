import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync, inflateSync } from 'node:zlib';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const MiB = 1024 * 1024, max = 16 * MiB, block = 32 * MiB;
const magic = Buffer.from('DevDock-Z2');
const digest = data => createHash('sha256').update(data).digest('hex');
export const blob = data => createHash('sha1').update('blob '+data.length+'\0').update(data).digest('hex');
class Notice extends Error {}
function check(ok, message='云端数据不完整，已停止。') { if (!ok) throw new Notice(message); }
function sha(id) { check(typeof id==='string' && /^[a-f0-9]{40}$/.test(id)); return id; }
function array(value) { check(Array.isArray(value)); return value; }
function safe(name) {
  const parts=name.split('/');
  check(['AGENTS.md','AGENTS.override.md'].includes(name) || (parts.length>=3 && parts[0]==='skills'), '只支持 AGENTS 规则和 Skill。');
  check(parts.length<=24 && Buffer.byteLength(name)<=1024);
  for(const part of parts) {
    check(part && Buffer.byteLength(part)<=240 && !/^[.]|[. ]$|[\\:*?"<>|\x00-\x1f]|^(con|nul|prn|aux|com[0-9]|lpt[0-9])(\.|$)/i.test(part),'存在不兼容的文件名，已停止。');
    check(!/^(?:cookies?|sessions?|auth|secrets?|credentials?|tokens?|storage[-_.]?state|login[-_.]?state|service[-_]?account)(?:[-_.].*)?\.(?:json|txt|yaml|yml|toml|ini|bin|dat|pkl|csv)$|\.(env|keychain|keystore|jks|kdbx|p8|sqlite3|har)$|^(auth|credentials|cookies|token|secrets)\.json$|^(node_modules|credentials|id_rsa|id_ed25519)$|\.(pem|p12|key|pfx|sqlite|db|log|pyc)$/i.test(part),'检测到敏感文件或不支持的文件类型。');
  }
  return name;
}
function validateNames(names) {
  check(names.length<=24000,'文件数量超限。');
  const used=new Map();
  for(const name of names) {
    safe(name);
    const lower=name.normalize('NFC').toLowerCase();
    check(!used.has(lower) || used.get(lower)===name,'文件名大小写冲突。');
    used.set(lower,name);
  }
}
export function encode(files,flags={}) {
  const entries=Object.create(null), blocks=new Map();
  let budget=4*MiB, total=0;
  validateNames([...files.keys()]);
  for(const name of [...files.keys()].sort()) {
    const data=files.get(name);
    check((total+=data.length)<=256*MiB,'备份超过 256 MiB。');
    const e=entries[name]={size:data.length,digest:digest(data),executable:flags[name]===true,blobs:[]};
    if(data.length<=Math.min(24*1024,budget)) { e.inline=data.toString('base64'); budget-=data.length; }
    else for(let i=0;i<data.length;i+=block) {
      const part=data.subarray(i,i+block), id=blob(part);
      blocks.set(id,part); e.blobs.push(id);
    }
  }
  const raw=Buffer.from(JSON.stringify({format:'DevDock/2',entries}));
  check(raw.length<=max);
  const manifest=Buffer.concat([magic,deflateRawSync(raw)]);
  check(manifest.length<=max);
  return {manifest,blocks};
}
export function decode(data,get) {
  check(data.length<=max && data.subarray(0,magic.length).equals(magic),'仅支持 DevDock-Z2 频道。旧版 ZIP 请先在 Mac 端升级。');
  let raw;
  try { raw=inflateRawSync(data.subarray(magic.length),{maxOutputLength:max}); }
  catch { raw=inflateSync(data.subarray(magic.length),{maxOutputLength:max}); }
  const index=JSON.parse(raw), files=new Map(), flags=Object.create(null);
  check(index.format==='DevDock/2' && index.entries && !Array.isArray(index.entries));
  validateNames(Object.keys(index.entries));
  let total=0;
  for(const [name,e] of Object.entries(index.entries)) {
    check(Number.isSafeInteger(e.size) && e.size>=0 && (total+=e.size)<=256*MiB);
    const ids=array(e.blobs);
    let bytes;
    if(typeof e.inline==='string') { check(ids.length===0); bytes=Buffer.from(e.inline,'base64'); }
    else {
      check(ids.length===Math.ceil(e.size/block));
      bytes=Buffer.concat(ids.map((id,i)=>{
        const part=get(sha(id));
        check(blob(part)===id && part.length===Math.min(block,e.size-i*block)); return part;
      }));
    }
    check(bytes.length===e.size && digest(bytes)===e.digest,'远端文件校验失败。');
    flags[name]=e.executable===true; files.set(name,bytes);
  }
  return {files,flags};
}

function api(endpoint,method='GET',body) {
  try {
    const args=['api','--hostname','github.com','--method',method,endpoint];
    if(body) args.push('--input','-');
    const result=execFileSync('gh.exe',args,{input:body?JSON.stringify(body):undefined,encoding:'utf8',
      windowsHide:true,timeout:45000,maxBuffer:52*MiB,stdio:['pipe','pipe','pipe'],env:{...process.env,GH_PROMPT_DISABLED:'1'}});
    return JSON.parse(result);
  } catch(e) {
    throw new Notice(e.code==='ENOENT'?'未安装 GitHub CLI。':'GitHub 请求失败，请检查 gh 登录、仓库权限、网络或分支保护。');
  }
}
function repo(cfg,request) {
  check(/^[a-z\d][a-z\d-]{0,38}\/[a-z\d_.-]{1,100}$/i.test(cfg.repo) && !cfg.repo.includes('..') && !cfg.repo.endsWith('/.'),'仓库格式为 owner/repo。');
  check(/^[a-z0-9][a-z0-9_-]{0,47}$/.test(cfg.channel),'频道仅允许小写字母、数字、短横线和下划线。');
  const r=request('repos/'+cfg.repo);
  check(r.private===true && r.visibility==='private' && !r.archived && r.permissions?.push===true &&
    r.full_name.toLowerCase()===cfg.repo.toLowerCase() && Number.isSafeInteger(r.id) && r.id>0,'请选择自己有写权限的私有仓库。');
  const branch=r.default_branch;
  check(/^[a-zA-Z0-9_./-]+$/.test(branch) && !branch.includes('..'));
  check(!cfg.id || (String(r.id)===cfg.id && cfg.branch===branch),'仓库身份或默认分支已改变，请重新连接。');
  return {id:String(r.id),branch};
}
function remote(cfg,request) {
  const base='repositories/'+cfg.id+'/', file='DevDock/sync/'+cfg.channel+'.zip';
  const call=(route,...args)=>request(base+route,...args);
  const git=(route,...args)=>call('git/'+route,...args);
  function history() {
    let rows;
    try { rows=array(call('commits?path='+file+'&per_page=30')); }
    catch(e) { if(array(call('branches?per_page=1')).length) throw e; rows=[]; }
    return rows.map(row=>({id:sha(row.sha),date:row.commit.committer.date}));
  }
  function download(commit) {
    if (!commit) return {files:new Map(),flags:{}};
    const info=call('contents/'+file+'?ref='+sha(commit));
    check(info.type==='file' && info.size>0 && info.size<=max);
    function read(id) {
      const object=git('blobs/'+sha(id));
      check(object.sha===id && object.encoding==='base64');
      const data=Buffer.from(object.content,'base64');
      check(data.length===object.size && blob(data)===id);
      return data;
    }
    const data=info.encoding==='base64'?Buffer.from(info.content,'base64'):read(info.sha);
    check(blob(data)===sha(info.sha) && data.length===info.size);
    return decode(data,read);
  }
  function publish(snapshot,expected,restore) {
    repo(cfg,request);
    const {manifest,blocks}=encode(snapshot.files,snapshot.flags);
    const ref='heads/'+cfg.branch;
    let parent;
    try { parent=sha(git('ref/'+ref).object.sha); }
    catch(e) { if(array(call('branches?per_page=1')).length) throw e; }
    check((history()[0]?.id||'')===expected,'云端已变化，请重新预览。');
    if(!parent) {
      check(!blocks.size,'请先在空仓库创建 README，再同步大型资源。');
      const initial=call('contents/'+file,'PUT',{message:'Sync DevDock resources',content:manifest.toString('base64')});
      check(initial.content.sha===blob(manifest));
      return sha(initial.commit.sha);
    }
    const base_tree=parent?sha(git('commits/'+parent).tree.sha):undefined;
    const create=(route,body)=>sha(git(route,'POST',body).sha);
    function upload(data) {
      const id=create('blobs',{encoding:'base64',content:data.toString('base64')});
      check(id===blob(data)); return id;
    }
    const manifestId=upload(manifest);
    const tree=[{path:file,mode:'100644',type:'blob',sha:manifestId}];
    if (blocks.size) {
      const objects=[...blocks.keys()].map(id=>({path:id,mode:'100644',type:'blob',sha:id}));
      let index;
      try { index=create('trees',{tree:objects}); }
      catch { for(const data of blocks.values()) upload(data); index=create('trees',{tree:objects}); }
      tree.push({path:'DevDock/objects/'+cfg.channel,mode:'040000',type:'tree',sha:index});
    }
    const root=create('trees',{base_tree,tree});
    const commit=create('commits',{tree:root,parents:parent?[parent]:[],message:restore?'Restore DevDock '+restore.slice(0,10):'Sync DevDock resources'});
    repo(cfg,request);
    const updated=parent?git('refs/'+ref,'PATCH',{sha:commit,force:false}):git('refs','POST',{ref:'refs/'+ref,sha:commit});
    check(updated.object.sha===commit,'提交未确认，请刷新云端版本。');
    return commit;
  }
  return {history,download,publish};
}

const rootOf=name=>name.startsWith('skills/')?name.split('/').slice(0,2).join('/'):name;
const hash=data=>data===undefined?'':digest(data);
function guard(location) {
  for(let current=location;;current=path.dirname(current)) {
    const st=fs.lstatSync(current,{throwIfNoEntry:false});
    check(!st || !st.isSymbolicLink(),'链接目录或文件不参与同步。');
    if(path.dirname(current)===current) break;
  }
  return location;
}
function local(cfg) {
  check(path.isAbsolute(cfg.dir));
  const dir=guard(path.resolve(cfg.dir));
  const resolve=name=>guard(path.join(dir,...(cfg.project && name.startsWith('skills/')?['.agents']:[]),...name.split('/')));
  function catalog() {
    const roots=['AGENTS.md','AGENTS.override.md'].filter(n=>fs.existsSync(resolve(n)));
    const skills=resolve('skills/');
    if(fs.existsSync(skills)) for(const d of fs.readdirSync(skills,{withFileTypes:true})) {
      if(d.isDirectory() && !d.name.startsWith('.') && fs.existsSync(path.join(skills,d.name,'SKILL.md')))
        roots.push('skills/'+d.name);
    }
    return roots;
  }
  function load(roots) {
    const files=new Map();
    let total=0;
    function visit(name) {
      check(name.split('/').length<=24);
      const file=resolve(name);
      const st=fs.lstatSync(file,{throwIfNoEntry:false});
      if(!st) return;
      if(st.isDirectory()) {
        check(name.startsWith('skills/'));
        for(const n of fs.readdirSync(file).sort()) {
          if(n.startsWith('.') || ['node_modules','venv','__pycache__','dist-cache','projects'].includes(n)) continue;
          visit(name+'/'+n);
        }
      } else {
        safe(name);
        check(st.isFile() && st.nlink===1 && (total+=st.size)<=256*MiB && files.size<24000,'文件过多、过大或为硬链接。');
        files.set(name,fs.readFileSync(file));
      }
    }
    for(const root of roots) {
      check(root===rootOf(root));
      safe(root.startsWith('skills/')?root+'/SKILL.md':root);
      visit(root);
    }
    return files;
  }
  return {catalog,load,resolve};
}

// Prepare the full download before publishing or replacing any live document.
// A failed commit never overwrites an edit made since the preview.
function applyBatch(disk,writes,localFiles,selected,backup,publish) {
  const staged=[],applied=[];
  function verify({file,before}) {
    const st=fs.lstatSync(guard(file),{throwIfNoEntry:false});
    check(before===undefined ? !st : st?.isFile() && st.nlink===1 && st.size===before.length &&
      fs.readFileSync(file).equals(before),'本地文档已变化，请重新预览。');
  }
  let published=false;
  try {
    for(const name of writes) {
      const file=disk.resolve(safe(name)),before=localFiles.get(name),after=selected.files.get(name);
      const tmp=file+'.'+randomUUID()+'.tmp';
      const entry={file,before,after,tmp};
      verify(entry);
      fs.mkdirSync(path.dirname(file),{recursive:true});
      guard(file);
      staged.push(entry);
      fs.writeFileSync(tmp,after,{flag:'wx'});
      if(before!==undefined) {
        const saved=guard(path.join(backup,name));
        fs.mkdirSync(path.dirname(saved),{recursive:true});
        fs.writeFileSync(saved,before,{flag:'wx'});
      }
    }
    const commit=publish();
    published=true;
    for(const entry of staged) {
      verify(entry);
      if(entry.before===undefined) fs.copyFileSync(entry.tmp,entry.file,fs.constants.COPYFILE_EXCL);
      else fs.renameSync(entry.tmp,entry.file);
      applied.push(entry);
    }
    return commit;
  } catch(error) {
    let partial=false;
    for(const {file,before,after,tmp} of applied.reverse()) {
      try {
        if(!fs.readFileSync(guard(file)).equals(after)) { partial=true; continue; }
        if(before===undefined) fs.unlinkSync(file);
        else {
          fs.writeFileSync(tmp,before,{flag:'wx'});
          fs.renameSync(tmp,file);
        }
      } catch { partial=true; }
    }
    if(partial) throw new Notice('部分文档无法回滚，请检查本地历史备份并重新预览。');
    if(published) throw new Notice('本地文件已变化或写入失败，已撤回本轮本地修改。请重新预览云端版本。');
    throw error;
  } finally {
    for(const {tmp} of staged) {
      try { fs.unlinkSync(guard(tmp)); } catch { /* Already renamed or inaccessible. */ }
    }
  }
}
function review(data) {
  if (!data) return false;
  if(data.length>2*MiB || data.includes(0)) return true;
  return /(?:password|api[_-]?key|secret|authorization|access[_-]?token|private[_-]?key|bearer\s+|gh[pousr]_|sk-[a-z0-9]{12})/i.test(data.toString('utf8'));
}
function difference(left,right) {
  const size='本机 '+(left?.length??0)+' B  /  云端 '+(right?.length??0)+' B';
  if (!left || !right || left.length+right.length>MiB || left.includes(0) || right.includes(0)) return size;
  const a=left.toString('utf8').split('\n'),b=right.toString('utf8').split('\n');
  let start=0,end=0;
  while(start<a.length && start<b.length && a[start]===b[start]) start++;
  while(end<a.length-start && end<b.length-start && a[a.length-1-end]===b[b.length-1-end]) end++;
  return size+'    从第 '+(start+1)+' 行起，本机 '+(a.length-start-end)+' 行，云端 '+(b.length-start-end)+' 行不同';
}
export function sync(input,request=api) {
  const {op,cfg}=input;
  const binding=repo(cfg,request);
  const remoteStore=remote({...cfg,...binding},request), disk=local(cfg);
  const history=remoteStore.history(), latest=history[0]?.id||'';
  const version=input.version||latest;
  check(!version || history.some(v=>v.id===version),'版本列表已变化，重新连接。');
  check(latest || !Object.keys(cfg.base||{}).length,'云端历史已消失，请检查默认分支。');
  const current=remoteStore.download(latest);
  const selected=version===latest?current:remoteStore.download(version);
  if(op==='connect') {
    const roots=[...new Set([...disk.catalog(),...[...selected.files.keys()].map(rootOf)])].sort();
    return {...binding,history,roots};
  }
  check(cfg.id && cfg.branch && cfg.roots?.length,'请先连接并勾选允许同步的资源。');
  const localFiles=disk.load(cfg.roots);
  const included=n=>cfg.roots.includes(rootOf(n));
  const names=[...new Set([...localFiles.keys(),...selected.files.keys(),...current.files.keys(),...Object.keys(cfg.base||{})])].filter(included).sort();
  validateNames([...new Set([...names,...current.files.keys()])]);
  check(names.length,'没有可同步的文档。');
  const rows=[], signatures=[];
  for(const name of names) {
    const a=hash(localFiles.get(name)),b=hash(selected.files.get(name)),base=cfg.base?.[name];
    const restore=version!==latest;
    let action='same';
    if(restore) {
      if(b && (b!==a || b!==hash(current.files.get(name)))) action='restore';
      else if(!b) action='keep';
    } else if(a!==b) {
      if(base && (!a || !b)) action='missing';
      else if(!a || a===base) action='pull';
      else if(!b || b===base) action='push';
      else action='conflict';
    }
    signatures.push([name,a,b,action]);
    const left=localFiles.get(name), right=selected.files.get(name);
    const caution=action!=='same' && action!=='keep' && (review(left)||review(right));
    rows.push({name,action,review:caution,detail:action==='same'?name:difference(left,right)+(caution?'    文件为二进制、较大或包含敏感字段，请复核。':'')});
  }
  const token=digest(JSON.stringify([binding,cfg.dir,cfg.project,cfg.channel,latest,version,signatures]));
  if(op==='preview') return {rows,token};
  check(op==='auto' || (op==='apply' && token===input.token),'预览已过期，请重新核对。');
  if(op==='auto') {
    check(!input.version && cfg.auto && names.every(n=>cfg.base?.[n]),'出现新增文件，请手动预览并授权。');
    check(rows.every(r=>['push','pull','same'].includes(r.action) && !r.review),'双方修改、文件缺失或有待复核内容，请手动预览。');
  }
  let changed=false;
  const writes=[],base={...cfg.base};
  for(const {name,action} of rows) {
    let choice=action;
    if(choice==='conflict'||choice==='missing') {
      choice=input.choices?.[name];
      check(choice==='push'||choice==='pull','请处理全部冲突或缺失项。');
    }
    if(choice==='keep') continue;
    if(choice==='push') {
      check(localFiles.has(name),'本地文件缺失，不能上传。');
      const text=localFiles.get(name).toString('utf8');
      check(!/(?:-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----|(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{20,}|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*["'][^"'\s]{8,}["']|bearer\s+[a-z0-9._-]{20,})/i.test(text),
        '检测到疑似明文凭据，已停止上传。');
      current.files.set(name,localFiles.get(name)); changed=true;
    } else if(choice==='pull'||choice==='restore') {
      check(selected.files.has(name),'云端文件缺失，不能下载。');
      writes.push(name);
      if(choice==='restore') {
        current.files.set(name,selected.files.get(name));
        current.flags[name]=selected.flags[name]; changed=true;
      }
    }
    base[name]=hash(current.files.get(name));
  }
  check([...current.files.keys()].every(n=>!n.startsWith('skills/')||current.files.has(rootOf(n)+'/SKILL.md')),'缺少 SKILL.md 主文档。');
  const publish=()=>{
    const id=changed?remoteStore.publish(current,latest,version===latest?'':version):latest;
    if(writes.length) check((remoteStore.history()[0]?.id||'')===id,'远程版本已变化，请重新预览。');
    return id;
  };
  const commit=writes.length ? applyBatch(disk,writes,localFiles,selected,
    path.join(input.history,'sync-'+Date.now()+'-'+randomUUID()),publish) : publish();
  return {base,commit,count:rows.filter(r=>!['same','keep'].includes(r.action)).length};
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try { process.stdout.write(JSON.stringify(sync(JSON.parse(fs.readFileSync(0,'utf8').replace(/^\uFEFF|\uFEFF$/g,''))))); }
  catch(e) { process.stdout.write(JSON.stringify({error:e instanceof Notice?e.message:'同步未完成，检查文件和网络后重新预览。'})); }
}
