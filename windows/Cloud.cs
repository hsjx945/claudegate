using System;
using System.IO;
using System.Linq;
using System.Collections.Generic;
using System.Text;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Web.Script.Serialization;

namespace ClaudeGateTray
{
    internal sealed partial class CodexAccounts
    {
        sealed class Binding {
            public string repo, channel, dir, id, branch;
            public bool project, auto;
            public string[] roots=new string[0];
            public Dictionary<string,string> @base=new Dictionary<string,string>();
        }
        sealed class VersionRow {
            public string id {get;set;}
            public string date {get;set;}
            public override string ToString() { return date+"   "+id.Substring(0,9); }
        }
        sealed class Change {
            public string name {get;set;}
            public string action {get;set;}
            public bool review {get;set;}
            public string detail {get;set;}
        }
        sealed class Reply {
            public string error {get;set;}
            public string id {get;set;}
            public string branch {get;set;}
            public string token {get;set;}
            public string[] roots {get;set;}
            public VersionRow[] history {get;set;}
            public Change[] rows {get;set;}
            public Dictionary<string,string> @base {get;set;}
            public int count {get;set;}
        }
        readonly Panel cloud=new Panel {Dock=DockStyle.Fill};
        readonly TextBox repository=new TextBox { Width=220 };
        readonly TextBox channel=new TextBox { Width=130,Text="codex" };
        readonly ComboBox version=new ComboBox { Width=330,DropDownStyle=ComboBoxStyle.DropDownList };
        readonly CheckedListBox allowed=new CheckedListBox { Dock=DockStyle.Left, Width=216,CheckOnClick=true,HorizontalScrollbar=true };
        readonly ListView changes=Table("操作","文件");
        readonly Label cloudNote=new Label { Height=52,Dock=DockStyle.Bottom,ForeColor=accent };
        readonly Label directory=new Label { Height=32,Dock=DockStyle.Top,AutoEllipsis=true };
        readonly CheckBox autoPush=new CheckBox { Text="每 5 分钟双向同步已确认文件",AutoSize=true };
        readonly Timer syncTimer=new Timer { Interval=300000 };
        readonly Panel cloudControls=new Panel { Dock=DockStyle.Fill };
        readonly Dictionary<string,Binding> bindings=new Dictionary<string,Binding>(StringComparer.OrdinalIgnoreCase);
        Binding saved,connected;
        string shownScope;
        string previewToken;
        Button previewButton;
        bool syncing;
        string ConfigFile { get { return Path.Combine(root,"github.json"); } }
        static JavaScriptSerializer Serializer() { return new JavaScriptSerializer { MaxJsonLength=16*1024*1024 }; }
        void SaveCloud(Binding cfg) {
            Directory.CreateDirectory(root);
            bindings[cfg.dir]=cfg;
            Write(ConfigFile,Encoding.UTF8.GetBytes(Serializer().Serialize(bindings.Values.ToArray())));
            if (cfg.dir==shownScope) saved=cfg;
        }
        void BuildCloud() {
            cloud.Controls.AddRange(new Control[]{cloudControls,cloudNote,Heading("GitHub    /    私有仓库同步")});
            var connect=Line(Hint("仓库"),repository,Hint("频道"),channel);
            connect.Dock=DockStyle.Top;
            Link(connect,"连接 / 刷新",delegate { CloudAction("connect"); });
            Link(connect,"登录 GitHub",delegate {
                var exe=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),@"GitHub CLI\gh.exe");
                Process.Start(new ProcessStartInfo(exe,"auth login --hostname github.com --web") {UseShellExecute=true});
            });
            Link(connect,"断开",delegate {
                if (saved!=null) {
                    bindings.Remove(saved.dir);
                    Write(ConfigFile,Encoding.UTF8.GetBytes(Serializer().Serialize(bindings.Values.ToArray())));
                }
                saved=null; ResetCloud(); autoPush.Checked=false; cloudNote.Text="已停止自动同步，云端内容保留。";
            });
            var tools=Line(version);
            tools.Dock=DockStyle.Top;
            Link(tools,"预览",delegate {
                if (previewToken!=null) { InvalidatePreview(); cloudNote.Text="已取消预览。"; }
                else CloudAction("preview");
            });
            previewButton=(Button)tools.Controls[1];
            Link(tools,"采用本机",delegate { ResolveChange("push"); });
            Link(tools,"采用云端",delegate { ResolveChange("pull"); });
            Link(tools,"确认同步",delegate { CloudAction("apply"); });
            var footer=Line(autoPush);
            footer.Dock=DockStyle.Bottom;
            Link(footer,"停止自动同步",delegate {
                if (saved!=null) { saved.auto=false; SaveCloud(saved); }
                autoPush.Checked=false; cloudNote.Text="自动同步已停用。";
            });
            changes.Columns[0].Width=128;
            changes.Columns[1].Width=450;
            changes.MultiSelect=true;
            changes.ShowItemToolTips=true;
            cloudControls.Controls.AddRange(new Control[]{changes,allowed,tools,connect,directory,footer});
            repository.TextChanged+=delegate { ResetCloud(); };
            channel.TextChanged+=delegate { ResetCloud(); };
            allowed.ItemCheck+=delegate { InvalidatePreview(); };
            version.SelectedIndexChanged+=delegate { InvalidatePreview(); };
            try {
                if (File.Exists(ConfigFile)) {
                    foreach (var cfg in Serializer().Deserialize<Binding[]>(File.ReadAllText(ConfigFile)))
                        bindings[cfg.dir]=cfg;
                }
            } catch { bindings.Clear(); cloudNote.Text="无法读取同步设置，自动同步未启动。"; }
            syncTimer.Tick+=delegate {
                if (!syncing && !editingResource && bindings.Values.Any(x=>x.auto)) CloudAction("auto");
            };
            syncTimer.Start();
            Disposed+=delegate { syncTimer.Dispose(); };
        }
        void ShowCloud() {
            try {
                var dir=Destination(false);
                if (shownScope!=dir) {
                    ResetCloud(); shownScope=dir;
                    bindings.TryGetValue(dir,out saved);
                    repository.Text=saved==null?"":saved.repo;
                    channel.Text=saved==null?new [] {"codex","shared","claude","project"}[scopeChoice.SelectedIndex]:saved.channel;
                    autoPush.Checked=saved!=null && saved.auto;
                    cloudNote.Text=saved==null ? "" : (saved.auto?"此目录已开启自动双向同步。":"此目录已保存绑定。");
                }
                directory.Text="资源库 → 写入位置    "+dir;
                if (cloudNote.Text=="") cloudNote.Text="请先通过 gh 登录 GitHub，再填写 owner/repo。选中 Skill 会包含其脚本与附件。";
            } catch { directory.Text="请先在资源库选择项目。"; }
        }
        void ResetCloud() {
            connected=null; version.Items.Clear(); allowed.Items.Clear(); InvalidatePreview();
        }
        void InvalidatePreview() { changes.Items.Clear(); previewToken=null; previewButton.Text="预览"; }
        void ResolveChange(string choice) {
            foreach(ListViewItem row in changes.SelectedItems) {
                var c=(Change)row.Tag;
                if (c.action=="conflict" || c.action=="missing") row.Text=choice=="push"?"采用本机":"采用云端";
            }
        }
        static async Task<Reply> Worker(object input) {
            string dir=AppDomain.CurrentDomain.BaseDirectory;
            var info=new ProcessStartInfo(Path.Combine(dir,@"runtime\node.exe"),"engine/sync.mjs") {
                WorkingDirectory=dir,UseShellExecute=false,CreateNoWindow=true,RedirectStandardInput=true,
                RedirectStandardOutput=true,RedirectStandardError=true,StandardOutputEncoding=Encoding.UTF8
            };
            using(var proc=Process.Start(info)) {
                proc.BeginErrorReadLine();
                var reading=proc.StandardOutput.ReadToEndAsync();
                var payload=Encoding.UTF8.GetBytes(Serializer().Serialize(input));
                await proc.StandardInput.BaseStream.WriteAsync(payload,0,payload.Length);
                proc.StandardInput.Close();
                if (!await Task.Run(()=>proc.WaitForExit(600000))) {
                    if(!proc.HasExited) proc.Kill();
                    throw new InvalidOperationException("操作超时，提交状态未知，请重新连接。");
                }
                var reply=Serializer().Deserialize<Reply>(await reading);
                if (reply==null || proc.ExitCode!=0) throw new IOException();
                if (!String.IsNullOrEmpty(reply.error)) throw new InvalidOperationException(reply.error);
                return reply;
            }
        }
        static string Caption(string action) {
            switch(action) {
                case "pull": return "下载";
                case "push": return "上传";
                case "same": return "一致";
                case "missing": return "单侧缺失";
                case "conflict": return "双端冲突";
                case "restore": return "恢复并同步";
                default: return "保留";
            }
        }
        async void CloudAction(string op) {
            if (syncing || editingResource) return;
            syncing=true; cloudControls.Enabled=false;
            try {
                if (op=="auto") {
                    var notices=new List<string>();
                    foreach (var cfg in bindings.Values.Where(x=>x.auto).ToArray()) {
                        // A pending preview pauses only the directory being reviewed.
                        if (previewToken!=null && connected!=null && cfg.dir==connected.dir) continue;
                        try {
                            var r=await Worker(new {op,cfg,history=Path.Combine(root,"history")});
                            cfg.@base=r.@base; SaveCloud(cfg);
                            if(connected!=null && connected.id==cfg.id && connected.channel==cfg.channel && connected.dir==cfg.dir)
                                connected.@base=r.@base;
                            notices.Add(cfg.channel+" 更新 "+r.count+" 项");
                        } catch (InvalidOperationException e) { notices.Insert(0,cfg.channel+" "+e.Message); }
                          catch { notices.Insert(0,cfg.channel+" 同步未完成"); }
                    }
                    if (notices.Count>0) cloudNote.Text=DateTime.Now.ToString("HH:mm")+"    "+String.Join("  ·  ",notices);
                    return;
                }
                if (shownScope!=Destination(false)) throw new InvalidOperationException("请重新选择同步目录。");
                if (op=="connect") {
                    ResetCloud();
                    var cfg=new Binding {repo=repository.Text.Trim(),channel=channel.Text.Trim(),dir=Destination(false),project=scopeChoice.SelectedIndex==3};
                    if(saved!=null && saved.dir==cfg.dir && saved.repo==cfg.repo && saved.channel==cfg.channel)
                        cfg=Serializer().Deserialize<Binding>(Serializer().Serialize(saved));
                    cloudNote.Text="正在验证私有仓库与版本…";
                    var r=await Worker(new {op,cfg});
                    cfg.id=r.id; cfg.branch=r.branch; connected=cfg;
                    version.Items.Add("最新版本");
                    foreach(var v in r.history) version.Items.Add(v);
                    version.SelectedIndex=0;
                    foreach(var name in r.roots) allowed.Items.Add(name,cfg.roots.Contains(name));
                    autoPush.Checked=cfg.auto;
                    cloudNote.Text="已连接 "+cfg.repo+" / "+cfg.branch+"。勾选资源后预览，旧版本将作为新的恢复提交。";
                    return;
                }
                if (connected==null || connected.dir!=Destination(false)) throw new InvalidOperationException("请先连接当前资源目录。");
                var config=connected;
                config.roots=allowed.CheckedItems.Cast<string>().ToArray();
                var selected=version.SelectedItem as VersionRow;
                var revision=selected==null?"":selected.id;
                if (op=="preview") {
                    InvalidatePreview();
                    cloudNote.Text="正在核对两端内容…";
                    var r=await Worker(new {op,cfg=config,version=revision});
                    previewToken=r.token;
                    previewButton.Text="取消预览";
                    changes.BeginUpdate();
                    foreach(var c in r.rows) {
                        var row=new ListViewItem(new []{Caption(c.action)+(c.review?" · 复核":""),c.name}) { Tag=c,ToolTipText=c.detail };
                        if(c.review) row.ForeColor=Color.DarkOrange;
                        if(c.action=="conflict" || c.action=="missing") row.ForeColor=Color.Firebrick;
                        changes.Items.Add(row);
                    }
                    changes.EndUpdate();
                    cloudNote.Text="共 "+r.rows.Length+" 项。红色行需指定来源。橙色行需复核。悬停查看变化范围。";
                    return;
                }
                if (previewToken==null) throw new InvalidOperationException("请先预览。");
                var choices=new Dictionary<string,string>();
                foreach(ListViewItem row in changes.Items) {
                    var c=(Change)row.Tag;
                    if (c.action!="conflict" && c.action!="missing") continue;
                    if (row.Text!="采用本机" && row.Text!="采用云端") throw new InvalidOperationException("请先解决红色行的冲突。");
                    choices[c.name]=row.Text=="采用本机"?"push":"pull";
                }
                if (bindings.Values.Any(x=>x.dir!=config.dir && x.id==config.id && x.channel==config.channel))
                    throw new InvalidOperationException("此频道已绑定另一个目录，请选择独立频道。");
                config.auto=autoPush.Checked;
                string prompt="同步预览中的文件到 "+config.repo+" / "+config.channel+" 和\n"+config.dir+
                    "？\n覆盖前将备份本地文件。脚本和规则可能影响后续任务，请确认内容可信。"+
                    (config.auto?"\n每 5 分钟自动上传和下载已确认文件的新修改，包括脚本和规则。":"")+
                    (saved!=null?"\n这会替换此目录的同步绑定。":"");
                if (MessageBox.Show(this,prompt,"确认同步",MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
                cloudNote.Text="正在同步，请勿退出程序…";
                var result=await Worker(new {op,cfg=config,version=revision,token=previewToken,choices,history=Path.Combine(root,"history")});
                config.@base=result.@base;
                SaveCloud(Serializer().Deserialize<Binding>(Serializer().Serialize(config)));
                InvalidatePreview(); version.SelectedIndex=0;
                cloudNote.Text="同步完成，更新 "+result.count+" 项。"+(config.auto?"自动同步已开启。":"")+"重新连接可刷新版本列表。";
            } catch (InvalidOperationException e) { cloudNote.Text=e.Message; }
              catch { cloudNote.Text="操作未完成，请检查运行时、GitHub CLI 和本地文件，重新预览。"; }
            finally { syncing=false; cloudControls.Enabled=true; }
        }
    }
}
