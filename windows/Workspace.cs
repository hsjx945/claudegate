using System;
using System.Collections.Generic;
using System.Drawing;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Win32;

namespace ClaudeGateTray
{
    internal sealed partial class CodexAccounts
    {
        internal static Action<string> Dashboard, Notify;
        internal static string Network = "正在连接本地引擎…";
        static readonly Color accent = Color.FromArgb(23,107,100);
        static readonly Color ink = Color.FromArgb(24,38,46);
        readonly Panel body = new Panel { Dock = DockStyle.Fill, Padding = new Padding(22,16,22,10) };
        readonly FlowLayoutPanel rail = new FlowLayoutPanel { Dock = DockStyle.Left, Width = 168, BackColor = ink,
            FlowDirection = FlowDirection.TopDown, WrapContents = false, AutoScroll = true, Padding = new Padding(10,18,0,0) };
        readonly Label summary = Heading("Codex 账号");
        internal static string QuotaTip = "";
        readonly Timer refresh = new Timer();
        readonly ComboBox cadence = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 115 };
        readonly NumericUpDown threshold = new NumericUpDown { Width = 65, Maximum = 100 };
        readonly CheckBox privacy = new CheckBox { AutoSize = true, Text = "隐藏邮箱", Margin = new Padding(16,5,0,0) };
        readonly Panel accounts = new Panel { Dock = DockStyle.Fill };
        readonly Panel usage = new Panel { Dock = DockStyle.Fill };
        readonly Panel library = new Panel { Dock = DockStyle.Fill };
        readonly Panel system = new Panel { Dock = DockStyle.Fill };
        static Label Heading(string text)
        {
            return new Label { Dock = DockStyle.Top, Height = 68, Text = text, Font = new Font("Microsoft YaHei UI",15,FontStyle.Bold),
                ForeColor = ink, TextAlign = ContentAlignment.MiddleLeft, AutoEllipsis = true };
        }
        static Button Command(string text, bool primary = false)
        {
            var button = new GateButton { Primary=primary, Text = text, FlatStyle = FlatStyle.Flat, AutoSize = true, AutoSizeMode = AutoSizeMode.GrowAndShrink,
                Padding = new Padding(10,5,10,5), Cursor = Cursors.Hand, BackColor = primary ? accent : Color.FromArgb(237,242,248),
                ForeColor = primary ? Color.White : ink };
            button.FlatAppearance.BorderSize = 0;
            return button;
        }
        static void Link(Control parent, string text, Action action)
        {
            var button = Command(text);
            button.Click += delegate {
                try { action(); }
                catch (Exception e) { MessageBox.Show(e.Message, "DevDock"); }
            };
            parent.Controls.Add(button);
        }
        void Page(string title, Panel pane, Action show)
        {
            body.Controls.Add(pane);
            pane.Visible = pane == accounts;
            var button = new Button { Text=title,FlatStyle=FlatStyle.Flat }; button.FlatAppearance.BorderSize=0;
            button.AutoSize = false;
            button.Size = new Size(140,46);
            button.TextAlign = ContentAlignment.MiddleLeft;
            button.ForeColor = Color.White;
            button.BackColor = pane == accounts ? accent : ink;
            pages[pane] = delegate {
                foreach (Button other in rail.Controls.OfType<Button>()) other.BackColor = ink;
                button.BackColor = accent;
                foreach (Control other in body.Controls) other.Visible = other == pane;
                pane.BringToFront();
                if (show != null) show();
            };
            button.Click += delegate { pages[pane](); };
            rail.Controls.Add(button);
        }
        static ListView Table(params string[] columns)
        {
            var table = new ListView { View = View.Details, Dock = DockStyle.Fill, FullRowSelect = true, MultiSelect = false,
                HideSelection = false, BorderStyle = BorderStyle.None, ShowItemToolTips = true };
            foreach (var name in columns) table.Columns.Add(name, 145);
            SpaceRows(table);
            return table;
        }
        static void SpaceRows(ListView table)
        {
            var icons = new ImageList { ImageSize = new Size(1,38) };
            table.SmallImageList = icons;
            table.Disposed += delegate { icons.Dispose(); };
        }
        static Label Hint(string text)
        {
            return new Label { AutoSize = true, Text = text, Margin = new Padding(4,6,3,3) };
        }
        void BuildWorkspace()
        {
            Text = "DevDock  ·  开发者工作台";
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            Font = new Font("Microsoft YaHei UI",10);
            ForeColor = ink;
            BackColor = Color.White;
            ClientSize = new Size(1170,760);
            MinimumSize = new Size(1020,600);
            StartPosition = FormStartPosition.CenterScreen;
            Controls.AddRange(new Control[] { body,rail });
            var brand = Heading(" DevDock");
            brand.Dock = DockStyle.None;
            brand.Width = 145;
            brand.ForeColor = Color.White;
            rail.Controls.Add(brand);
            Page("账号与额度", accounts, null);
            Page("用量分析", usage, async delegate { if (usageRows.Items.Count == 0) await ReadUsage(); });
            Page("资源库", library, LoadResources);
            Page("自动化", automation, ShowAutomation);
            Page("GitHub 同步", cloud, ShowCloud);
            Page("系统与网络", system, ShowSystem);
            accounts.BringToFront();
            list.BorderStyle = BorderStyle.None;
            list.ShowItemToolTips = true;
            SpaceRows(list);
            list.Columns.Add("账号 / 备注", 245);
            list.Columns.Add("套餐", 88);
            list.Columns.Add("5 小时剩余 / 重置", 185);
            list.Columns.Add("周或月剩余 / 重置", 185);
            list.Columns.Add("状态", 130);
            list.Resize += delegate { list.Columns[0].Width = Math.Max(170, list.ClientSize.Width - 600); };
            list.DoubleClick += async delegate { await Run(Switch); };
            prefs.Controls.AddRange(new Control[] { Hint("自动刷新"), cadence, Hint("剩余提醒 %（0 关闭）"),threshold,privacy });
            cadence.Items.AddRange(new string[] { "手动", "5 分钟", "15 分钟", "30 分钟", "60 分钟" });
            using (var key = Registry.CurrentUser.OpenSubKey(@"Software\DevDock")) {
                cadence.SelectedIndex = key == null ? 0 : Math.Max(0, Math.Min(4, Convert.ToInt32(key.GetValue("Interval",0))));
                threshold.Value = key == null ? 0 : Math.Max(0, Math.Min(100, Convert.ToInt32(key.GetValue("Threshold",0))));
                privacy.Checked = key != null && Convert.ToInt32(key.GetValue("Privacy",0)) == 1;
            }
            cadence.SelectedIndexChanged += Preferences;
            threshold.ValueChanged += Preferences;
            privacy.CheckedChanged += Preferences;
            refresh.Tick += async delegate { if (!busy) await Run(RefreshAll); };
            SetInterval();
            Disposed += delegate { refresh.Dispose(); };
            BuildCards();
            status.ForeColor = Color.SlateGray;
            BuildUsage();
            BuildLibrary();
            BuildSystem();
            BuildAutomation();
            BuildCloud();
            AddBackLinks();
        }
        void Preferences(object sender, EventArgs e)
        {
            SetInterval();
            RenderCards();
            foreach (ListViewItem row in list.Items) {
                var entry = (Entry)row.Tag;
                row.Text = Alias(entry);
                row.ToolTipText = privacy.Checked ? "" : entry.Email;
            }
            try {
                using (var key = Registry.CurrentUser.CreateSubKey(@"Software\DevDock")) {
                    key.SetValue("Interval",cadence.SelectedIndex);
                    key.SetValue("Threshold",(int)threshold.Value);
                    key.SetValue("Privacy",privacy.Checked ? 1 : 0);
                }
            } catch { status.Text = "无法保存偏好设置，本次运行内仍有效。"; }
        }
        void SetInterval()
        {
            refresh.Stop();
            if (cadence.SelectedIndex <= 0) return;
            refresh.Interval = new [] {0,5,15,30,60}[cadence.SelectedIndex] * 60000;
            refresh.Start();
        }
        string lastAlert;
        void UpdateSummary()
        {
            RenderCards();
            QuotaTip = active == null ? "" :
                (active.Five == "—" ? "" : "  5h " + active.Five) +
                (active.Week == "—" ? "" : (active.Monthly ? "  月 " : "  周 ") + active.Week);
            if (active == null || !active.Loaded || threshold.Value == 0) return;
            var low = new List<string>();
            int value;
            if (Int32.TryParse(active.Five.TrimEnd('%'),out value) && value <= threshold.Value) low.Add("5 小时");
            if (Int32.TryParse(active.Week.TrimEnd('%'),out value) && value <= threshold.Value) low.Add(active.Monthly ? "每月" : "每周");
            var id = active.Key + active.FiveReset + active.WeekReset + String.Join("/",low);
            if (low.Count == 0) lastAlert = null;
            else if (id != lastAlert && Notify != null) {
                Notify(String.Join("、",low) + "额度剩余不超过 " + threshold.Value + "%");
                lastAlert = id;
            }
        }
        Entry Selected() { return list.SelectedItems.Count == 0 ? null : list.SelectedItems[0].Tag as Entry; }
        string AliasPath(Entry item) { return Path.Combine(root,item.Key + ".label"); }
        string Alias(Entry item)
        {
            if (File.Exists(AliasPath(item))) return File.ReadAllText(AliasPath(item));
            return privacy.Checked ? "账号 " + item.Key.Substring(0,Math.Min(6,item.Key.Length)) : item.Email;
        }
        Task Rename()
        {
            var item = Selected();
            if (item == null) throw new InvalidOperationException("请先选择账号。");
            using (var dialog = new Form { Text = "账号备注 · 留空恢复默认", ClientSize = new Size(380,100),
                Font = Font, StartPosition = FormStartPosition.CenterParent, FormBorderStyle = FormBorderStyle.FixedDialog }) {
                var input = new TextBox { Left = 15, Top = 12, Width = 350, MaxLength = 48,
                    Text = File.Exists(AliasPath(item)) ? Alias(item) : "" };
                var ok = new Button { Left = 284, Top = 54, Height = 32, Text = "保存", DialogResult = DialogResult.OK };
                dialog.Controls.AddRange(new Control[] { input,ok });
                dialog.AcceptButton = ok;
                if (dialog.ShowDialog(this) == DialogResult.OK) {
                    if (input.Text.Trim() == "") File.Delete(AliasPath(item));
                    else Write(AliasPath(item),Encoding.UTF8.GetBytes(input.Text.Trim()));
                    list.SelectedItems[0].Text = Alias(item);
                    RenderCards();
                }
            }
            return Task.FromResult(0);
        }
        async Task RemoveSaved()
        {
            var item = Selected();
            if (item == null || item == active) throw new InvalidOperationException("只能移除非当前的已保存账号。");
            if (MessageBox.Show(this,"移除 " + Alias(item) + " 的本机登录副本和备注？再次添加需要登录。","DevDock",
                MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            StopProfile(item.Key);
            File.Delete(Vault(item.Key));
            File.Delete(AliasPath(item));
            await RefreshAll();
        }

        readonly ListView resources = Table("来源","名称","类型");
        readonly TextBox search = new TextBox { Width = 185, Margin = new Padding(4,8,8,0) };
        string project;
        void BuildLibrary()
        {
            resources.Columns[0].Width = 95;
            resources.Columns[1].Width = 420;
            var tools = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 56 };
            tools.Controls.Add(Hint("搜索"));
            tools.Controls.Add(search);
            search.TextChanged += delegate { LoadResources(); };
            Link(tools,"选择项目",delegate {
                using (var folder = new FolderBrowserDialog()) {
                    if (folder.ShowDialog(this) != DialogResult.OK) return;
                    project = folder.SelectedPath;
                    scopeChoice.SelectedIndex = 3;
                    LoadResources();
                }
            });
            Link(tools,"GitHub 同步",delegate { pages[cloud](); });
            Link(tools,"刷新",LoadResources);
            Link(tools,"查看 / 编辑",EditResource);
            Link(tools,"所在目录",delegate {
                if (resources.SelectedItems.Count > 0 && resources.SelectedItems[0].Tag != null)
                    Process.Start("explorer.exe","/select,\"" + resources.SelectedItems[0].Tag + "\"");
            });
            resources.DoubleClick += delegate { EditResource(); };
            var actions = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 56 };
            scopeChoice.Items.AddRange(new [] { "Codex", "共享", "Claude", "项目" });
            scopeChoice.SelectedIndex = 0;
            actions.Controls.Add(Hint("写入位置"));
            actions.Controls.Add(scopeChoice);
            Link(actions,"新建 Skill",delegate { NewResource(true); });
            Link(actions,"新建规则",delegate { NewResource(false); });
            Link(actions,"导入文档",ImportDocument);
            Link(actions,"导出所选文档",ExportDocument);
            library.Controls.AddRange(new Control[] { resources,actions,tools,Heading("资源库    /    Skills 与项目规则") });
        }
        readonly ComboBox scopeChoice = new ComboBox { Width = 100, Margin = new Padding(4,6,4,0), DropDownStyle = ComboBoxStyle.DropDownList };
        string Destination(bool skill)
        {
            string user = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            string dir = new [] { home, Path.Combine(user,".agents"), Path.Combine(user,".claude"), project }[scopeChoice.SelectedIndex];
            if (dir == null) throw new InvalidOperationException("请先选择项目目录。");
            return skill ? Path.Combine(dir,scopeChoice.SelectedIndex == 3 ? @".agents\skills" : "skills") : dir;
        }
        internal static void CreateDocument(string file,byte[] bytes)
        {
            string parent = Path.GetDirectoryName(file);
            for (string part = parent; !String.IsNullOrEmpty(part); part = Path.GetDirectoryName(part))
                if (Directory.Exists(part) && (File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("链接目录只允许查看。");
            Directory.CreateDirectory(parent);
            using (var stream = new FileStream(file,FileMode.CreateNew,FileAccess.Write)) stream.Write(bytes,0,bytes.Length);
        }
        void NewResource(bool skill)
        {
            string dir = Destination(skill);
            using (var dialog = new Form { Text = skill ? "新建 Skill · 输入小写英文、数字或短横线" : "新建规则",
                ClientSize = new Size(450,125), Font = Font, StartPosition = FormStartPosition.CenterParent }) {
                var input = new ComboBox { Left = 14, Top = 15, Width = 416 };
                if (!skill) {
                    input.DropDownStyle = ComboBoxStyle.DropDownList;
                    input.Items.AddRange(new [] {"AGENTS.md","AGENTS.override.md","CLAUDE.md"});
                    input.SelectedIndex = 0;
                }
                var ok = new Button { Text = "创建", Left = 325, Top = 64, Width = 105, Height = 36, DialogResult = DialogResult.OK };
                dialog.Controls.AddRange(new Control[] { input,ok });
                dialog.AcceptButton = ok;
                if (dialog.ShowDialog(this) != DialogResult.OK) return;
                string name = input.Text.Trim();
                if (skill && !System.Text.RegularExpressions.Regex.IsMatch(name,@"^[a-z0-9]+(-[a-z0-9]+)*$"))
                    throw new IOException("Skill 名称格式有误。");
                string file = skill ? Path.Combine(dir,name,"SKILL.md") : Path.Combine(dir,name);
                CreateDocument(file,Encoding.UTF8.GetBytes(skill ? "---\nname: " + name + "\ndescription: 请填写用途和触发条件\n---\n\n# " + name + "\n" : "# 项目规则\n"));
                Locate(file);
                EditResource();
            }
        }
        void Locate(string file)
        {
            search.Clear();
            LoadResources();
            foreach (ListViewItem row in resources.Items)
                if (String.Equals(file,row.Tag as string,StringComparison.OrdinalIgnoreCase)) {
                    row.Selected = true;
                    row.EnsureVisible();
                    break;
                }
        }
        void ImportDocument()
        {
            using (var picker = new OpenFileDialog { Filter = "规则或 Skill 主文档|AGENTS.md;AGENTS.override.md;CLAUDE.md;SKILL.md" }) {
                if (picker.ShowDialog(this) != DialogResult.OK) return;
                var file = new FileInfo(picker.FileName);
                if (file.Length > 2097152) throw new IOException("仅支持 2 MB 以内的 UTF-8 文档。");
                string name = new [] {"AGENTS.md","AGENTS.override.md","CLAUDE.md","SKILL.md"}.Single(n=>String.Equals(n,file.Name,StringComparison.OrdinalIgnoreCase));
                string path = name == "SKILL.md" ? Path.Combine(Destination(true),file.Directory.Name,name) : Path.Combine(Destination(false),name);
                byte[] data = File.ReadAllBytes(file.FullName);
                new UTF8Encoding(false,true).GetString(data);
                if (MessageBox.Show(this,"只导入主文档，不含脚本和附件。请确认内容可信。\n" + path,"DevDock",MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question,MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
                CreateDocument(path,data);
                Locate(path);
            }
        }
        void ExportDocument()
        {
            if (resources.SelectedItems.Count == 0 || resources.SelectedItems[0].Tag == null) throw new IOException("请先选择文档。");
            string path = (string)resources.SelectedItems[0].Tag;
            using (var dialog = new SaveFileDialog { Title = "仅导出 Markdown 主文档到新文件", FileName = Path.GetFileName(path), Filter = "Markdown|*.md" })
                if (dialog.ShowDialog(this) == DialogResult.OK) File.Copy(path,dialog.FileName,false);
        }
        void LoadResources()
        {
            resources.BeginUpdate();
            try {
                resources.Items.Clear();
                var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
                Scope("Codex",home,false);
                Scope("共享",Path.Combine(profile,".agents"),false);
                Scope("Claude",Path.Combine(profile,".claude"),false);
                if (project != null) Scope("项目",project,true);
            } finally { resources.EndUpdate(); }
        }
        void Scope(string label,string dir,bool local)
        {
            foreach (var rule in new [] {"AGENTS.md","AGENTS.override.md","CLAUDE.md"})
                Resource(label,rule,"规则",Path.Combine(dir,rule));
            var skills = Path.Combine(dir,local ? @".agents\skills" : "skills");
            if (!Directory.Exists(skills)) return;
            try {
                foreach (var path in Directory.GetDirectories(skills).OrderBy(x=>x))
                    Resource(label,Path.GetFileName(path),"Skill",Path.Combine(path,"SKILL.md"));
            } catch (Exception e) { resources.Items.Add(label + " · " + e.GetType().Name); }
        }
        void Resource(string label,string name,string kind,string path)
        {
            if (!File.Exists(path) || (label + name + kind).IndexOf(search.Text.Trim(),StringComparison.OrdinalIgnoreCase)<0) return;
            resources.Items.Add(new ListViewItem(new [] { label,name,kind }) { Tag = path, ToolTipText = path });
        }
        internal static bool CanEdit(string path)
        {
            for (var part = path; !String.IsNullOrEmpty(part); part = Path.GetDirectoryName(part))
                if ((File.GetAttributes(part) & FileAttributes.ReparsePoint) != 0) return false;
            return (File.GetAttributes(path) & FileAttributes.ReadOnly) == 0;
        }
        internal static void SaveResource(string path, byte[] original, byte[] next, string history)
        {
            if (!CanEdit(path) || !File.ReadAllBytes(path).SequenceEqual(original))
                throw new InvalidOperationException("文件已变化或为只读，请重新打开。");
            Directory.CreateDirectory(history);
            File.WriteAllBytes(Path.Combine(history,DateTime.Now.ToString("yyyyMMdd-HHmmss-fffffff") + ".md"),original);
            Write(path,next);
        }
        bool editingResource;
        void EditResource()
        {
            if (syncing) { MessageBox.Show(this,"请等待同步结束后再编辑。"); return; }
            if (resources.SelectedItems.Count == 0) return;
            var path = resources.SelectedItems[0].Tag as string;
            if (path == null) return;
            try {
                if (new FileInfo(path).Length > 2097152) throw new IOException("文件超过 2 MB，请使用外部编辑器。");
                string history;
                using (var hash = System.Security.Cryptography.SHA256.Create())
                    history = Path.Combine(root,"history",BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(path))));
                var original = File.ReadAllBytes(path);
                var utf = new UTF8Encoding(false,true);
                var initial = utf.GetString(original).TrimStart('\uFEFF');
                bool editable = CanEdit(path);
                using (var dialog = new Form { Text = path + (editable ? "" : " · 只读"), Font = Font,
                    Size = new Size(860,650), StartPosition = FormStartPosition.CenterParent }) {
                    var editor = new TextBox { Dock = DockStyle.Fill, Multiline = true, AcceptsTab = true, ScrollBars = ScrollBars.Both,
                        WordWrap = false, MaxLength = 2097152, ReadOnly = !editable, Text = initial.Replace("\r\n","\n").Replace("\n","\r\n") };
                    var actions = new FlowLayoutPanel { Dock = DockStyle.Bottom, Height = 55 };
                    bool changed = false;
                    editor.TextChanged += delegate { changed = true; };
                    if (editable) {
                        Link(actions,"备份并保存",delegate {
                            if (changed) {
                                var text = initial.Contains("\r\n") ? editor.Text : editor.Text.Replace("\r\n","\n");
                                if (original.Take(3).SequenceEqual(Encoding.UTF8.GetPreamble())) text = "\uFEFF" + text;
                                SaveResource(path,original,utf.GetBytes(text),history);
                                changed = false;
                            }
                            dialog.Close();
                        });
                        Link(actions,"载入历史版本",delegate {
                            if (!Directory.Exists(history)) throw new IOException("还没有历史版本。");
                            using (var picker = new OpenFileDialog { InitialDirectory = history, Filter = "Markdown|*.md" }) {
                                if (picker.ShowDialog(dialog) == DialogResult.OK && Path.GetDirectoryName(picker.FileName) == history)
                                    editor.Text = File.ReadAllText(picker.FileName,utf).Replace("\r\n","\n").Replace("\n","\r\n");
                            }
                        });
                    }
                    dialog.FormClosing += delegate(object sender, FormClosingEventArgs e) {
                        if (changed && MessageBox.Show(dialog,"放弃未保存的更改？","DevDock",MessageBoxButtons.YesNo,
                            MessageBoxIcon.Question,MessageBoxDefaultButton.Button2) != DialogResult.Yes) e.Cancel = true;
                    };
                    dialog.Controls.AddRange(new Control[] { editor,actions });
                    editingResource=true;
                    try { dialog.ShowDialog(this); } finally { editingResource=false; }
                }
            } catch (Exception e) { MessageBox.Show(this,e.Message,"资源库"); }
        }

        readonly ListView processes = Table("进程","PID","工作集 (MB)");
        readonly Label network = new Label { Dock = DockStyle.Top, Height = 45, AutoEllipsis = true };
        void BuildSystem()
        {
            processes.Columns[0].Width = 350;
            var tools = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 100 };
            Link(tools,"刷新进程",ShowSystem);
            Link(tools,"任务管理器",delegate { Process.Start(Path.Combine(Environment.SystemDirectory,"Taskmgr.exe")); });
            Link(tools,"启动应用",delegate { Process.Start("ms-settings:startupapps"); });
            Link(tools,"存储清理",delegate { Process.Start("ms-settings:storagesense"); });
            foreach (var entry in new [] { "网络控制台|","网络体检|detector","规则|rules","流量|traffic","空间清理|cleaner","设置|settings" }) {
                var fields = entry.Split('|');
                Link(tools,fields[0],delegate { Dashboard("#" + fields[1]); });
            }
            system.Controls.AddRange(new Control[] { processes,tools,network,Heading("系统与网络    /    内存占用") });
        }
        void ShowSystem()
        {
            network.Text = Network;
            var rows = new List<ListViewItem>();
            foreach (var p in Process.GetProcesses()) using (p) {
                try {
                    var bytes = p.WorkingSet64;
                    rows.Add(new ListViewItem(new [] { p.ProcessName,p.Id.ToString(),(bytes/1048576d).ToString("N1") }) { Tag = bytes });
                } catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
            }
            processes.BeginUpdate();
            processes.Items.Clear();
            processes.Items.AddRange(rows.OrderByDescending(x=>(long)x.Tag).ToArray());
            processes.EndUpdate();
        }
    }
}
