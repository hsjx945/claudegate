using System;
using System.IO;
using System.Linq;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Collections.Generic;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace ClaudeGateTray
{
    internal sealed partial class CodexAccounts
    {
        readonly Dictionary<Panel,Action> pages=new Dictionary<Panel,Action>();
        readonly FlowLayoutPanel prefs=new FlowLayoutPanel { Dock=DockStyle.Bottom,Height=48,Visible=false };
        readonly FlowLayoutPanel cards=new FlowLayoutPanel { Dock=DockStyle.Fill,FlowDirection=FlowDirection.TopDown,WrapContents=false,AutoScroll=true };
        bool managing, dark, embedded;
        int webOffset=68;
        WebView2 web;
        Color canvas { get { return dark ? Color.FromArgb(16,20,25) : Color.FromArgb(245,247,249); } }
        Color surface { get { return dark ? Color.FromArgb(25,31,39) : Color.White; } }
        Color labelInk { get { return dark ? Color.FromArgb(230,237,243) : ink; } }
        Color muted { get { return dark ? Color.FromArgb(139,155,180) : Color.FromArgb(100,116,139); } }
        Color lineColor { get { return dark ? Color.FromArgb(43,53,64) : Color.FromArgb(225,230,235); } }
        Color primary { get { return dark ? Color.FromArgb(100,214,198) : accent; } }

        async void StartDashboard() {
            try {
                string origin=EngineManager.DashboardUrl();
                web=new WebView2 { Dock=DockStyle.Fill,DefaultBackgroundColor=canvas };
                Controls.Add(web); web.SendToBack();
                var env=await CoreWebView2Environment.CreateAsync(null,Path.Combine(root,"WebView"));
                await web.EnsureCoreWebView2Async(env);
                var view=web.CoreWebView2;
                view.Settings.AreHostObjectsAllowed=false;
                view.Settings.AreDefaultContextMenusEnabled=false;
                view.Settings.IsZoomControlEnabled=false;
                view.NavigationStarting+=delegate(object sender,CoreWebView2NavigationStartingEventArgs e) {
                    if (!e.Uri.StartsWith(origin+"/",StringComparison.Ordinal)) e.Cancel=true;
                };
                view.NewWindowRequested+=delegate(object sender,CoreWebView2NewWindowRequestedEventArgs e) { e.Handled=true; };
                view.WebMessageReceived+=delegate(object sender,CoreWebView2WebMessageReceivedEventArgs e) {
                    if (!e.Source.StartsWith(origin+"/",StringComparison.Ordinal)) return;
                    try {
                        var msg=Serializer().Deserialize<Dictionary<string,object>>(e.WebMessageAsJson);
                        var tab=msg["tab"] as string;
                        var top=Math.Min(240,Math.Max(44,Convert.ToInt32(msg["top"])));
                        bool settings=Object.Equals(msg["settings"],true);
                        bool repaint=dark!=Object.Equals(msg["dark"],true);
                        dark=Object.Equals(msg["dark"],true);
                        if (!embedded) {
                            rail.Visible=false; body.Dock=DockStyle.None; embedded=true;
                            Resize+=delegate { LayoutBody(); };
                        }
                        webOffset=top; LayoutBody();
                        if (repaint) ApplyTheme();
                        body.Visible=tab=="codex" || tab=="library";
                        if (body.Visible) {
                            body.BringToFront();
                            Panel panel=tab=="library"?library:settings?automation:accounts;
                            if (!panel.Visible) pages[panel]();
                        }
                    } catch (Exception) { Fallback(); }
                };
                view.ProcessFailed+=delegate { Fallback(); };
                await view.AddScriptToExecuteOnDocumentCreatedAsync(
                    "if(window===top && location.origin==='"+origin+"'){window.hasCodexPanel=true;window.webkit={messageHandlers:{nativeTab:{postMessage:m=>chrome.webview.postMessage(m)}}};}");
                int attempts=0;
                view.NavigationCompleted+=async delegate(object sender,CoreWebView2NavigationCompletedEventArgs e) {
                    if (!e.IsSuccess && attempts++<5) {
                        await Task.Delay(1400);
                        if (!IsDisposed && web!=null && !web.IsDisposed) view.Navigate(origin+"/#codex");
                    } else if (!e.IsSuccess) Fallback();
                };
                view.Navigate(origin+"/#codex");
            } catch(Exception error) { Console.WriteLine(error.GetType().Name+" "+error.Message); Fallback(); }
        }
        void LayoutBody() {
            if (!embedded) return;
            int width=Math.Min(ClientSize.Width,1220);
            body.SetBounds((ClientSize.Width-width)/2,webOffset,width,Math.Max(10,ClientSize.Height-webOffset));
        }
        void Fallback() {
            if (IsDisposed) return;
            embedded=false;
            if (web!=null) web.Visible=false;
            rail.Visible=true; body.Dock=DockStyle.Fill; body.Visible=true;
            pages[accounts]();
        }
        void ApplyTheme() {
            body.BackColor=canvas;
            foreach (Panel p in pages.Keys) {
                p.BackColor=canvas; p.ForeColor=labelInk;
                foreach (var child in p.Controls.OfType<Label>()) child.ForeColor=labelInk;
            }
            status.ForeColor=muted;
            summary.ForeColor=labelInk;
            RenderCards();
        }
        void AddBackLinks() {
            foreach(var pane in new []{usage,cloud,automation,system}) {
                Panel section=pane;
                var back=Command(section==cloud?"返回资源库":"返回账号");
                back.Anchor=AnchorStyles.Top|AnchorStyles.Right;
                back.Location=new Point(section.Width-back.PreferredSize.Width-15,12);
                back.Click+=delegate {
                    if ((section==automation || section==system) && embedded) { web.ExecuteScriptAsync("switchTab('codex')"); return; }
                    pages[section==cloud?library:accounts]();
                };
                section.Controls.Add(back); back.BringToFront();
                if (section==automation) {
                    var windows=Command("Windows 进程与启动");
                    windows.Anchor=AnchorStyles.Top|AnchorStyles.Right;
                    windows.Location=new Point(back.Left-windows.PreferredSize.Width-10,12);
                    windows.Click+=delegate { pages[system](); };
                    section.Controls.Add(windows); windows.BringToFront();
                }
            }
            ApplyTheme();
        }
        static GraphicsPath Shape(Rectangle rect,int radius) {
            int d=radius*2;
            var p=new GraphicsPath();
            p.AddArc(rect.X,rect.Y,d,d,180,90);
            p.AddArc(rect.Right-d,rect.Y,d,d,270,90);
            p.AddArc(rect.Right-d,rect.Bottom-d,d,d,0,90);
            p.AddArc(rect.X,rect.Bottom-d,d,d,90,90);
            p.CloseFigure(); return p;
        }
        static void Round(Graphics g,Rectangle rect,int radius,Color bg,Color border) {
            using(var shape=Shape(rect,radius))
            using(var brush=new SolidBrush(bg))
            using(var pen=new Pen(border)) { g.FillPath(brush,shape); g.DrawPath(pen,shape); }
        }
        static void TextAt(Graphics g,string text,int x,int y,int width,int height,Color color,float size,bool bold=false,bool right=false) {
            using(var font=new Font("Microsoft YaHei UI",size,bold?FontStyle.Bold:FontStyle.Regular,GraphicsUnit.Pixel))
                TextRenderer.DrawText(g,text??"",font,new Rectangle(x,y,Math.Max(1,width),height),color,
                    TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine|TextFormatFlags.EndEllipsis|TextFormatFlags.NoPrefix|
                    (right?TextFormatFlags.Right:TextFormatFlags.Left));
        }
        void Meter(Graphics g,int x,int y,int w,string name,string value,string reset) {
            int n;
            if(!Int32.TryParse(value.TrimEnd('%'),out n)) return;
            Color tone=n<=10?(dark?Color.Salmon:Color.FromArgb(220,38,38)):n<=25?(dark?Color.Gold:Color.FromArgb(180,83,9)):
                (dark?Color.MediumAquamarine:Color.FromArgb(4,120,87));
            TextAt(g,name,x,y,65,22,labelInk,14);
            int width=w-250;
            Round(g,new Rectangle(x+65,y+7,width,8),4,lineColor,lineColor);
            if (n>0) Round(g,new Rectangle(x+65,y+7,Math.Max(8,width*n/100),8),4,tone,tone);
            TextAt(g,value,x+width+70,y,52,22,tone,14,true,true);
            TextAt(g,String.IsNullOrEmpty(reset)?"重置时间未知":reset+" 重置",x+width+124,y,126,22,muted,13,false,true);
        }
        sealed class GateButton:Button {
            internal bool Primary;
            bool hover;
            protected override void OnMouseEnter(EventArgs e) { base.OnMouseEnter(e); hover=true; Invalidate(); }
            protected override void OnMouseLeave(EventArgs e) { base.OnMouseLeave(e); hover=false; Invalidate(); }
            protected override void OnPaint(PaintEventArgs e) {
                var g=e.Graphics;
                g.SmoothingMode=SmoothingMode.AntiAlias;
                g.Clear(Parent==null?Color.White:Parent.BackColor);
                bool active=hover && Enabled;
                bool night=Parent!=null && Parent.BackColor.GetBrightness()<0.3;
                var accentColor=night?Color.FromArgb(100,214,198):accent;
                Color fill=Primary?(active?Color.FromArgb(16,87,79):accent):(night?Color.FromArgb(25,31,39):Color.White);
                Color border=Primary?fill:active?accentColor:night?Color.FromArgb(51,65,85):Color.FromArgb(209,213,219);
                Round(g,new Rectangle(1,1,Width-3,Height-3),9,fill,border);
                Color color=!Enabled?Color.Gray:Primary?Color.White:active?accentColor:night?Color.White:ink;
                TextRenderer.DrawText(g,Text,Font,ClientRectangle,color,TextFormatFlags.HorizontalCenter|TextFormatFlags.VerticalCenter|TextFormatFlags.SingleLine);
                if (Focused && ShowFocusCues) ControlPaint.DrawFocusRectangle(g,Rectangle.Inflate(ClientRectangle,-5,-5));
            }
        }
        sealed class CardPanel:Panel { public CardPanel() { DoubleBuffered=true; ResizeRedraw=true; } }
        void BuildCards() {
            body.Padding=new Padding(24,16,24,12);
            var header=new Panel { Dock=DockStyle.Top,Height=76 };
            summary.Dock=DockStyle.Fill; summary.Font=new Font(Font.FontFamily,24,FontStyle.Bold,GraphicsUnit.Pixel);
            bar.Dock=DockStyle.Right; bar.Width=440; bar.Padding=new Padding(0,14,0,0); bar.WrapContents=false;
            bar.SizeChanged+=delegate { AlignHeader(); };
            bar.ControlAdded+=delegate { AlignHeader(); };
            header.Controls.AddRange(new Control[]{summary,bar});
            var details=Command("本机 Token 用量与分析   ›");
            details.Dock=DockStyle.Bottom; details.Height=45;
            details.Click+=delegate { pages[usage](); };
            accounts.Controls.AddRange(new Control[]{cards,header,details,prefs,status});
            list.Visible=false;
            accounts.Controls.Add(list);
            var handle=list.Handle;
            cards.Resize+=delegate {
                foreach(Control c in cards.Controls) c.Width=Math.Max(760,cards.ClientSize.Width-20);
            };
            status.TextAlign=ContentAlignment.MiddleLeft;
            status.ForeColor=muted;
            summary.Paint+=delegate(object sender,PaintEventArgs e) {
                var g=e.Graphics;
                g.SmoothingMode=SmoothingMode.AntiAlias;
                int x=managing?119:145;
                Round(g,new Rectangle(x,27,36,23),11,dark?lineColor:Color.FromArgb(228,243,239),Color.Transparent);
                TextAt(g,list.Items.Count.ToString(),x+10,27,24,23,primary,12,true);
            };
        }
        void AlignHeader() {
            int width=bar.Controls.Cast<Control>().Where(c=>c!=cancel || c.Visible).Sum(c=>c.PreferredSize.Width+c.Margin.Horizontal);
            bar.Padding=new Padding(Math.Max(0,bar.ClientSize.Width-width-15),17,0,0);
        }
        void SelectAccount(ListViewItem row) {
            if (row.ListView!=list) return;
            row.Selected=true;
            row.Focused=true;
        }
        void RenderCards() {
            cards.SuspendLayout();
            while(cards.Controls.Count>0) cards.Controls[0].Dispose();
            summary.Text=managing?"管理账号":"Codex 账号"; summary.Invalidate();
            if (bar.Controls.Count>1) bar.Controls[0].Text=managing?"完成":"管理";
            AlignHeader();
            if (list.Items.Count==0) cards.Controls.Add(Hint(busy?"正在读取账号和额度…":"暂无账号，点击「添加账号」登录。"));
            foreach (ListViewItem row in list.Items) {
                var item=(Entry)row.Tag;
                bool current=item==active;
                string name=Alias(item);
                var card=new CardPanel { Width=Math.Max(760,cards.ClientSize.Width-20),Height=147,
                    Margin=new Padding(1,1,1,15), BackColor=canvas,AccessibleName=name };
                card.Paint+=delegate(object sender,PaintEventArgs e) {
                    var g=e.Graphics; g.SmoothingMode=SmoothingMode.AntiAlias;
                    int width=card.Width;
                    Round(g,new Rectangle(1,1,width-3,143),14,surface,current?primary:lineColor);
                    using(var brush=new SolidBrush(current?primary:muted)) g.FillEllipse(brush,21,30,26,26);
                    using(var brush=new SolidBrush(surface)) { g.FillEllipse(brush,30,34,8,8); g.FillEllipse(brush,26,44,16,10); }
                    int w=Math.Min(494,width-375),x=width-w-22;
                    TextAt(g,name,56,19,x-138,24,labelInk,15,true);
                    string plan=(item.Plan??"未知").ToUpperInvariant();
                    int tw=Math.Min(130,Math.Max(56,plan.Length*10+22));
                    Round(g,new Rectangle(58,49,tw,22),7,dark?lineColor:Color.FromArgb(235,241,252),Color.Transparent);
                    TextAt(g,plan,64,49,tw-8,22,dark?labelInk:Color.FromArgb(50,86,148),12,true);
                    if (current) {
                        Round(g,new Rectangle(66+tw,49,48,22),7,dark?lineColor:Color.FromArgb(226,245,238),Color.Transparent);
                        TextAt(g,"当前",75+tw,49,40,22,primary,12,true);
                    }
                    TextAt(g,item.Updated,tw+(current?122:68),49,65,22,muted,13);
                    if(item.Loaded) {
                        if (item.Five!="—") Meter(g,x,item.Week=="—"?34:17,w,"5 小时",item.Five,item.FiveReset);
                        Meter(g,x,item.Five=="—"?34:51,w,item.Monthly?"30 天":"每周",item.Week,item.WeekReset);
                    } else TextAt(g,"额度暂不可用",x,32,w,24,muted,14);
                    using(var pen=new Pen(lineColor)) g.DrawLine(pen,20,90,width-20,90);
                    Plan setting;
                    var message=plans.TryGetValue(item.Key,out setting) ? setting.Result : current?"当前登录":"已保存在此设备";
                    TextAt(g,item.Restricted?"工作区额度受限":message,20,101,width-480,32,muted,12);
                };
                var actions=Line();
                actions.BackColor=surface;
                Action position=delegate { actions.Location=new Point(card.Width-actions.Width-21,95); };
                Action<string,Func<Task>> add=(caption,fn)=>Link(actions,caption,async delegate {
                    SelectAccount(row); await Run(fn);
                });
                if (managing) {
                    add("备注",Rename);
                    if (!current) add("移除",RemoveSaved); else add("保存当前",LinkCurrent);
                } else {
                    Link(actions,"自动化",delegate { SelectAccount(row); pages[automation](); });
                    if (item.Loaded && !item.Restricted && item.Week!="0%" && item.Five!="0%")
                        add("测试预热",()=>TestWarmup(item));
                    if(!current) add("重新登录",()=>Add(item)); else add("保存当前",LinkCurrent);
                }
                if(!current && item.Plan!=null) {
                    var change=Command("切换");
                    change.Location=new Point(card.Width-Math.Min(494,card.Width-375)-99,25);
                    change.Anchor=AnchorStyles.Top|AnchorStyles.Right;
                    change.Click+=async delegate { SelectAccount(row); await Run(Switch); };
                    card.Controls.Add(change);
                }
                card.Controls.Add(actions);
                actions.SizeChanged+=delegate { position(); };
                card.Resize+=delegate { position(); };
                position();
                card.Click+=delegate { SelectAccount(row); };
                cards.Controls.Add(card);
            }
            cards.ResumeLayout();
        }
        async Task TestWarmup(Entry item) {
            if (MessageBox.Show(this,"向 "+Alias(item)+" 发送一次真实测试请求？会消耗少量额度，不会重置已有窗口。",
                "测试预热",MessageBoxButtons.YesNo,MessageBoxIcon.Question,MessageBoxDefaultButton.Button2)!=DialogResult.Yes) return;
            var live=await Inspect(home,false);
            string temp=null;
            try {
                if (live.Key!=item.Key) {
                    temp=Scratch();
                    Write(Auth(temp),System.Security.Cryptography.ProtectedData.Unprotect(File.ReadAllBytes(Vault(item.Key)),null,
                        System.Security.Cryptography.DataProtectionScope.CurrentUser));
                }
                string dir=temp??home;
                var q=await Inspect(dir,true);
                if (q.Key!=item.Key || !Ready(q,UnixNow(),true)) throw new InvalidOperationException("无法确认额度或身份。");
                status.Text="正在发送测试请求…";
                var result=await RunTurn(dir,WarmupArgs,null,null);
                if(temp!=null && (await Inspect(temp,false)).Key==item.Key) Save(item.Key,File.ReadAllBytes(Auth(temp)));
                await RefreshAll(); status.Text=result??"测试预热请求成功";
            } finally { if(temp!=null) Clean(temp); }
        }
    }
}
