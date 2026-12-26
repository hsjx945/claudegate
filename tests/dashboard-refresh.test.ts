import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

test("dashboard accepts slow polls, isolates failures and rejects stale status and range", async () => {
  const source = readFileSync("public/app.js", "utf8");
  const script = source.slice(source.indexOf("let refreshVersion"), source.indexOf("function showSaveToast"));
  const pending: Array<(value: number) => void> = [];
  const status: number[] = [], stats: number[] = [];
  const context = {
    currentRange: "24h", eventLog: {open:false}, console:{warn(){}}, AbortSignal,
    renderStatus: (v:number) => status.push(v), renderStats: (v:number) => stats.push(v), renderAudit() {},
    api: (url:string) => url === "/api/audit" ? Promise.reject(new Error("offline"))
      : new Promise<number>(resolve => pending.push(resolve)),
  };
  const poll = runInNewContext(script + "\nrefreshAll", context) as () => Promise<void>;
  const first = poll(), second = poll();
  pending[0](1); pending[1](1);
  await first;
  assert.deepEqual(status, [1]);
  context.currentRange = "7d";
  const third = poll();
  pending[4](3); pending[5](3);
  await third;
  pending[2](2); pending[3](2);
  await second;
  assert.deepEqual(status, [1,3]);
  assert.deepEqual(stats, [1,3]);
});

test("network navigation selects one panel, including keyboard and legacy links", () => {
  const html = readFileSync("public/index.html","utf8");
  const source = readFileSync("public/app.js","utf8");
  const script = source.slice(source.indexOf("const networkTabs ="),source.indexOf('document.querySelectorAll(".nav-pill[data-tab]")'));
  const names = ["summary","detector","rules","traffic"];
  const panels = new Map(names.map(name=>["tab-"+name,{hidden:true}]));
  const tabs = names.map(network=>{
    const events:Record<string,(e:unknown)=>void> = {};
    assert.ok(html.includes('role="tabpanel" id="tab-'+network+'"'));
    assert.ok(html.includes('data-network="'+network+'"'));
    assert.ok(!html.includes('data-tab="'+network+'"'));
    return {dataset:{network},tabIndex:0,selected:"",events,focus(){},click(){events.click({});},
      addEventListener(key:string,cb:(e:unknown)=>void){events[key]=cb;},
      getAttribute(){return "tab-"+network;}, setAttribute(_:string,v:string){this.selected=v;}};
  });
  const document = {
    getElementById:(id:string)=>panels.get(id), querySelector:()=>null,
    querySelectorAll:(css:string)=>css.includes("#network-nav") ? tabs : []
  };
  const change = runInNewContext(script+"\nswitchTab",{
    document,window:{scrollTo(){}},settingsNav:{children:[]},syncNativeTab(){},systemRefreshTimer:null
  });
  for (const name of names) {
    change(name);
    assert.deepEqual(tabs.filter(tab=>tab.selected==="true").map(t=>t.dataset.network),[name]);
    assert.deepEqual([...panels].filter(([,v])=>!v.hidden).map(([k])=>k),["tab-"+name]);
  }
  tabs[3].events.keydown({key:"ArrowRight",preventDefault(){}});
  assert.equal(tabs[0].tabIndex,0);
  assert.equal(panels.get("tab-summary")?.hidden,false);
});

test("bulk cleanup selects only visible routine entries and leaves manual choices untouched", () => {
  const source = readFileSync("public/app.js", "utf8");
  const selection = source.slice(source.indexOf("function isClnItemSelectable"), source.indexOf("function updateClnSelectionBar"));
  const regular = { scope: "junk", allowedActions: ["trash"], defaultAction: "trash", risk: "low" };
  const rows = [
    regular, { ...regular, isIgnored: true }, { ...regular, isManualOnly: true },
    { ...regular, scope: "projects" }, { ...regular, scope: "models", usageState: "idle" },
    { ...regular, risk: "danger" }, { ...regular, defaultAction: null },
  ];
  while (rows.length < 100) rows.push({ ...regular, isIgnored: true });
  rows.push({ ...regular, scope: "dependencies" });
  for (const cleanerShowAll of [false, true]) {
    const selected = runInNewContext(selection + "\nbulkSelectableItems()", {
      cleanerShowAll, getFilteredCleanerItems: () => rows,
    });
    assert.equal(selected.length, cleanerShowAll ? 2 : 1);
    assert.equal(selected[0], regular);
  }
});
