// npm run build first. Independent real Mihomo, loopback-only exits, no OS route changes.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {once} from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {getDefaultConfig} from "../dist/src/config.js";
import {GateProxyServer} from "../dist/src/proxy-server.js";
import {GuardEngine} from "../dist/src/guard.js";
import {MihomoClient} from "../dist/src/mihomo.js";
import {ExitIpProber} from "../dist/src/exit-ip.js";
import {Store} from "../dist/src/db.js";
import {MacNotifier} from "../dist/src/notifier.js";
import {Watchdog} from "../dist/src/watchdog.js";

const exe = process.env.MIHOMO_BIN || "/Applications/Clash Verge.app/Contents/MacOS/verge-mihomo";
fs.accessSync(exe,fs.constants.X_OK);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),"gate-transition-"));
const listen = async server => { server.listen(0,"127.0.0.1"); await once(server,"listening");return server.address().port; };
const hits=[0,0];
const exits=hits.map((_,i)=>net.createServer(c=>{
  c.on("error",()=>{});
  c.once("data",()=>{ hits[i]++; c.write("HTTP/1.1 200 Connection established\r\n\r\n"); c.on("data",data=>c.write(data)); });
}));
const ports=await Promise.all(exits.map(listen));
const reserved=[net.createServer(),net.createServer()];
const [mixed,control]=await Promise.all(reserved.map(listen));
const url="http://127.0.0.1:"+control;
fs.writeFileSync(path.join(tmp,"config.yaml"),JSON.stringify({
  "mixed-port":mixed,"external-controller":"127.0.0.1:"+control,"allow-lan":false,
  "mode":"rule",profile:{"store-selected":false},
  proxies:ports.map((port,i)=>({name:"Exit"+i,type:"http",server:"127.0.0.1",port})),
  "proxy-groups":[{name:"Gate",type:"select",proxies:["Exit0","Exit1"]}],rules:["DOMAIN-SUFFIX,claude.ai,Gate","MATCH,Gate"]
}));
const cfg={...getDefaultConfig(),upstreamPort:mixed,proxyPort:0};
const client=new MihomoClient(cfg,{kind:"tcp",baseUrl:url});
const guard=new GuardEngine(cfg),store=new Store(":memory:"),notify=new MacNotifier(false);
let release;
const probe=new ExitIpProber(cfg,async()=>{
  if(release) await release.promise;
  return {country:"Japan",countryCode:"JP",ip:"192.0.2.9",source:"fixture",checkedAt:new Date().toISOString()};
});
const watcher=new Watchdog(cfg,client,probe,guard,store,notify);
const gate=new GateProxyServer(cfg,guard,store,notify,()=>watcher.syncOnce(true));
let child,port;
const start=async()=>{
  child=spawn(exe,["-d",tmp],{stdio:"ignore"});
  for(let i=0;i<80;i++){
    if(child.exitCode!==null) throw Error("Mihomo exited");
    try { await client.getVersion();return; } catch {await sleep(100);}
  }
  throw Error("controller not ready");
};
async function stop(){
  if(child && child.exitCode===null && !child.signalCode){
    const done=once(child,"exit");child.kill();await done;
  }
}
async function request(expected){
  const c=net.connect(port,"127.0.0.1");
  c.setTimeout(4000,()=>c.destroy(Error("timeout")));
  c.write("CONNECT claude.ai:443 HTTP/1.1\r\nHost: claude.ai:443\r\n\r\n");
  // Mihomo may acknowledge CONNECT before opening the exit. Verify the local
  // echo, so a 200 alone never counts as successful end-to-end forwarding.
  try {
    let reply = "";
    let sent = false;
    for await (const chunk of c) {
      reply += chunk.toString("latin1");
      const end = reply.indexOf("\r\n\r\n");
      if (end < 0) continue;
      assert.match(reply, new RegExp("^HTTP/1.1 " + expected + "\\b"));
      if (expected !== 200) return;
      if (!sent) { sent = true; c.write("local-echo"); }
      if (reply.slice(end + 4) === "local-echo") return;
    }
    assert.fail("connection closed before the expected response");
  }
  finally {c.destroy();}
}
try {
  reserved.forEach(s=>s.close());
  await start();
  port=await gate.start(0);
  await watcher.syncOnce();await watcher.probeIpNow();
  await request(200);assert.deepEqual(hits,[1,0]);
  release=Promise.withResolvers();
  const response=await fetch(url+"/proxies/Gate",{method:"PUT",headers:{"Content-Type":"application/json"},body:'{"name":"Exit1"}'});
  assert.ok(response.ok);
  await request(503);await request(503);assert.deepEqual(hits,[1,0]);
  release.resolve();release=null;await watcher.probeIpNow();
  await request(200);assert.deepEqual(hits,[1,1]);
  await stop();await request(503);assert.deepEqual(hits,[1,1]);
  await start();await watcher.syncOnce();await watcher.probeIpNow();await request(200);
  assert.equal(hits[0]+hits[1],3);
  console.log("PASS: real Mihomo switch 200/503/503/200, stopped 503, restarted 200. No upstream dials during denial.");
} finally {
  release?.resolve();watcher.stop();await gate.stop();await stop();exits.forEach(s=>s.close());store.close();
  fs.rmSync(tmp,{recursive:true,force:true});
}
