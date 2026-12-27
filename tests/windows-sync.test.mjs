import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {encode,decode,blob,sync} from '../windows/sync.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'devdock-sync-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const files=new Map(), trees=new Map(), commits=new Map(), history=[];
  const meta={id:123,private:true,visibility:'private',archived:false,full_name:'test/dev',permissions:{push:true},default_branch:'main'};
  let branch='a'.repeat(40),seq=1;
  const next=()=>String(seq++).padStart(40,'0');
  function request(endpoint,method='GET',body) {
    if(endpoint==='repos/test/dev') return meta;
    assert.ok(endpoint.startsWith('repositories/123/'));
    const route=endpoint.slice(17);
    if(route.startsWith('commits?')) return history;
    if(route==='git/ref/heads/main') return {object:{sha:branch}};
    if(route.startsWith('git/commits/')) return {tree:{sha:'b'.repeat(40)}};
    if(route==='git/blobs') {
      assert.equal(method,'POST');
      const data=Buffer.from(body.content,'base64'),sha=blob(data);
      files.set(sha,data); return {sha};
    }
    if(route==='git/trees') {
      for(const item of body.tree) if(!files.has(item.sha)&&!trees.has(item.sha)) throw Error('missing');
      const sha=next(); trees.set(sha,body.tree); return {sha};
    }
    if(route==='git/commits') {
      assert.equal(body.parents[0],branch);
      const sha=next(); commits.set(sha,trees.get(body.tree)[0].sha); return {sha};
    }
    if(route==='git/refs/heads/main') {
      assert.equal(method,'PATCH'); assert.equal(body.force,false);
      branch=body.sha; history.unshift({sha:branch,commit:{committer:{date:new Date().toISOString()}}});
      return {object:{sha:branch}};
    }
    if(route.startsWith('contents/') || route.startsWith('git/blobs/')) {
      const sha=route.startsWith('contents/')?commits.get(route.split('=')[1]):route.slice(10);
      const data=files.get(sha);
      return {sha,encoding:'base64',content:data.toString('base64'),size:data.length,type:'file'};
    }
    throw Error('unexpected '+route);
  }
  const cfg={dir,repo:'test/dev',channel:'codex',roots:['AGENTS.md'],base:{}};
  const run=(op,opts={},api=request)=>sync({op,cfg,history:path.join(dir,'backups'),...opts},api);
  const {id,branch:ref}=run('connect');
  Object.assign(cfg,{id,branch:ref});
  const apply=(opts={})=>{
    const result=run('apply',{token:run('preview',opts).token,...opts});
    cfg.base=result.base; return result;
  };
  return {cfg,run,apply,meta,dir,history,request,file:path.join(dir,'AGENTS.md')};
}
test('Mac Z2 format, executable bit, chunk digest and unsafe names',()=>{
  const source=new Map([['skills/demo/SKILL.md',Buffer.from('demo')],['skills/demo/bin',Buffer.alloc(40000,5)]]);
  const {manifest,blocks}=encode(source,{'skills/demo/bin':true});
  assert.equal(manifest.subarray(0,10).toString(),'DevDock-Z2');
  const result=decode(manifest,id=>blocks.get(id));
  assert.deepEqual(result.files,source); assert.equal(result.flags['skills/demo/bin'],true);
  assert.throws(()=>decode(manifest,()=>Buffer.alloc(40000,7)));
  for(const name of ['skills/../foo','skills/test/CON.txt','skills/test/auth.json','skills/test/.env','skills/test/test:key','/foo'])
    assert.throws(()=>encode(new Map([[name,Buffer.from('x')]])));
});
test('push, pull, stale preview, conflict, local backups and restore as new commit',t=>{
  const {cfg,run,apply,file,dir,history}=fixture(t);
  fs.writeFileSync(file,'v1');
  const old=apply().commit;
  const stale=run('preview');
  fs.writeFileSync(file,'v2');
  assert.throws(()=>run('apply',{token:stale.token}),/过期/);
  const first=cfg.base;
  apply();
  cfg.base=first;
  fs.writeFileSync(file,'v1');
  assert.equal(run('preview').rows[0].action,'pull');
  apply(); assert.equal(fs.readFileSync(file,'utf8'),'v2');
  assert.ok(fs.readdirSync(path.join(dir,'backups')).length);
  cfg.base=first; fs.writeFileSync(file,'edit');
  assert.equal(run('preview').rows[0].action,'conflict');
  assert.throws(()=>apply(),/冲突/);
  apply({choices:{'AGENTS.md':'pull'}});
  assert.equal(fs.readFileSync(file,'utf8'),'v2');
  apply({version:old});
  assert.equal(fs.readFileSync(file,'utf8'),'v1');
  assert.equal(history.length,3);
});
test('private repository pin, auto push allowlist, new attachments and deletions stop',t=>{
  const {cfg,run,apply,meta,dir}=fixture(t);
  cfg.roots=['skills/demo'];
  const folder=path.join(dir,'skills','demo');
  fs.mkdirSync(folder,{recursive:true});
  const skill=path.join(folder,'SKILL.md');
  fs.writeFileSync(skill,'v1');
  fs.writeFileSync(path.join(folder,'asset.bin'),Buffer.alloc(34000,8));
  apply();
  cfg.auto=true; fs.writeFileSync(skill,'v2');
  assert.equal(run('auto').count,1);
  fs.writeFileSync(path.join(folder,'new.txt'),'unapproved');
  assert.throws(()=>run('auto'),/授权/);
  fs.unlinkSync(path.join(folder,'new.txt'));
  fs.unlinkSync(skill); assert.throws(()=>run('auto'));
  meta.id++; assert.throws(()=>run('connect'),/身份/);
  meta.id--; meta.private=false; assert.throws(()=>run('connect'),/私有/);
});

test('auto pulls clean changes, pauses on review, divergent edits and unexpected new paths',t=>{
  const {cfg,run,apply,file}=fixture(t);
  fs.writeFileSync(file,'one'); apply();
  const original=cfg.base;
  fs.writeFileSync(file,'two'); apply();
  cfg.base=original; cfg.auto=true;
  fs.writeFileSync(file,'three');
  assert.throws(()=>run('auto'),/手动/);
  fs.writeFileSync(file,'one');
  cfg.base=run('auto').base;
  assert.equal(fs.readFileSync(file,'utf8'),'two');
  fs.writeFileSync(file,'api_key = EXAMPLE');
  assert.equal(run('preview').rows[0].review,true);
  assert.throws(()=>run('auto'),/复核/);
  fs.writeFileSync(file,'-----BEGIN PRIVATE KEY-----');
  assert.throws(()=>apply(),/凭据/);
});

test('late edit in second download preserves external changes and rolls back first file',t=>{
  const {cfg,run,apply,dir,request,file}=fixture(t);
  const other=path.join(dir,'AGENTS.override.md');
  cfg.roots.push('AGENTS.override.md');
  for(const target of [file,other]) fs.writeFileSync(target,'before');
  apply();
  const original=cfg.base;
  for(const target of [file,other]) fs.writeFileSync(target,'cloud');
  apply();
  cfg.base=original;
  for(const target of [file,other]) fs.writeFileSync(target,'before');
  const {token}=run('preview');
  let checks=0;
  assert.throws(()=>run('apply',{token},(endpoint,...rest)=>{
    if(endpoint.includes('/commits?') && ++checks===2) fs.writeFileSync(other,'editor');
    return request(endpoint,...rest);
  }),/已撤回/);
  assert.equal(fs.readFileSync(file,'utf8'),'before');
  assert.equal(fs.readFileSync(other,'utf8'),'editor');
  assert.ok(!fs.readdirSync(dir).some(n=>n.endsWith('.tmp')));
});
