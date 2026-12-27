using System;
using System.IO;
using System.Linq;
using System.Drawing;
using System.Windows.Forms;
using ClaudeGateTray;

class WorkbenchTests {
    public static void Run(string[] args) {
        string root = Path.Combine(Path.GetTempPath(),"devdock-test-"+Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try {
            try { CodexAccounts.PolicyChecks(root); } catch(Exception e) { Console.WriteLine(e.GetType().Name+" "+e.Message); Environment.ExitCode=1; }
            if(args.Contains("--worker")) CodexAccounts.CheckWorker();
            if(args.Contains("--cli")) CodexAccounts.ThreadFixture(root);
            var sessions = Directory.CreateDirectory(Path.Combine(root,"sessions")).FullName;
            var now = DateTime.Now;
            var sample = "{\"timestamp\":\""+now.ToUniversalTime().ToString("o")+"\",\"type\":\"token_usage_record\",\"payload\":{\"model\":\"test\",\"response_id\":\"one\",\"usage\":{\"input_tokens\":45,\"cached_input_tokens\":8,\"output_tokens\":5}}}";
            var legacy = "{\"timestamp\":\""+now.ToUniversalTime().ToString("o")+"\",\"type\":\"event_msg\",\"payload\":{\"type\":\"token_count\",\"info\":{\"total_token_usage\":{\"total_tokens\":123}}}}";
            File.WriteAllLines(Path.Combine(sessions,"a.jsonl"),new[]{legacy,legacy,sample,sample,legacy});
            File.WriteAllText(Path.Combine(sessions,"b.jsonl"),sample);
            var data = UsageReport.Scan(root,now.AddSeconds(1));
            if(data.Events.Count!=2 || data.Events.Sum(x=>x.Total)!=173 || data.Events.Sum(x=>x.Cached)!=8) throw new Exception("usage");
            var path = Path.Combine(root,"AGENTS.md");
            var history = Path.Combine(root,"history");
            File.WriteAllBytes(path,new byte[]{1});
            CodexAccounts.SaveResource(path,new byte[]{1},new byte[]{2},history);
            if(File.ReadAllBytes(Directory.GetFiles(history).Single())[0]!=1) throw new Exception("history");
            try {
                CodexAccounts.SaveResource(path,new byte[]{1},new byte[]{3},history);
                throw new Exception("concurrent update");
            } catch(InvalidOperationException) {}
            try { CodexAccounts.CreateDocument(path,new byte[]{4}); throw new Exception("overwrite"); }
            catch(IOException) {}
            if(File.ReadAllBytes(path)[0]!=2) throw new Exception("changed");
            Console.WriteLine("Usage deduplication, backup and conflict checks OK");
        } finally { Directory.Delete(root,true); }
        if(args.Contains("--usage")) {
            var live = UsageReport.Scan(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".codex"),DateTime.Now);
            Console.WriteLine("Local events {0}, skipped {1}, tokens {2}",live.Events.Count,live.Skipped,live.Events.Sum(x=>x.Total));
        }
        if(args.Contains("--web")) {
            Application.EnableVisualStyles();
            CodexAccounts.TestWeb();
        }
        if(args.Contains("--layout")) {
            Application.EnableVisualStyles();
            CodexAccounts.TestLayout();
        }
    }
}
namespace ClaudeGateTray {
    internal sealed partial class CodexAccounts {
        internal static void PolicyChecks(string root) {
            long now=1760000000;
            var local=new DateTime(2026,12,28,0,1,0);
            var e=new Entry {Loaded=true,Five="100%",ShortEnd=now+18000,Week="50%",LongEnd=now+99999};
            var p=new Plan {Mode=1};
            Observe(p,e,now);
            if(Due(p,e,now,local)) throw new Exception("single idle sample");
            e.ShortEnd+=60; Observe(p,e,now+60);
            if(!Due(p,e,now+60,local)) throw new Exception("double idle");
            p.Mode=2; p.At=local.Date.AddHours(23).AddMinutes(59);
            if(!Due(p,e,now+60,local) || Due(p,e,now+60,local.AddMinutes(5))) throw new Exception("midnight grace");
            p.Mode=3; p.At=local;
            if(!Due(p,e,now+60,local) || Due(p,e,now+60,local.AddMinutes(5))) throw new Exception("once");
            e.ShortEnd=now+300; Observe(p,e,now+60);
            if(Due(p,e,now+60,local)) throw new Exception("live window");
            e.Five="0%";
            if(Ready(e,now,true)) throw new Exception("exhausted");
            e.Five="—"; e.ShortEnd=0;
            if(!Ready(e,now,true) || Due(p,e,now+60,local)) throw new Exception("weekly only");
            e.Restricted=true; if(Ready(e,now,true)) throw new Exception("workspace depleted");
            var obj=new System.Collections.Generic.Dictionary<string,object> {
                {"status","failed"},{"id","test"},{"error",new System.Collections.Generic.Dictionary<string,object>{{"codexErrorInfo","usageLimitExceeded"}}}};
            if(LimitedTurn(obj)!="test") throw new Exception("limited turn");
            obj["status"]="interrupted"; if(LimitedTurn(obj)!=null) throw new Exception("manual stop");
            if(!Claim(root,"test") || Claim(root,"test")) throw new Exception("duplicate");
            string uuid="01000000-0000-7000-8000-000000000001";
            if(ParseThread("codex://threads/"+uuid)!=uuid) throw new Exception("link");
            p.Resume=true; p.Threads=new [] {uuid}; p.Projects[uuid]=Project(root);
            if(!ResumeArgs(p,uuid,root).Contains("--sandbox read-only")) throw new Exception("read-only opt out");
            p.AllowEdits=true;
            if(!ResumeArgs(p,uuid,root).Contains("--sandbox workspace-write")) throw new Exception("write opt in");
            var other=Directory.CreateDirectory(Path.Combine(root,"other")).FullName;
            try { ResumeArgs(p,uuid,other); throw new Exception("wrong workspace allowed"); } catch(InvalidOperationException) {}
            var copy=Serializer().Deserialize<Plan>(Serializer().Serialize(p));
            if(copy.At!=p.At || copy.Reset!=p.Reset || !ResumeArgs(copy,uuid,root).Contains("--sandbox workspace-write")) throw new Exception("persist");
            Console.WriteLine("Reset, schedule, thread state, binding and duplicate checks OK");
        }
        internal static void CheckWorker() {
            try {
                Worker(new {op="connect",cfg=new Binding {repo="invalid",channel="demo"}}).GetAwaiter().GetResult();
                throw new Exception("invalid worker reply");
            } catch(InvalidOperationException e) {
                if (!e.Message.Contains("owner/repo")) { Console.WriteLine(e.Message); Environment.ExitCode=1; }
                else Console.WriteLine("Bundled worker validation OK");
            }
        }
        internal static void ThreadFixture(string root) {
            var id="019b1234-1111-7111-8111-123456789012";
            var tid="019b1234-1111-7111-8111-123456789013";
            var folder=Directory.CreateDirectory(Path.Combine(root,"sessions","2026","01","01")).FullName;
            string at="2026-01-01T12:00:00.000Z";
            var file=Path.Combine(folder,"rollout-2026-01-01T12-00-00-"+id+".jsonl");
            var json=Serializer();
            var lines=new []{
                json.Serialize(new {timestamp=at,type="session_meta",payload=new {id,timestamp=at,cwd=root,originator="codex_cli_rs",cli_version="0.1.0",source="cli",model_provider="openai"}}),
                json.Serialize(new {timestamp=at,type="event_msg",payload=new {type="task_started",turn_id=tid}}),
                json.Serialize(new {timestamp=at,type="event_msg",payload=new {type="user_message",message="fixture",images=new string[0],local_images=new string[0]}}),
                json.Serialize(new {timestamp=at,type="event_msg",payload=new {type="error",message="Usage limit",codex_error_info="usage_limit_exceeded"}}),
                json.Serialize(new {timestamp=at,type="event_msg",payload=new {type="task_complete",turn_id=tid}})
            };
            try {
                foreach (var end in new [] {"limit","manual","complete"}) {
                    var data=lines.Take(4).ToList();
                    if (end=="manual") data.Add(json.Serialize(new {timestamp=at,type="event_msg",payload=new {type="turn_aborted",turn_id=tid,reason="interrupted"}}));
                    if (end=="complete") data.Add(lines.Last());
                    File.WriteAllLines(file,data,new System.Text.UTF8Encoding(false));
                    File.SetLastWriteTimeUtc(file,DateTime.UtcNow.AddMinutes(-3));
                    var turn=ReadTurn(root,id).GetAwaiter().GetResult();
                    Console.WriteLine("Synthetic thread "+end+" limited="+(LimitedTurn(turn)==tid));
                    if ((LimitedTurn(turn)==tid)!=(end=="limit")) Environment.ExitCode=1;
                }
            } catch(Exception e) { Console.WriteLine(e.GetType().Name+" "+e.Message); Environment.ExitCode=1; }
            File.Delete(file);
        }
        static void WaitUntil(Func<bool> ready) {
            var until=DateTime.UtcNow.AddSeconds(18);
            while(!ready() && DateTime.UtcNow<until) { Application.DoEvents(); System.Threading.Thread.Sleep(25); }
            if (!ready()) throw new Exception("WebView timed out");
        }
        internal static void TestWeb() {
            using(var form=new CodexAccounts(false)) {
                form.StartPosition=FormStartPosition.Manual; form.Location=new Point(-5000,-5000); form.ShowInTaskbar=false;
                form.Show();
                form.active=new Entry {Email="Demo",Plan="Plus",Key="ABC123",Five="82%",Week="43%",FiveReset="01/15 16:20",WeekReset="01/18 18:40",Loaded=true};
                form.Row(form.active,true);
                form.Row(new Entry {Email="Demo Team",Plan="Team",Key="ABC124",Week="28%",WeekReset="01/18 18:40",Loaded=true},false);
                form.UpdateSummary();
                form.SelectAccount(form.list.Items[1]);
                if(form.Selected()==null || form.Selected().Key!="ABC124") throw new Exception("card selection");
                form.StartDashboard();
                try {
                    WaitUntil(()=>form.embedded && form.accounts.Visible && form.web.CoreWebView2!=null);
                    Console.WriteLine("WebView initialized");
                    foreach(var tab in new[]{"overview","library","settings","codex"}) {
                        var nav=form.web.ExecuteScriptAsync("switchTab('"+tab+"')");
                        WaitUntil(()=>nav.IsCompleted && (tab=="codex"?form.accounts.Visible:tab=="library"?form.library.Visible:!form.body.Visible));
                    }
                    using(var stream=new MemoryStream()) {
                        var capture=form.web.CoreWebView2.CapturePreviewAsync(Microsoft.Web.WebView2.Core.CoreWebView2CapturePreviewImageFormat.Png,stream);
                        WaitUntil(()=>capture.IsCompleted);
                        stream.Position=0;
                        using(var bmp=new Bitmap(stream))
                        using(var graphics=Graphics.FromImage(bmp))
                        using(var overlay=new Bitmap(form.body.Width,form.body.Height)) {
                            form.body.DrawToBitmap(overlay,new Rectangle(0,0,overlay.Width,overlay.Height));
                            graphics.DrawImageUnscaled(overlay,form.body.Left,form.body.Top);
                            bmp.Save(@"build\embedded.png");
                        }
                    }
                    Console.WriteLine("Embedded navigation and native card selection OK");
                } catch(Exception e) { Console.WriteLine(e.GetType().Name+" "+e.Message); Environment.ExitCode=1; }
            }
        }
        internal static void TestLayout() {
            using (var form = new CodexAccounts(false)) {
                form.StartPosition = FormStartPosition.Manual; form.Location = new Point(-5000,-5000); form.ShowInTaskbar = false; form.Show(); Application.DoEvents();
                form.active = new Entry { Email="Demo", Plan="Plus", Key="ABC123", Five="82%",Week="43%",FiveReset="01/15 16:20",WeekReset="01/18 18:40",Loaded=true };
                form.Row(form.active,true);
                form.UpdateSummary();
                using (var bmp = new Bitmap(form.Width,form.Height)) {
                    form.DrawToBitmap(bmp,new Rectangle(0,0,form.Width,form.Height));
                    bmp.Save(@"build\layout.png");
                    var tabs = form.rail.Controls.OfType<Button>().ToArray();
                    form.usageRows.Items.Add("demo");
                    var panes = new [] { form.accounts,form.usage,form.library,form.automation,form.cloud,form.system };
                    for (int i=0; i<panes.Length; i++) {
                        tabs[i].PerformClick();
                        Application.DoEvents();
                        if(i==3 || i==4) {
                            form.DrawToBitmap(bmp,new Rectangle(0,0,form.Width,form.Height));
                            bmp.Save(@"build\tab"+i+".png");
                        }
                        if (!panes[i].Visible || panes.Count(x=>x.Visible)!=1) throw new Exception("navigation");
                        foreach(var toolbar in panes[i].Controls.OfType<FlowLayoutPanel>())
                            if(toolbar.Controls.Cast<Control>().Any(c=>c.Visible && c.Bottom>toolbar.Height)) throw new Exception("clipped toolbar "+i);
                    }
                    Console.WriteLine("6 tabs and toolbar layout OK");
                }
            }
        }
    }
}
