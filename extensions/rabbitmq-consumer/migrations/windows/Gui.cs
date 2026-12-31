using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

[assembly: System.Reflection.AssemblyTitle("OpenClaw 迁移助手")]
[assembly: System.Reflection.AssemblyProduct("OpenClaw Migration")]
[assembly: System.Reflection.AssemblyVersion("3.0.0.0")]

namespace OpenClawMigration {
    internal sealed class MainWindow : Form {
        readonly Color ink=Color.FromArgb(23,46,66), muted=Color.FromArgb(70,91,112),
            teal=Color.FromArgb(0,104,97), surface=Color.FromArgb(241,246,249);
        readonly TextBox source,host,port,user,password,endpoint,archiveUser,archiveSecret,runtimeUser,runtimeSecret;
        readonly TextBox receipt,log;
        readonly CheckBox stopped;
        readonly Label inventory,summary,status;
        readonly Button preview,apply,verify,archive,scan,choose,openLocks,sync;
        Transfer latest;
        bool synced,completed;
        readonly ProgressBar progress;
        readonly Timer ticker=new Timer { Interval=1000 };
        readonly Stopwatch elapsed=new Stopwatch();
        readonly Panel config;
        readonly TabControl tabs;
        readonly string records=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"OpenClaw","Migration","Records");
        readonly Dictionary<string,string> defaults;
        string plan,scanReceipt,plannedReceipt,firstLock,browserRef;
        int eligible,review;
        bool busy,ready;
        static readonly Encoding utf8=new UTF8Encoding(false);

        Label LabelAt(Control parent,string text,int x,int y,int width,int height=24,bool strong=false) {
            var label=new Label { Text=text, Left=x,Top=y,Width=width,Height=height, ForeColor=strong?ink:muted,
                TextAlign=ContentAlignment.MiddleLeft,UseMnemonic=false,AutoEllipsis=true };
            if(strong) label.Font=new Font(Font,FontStyle.Bold);
            parent.Controls.Add(label);
            return label;
        }
        TextBox Field(Control parent,string value,int x,int y,int width,bool secret=false) {
            var box=new TextBox { Left=x,Top=y,Width=width,Text=value, UseSystemPasswordChar=secret,
                BorderStyle=BorderStyle.FixedSingle,BackColor=Color.White,ForeColor=ink,MaxLength=2048 };
            parent.Controls.Add(box);
            return box;
        }
        Button ActionAt(Control parent,string title,int x,int y,int width,Action click,bool primary=false) {
            var button=new Button { Left=x,Top=y,Width=width,Height=32,Text=title,FlatStyle=FlatStyle.Flat,
                BackColor=primary?teal:Color.White, ForeColor=primary?Color.White:ink,Cursor=Cursors.Hand };
            button.FlatAppearance.BorderColor=primary?teal:Color.FromArgb(185,201,211);
            button.EnabledChanged+=delegate {
                button.BackColor=button.Enabled?(primary?teal:Color.White):Color.FromArgb(234,239,243);
                button.FlatAppearance.BorderColor=button.Enabled&&primary?teal:Color.FromArgb(185,201,211);
            };
            button.Click+=delegate { if(!busy) click(); };
            parent.Controls.Add(button);
            return button;
        }

        readonly Func<string,bool> confirmWrite;
        internal MainWindow() : this(null) {}
        internal MainWindow(Func<string,bool> confirm) {
            confirmWrite=confirm??(message=>MessageBox.Show(this,message,"确认迁移范围",MessageBoxButtons.YesNo,MessageBoxIcon.Warning,MessageBoxDefaultButton.Button2)==DialogResult.Yes);
            defaults=new JavaScriptSerializer().Deserialize<Dictionary<string,string>>(Engine.ReadText("defaults.json"));
            Text="OpenClaw 迁移助手   ·   Windows x64";
            StartPosition=FormStartPosition.CenterScreen;
            AutoScaleMode=AutoScaleMode.None;
            Font=new Font("Microsoft YaHei UI",9F);
            FormBorderStyle=FormBorderStyle.FixedSingle;
            MaximizeBox=false;
            BackColor=surface;
            var screen=Screen.FromControl(this).WorkingArea;
            AutoScroll=true;
            AutoScrollMinSize=new Size(910,646);
            ClientSize=new Size(Math.Min(910,screen.Width-30),Math.Min(646,screen.Height-55));
            var title=LabelAt(this,"OpenClaw   /   增量迁移助手",20,8,342,37,true);
            title.Font=new Font(Font.FontFamily,15,FontStyle.Bold);
            LabelAt(this,"会话与工作区  /  MinIO",337,16,175);
            ActionAt(this,"归档文件浏览器",516,11,139,OpenBrowser,true);
            ActionAt(this,"打开记录目录",665,11,125,OpenRecords);
            ActionAt(this,"许可",800,11,90,ShowLicense);

            config=new Panel { Left=20,Top=56,Width=870,Height=257,BackColor=Color.White };
            Controls.Add(config);
            LabelAt(config,"源目录",15,14,72,24,true);
            string home=Environment.GetEnvironmentVariable("OPENCLAW_STATE_DIR");
            if(String.IsNullOrWhiteSpace(home)||!Path.IsPathRooted(home))
                home=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".openclaw");
            source=Field(config,home,94,14,525);
            choose=ActionAt(config,"选择目录",630,10,102,PickSource);
            scan=ActionAt(config,"扫描本机",742,10,113,delegate { Start("scan"); });
            inventory=LabelAt(config,"请确认这是旧服务账号使用的状态目录。扫描只读取本地文件。",94,42,638);
            openLocks=ActionAt(config,"查看锁位置",742,45,113,OpenLock);
            openLocks.Visible=false;
            LabelAt(config,"MinIO",15,84,72,24,true);
            endpoint=Field(config,defaults["endpoint"],94,84,275);
            LabelAt(config,"桶  "+defaults["bucket"]+"    /    "+defaults["runtime"]+"   +   "+defaults["archive"]+"    ·    "+defaults["namespace"],383,84,476);
            LabelAt(config,"归档账号",15,119,78);
            archiveUser=Field(config,"",94,119,172);
            LabelAt(config,"密钥",277,119,44);
            archiveSecret=Field(config,"",321,119,133,true);
            LabelAt(config,"运行账号",467,119,70);
            runtimeUser=Field(config,"",535,119,148);
            LabelAt(config,"密钥",693,119,38);
            runtimeSecret=Field(config,"",732,119,123,true);
            LabelAt(config,"MySQL",15,155,74,24,true);
            host=Field(config,"",94,155,172);
            LabelAt(config,"端口",277,155,44);
            port=Field(config,"3306",321,155,75);
            LabelAt(config,"迁移账号",411,155,75);
            user=Field(config,"",488,155,159);
            LabelAt(config,"密码",659,155,44);
            password=Field(config,"",705,155,150,true);
            LabelAt(config,"在线预迁移只需归档账号和密钥。增量同步需连接 agentscope_service，最后一步再填运行账号和密钥。",94,184,765);
            var warn=LabelAt(config,"仅在可信隔离网络中使用。HTTP 与当前 MySQL 连接未加密。工具不会保存密码。",94,211,761,27);
            warn.ForeColor=Color.FromArgb(137,74,18);

            tabs=new TabControl { Left=20,Top=324,Width=870,Height=145,Padding=new Point(18,5) };
            var work=new TabPage("迁移与校验"){ BackColor=Color.White };
            var recover=new TabPage("凭据与恢复"){ BackColor=Color.White };
            tabs.TabPages.Add(work);tabs.TabPages.Add(recover);Controls.Add(tabs);
            summary=LabelAt(work,"旧服务运行时可反复预传。准备切换时再停写，勾选下方确认后执行第 2 步。",14,4,834,26,true);
            stopped=new CheckBox { Left=15,Top=31,Height=27,Width=825,Text="已备份文件和数据库，已暂停入口、处理完在途请求并停止新旧 Worker 写入。",ForeColor=ink };
            work.Controls.Add(stopped);
            ActionAt(work,"1   在线预迁移",15,66,141,delegate { Start("prestage"); },true);
            sync=ActionAt(work,"2   最终增量同步",165,66,151,delegate { Start("sync"); },true);
            apply=ActionAt(work,"3   校验并完成迁移",325,66,170,delegate { Start("finish"); },true);
            preview=ActionAt(work,"仅预览计划",516,66,112,delegate { Start("plan"); });
            verify=ActionAt(work,"再次校验",637,66,103,delegate { Start("verify"); });
            archive=ActionAt(work,"仅归档",749,66,98,delegate { Start("archive"); });
            LabelAt(recover,"归档凭据",14,13,80,24,true);
            receipt=Field(recover,"",95,13,626);
            ActionAt(recover,"读取凭据",731,9,114,LoadReceipt);
            LabelAt(recover,"只需归档账号。恢复会在所选位置创建新文件夹，完成后重新扫描校验。",14,57,556,39);
            ActionAt(recover,"校验归档",573,61,115,delegate { Start("verify-archive"); });
            ActionAt(recover,"恢复到新目录",698,61,147,delegate { Start("restore"); },true);

            log=new TextBox { Left=20,Top=480,Width=870,Height=114,BorderStyle=BorderStyle.FixedSingle,
                BackColor=Color.White,ForeColor=ink,ReadOnly=true,Multiline=true,ScrollBars=ScrollBars.Vertical,
                WordWrap=true,MaxLength=0 };
            Controls.Add(log);
            status=LabelAt(this,"就绪",20,601,664,34,true);
            progress=new ProgressBar { Left=695,Top=611,Width=195,Height=12,Style=ProgressBarStyle.Blocks };
            Controls.Add(progress);
            ticker.Tick+=delegate {
                Text="OpenClaw 迁移助手   ·   已用时 "+elapsed.Elapsed.ToString(@"hh\:mm\:ss");
            };
            FormClosed+=delegate { ticker.Dispose(); };
            source.TextChanged+=delegate { ClearScan(); };
            foreach(var box in new[]{host,port,endpoint,user}) box.TextChanged+=delegate { ClearPlan(); };
            stopped.CheckedChanged+=delegate { RefreshButtons(); };
            FormClosing+=delegate(object sender,FormClosingEventArgs e) {
                if(busy) { e.Cancel=true; Info("正在执行任务，请等待当前操作结束。"); }
            };
            Append("请核对旧服务账号的源目录。在线预迁移可直接开始，扫描本机仅供离线盘点或排查会话锁。");
            Append("范围包括 agents 下每个代理的 sessions、旧版 sessions、workspace 和所有 workspace-* 目录。");
            Append("预传会跳过会话锁和部分变化项。第 2 步会重扫全部文件，第 3 步回读校验后才写入新会话。");
            RefreshButtons();
        }

        void RefreshButtons() {
            config.Enabled=!busy;
            tabs.Enabled=!busy;
            preview.Enabled=ready;
            archive.Enabled=ready&&stopped.Checked;
            sync.Enabled=stopped.Checked&&firstLock==null;
            verify.Enabled=completed&&plan!=null;
            apply.Enabled=synced&&plan!=null&&stopped.Checked;
            progress.Style=busy?ProgressBarStyle.Marquee:ProgressBarStyle.Blocks;
            progress.MarqueeAnimationSpeed=busy?30:0;
        }
        void ClearPlan() {
            plan=null;plannedReceipt=null;synced=false;completed=false;stopped.Checked=false;
            summary.Text=ready?"已扫描。可预览计划或仅归档。切换时勾选停写确认，执行第 2 步。":"旧服务运行时可反复预传。准备切换时再停写，勾选下方确认后执行第 2 步。";
            RefreshButtons();
        }
        void ClearScan() {
            ready=false;scanReceipt=null;firstLock=null;openLocks.Visible=false;
            inventory.Text="请确认这是旧服务账号使用的状态目录。扫描只读取本地文件。";
            ClearPlan();
        }
        void Append(string line) {
            log.AppendText(line+Environment.NewLine);
            log.SelectionStart=log.TextLength;
            log.ScrollToCaret();
        }
        void Info(string msg) { MessageBox.Show(this,msg,Text,MessageBoxButtons.OK,MessageBoxIcon.Information); }
        void PickSource() {
            using(var dlg=new FolderBrowserDialog { Description="选择旧服务使用的 .openclaw 或自定义状态目录",ShowNewFolderButton=false,SelectedPath=source.Text }) {
                if(dlg.ShowDialog(this)==DialogResult.OK) source.Text=dlg.SelectedPath;
            }
        }
        void ShowFolder(string folder) {
            try {
                if(!Directory.Exists(folder)) throw new DirectoryNotFoundException();
                Process.Start(new ProcessStartInfo { FileName=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows),"explorer.exe"),
                    Arguments="\""+folder+"\"",UseShellExecute=false });
            } catch(Exception) { Info("无法打开目录，请确认有权访问。"); }
        }
        void OpenRecords() {
            try { Directory.CreateDirectory(records);ShowFolder(records); }
            catch(Exception) { Info("无法创建本地记录目录。"); }
        }
        void OpenLock() {
            if(firstLock!=null) ShowFolder(Path.GetDirectoryName(Path.Combine(source.Text.Trim(),firstLock)));
        }
        void ShowLicense() {
            using(var form=new Form { Text="OpenClaw  ·  开源许可",Width=760,Height=550,StartPosition=FormStartPosition.CenterParent })
            using(var box=new RichTextBox { Dock=DockStyle.Fill,ReadOnly=true,DetectUrls=false,Text=Engine.ReadText("NOTICES.txt") }) {
                form.Controls.Add(box);form.ShowDialog(this);
            }
        }
        void LoadReceipt() {
            using(var dlg=new OpenFileDialog { InitialDirectory=records,Filter="归档凭据 (*.txt)|*.txt" }) {
                if(dlg.ShowDialog(this)!=DialogResult.OK)return;
                try {
                    if(new FileInfo(dlg.FileName).Length>1024) throw new InvalidDataException();
                    var value=File.ReadAllText(dlg.FileName).Trim();
                    if(!ValidReceipt(value)) throw new InvalidDataException();
                    receipt.Text=value;
                } catch(Exception) { Info("未识别归档凭据。请选择 receipt 开头的文本文件。"); }
            }
        }
        static bool ValidReceipt(string value) {
            return Regex.IsMatch(value,@"\A[a-f0-9]{64}:[1-9][0-9]{0,8}\z");
        }
        static string Stamp() { return DateTime.Now.ToString("yyyyMMdd-HHmmss")+"-"+Guid.NewGuid().ToString("N").Substring(0,8); }
        static bool Missing(params string[] fields) { return Array.Exists(fields,String.IsNullOrWhiteSpace); }
        static bool Inside(string parent,string child) {
            var root=Path.GetFullPath(parent).TrimEnd('\\')+"\\";
            return (Path.GetFullPath(child).TrimEnd('\\')+"\\").StartsWith(root,StringComparison.OrdinalIgnoreCase);
        }

        Job Prepare(string command) {
            var job=new Job { Command=command,Source=source.Text.Trim(),Endpoint=endpoint.Text.Trim().TrimEnd('/'),
                Bucket=defaults["bucket"],Space=defaults["namespace"],RuntimePrefix=defaults["runtime"],ArchivePrefix=defaults["archive"],
                DbHost=host.Text.Trim(),DbPort=port.Text.Trim(),DbUser=user.Text.Trim(),DbPassword=password.Text,
                RuntimeUser=runtimeUser.Text.Trim(),RuntimeSecret=runtimeSecret.Text,ArchiveUser=archiveUser.Text.Trim(),
                ArchiveSecret=archiveSecret.Text,Plan=plan };
            bool recovery=command=="restore"||command=="verify-archive"||command=="browse";
            bool online=command=="prestage";
            bool publish=online||command=="sync"||command=="finish"||command=="archive";
            bool db=command=="plan"||command=="sync"||command=="finish"||command=="verify";
            if(!recovery) {
                if(!Regex.IsMatch(job.Source,@"^[a-zA-Z]:[\\/]")||!Directory.Exists(job.Source)) {
                    Info("请选择本机存在的状态目录，例如旧服务账号下的 .openclaw。");return null;
                }
                job.Source=Path.GetFullPath(job.Source);
                if(Inside(job.Source,records)) { Info("请选具体的 OpenClaw 状态目录，记录目录不能放在源目录内。");return null; }
                if(command=="scan") return job;
                if(!ready&&!online&&command!="sync") { Info("请先完成扫描并处理会话锁。");return null; }
            }
            Uri uri;
            if(!Uri.TryCreate(job.Endpoint,UriKind.Absolute,out uri)||(uri.Scheme!="http"&&uri.Scheme!="https")||
                uri.AbsolutePath!="/"||uri.UserInfo!=""||uri.Query!=""||uri.Fragment!="") {
                Info("请输入 MinIO S3 服务地址，包含协议和端口，不要填写控制台或桶路径。");return null;
            }
            int number;
            if(db&&(Missing(job.DbHost,job.DbUser,job.DbPassword)||!Int32.TryParse(job.DbPort,out number)||number<1||number>65535)) {
                Info("请填写 MySQL 写库主机、端口、迁移账号与密码。");return null;
            }
            if(command!="plan"&&Missing(job.ArchiveUser,job.ArchiveSecret)) { Info("请填写归档账号和密钥。");return null; }
            if(command=="browse") return job;
            if(command=="finish"||command=="verify") {
                if(!synced||!File.Exists(job.Plan)) { Info("请重新执行最终增量同步。");return null; }
                if(Missing(job.RuntimeUser,job.RuntimeSecret)) { Info("请填写运行账号和密钥。");return null; }
                if(job.RuntimeUser==job.ArchiveUser) { Info("请分别填写运行账号和归档账号。");return null; }
            }
            if(command=="plan"||command=="sync") {
                Directory.CreateDirectory(records);
                job.Plan=Path.Combine(records,"plan-"+Stamp()+".json");
            }
            if(recovery) {
                job.Receipt=receipt.Text.Trim();
                if(!ValidReceipt(job.Receipt)) { Info("请读取或粘贴完整的归档凭据。");return null; }
                if(command=="restore") {
                    using(var dlg=new FolderBrowserDialog { Description="选择恢复位置。工具会在此创建一个全新目录。" }) {
                        if(dlg.ShowDialog(this)!=DialogResult.OK) return null;
                        job.Destination=Path.Combine(dlg.SelectedPath,"OpenClaw-Restored-"+Stamp());
                        if(Directory.Exists(job.Source)&&Inside(job.Source,job.Destination)) {
                            Info("恢复位置必须在当前源目录之外。");return null;
                        }
                    }
                }
            }
            if(publish) {
                if(!online&&!stopped.Checked) return null;
                var message=online?"允许旧服务继续运行。只上传归档分块，不连接数据库。预传不能单独恢复。":
                    command=="sync"?"重新扫描所有文件、读取历史并补传归档差异。此步不写数据库。":
                    command=="archive"?"仅归档并校验，不会写入 MySQL。":
                    "完整回读归档，再初始化 "+eligible+" 个可续聊会话。待复核 "+review+" 个。";
                if(db)message+="\r\nMySQL  "+job.DbHost+":"+job.DbPort+"  /  agentscope_service";
                message+="\r\n\r\n来源  "+job.Source+"\r\n目标  "+job.Endpoint+"  /  "+job.Bucket+"  /  "+job.ArchivePrefix+
                    (command=="finish"?"  +  "+job.RuntimePrefix:"")+
                    "\r\n范围  所有标准会话与工作区，包括工作区内的隐藏文件和敏感文件。"+
                    "\r\n\r\n"+(online?"确认允许在线上传这些内容？":"确认已停写、已备份且允许执行此步骤？");
                if(!confirmWrite(message))
                    return null;
                if(command=="finish") job.Receipt=plannedReceipt;
                if(command=="archive") {
                    job.Receipt=scanReceipt;
                    SaveReceipt(job.Receipt);
                }
            }
            return job;
        }

        void OpenBrowser() {
            try {
                var job=Prepare("browse");
                if(job==null)return;
                using(var window=new BrowserWindow(job,records,browserRef??receipt.Text.Trim())) window.ShowDialog(this);
            } catch(Exception) { Info("浏览器无法启动。请检查本机记录目录和访问权限。"); }
        }
        void SaveReceipt(string value) {
            if(!ValidReceipt(value)) throw new InvalidDataException();
            Directory.CreateDirectory(records);
            var file=Path.Combine(records,"receipt-"+Stamp()+".txt");
            using(var s=new StreamWriter(new FileStream(file,FileMode.CreateNew,FileAccess.Write,FileShare.None),utf8)) s.WriteLine(value);
            receipt.Text=value;
            browserRef=value;
            Append("已保存归档凭据，须以回读校验结果为准。 "+file);
        }
        string TransferLine(Transfer t) {
            return String.Format("已上传 {0:N0} 块（{1:N2} MiB）  ·  已复用 {2:N0} 块（{3:N2} MiB）  ·  暂缓 {4:N0} 项",
                t.uploaded,t.uploadedBytes/1048576.0,t.reused,t.reusedBytes/1048576.0,t.deferred);
        }
        void Receive(Job job, Reply r) {
            if(r.onlineIndex!=null) {
                if(!r.onlineIndex.StartsWith("online:",StringComparison.Ordinal)||!ValidReceipt(r.onlineIndex.Substring(7)))throw new InvalidDataException();
                browserRef=r.onlineIndex;
                Directory.CreateDirectory(records);
                var token=Path.Combine(records,"online-"+Stamp()+".txt");
                using(var s=new StreamWriter(new FileStream(token,FileMode.CreateNew,FileAccess.Write,FileShare.None),utf8))s.WriteLine(browserRef);
                Append("已保存在线索引凭据。 "+token);
            }
            if(r.transfer!=null) {
                latest=r.transfer;
                status.Text=TransferLine(latest);
            }
            if(r.message!=null) { status.Text=r.message;Append(r.message); }
            if(r.receipt!=null) receipt.Text=r.receipt;
            if(r.scanReceipt!=null) {
                scanReceipt=r.scanReceipt;
                ready=r.lockCount==0 && r.files>0;
                string line=String.Format("{0} 个会话目录  ·  {1} 个工作区根目录  ·  {2:N0} 个文件  ·  {3:N1} MiB  ·  {4} 个锁",r.trees,r.rootCount,r.files,r.bytes/1048576.0,r.lockCount);
                inventory.Text=line;Append(line);
                Append("工作区  "+String.Join("、",r.roots)+"    其中 RabbitMQ 工作区 "+r.rabbit+" 个");
                ClearPlan();
                if(r.lockCount>0) {
                    firstLock=r.locks[0];openLocks.Visible=true;
                    summary.Text="有会话锁，仍可在线预迁移。最终同步前请停止写入，确认锁已释放后重新扫描。";
                    Append("以下为会话锁的相对位置，最多列出 100 个。请勿直接删除。");
                    foreach(string name in r.locks) Append("  "+name);
                } else if(!ready) { summary.Text="没有可归档文件，请核对源目录。"; }
            }
            if(r.plannedReceipt!=null) {
                if(job.Command=="sync") {
                    SaveReceipt(r.plannedReceipt);
                    ready=true;synced=true;scanReceipt=r.plannedReceipt;
                    inventory.Text="最终快照已生成。请保持停写，核对计划后执行第 3 步。";
                    stopped.Checked=true;
                } else if(r.plannedReceipt!=scanReceipt) { ClearScan();Append("扫描之后文件发生变化，请保持停写并重新扫描。");return; }
                plannedReceipt=r.plannedReceipt;plan=job.Plan;eligible=r.eligible;review=r.review;
                summary.Text=String.Format("可续聊 {0:N0} 个  ·  待复核 {1:N0} 个  ·  仅归档文件 {2:N0} 个",eligible,review,r.archiveOnly);
                Append(summary.Text);
                Append("完整计划  "+plan);
                if(review>0) Append("以下为待复核的历史记录，最多显示 100 条。详情见计划文件。");
                foreach(var issue in r.issues) Append("  "+issue);
            }
            if(r.verified.HasValue) Append("已核对 "+r.verified+" 个可续聊会话，待复核 "+r.review+" 个。");
            if(r.files.HasValue&&r.scanReceipt==null) Append("归档共 "+r.files+" 个文件。");
        }

        async void Start(string command) {
            if(busy)return;
            try {
                Job job=Prepare(command);
                if(job==null)return;
                latest=null;
                if(command=="scan"){ClearScan();log.Clear();}
                if(command=="prestage"||command=="sync")ClearScan();
                if(command=="plan")ClearPlan();
                busy=true;RefreshButtons();
                elapsed.Restart();ticker.Start();
                string[] actions={"scan","plan","finish","verify","archive","verify-archive","restore","prestage","sync"};
                string[] labels={"扫描本机","预览计划","核对计划和归档","再次校验","仅归档并校验","校验归档","恢复并校验","在线预迁移","重扫本机并同步差异"};
                var label=labels[Array.IndexOf(actions,command)];
                status.Text="正在"+label+"，请稍候…";status.ForeColor=ink;Append(status.Text);
                string failure=null;
                bool ok=await Task.Run(delegate {
                    return Engine.Run(job,delegate(Reply r) {
                        if(r.error!=null) failure=r.error;
                        Invoke(new Action(delegate { Receive(job,r); }));
                    });
                });
                if(latest!=null)Append(TransferLine(latest));
                if(!ok) {
                    status.Text=failure??"执行失败，请检查系统权限、磁盘空间和安全软件记录。";
                    status.ForeColor=Color.Firebrick;Append(status.Text);
                    if(command=="finish"||command=="archive")Append("可能已有部分数据写入。请保持停写并保留源数据，核对错误后重试。");
                    if(command=="prestage")Append("旧服务可继续运行。排查原因后重试，已上传的分块可以复用。");
                    if(command=="sync")Append("尚未切换。请保持停写，必要时点扫描本机排查会话锁，然后重新同步。");
                } else {
                    status.Text=label+"完成。";
                    if(command=="scan"&&!ready)status.Text="扫描完成。请核对上方提示。";
                    if(command=="plan"&&plan==null)status.Text="文件已变化。请重新扫描并生成计划。";
                    if(command=="prestage"){
                        status.Text="本轮预传结束，尚未切换。可继续预传，也可在停写后执行第 2 步。";
                        summary.Text="可点右上角「归档文件浏览器」查看已预传文件。在线索引仅供浏览，完整恢复需正式凭据。";
                    }
                    if(command=="sync")status.Text="最终增量同步完成。请保持停写，核对计划后执行第 3 步。";
                    if(command=="finish")completed=true;
                    if(command=="finish"||command=="verify")status.Text="校验通过。可续聊 "+eligible+" 个，待复核 "+review+" 个。请保留源文件和归档凭据。";
                    if(command=="archive")status.Text="归档校验通过。未初始化会话。请备份归档凭据。";
                    status.ForeColor=teal;Append(status.Text);
                    if(job.Destination!=null) Append("恢复目录  "+job.Destination);
                }
            } catch(Exception ex) {
                status.ForeColor=Color.Firebrick;
                status.Text="操作中止。请检查文件路径、可用空间和本地程序运行权限。";
                Append(status.Text+"  "+ex.GetType().Name);
            } finally {
                ticker.Stop();elapsed.Stop();Text="OpenClaw 迁移助手   ·   Windows x64";
                busy=false;RefreshButtons();
            }
        }
    }

    internal static class Program {
        [STAThread] public static void Main() {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            try { Application.Run(new MainWindow()); }
            catch(Exception) { MessageBox.Show("无法启动迁移助手。请确认文件完整并使用 Windows 10 或 11 的 x64 系统。"); }
        }
    }
}
