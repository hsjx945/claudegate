using System;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Collections.Generic;
using System.Web.Script.Serialization;
using Map = System.Collections.Generic.Dictionary<string,object>;

namespace ClaudeGateTray
{
    internal sealed class UsageReport
    {
        internal sealed class Event
        {
            public DateTime Time;
            public string Model, Id, Session;
            public long Total, Cached, Output;
        }
        internal readonly List<Event> Events = new List<Event>();
        internal int Skipped;
        readonly HashSet<string> ids = new HashSet<string>();
        readonly JavaScriptSerializer parser = new JavaScriptSerializer();
        static object Field(Map obj,string key)
        {
            object value;
            return obj != null && obj.TryGetValue(key,out value) ? value : null;
        }
        internal static UsageReport Scan(string home,DateTime now)
        {
            var report = new UsageReport();
            foreach (var name in new [] {"sessions","archived_sessions"}) {
                var dir = Path.Combine(home,name);
                if (!Directory.Exists(dir)) continue;
                foreach (var file in Directory.EnumerateFiles(dir,"*.jsonl",SearchOption.AllDirectories)) {
                    try {
                        if (File.GetLastWriteTime(file) >= now.Date.AddDays(-29))
                            report.ReadFile(file, now);
                    } catch (IOException) { report.Skipped++; }
                      catch (UnauthorizedAccessException) { report.Skipped++; }
                }
            }
            return report;
        }
        void ReadFile(string file,DateTime now)
        {
            string model = "未标注", session = Path.GetFileNameWithoutExtension(file);
            long previous = 0;
            bool modern = false;
            using (var stream = new FileStream(file,FileMode.Open,FileAccess.Read,FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(stream)) {
                string line;
                while ((line = reader.ReadLine()) != null) {
                    if (line.Length > 2097152 || !(line.Contains("\"token_usage_record\"") || line.Contains("\"turn_context\"") ||
                        line.Contains("\"token_count\"") || line.Contains("\"session_meta\""))) continue;
                    try {
                        var obj = parser.Deserialize<Map>(line);
                        var type = Field(obj,"type") as string;
                        var data = Field(obj,"payload") as Map;
                        if (type == "turn_context") { model = Field(data,"model") as string ?? model; continue; }
                        if (type == "session_meta") { session = Field(data,"id") as string ?? session; continue; }
                        Map usage;
                        string id;
                        long total;
                        if (type == "token_usage_record") {
                            usage = Field(data,"usage") as Map;
                            id = Field(data,"response_id") as string;
                            if (String.IsNullOrEmpty(id) || usage == null) { Skipped++; continue; }
                            total = Convert.ToInt64(Field(usage,"total_tokens") ??
                                (Convert.ToInt64(Field(usage,"input_tokens")) + Convert.ToInt64(Field(usage,"output_tokens"))));
                            modern = true;
                        } else if (!modern && type == "event_msg" && (string)Field(data,"type") == "token_count") {
                            var info = Field(data,"info") as Map;
                            if (info == null) continue;
                            var cumulative = Convert.ToInt64(Field(Field(info,"total_token_usage") as Map,"total_tokens"));
                            if (cumulative == previous) continue;
                            usage = Field(info,"last_token_usage") as Map;
                            total = Convert.ToInt64(Field(usage,"total_tokens") ?? (cumulative >= previous ? cumulative-previous : cumulative));
                            previous = cumulative;
                            id = session + "/" + cumulative + "/" + Field(obj,"timestamp");
                        } else continue;
                        DateTime time;
                        if (total < 0 || !DateTime.TryParse(Field(obj,"timestamp") as string,out time)) { Skipped++; continue; }
                        if (time < now.Date.AddDays(-29) || time > now || !ids.Add(id)) continue;
                        Events.Add(new Event { Time = time, Model = Field(data,"model") as string ?? model, Id = id,
                            Session = session, Total = total, Cached = Convert.ToInt64(Field(usage,"cached_input_tokens")),
                            Output = Convert.ToInt64(Field(usage,"output_tokens")) });
                    } catch (Exception e) {
                        if (!(e is ArgumentException || e is InvalidOperationException || e is FormatException ||
                              e is OverflowException || e is InvalidCastException)) throw;
                        Skipped++;
                    }
                }
            }
        }
    }
    internal sealed partial class CodexAccounts
    {
        readonly ListView usageRows = Table("分组","总 Token","缓存输入","输出","会话数");
        readonly Label totals = Heading("本机 Token 用量");
        readonly ComboBox group = new ComboBox { Width = 125, DropDownStyle = ComboBoxStyle.DropDownList };
        readonly ComboBox period = new ComboBox { Width = 125, DropDownStyle = ComboBoxStyle.DropDownList };
        readonly Label notes = new Label { Dock = DockStyle.Bottom, Height = 44 };
        UsageReport report;
        bool scanning;
        void BuildUsage()
        {
            var tools = new FlowLayoutPanel { Dock = DockStyle.Top, Height = 55 };
            group.Items.AddRange(new [] { "按模型","按日期","按会话" });
            period.Items.AddRange(new [] { "今天","近 7 天","近 30 天" });
            group.SelectedIndex = 0;
            period.SelectedIndex = 2;
            group.SelectedIndexChanged += delegate { RenderUsage(); };
            period.SelectedIndexChanged += delegate { RenderUsage(); };
            tools.Controls.AddRange(new Control[] { group,period });
            Link(tools,"重新统计",async delegate { await ReadUsage(); });
            usageRows.Columns[0].Width = 225;
            usageRows.Columns[4].Width = 90;
            usage.Controls.AddRange(new Control[] { usageRows,tools,totals,notes });
        }
        async Task ReadUsage()
        {
            if (scanning) return;
            scanning = true;
            notes.Text = "正在统计本机 Codex 会话…";
            try {
                report = await Task.Run(()=>UsageReport.Scan(home,DateTime.Now));
                RenderUsage();
            } catch (Exception e) { notes.Text = "无法完成统计 · " + e.GetType().Name; }
            finally { scanning = false; }
        }
        void RenderUsage()
        {
            if (report == null) return;
            int days = new [] { 1,7,30 }[period.SelectedIndex];
            var events = report.Events.Where(x=>x.Time >= DateTime.Today.AddDays(1-days)).ToList();
            totals.Text = "今天  " + report.Events.Where(x=>x.Time.Date == DateTime.Today).Sum(x=>x.Total).ToString("N0")
                + "      /      近 30 天  " + report.Events.Sum(x=>x.Total).ToString("N0") + " Token";
            usageRows.BeginUpdate();
            usageRows.Items.Clear();
            var groups = events.GroupBy(x=>group.SelectedIndex == 0 ? x.Model : group.SelectedIndex == 1 ?
                x.Time.ToString("yyyy-MM-dd") : x.Session);
            foreach (var g in group.SelectedIndex == 1 ? groups.OrderByDescending(g=>g.Key) : groups.OrderByDescending(g=>g.Sum(x=>x.Total))) {
                usageRows.Items.Add(new ListViewItem(new [] { g.Key,g.Sum(x=>x.Total).ToString("N0"),g.Sum(x=>x.Cached).ToString("N0"),
                    g.Sum(x=>x.Output).ToString("N0"),g.Select(x=>x.Session).Distinct().Count().ToString() }) { ToolTipText = g.Key });
            }
            usageRows.EndUpdate();
            notes.Text = period.Text + "合计 " + events.Sum(x=>x.Total).ToString("N0") + " Token    ·    本机所有账号，旧日志可能缺少细分数据    ·    跳过异常 " + report.Skipped;
        }
    }
}
