using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using System.Security.Cryptography;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace ClaudeGateTray
{
    internal sealed partial class CodexAccounts
    {
        internal sealed class Plan
        {
            public string Key, Last, Result;
            public string[] Threads = new string[0];
            public bool Resume, AllowEdits;
            public Dictionary<string,string> Projects=new Dictionary<string,string>();
            public int Mode;
            public long LocalTicks;
            [ScriptIgnore]
            public DateTime At { get { return new DateTime(LocalTicks); } set { LocalTicks=value.Ticks; } }
            public long Reset, First, Placeholder, Attempt;
            public string Day;
            public bool Enabled { get { return Mode != 0 || Resume; } }
        }
        static long UnixNow() { return (long)(DateTime.UtcNow-new DateTime(1970,1,1)).TotalSeconds; }
        static bool Positive(string percent) {
            int n;
            return Int32.TryParse(percent.TrimEnd('%'),out n) && n>0 && n<=100;
        }
        static bool Idle(Entry q,long now) {
            var difference = q.ShortEnd-now-18000;
            return q.Five=="100%" && difference>=-5 && difference<=30;
        }
        internal static bool Ready(Entry q,long now,bool resume) {
            if (!q.Loaded || q.Restricted || q.LongEnd<=now || !Positive(q.Week)) return false;
            if (q.Five=="—") return resume;
            return Positive(q.Five) && q.ShortEnd>0 && (!resume || q.ShortEnd>now);
        }
        internal static void Observe(Plan plan,Entry q,long now) {
            if (!q.Loaded || q.Restricted || q.ShortEnd<=0) return;
            if (!Idle(q,now)) {
                if (q.ShortEnd>plan.Reset) plan.Reset=q.ShortEnd;
                plan.First=0;
                if (plan.Attempt>0 && Math.Abs(q.ShortEnd-plan.Attempt-18000)<=90) {
                    plan.Result="已确认新的 5 小时窗口"; plan.Attempt=0;
                }
            } else if (plan.Reset==0) {
                if (plan.First==0) { plan.First=now; plan.Placeholder=q.ShortEnd; }
                else if (now-plan.First>=30 && q.ShortEnd-plan.Placeholder>=20) plan.Reset=plan.First;
            }
        }
        internal static DateTime Occurrence(Plan p,DateTime now) {
            if (p.Mode==3) return p.At;
            DateTime t=now.Date.AddHours(p.At.Hour).AddMinutes(p.At.Minute);
            return t>now ? t.AddDays(-1) : t;
        }
        internal static bool Due(Plan p,Entry q,long now,DateTime local) {
            if (p.Mode<1 || p.Mode>3 || !Ready(q,now,false) || p.Reset<=0 || p.Reset+30>now ||
                (q.ShortEnd>now && !Idle(q,now))) return false;
            if (p.Mode==1) return true;
            var occurrence=Occurrence(p,local);
            return local>=occurrence && local<occurrence.AddMinutes(5) && p.Day!=occurrence.ToString("yyyyMMddHHmm");
        }
        internal static string LimitedTurn(Map turn) {
            object status,info,id,kind;
            if (turn==null || !turn.TryGetValue("status",out status) || !Object.Equals(status,"failed") ||
                !turn.TryGetValue("error",out info) || !(info is Map) || !((Map)info).TryGetValue("codexErrorInfo",out kind) ||
                !String.Equals(kind as string,"usageLimitExceeded",StringComparison.OrdinalIgnoreCase) ||
                !turn.TryGetValue("id",out id)) return null;
            return id as string;
        }
        // Some CLI versions flatten a persisted failure to "interrupted".
        // Only accept a final structured quota error from the same inactive turn.
        static bool RecordedLimit(string dir,string file,string thread,string turn) {
            if (String.IsNullOrEmpty(file) || !Path.GetFullPath(file).StartsWith(Path.GetFullPath(Path.Combine(dir,"sessions"))+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase)
                || !Path.GetFileName(file).EndsWith(thread+".jsonl",StringComparison.OrdinalIgnoreCase)
                || File.GetLastWriteTimeUtc(file)>DateTime.UtcNow.AddSeconds(-60)) return false;
            bool matches=false, limited=false;
            var json=Serializer();
            using (var stream=File.Open(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite|FileShare.Delete))
            using (var reader=new StreamReader(stream)) {
                string line;
                while ((line=reader.ReadLine())!=null) {
                    limited=false;
                    if (line.Length>16777216) { matches=false; continue; }
                    if (!line.Contains("\"event_msg\"")) continue;
                    var record=json.Deserialize<Map>(line);
                    if (!Object.Equals(record["type"],"event_msg")) continue;
                    var payload=(Map)record["payload"];
                    string kind=payload["type"] as string;
                    object value;
                    if (kind=="task_started") matches=payload.TryGetValue("turn_id",out value) && Object.Equals(value,turn);
                    if (kind=="turn_aborted" || kind=="task_complete") matches=false;
                    if (kind=="error" && matches && (!payload.TryGetValue("turn_id",out value) || Object.Equals(value,turn)) &&
                        (payload.TryGetValue("codex_error_info",out value) || payload.TryGetValue("codexErrorInfo",out value)))
                        limited=Object.Equals(value,"usage_limit_exceeded") || String.Equals(value as string,"usageLimitExceeded",StringComparison.OrdinalIgnoreCase);
                }
            }
            return limited && File.GetLastWriteTimeUtc(file)<=DateTime.UtcNow.AddSeconds(-60);
        }
        static async Task<Map> ReadTurn(string dir,string id) {
            using (var proc=Start(dir,"app-server --stdio")) {
                try {
                    await Rpc(proc,0,"initialize",new {clientInfo=new {name="devdock",version="0.2.0"}});
                    Send(proc,"{\"method\":\"initialized\"}");
                    var result=await Rpc(proc,1,"thread/turns/list",new {threadId=id,limit=1,sortDirection="desc",itemsView="notLoaded"});
                    var turn=((IEnumerable)result["data"]).Cast<Map>().Single();
                    {
                        var thread=(Map)(await Rpc(proc,2,"thread/read",new {threadId=id,includeTurns=false}))["thread"];
                        turn["cwd"]=thread["cwd"];
                        if (!Object.Equals(thread["id"],id) || Object.Equals(((Map)thread["status"])["type"],"active"))
                            throw new InvalidOperationException("会话仍在运行。");
                        if (Object.Equals(turn["status"],"interrupted") &&
                            await Task.Run(()=>RecordedLimit(dir,thread["path"] as string,id,(string)turn["id"]))) {
                            turn["status"]="failed";
                            turn["error"]=new Map {{"codexErrorInfo","usageLimitExceeded"}};
                        }
                    }
                    return turn;
                } finally { if (!proc.HasExited) { proc.Kill(); proc.WaitForExit(); } }
            }
        }
        readonly Panel automation = new Panel { Dock=DockStyle.Fill, AutoScroll=true };
        readonly Timer monitor = new Timer { Interval=60000 };
        readonly CheckBox resumeBox = new CheckBox { Text="额度恢复后续跑以下会话（仅当前账号）",AutoSize=true };
        readonly CheckBox allowEdits=new CheckBox {Text="允许续跑在已确认的原项目中修改代码和运行测试",AutoSize=true,Checked=true};
        readonly TextBox threads = new TextBox { Multiline=true,ScrollBars=ScrollBars.Vertical,Width=685,Height=76 };
        readonly ComboBox mode = new ComboBox { DropDownStyle=ComboBoxStyle.DropDownList,Width=165 };
        readonly DateTimePicker when = new DateTimePicker { Format=DateTimePickerFormat.Custom,CustomFormat="yyyy-MM-dd HH:mm",Width=190,ShowUpDown=true };
        readonly Label planStatus = new Label { Width=730,Height=70,ForeColor=accent };
        readonly Label profile = new Label { Width=720, Height=31 };
        readonly Dictionary<string,Plan> plans=new Dictionary<string,Plan>();
        string profileKey;
        bool monitoring, configuring;
        internal static bool Processing {
            get { return window!=null && (window.busy || window.monitoring || window.syncing || window.configuring); }
        }
        int generation;
        static FlowLayoutPanel Line(params Control[] children) {
            var row=new FlowLayoutPanel { AutoSize=true, AutoSizeMode=AutoSizeMode.GrowAndShrink, WrapContents=false,Margin=new Padding(0,4,0,4) };
            row.Controls.AddRange(children); return row;
        }
        static FlowLayoutPanel Stack() {
            return new FlowLayoutPanel { Dock=DockStyle.Fill, AutoScroll=true, WrapContents=false, FlowDirection=FlowDirection.TopDown };
        }
        string PlanPath(string key) { return Path.Combine(root,key+".plan"); }
        void Persist(Plan p) {
            Write(PlanPath(p.Key),Encoding.UTF8.GetBytes(new JavaScriptSerializer().Serialize(p)));
        }
        void StopProfile(string key) {
            generation++;
            plans.Remove(key);
            if (profileKey==key) profileKey=null;
            File.Delete(PlanPath(key));
        }
        void BuildAutomation() {
            var stack=Stack();
            automation.Controls.AddRange(new Control[]{stack,Heading("自动化    /    额度与会话")});
            mode.Items.AddRange(new [] {"不预热","重置后预热","每天定时","仅一次"});
            mode.SelectedIndex=0;
            mode.SelectedIndexChanged+=delegate { when.Enabled=mode.SelectedIndex>=2; };
            when.Enabled=false;
            stack.Controls.Add(profile);
            stack.Controls.Add(Line(Hint("5 小时额度"),mode,when));
            stack.Controls.Add(Hint("仅在窗口过期且额度可用时发送一次 READY 请求。定时任务允许延后 5 分钟。"));
            var select=Line(resumeBox);
            Link(select,"选择最近会话",async delegate { await PickThreads(); });
            stack.Controls.Add(select);
            stack.Controls.Add(Hint("每行一个本机会话 UUID 或 Codex 会话链接。仅处理最后一轮明确报额度耗尽的会话。"));
            stack.Controls.Add(threads);
            stack.Controls.Add(Line(allowEdits));
            stack.Controls.Add(Hint("每分钟检查一次。需要人工批准的操作会停止，续跑和预热会消耗额度。"));
            var tools=Line();
            Link(tools,"保存设置",async delegate { await ConfigurePlan(); });
            Link(tools,"立即检查",async delegate { await MonitorPlans(); });
            Link(tools,"停止此账号",delegate {
                if (profileKey==null) return;
                StopProfile(profileKey); ShowAutomation(); planStatus.Text="已停止后续检查。已发送的请求无法撤回。";
            });
            stack.Controls.Add(tools); stack.Controls.Add(planStatus);
            if (Directory.Exists(root)) foreach (var file in Directory.GetFiles(root,"*.plan")) {
                try {
                    var plan=new JavaScriptSerializer().Deserialize<Plan>(File.ReadAllText(file));
                    if (plan.Key!=Path.GetFileNameWithoutExtension(file) || plan.Key.Length!=64 ||
                        plan.Mode<0 || plan.Mode>3 || plan.Threads==null || plan.Threads.Length>12 ||
                        (plan.Resume && plan.Threads.Length==0) || plan.At.Year>9998 ||
                        plan.Threads.Any(id=>ParseThread(id)!=id)) throw new InvalidDataException();
                    plans[plan.Key]=plan;
                } catch { planStatus.Text="部分设置未能读取，已跳过。"; }
            }
            monitor.Tick+=async delegate { await MonitorPlans(); };
            monitor.Start();
            Disposed+=delegate {monitor.Dispose();};
        }
        async Task PickThreads() {
            string key=profileKey;
            if (active==null || active.Key!=key) { planStatus.Text="请先选择当前登录账号。"; return; }
            try {
                Map[] rows;
                using (var proc=Start(home,"app-server --stdio")) {
                    try {
                        await Rpc(proc,0,"initialize",new {clientInfo=new {name="devdock",version="0.2.0"}});
                        Send(proc,"{\"method\":\"initialized\"}");
                        var result=await Rpc(proc,1,"thread/list",new {limit=50,archived=false,sortKey="updated_at"});
                        rows=((IEnumerable)result["data"]).Cast<Map>().ToArray();
                    } finally { if (!proc.HasExited) proc.Kill(); }
                }
                if (!automation.Visible || profileKey!=key) return;
                using (var dialog=new Form {Text="选择最近的本机会话",Size=new Size(830,520),Font=Font,StartPosition=FormStartPosition.CenterParent}) {
                    var table=Table("会话","ID");
                    table.CheckBoxes=true; table.Columns[0].Width=465; table.Columns[1].Width=320;
                    var ids=threads.Lines.Where(x=>!String.IsNullOrWhiteSpace(x)).Select(ParseThread).ToList();
                    foreach (var item in rows) {
                        var id=ParseThread((string)item["id"]);
                        object title;
                        string name=item.TryGetValue("name",out title) && title!=null ? title.ToString() : Convert.ToString(item["preview"]);
                        name=name.Replace("\r"," ").Replace("\n"," ");
                        if (name.Length>100) name=name.Substring(0,100);
                        table.Items.Add(new ListViewItem(new []{name,id}) {Tag=id,Checked=ids.Contains(id),ToolTipText=name});
                    }
                    var ok=Command("使用勾选的会话",true);
                    ok.Dock=DockStyle.Bottom; ok.DialogResult=DialogResult.OK;
                    dialog.Controls.AddRange(new Control[]{table,ok});
                    if (dialog.ShowDialog(this)!=DialogResult.OK) return;
                    foreach(ListViewItem row in table.Items) {
                        ids.Remove((string)row.Tag);
                        if (row.Checked) ids.Add((string)row.Tag);
                    }
                    threads.Lines=ids.Distinct().ToArray();
                    resumeBox.Checked=ids.Count>0;
                }
            } catch { planStatus.Text="无法读取最近会话，请检查 CLI 或手动输入会话 ID。"; }
        }
        void ShowAutomation() {
            var entry=Selected() ?? active;
            profileKey=entry==null || entry.Plan==null ? null : entry.Key;
            profile.Text=profileKey==null ? "请先刷新并选择账号，再进入自动化。" :
                "账号    "+Alias(entry)+(entry==active ? "    ·    当前" : "    ·    已保存，仅支持预热");
            Plan p;
            if (profileKey==null || !plans.TryGetValue(profileKey,out p)) p=new Plan();
            mode.SelectedIndex=Math.Max(0,Math.Min(3,p.Mode));
            when.Value=p.At.Year<2000 ? DateTime.Now.AddMinutes(10) : p.At;
            resumeBox.Checked=p.Resume;
            allowEdits.Checked=!p.Resume || p.AllowEdits;
            resumeBox.Enabled=entry!=null && entry==active;
            threads.Text=String.Join(Environment.NewLine,p.Threads);
            planStatus.Text=p.Result ?? "尚未启用";
        }
        internal static string ParseThread(string input) {
            Guid id;
            string text=input.Trim().TrimEnd('/');
            if (text.StartsWith("codex://",StringComparison.OrdinalIgnoreCase) || text.StartsWith("https://",StringComparison.OrdinalIgnoreCase))
                text=text.Substring(text.LastIndexOf('/')+1);
            if (!Guid.TryParseExact(text,"D",out id)) throw new InvalidOperationException("请填写有效的会话 UUID 或会话链接。");
            return id.ToString();
        }
        async Task ConfigurePlan() {
            if (configuring) return;
            configuring=true;
            int revision=generation;
            try {
                string key=profileKey;
                if (key==null || busy || monitoring) { planStatus.Text="请等待账号刷新或检查完成后再保存。"; return; }
                var ids=threads.Lines.Where(x=>x.Trim()!="").Select(ParseThread).Distinct().ToArray();
                var p=new Plan { Key=key,Threads=ids,Mode=mode.SelectedIndex,Resume=resumeBox.Checked,AllowEdits=allowEdits.Checked && resumeBox.Checked,
                    At=when.Value.Date.AddHours(when.Value.Hour).AddMinutes(when.Value.Minute) };
                if (!p.Enabled) { StopProfile(key); ShowAutomation(); return; }
                if (p.Resume && (ids.Length==0 || ids.Length>12 || active==null || active.Key!=key))
                    throw new InvalidOperationException("请选择当前账号并绑定 1 至 12 个会话。");
                if (p.Mode==3 && p.At<DateTime.Now.AddMinutes(-5)) throw new InvalidOperationException("请选择未来的时间。");
                if (p.Resume) {
                    planStatus.Text="核对本机会话和项目目录…";
                    foreach (var id in ids) p.Projects[id]=Project((string)(await ReadTurn(home,id))["cwd"]);
                    if ((await Inspect(home,false)).Key!=key || key!=profileKey || revision!=generation) return;
                }
                var permissions=p.AllowEdits ? "\n允许 CLI 修改以下原项目中的文件并运行测试：\n"+String.Join("\n",p.Projects.Values.Distinct()) :
                    (p.Resume ? "\n续跑仅允许读取工作区。" : "");
                if (MessageBox.Show(this,"允许自动执行已选择的预热或续跑？会消耗账号额度。"+permissions,"启用自动化",
                    MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
                if (revision!=generation || key!=profileKey) return;
                Plan previous;
                if (plans.TryGetValue(key,out previous)) {
                    p.Reset=previous.Reset; p.Day=previous.Day;
                    p.First=previous.First; p.Placeholder=previous.Placeholder; p.Attempt=previous.Attempt;
                }
                p.Result="已启用，等待检查";
                Persist(p); plans[key]=p; planStatus.Text=p.Result;
                configuring=false;
                await MonitorPlans();
            } catch (InvalidOperationException ex) { planStatus.Text=ex.Message; }
              catch { planStatus.Text="无法核对会话或保存设置，请检查会话 ID 和 CLI。"; }
            finally { configuring=false; }
        }
        bool Current(Plan p) { Plan existing; return plans.TryGetValue(p.Key,out existing) && existing==p; }
        internal static bool Claim(string directory,string identity) {
            string name;
            using (var hash=SHA256.Create()) name=BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(identity)));
            Directory.CreateDirectory(directory);
            string file=Path.Combine(directory,name+".once");
            try { using (File.Open(file,FileMode.CreateNew,FileAccess.Write)) {} return true; }
            catch (IOException) { if (File.Exists(file)) return false; throw; }
        }
        async Task MonitorPlans() {
            if (configuring || monitoring || busy || !plans.Any()) return;
            monitoring=true;
            try {
                var live=await Inspect(home,false);
                foreach (var p in plans.Values.ToArray()) {
                    if (!Current(p) || !p.Enabled) continue;
                    string dir=null;
                    try {
                        bool foreground=live.Key==p.Key;
                        if (!foreground && p.Mode==0) {
                            p.Result="账号不匹配，续跑已暂停";
                            if (profileKey==p.Key) planStatus.Text=p.Result;
                            continue;
                        }
                        if (!foreground) {
                            dir=Scratch();
                            Write(Auth(dir),ProtectedData.Unprotect(File.ReadAllBytes(Vault(p.Key)),null,DataProtectionScope.CurrentUser));
                        }
                        p.Result=await Evaluate(p,dir ?? home,foreground);
                    } catch { p.Result="核对失败或发送结果未知，已停止本轮操作。"; }
                    if (dir!=null) {
                        try {
                            if (Current(p) && File.Exists(Vault(p.Key)) && (await Inspect(dir,false)).Key==p.Key && Current(p))
                                Save(p.Key,File.ReadAllBytes(Auth(dir)));
                        } catch { p.Result="本地账号状态未能确认。"; } finally { Clean(dir); }
                    }
                    if (Current(p)) {
                        p.Result=DateTime.Now.ToString("MM-dd HH:mm")+"    "+p.Result;
                        Persist(p);
                        if (profileKey==p.Key) planStatus.Text=p.Result;
                    }
                }
            } catch { planStatus.Text="未能核对当前账号，本轮未完成。"; }
            finally { monitoring=false; }
        }
        const string WarmupArgs="exec --ephemeral --ignore-user-config --ignore-rules --skip-git-repo-check --sandbox read-only \"Reply with READY only. Do not use tools.\"";
        internal static string Project(string path) {
            if (String.IsNullOrWhiteSpace(path) || !Path.IsPathRooted(path) || !Directory.Exists(path))
                throw new InvalidOperationException("原项目目录不可用。");
            string full=Path.GetFullPath(path).TrimEnd('\\','/');
            if (full.Length<3 || full.StartsWith(@"\\") || String.Equals(full,Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("请选择具体的本地项目目录。");
            for (string part=full; !String.IsNullOrEmpty(part); part=Path.GetDirectoryName(part))
                if ((File.GetAttributes(part)&FileAttributes.ReparsePoint)!=0)
                    throw new InvalidOperationException("项目路径包含链接，请手动核对。");
            return full;
        }
        internal static string ResumeArgs(Plan p,string thread,string cwd) {
            string bound;
            if (!p.Resume || !p.Threads.Contains(thread) || p.Projects==null || !p.Projects.TryGetValue(thread,out bound) ||
                !String.Equals(Project(cwd),bound,StringComparison.OrdinalIgnoreCase))
                throw new InvalidOperationException("请重新绑定会话与原项目目录。");
            return "exec --json --sandbox "+(p.AllowEdits?"workspace-write":"read-only")+" --skip-git-repo-check resume "+ParseThread(thread)+
                " \"Continue only the unfinished work in this conversation. Check progress first, preserve the original scope and permissions, and stop if finished or awaiting a user decision.\"";
        }
        internal static async Task<string> RunTurn(string dir,string args,string workspace,string thread) {
            bool changed=false, failed=false, ended=false, matched=false;
            using(var proc=Start(dir,args,workspace)) {
                proc.StandardInput.Close();
                proc.OutputDataReceived+=delegate(object sender,DataReceivedEventArgs ev) {
                    if (String.IsNullOrEmpty(ev.Data)) return;
                    try {
                        var msg=Serializer().Deserialize<Map>(ev.Data);
                        string type=(string)msg["type"];
                        if (type=="thread.started") matched=Object.Equals(msg["thread_id"],thread);
                        if (type=="turn.completed") ended=true;
                        if (type=="turn.failed") failed=true;
                        if (type!="item.completed") return;
                        var item=(Map)msg["item"];
                        if (Object.Equals(item["type"],"file_change") && Object.Equals(item["status"],"completed")) changed=true;
                        if (Object.Equals(item["type"],"command_execution") && !Object.Equals(item["status"],"completed")) failed=true;
                    } catch { failed=true; }
                };
                proc.BeginOutputReadLine();
                if (!await Task.Run(()=>proc.WaitForExit(thread==null?90000:1800000))) {
                    if (!proc.HasExited) proc.Kill();
                    return "请求超时，结果未知，不重试";
                }
                proc.WaitForExit();
                if (proc.ExitCode!=0) return "CLI 返回错误，本轮不重试";
            }
            if (thread==null) return null;
            if (!matched || !ended) return "未确认原会话完成，请查看会话";
            if (failed) return changed ? "已修改文件，部分操作曾失败，请查看原会话的最终结果" : "续跑中有操作失败，请查看原会话";
            return changed ? "原会话已续跑，CLI 报告文件修改成功" : "原会话已续跑，未收到文件修改确认";
        }
        async Task<string> Evaluate(Plan p,string dir,bool foreground) {
            var q=await Inspect(dir,true);
            if (!Current(p) || q.Key!=p.Key) return "账号变化，已暂停";
            long now=UnixNow();
            Observe(p,q,now);
            string selected=null,turn=null,workspace=null;
            bool blocked=false;
            if (foreground && p.Resume) {
                int start=Array.IndexOf(p.Threads,p.Last)+1;
                foreach (var id in p.Threads.Skip(start).Concat(p.Threads.Take(start))) {
                    try {
                        var last=await ReadTurn(dir,id);
                        turn=LimitedTurn(last);
                        if (!String.IsNullOrEmpty(turn)) { selected=id; workspace=last["cwd"] as string; break; }
                        if (!Object.Equals(last["status"],"completed")) blocked=true;
                    } catch { blocked=true; }
                }
            }
            bool resume=selected!=null;
            if (!resume && blocked) return "会话进行中、需要操作或状态不可用，已暂停";
            if (!resume && p.Mode==0) return "没有因额度中断的会话";
            if (!Ready(q,now,resume)) return !resume && q.ShortEnd==0 ? "没有 5 小时窗口，无法预热" : "等待额度恢复或有效重置时间";
            if (!resume && !Due(p,q,now,DateTime.Now)) return "等待重置或定时时间";
            if (!Current(p)) return "自动化已暂停";
            // A CLI refresh can replace the login file. Defer this dispatch if it changed.
            var revision=File.ReadAllBytes(Auth(dir));
            var fresh=await Inspect(dir,true);
            if (fresh.Key!=p.Key || !Ready(fresh,UnixNow(),resume) || !Current(p)) return "账号或额度变化，已取消";
            if (resume) {
                var confirmed=await ReadTurn(dir,selected);
                if (LimitedTurn(confirmed)!=turn || !Object.Equals(confirmed["cwd"],workspace) || String.IsNullOrEmpty(workspace) ||
                    !Path.IsPathRooted(workspace) || !Directory.Exists(workspace)) return "会话或工作目录已改变，取消续跑";
                p.Last=selected;
            } else if (!Due(p,fresh,UnixNow(),DateTime.Now)) return "窗口已变化，已取消";
            if (!foreground && (await Inspect(home,false)).Key==p.Key) return "登录已切换，取消发送";
            if (!Current(p) || !File.ReadAllBytes(Auth(dir)).SequenceEqual(revision) || Key(dir,fresh.Email)!=p.Key)
                return "绑定或登录已变化，取消发送";
            string args=resume ? ResumeArgs(p,selected,workspace) : WarmupArgs;
            string claim=p.Key+(resume ? "/resume/"+selected+"/"+turn : "/warm/"+p.Reset);
            if (!Claim(Path.Combine(root,"automation"),claim)) return "该轮已尝试，不会重复发送";
            if (!resume) {
                if (p.Mode>=2) p.Day=Occurrence(p,DateTime.Now).ToString("yyyyMMddHHmm");
                p.Attempt=UnixNow();
            }
            p.Result="已登记请求，等待 CLI 返回";
            Persist(p);
            if (profileKey==p.Key) planStatus.Text=p.Result;
            var outcome=await RunTurn(dir,args,workspace,selected);
            if (outcome!=null) {
                if (Notify!=null) Notify(outcome);
                return outcome;
            }
            var after=await Inspect(dir,true);
            if (after.Key==p.Key) Observe(p,after,UnixNow());
            return p.Attempt==0 ? "已确认新的 5 小时窗口" : "已发预热请求，等待新窗口确认";
        }
    }
}
