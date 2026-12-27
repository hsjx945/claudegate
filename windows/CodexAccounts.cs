using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Diagnostics;
using System.Drawing;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using System.Security.Cryptography;

namespace ClaudeGateTray
{
    internal sealed partial class CodexAccounts : Form
    {
        static CodexAccounts window;
        internal static bool Standalone;
        internal static void RunWorkspace() {
            Standalone=true;
            window=new CodexAccounts();
            Dashboard=section=>Process.Start(new ProcessStartInfo(EngineManager.DashboardUrl()+"/"+section) {UseShellExecute=true});
            Notify=message=>window.status.Text=message;
            Application.Run(window);
        }
        readonly ListView list = new ListView { Dock = DockStyle.Fill, View = View.Details,
            FullRowSelect = true, MultiSelect = false, HideSelection = false };
        readonly Label status = new Label { Dock = DockStyle.Bottom, Height = 46, AutoEllipsis = true };
        readonly FlowLayoutPanel bar = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 52 };
        readonly string root = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DevDock", "Codex");
        readonly string home = Environment.GetEnvironmentVariable("CODEX_HOME") ??
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".codex");
        bool busy;
        Process login;
        readonly Button cancel = new Button { Text = "取消登录", AutoSize = true, Visible = false };

        internal static void StartHidden()
        {
            window = new CodexAccounts();
            if (window.refresh.Enabled) window.RefreshHidden();
        }
        async void RefreshHidden() { await Run(RefreshAll); }

        internal static void Open()
        {
            if (window == null || window.IsDisposed) window = new CodexAccounts();
            if (!window.Visible) window.Show();
            if (window.WindowState == FormWindowState.Minimized) window.WindowState = FormWindowState.Normal;
            window.Activate();
        }

        CodexAccounts(bool query = true)
        {
            BuildWorkspace();
            // The off-screen layout harness must never run saved automations.
            if (!query) { monitor.Stop(); syncTimer.Stop(); refresh.Stop(); }
            Link(bar,"管理",delegate { managing=!managing; RenderCards(); });
            Link(bar,"设置",delegate { prefs.Visible=!prefs.Visible; });
            ActionButton("刷新", RefreshAll);
            ActionButton("添加账号", Add);
            cancel.Click += delegate {
                try { if (login != null && !login.HasExited) login.Kill(); }
                catch (InvalidOperationException) { /* Login has already exited. */ }
            };
            bar.Controls.Add(cancel);
            cancel.VisibleChanged+=delegate { AlignHeader(); };
            if (query) Shown += async delegate { StartDashboard(); await Run(RefreshAll); };
            FormClosing += delegate(object sender, FormClosingEventArgs e) {
                if (e.CloseReason == CloseReason.UserClosing) {
                    if (Standalone) {
                        if (Processing) { e.Cancel=true; status.Text="正在运行任务，请稍后关闭。"; }
                        return;
                    }
                    e.Cancel = true; Hide();
                }
            };
        }

        void ActionButton(string label, Func<Task> action)
        {
            var b = Command(label, label == "添加账号");
            b.Click += async delegate { await Run(action); };
            bar.Controls.Add(b);
        }

        async Task Run(Func<Task> action)
        {
            if (busy) return;
            if (monitoring || configuring) { status.Text="自动化正在核对账号或运行任务，稍后重试。"; return; }
            busy = true;
            foreach (Control c in bar.Controls) if (c != cancel) c.Enabled = false;
            try { Directory.CreateDirectory(root); await action(); }
            catch (InvalidOperationException ex) { status.Text = ex.Message; }
            catch (Exception ex) { status.Text = "操作失败，请检查本地目录和 Codex CLI。 " + ex.GetType().Name; }
            finally {
                busy = false;
                foreach (Control c in bar.Controls) c.Enabled = true;
            }
        }

        static string Cli()
        {
            foreach (var path in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) {
                if (!Path.IsPathRooted(path)) continue;
                var exe = Path.Combine(path, "codex.exe");
                if (File.Exists(exe)) return exe;
            }
            var bin = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenAI", "Codex", "bin");
            if (Directory.Exists(bin)) {
                var exe = Directory.GetFiles(bin, "codex.exe", SearchOption.AllDirectories)
                    .OrderByDescending(File.GetLastWriteTimeUtc).FirstOrDefault();
                if (exe != null) return exe;
            }
            throw new InvalidOperationException("未找到 Codex CLI，请先安装 Codex。");
        }

        static Process Start(string dir, string args, string workingDirectory = null)
        {
            var info = new ProcessStartInfo(Cli(), args) {
                UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = workingDirectory ?? dir,
                RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8
            };
            info.EnvironmentVariables["CODEX_HOME"] = dir;
            var p = Process.Start(info);
            p.BeginErrorReadLine();
            // Isolate any .NET Framework console encoding preamble from the first JSON frame.
            if (args.StartsWith("app-server")) Send(p, "");
            return p;
        }

        static void Send(Process p, string message)
        {
            var bytes = Encoding.UTF8.GetBytes(message + "\n");
            var stream = p.StandardInput.BaseStream;
            stream.Write(bytes, 0, bytes.Length);
            stream.Flush();
        }

        static async Task<Dictionary<string,object>> Rpc(Process p, int id, string method, object args)
        {
            var json = new JavaScriptSerializer();
            Send(p, json.Serialize(new { id, method, @params = args }));
            var timeout = Task.Delay(25000);
            while (true) {
                var read = p.StandardOutput.ReadLineAsync();
                if (await Task.WhenAny(read, timeout) != read) throw new TimeoutException();
                var line = await read;
                if (line == null) throw new IOException();
                var msg = json.Deserialize<Dictionary<string,object>>(line);
                if (!msg.ContainsKey("id") || Convert.ToString(msg["id"]) != id.ToString()) continue;
                if (!msg.ContainsKey("result")) throw new IOException();
                return (Dictionary<string,object>)msg["result"];
            }
        }

        internal sealed class Entry
        {
            internal string Email, Plan, Key, Five = "—", Week = "—";
            internal bool Loaded, Monthly, Restricted;
            internal long ShortEnd, LongEnd;
            internal string FiveReset, WeekReset, Updated;
        }

        static string Auth(string dir) { return Path.Combine(dir, "auth.json"); }
        static string Key(string dir, string email)
        {
            var auth = new JavaScriptSerializer().Deserialize<Dictionary<string,object>>(File.ReadAllText(Auth(dir)));
            var tokens = (Dictionary<string,object>)auth["tokens"];
            var id = Convert.ToString(tokens["account_id"]);
            if (String.IsNullOrWhiteSpace(id) || String.IsNullOrWhiteSpace(email)) throw new InvalidDataException();
            using (var hash = SHA256.Create())
                return BitConverter.ToString(hash.ComputeHash(Encoding.UTF8.GetBytes(email.ToLowerInvariant() + "\n" + id))).Replace("-", "");
        }

        internal static async Task<Entry> Inspect(string dir, bool quota)
        {
            using (var p = Start(dir, "app-server --stdio")) {
                try {
                    await Rpc(p, 0, "initialize", new { clientInfo = new { name = "devdock", version = "0.2.0" } });
                    Send(p, "{\"method\":\"initialized\"}");
                    var a = (Dictionary<string,object>)(await Rpc(p, 1, "account/read", new { refreshToken = false }))["account"];
                    var e = new Entry { Email = (string)a["email"], Plan = Convert.ToString(a["planType"]) };
                    e.Key = Key(dir, e.Email);
                    if (!quota) return e;
                    try {
                        var limits = (Dictionary<string,object>)(await Rpc(p, 2, "account/rateLimits/read", new {}))["rateLimits"];
                        object flag;
                        e.Restricted = (limits.TryGetValue("spendControlReached",out flag) && Object.Equals(flag,true))
                            || (limits.TryGetValue("rateLimitReachedType",out flag) && flag != null)
                            || (limits.TryGetValue("individualLimit",out flag) && flag != null);
                        foreach (var name in new [] { "primary", "secondary" }) {
                            if (!limits.ContainsKey(name) || limits[name] == null) continue;
                            var w = (Dictionary<string,object>)limits[name];
                            if (w["usedPercent"] == null) { e.Restricted = true; continue; }
                            double used = Convert.ToDouble(w["usedPercent"]);
                            if (Double.IsNaN(used) || used < 0 || used > 100) { e.Restricted = true; continue; }
                            string text = (100 - used).ToString("0") + "%";
                            int minutes = Convert.ToInt32(w["windowDurationMins"]);
                            object reset;
                            string when = w.TryGetValue("resetsAt", out reset) && reset != null
                                ? new DateTime(1970,1,1,0,0,0,DateTimeKind.Utc).AddSeconds(Convert.ToDouble(reset)).ToLocalTime().ToString("MM/dd HH:mm") : "";
                            if (minutes == 300) { e.Five = text; e.FiveReset = when; e.ShortEnd = Convert.ToInt64(reset); }
                            if (minutes >= 8640 && minutes <= 11520) { e.Monthly = false; e.Week = text; e.WeekReset = when; e.LongEnd = Convert.ToInt64(reset); }
                            if (minutes == 43200 && e.Week == "—") { e.Monthly = true; e.Week = text; e.WeekReset = when; e.LongEnd = Convert.ToInt64(reset); }
                        }
                        e.Loaded = e.Five != "—" || e.Week != "—";
                    } catch (Exception) { e.Loaded = false; }
                    return e;
                } finally { if (!p.HasExited) { p.Kill(); p.WaitForExit(); } }
            }
        }

        string Vault(string key) { return Path.Combine(root, key + ".dpapi"); }
        internal static void Write(string path, byte[] bytes)
        {
            string temp = path + "." + Guid.NewGuid().ToString("N");
            try {
                File.WriteAllBytes(temp, bytes);
                if (File.Exists(path)) File.Replace(temp, path, null);
                else File.Move(temp, path);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
        }
        void Save(string key, byte[] data)
        {
            Write(Vault(key), ProtectedData.Protect(data, null, DataProtectionScope.CurrentUser));
        }
        string Scratch()
        {
            string dir = Path.Combine(root, Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(dir);
            return dir;
        }
        async Task<Entry> Saved(string key, bool quota)
        {
            string dir = Scratch();
            try {
                Write(Auth(dir), ProtectedData.Unprotect(File.ReadAllBytes(Vault(key)), null, DataProtectionScope.CurrentUser));
                var item = await Inspect(dir, quota);
                if (item.Key != key) throw new InvalidOperationException("账号身份不一致，已停止。");
                Save(key, File.ReadAllBytes(Auth(dir)));
                return item;
            } finally { Clean(dir); }
        }
        static void Clean(string dir)
        {
            File.Delete(Auth(dir));
            try { Directory.Delete(dir, true); } catch (IOException) {}
        }
        void Row(Entry item, bool current)
        {
            var row = list.Items.Add(new ListViewItem(new [] { Alias(item), item.Plan,
                item.Five + "   " + item.FiveReset, (item.Monthly ? "月 " : "") + item.Week + "   " + item.WeekReset,
                (current ? "当前" : "已保存") + (item.Loaded ? "" : " · 未知") }));
            row.Tag = item;
            item.Updated = DateTime.Now.ToString("HH:mm");
            row.ToolTipText = privacy.Checked ? "" : item.Email;
            if (current) { row.ForeColor = accent; row.BackColor = Color.FromArgb(232,248,244); }
        }
        Entry active;
        async Task RefreshAll()
        {
            var selected = Selected();
            var items = new List<Entry>();
            Entry live = null;
            bool failed = false;
            status.Text = "正在查询 Codex 额度…";
            if (File.Exists(Auth(home))) {
                try {
                    live = await Inspect(home, true);
                    items.Add(live);
                    active = live;
                    cards.Invalidate();
                    status.Text = "当前账号已更新，正在读取已保存的账号…";
                }
                catch { failed = true; }
            }
            foreach (var file in Directory.GetFiles(root, "*.dpapi")) {
                var key = Path.GetFileNameWithoutExtension(file);
                if (live != null && key == live.Key) continue;
                if (failed) continue;
                try { items.Add(await Saved(key, true)); }
                catch { items.Add(new Entry { Email = "读取失败 · " + key.Substring(0, Math.Min(8,key.Length)), Key = key }); }
            }
            active = live;
            list.BeginUpdate();
            try {
                list.Items.Clear();
                foreach (var item in items) {
                    Row(item, item == active);
                    if (selected != null && selected.Key == item.Key) list.Items[list.Items.Count-1].Selected = true;
                }
            } finally { list.EndUpdate(); }
            UpdateSummary();
            status.Text = failed ? "无法核对当前身份，已暂停读取其他账号。请检查 Codex 登录和 CLI 后刷新。" :
                DateTime.Now.ToString("HH:mm") + " 更新    ·    时间为本地重置时间    ·    切换前请保存任务并退出 ChatGPT 和 Codex。";
        }
        async Task LinkCurrent()
        {
            if (active == null || !File.Exists(Auth(home))) throw new InvalidOperationException("尚未确认当前账号。");
            var source = File.ReadAllBytes(Auth(home));
            var checkedAccount = await Inspect(home,false);
            if (checkedAccount.Key != active.Key || !source.SequenceEqual(File.ReadAllBytes(Auth(home))))
                throw new InvalidOperationException("登录已变化，请刷新后重试。");
            Save(active.Key,source);
            status.Text = "已在本机加密保存当前登录。";
        }
        Task Add() { return Add(null); }
        async Task Add(Entry replacing)
        {
            string dir = Scratch();
            try {
                status.Text = "请在浏览器中登录要添加的 Codex 账号。";
                using (login = Start(dir, "login -c cli_auth_credentials_store=\\\"file\\\"")) {
                    cancel.Visible = true;
                    login.BeginOutputReadLine();
                    if (!await Task.Run(() => login.WaitForExit(600000))) login.Kill();
                    login.WaitForExit();
                    if (login.ExitCode != 0) throw new InvalidOperationException("登录已取消或未完成。");
                }
                var item = await Inspect(dir, false);
                if (replacing!=null && replacing.Key!=item.Key) throw new InvalidOperationException("登录账号与所选账号不匹配。");
                if (active != null && item.Key == active.Key) throw new InvalidOperationException("已是当前账号，请选择其他账号。");
                Save(item.Key, File.ReadAllBytes(Auth(dir)));
            } finally { login = null; cancel.Visible = false; Clean(dir); }
            await RefreshAll();
        }
        static void CheckClosed()
        {
            foreach (var name in new [] { "ChatGPT", "Codex" })
                foreach (var proc in Process.GetProcessesByName(name))
                    using (proc) if (!proc.HasExited)
                        throw new InvalidOperationException("请先退出 ChatGPT 和 Codex（包括命令行会话），再点击切换。");
        }
        internal static async Task ReplaceVerified(string path, byte[] before, byte[] next, Func<Task<bool>> verify)
        {
            if (before == null ? File.Exists(path) : !File.ReadAllBytes(path).SequenceEqual(before))
                throw new InvalidOperationException("当前登录已变化，请刷新后重试。");
            Write(path, next);
            try {
                if (!await verify()) throw new InvalidDataException();
            } catch {
                // Never undo a concurrent login or refresh performed by a different client.
                if (!File.Exists(path) || !File.ReadAllBytes(path).SequenceEqual(next))
                    throw new InvalidOperationException("核对期间登录已被外部更新，已保留最新状态，请刷新。");
                if (before == null) File.Delete(path); else Write(path, before);
                throw new InvalidOperationException("新账号核对失败，已恢复原登录。");
            }
        }
        async Task Switch()
        {
            var target = list.SelectedItems.Count == 1 ? list.SelectedItems[0].Tag as Entry : null;
            if (target == null || target.Plan == null || (active != null && target.Key == active.Key))
                throw new InvalidOperationException("请选择另一个已保存的账号。");
            CheckClosed();
            if (MessageBox.Show(this, "确认将 Codex 切换到 " + Alias(target) + "？", "DevDock", MessageBoxButtons.YesNo,
                MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            status.Text = "正在核对账号…";
            Directory.CreateDirectory(home);
            byte[] before = null;
            if (File.Exists(Auth(home))) {
                before = File.ReadAllBytes(Auth(home));
                var current = await Inspect(home, false);
                if (active == null || current.Key != active.Key || !File.ReadAllBytes(Auth(home)).SequenceEqual(before)) throw new InvalidOperationException("当前账号已变化，请刷新。");
                Save(current.Key, before);
            }
            await Saved(target.Key, false);
            byte[] next = ProtectedData.Unprotect(File.ReadAllBytes(Vault(target.Key)), null, DataProtectionScope.CurrentUser);
            CheckClosed();
            await ReplaceVerified(Auth(home), before, next, async () => (await Inspect(home, false)).Key == target.Key);
            await RefreshAll();
            status.Text = "已切换到 " + Alias(target) + "，现在可以重新打开 Codex。";
        }
    }
}
