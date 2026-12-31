using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace OpenClawMigration {
    internal sealed class BrowserWindow : Form {
        readonly Job job;
        readonly string records;
        readonly Color ink=Color.FromArgb(23,46,66), teal=Color.FromArgb(0,104,97);
        readonly ComboBox refs=new ComboBox();
        readonly TreeView tree=new TreeView();
        readonly ListView list=new ListView();
        readonly TextBox query=new TextBox();
        readonly Label note=new Label(), status=new Label(), breadcrumb=new Label();
        readonly Panel header=new Panel(),navigation=new Panel();
        readonly ProgressBar bar=new ProgressBar();
        readonly Button preview,download,folder;
        readonly Dictionary<string,TreeNode> nodes=new Dictionary<string,TreeNode>(StringComparer.Ordinal);
        readonly List<BrowserEntry> entries=new List<BrowserEntry>();
        List<BrowserEntry> visible=new List<BrowserEntry>();
        string loaded,current="";
        bool busy;
        sealed class Reference {
            public string Token, Title;
            public override string ToString(){return Title;}
        }
        internal BrowserWindow(Job connection,string recordsDir,string preferred) {
            job=connection;records=recordsDir;
            Text="OpenClaw   /   归档文件浏览器";
            Font=new Font("Microsoft YaHei UI",9F);
            BackColor=Color.FromArgb(241,246,249);
            ForeColor=ink;
            StartPosition=FormStartPosition.CenterParent;
            AutoScaleMode=AutoScaleMode.None;
            ClientSize=new Size(1000,650);
            MinimumSize=new Size(820,490);
            var area=Screen.FromControl(this).WorkingArea;
            Size=new Size(Math.Min(Width,area.Width-18),Math.Min(Height,area.Height-18));
            header.SetBounds(14,12,972,101);header.BackColor=Color.White;
            header.Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Right;
            Controls.Add(header);
            AddLabel(header,new Label(),"索引或凭据",14,10,90,28);
            refs.SetBounds(104,12,557,28);refs.DropDownStyle=ComboBoxStyle.DropDownList;
            refs.Anchor=AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Top;
            header.Controls.Add(refs);
            ButtonAt(header,"读取文件",673,8,118,Pick,false);
            ButtonAt(header,"加载目录",800,8,155,delegate { Run("browse",null,null); },true);
            AddLabel(header,note,"选择本机记录，或读取另一台电脑的 online-*.txt / receipt-*.txt。",14,43,938,23);
            note.Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Right;
            AddLabel(header,new Label(),"全局搜索",14,69,90,26);
            query.SetBounds(104,70,393,26);query.Anchor=AnchorStyles.Left|AnchorStyles.Top|AnchorStyles.Right;
            header.Controls.Add(query);
            var hint=new Label();AddLabel(header,hint,"按文件名、路径、用户 ID 或会话 ID 搜索",511,68,440,26);
            hint.Anchor=AnchorStyles.Top|AnchorStyles.Right;
            navigation.SetBounds(14,123,972,470);
            navigation.Anchor=AnchorStyles.Left|AnchorStyles.Top|AnchorStyles.Right|AnchorStyles.Bottom;
            navigation.BackColor=Color.White;Controls.Add(navigation);
            tree.SetBounds(0,0,253,470);tree.HideSelection=false;tree.BorderStyle=BorderStyle.None;
            tree.ItemHeight=25;tree.ShowNodeToolTips=true;
            tree.Anchor=AnchorStyles.Left|AnchorStyles.Top|AnchorStyles.Bottom;
            navigation.Controls.Add(tree);
            AddLabel(navigation,breadcrumb,"加载后可双击文件预览。",266,4,690,31);
            breadcrumb.Anchor=AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Top;
            list.SetBounds(264,39,696,375);list.View=View.Details;list.VirtualMode=true;
            list.BorderStyle=BorderStyle.FixedSingle;list.FullRowSelect=true;list.MultiSelect=false;list.HideSelection=false;
            list.Anchor=AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Top|AnchorStyles.Bottom;
            list.Columns.Add("名称",222);list.Columns.Add("大小",93,HorizontalAlignment.Right);
            list.Columns.Add("所在目录",233);list.Columns.Add("会话 / 标识",225);
            list.RetrieveVirtualItem+=delegate(object sender,RetrieveVirtualItemEventArgs e){
                if(e.ItemIndex>=visible.Count){e.Item=new ListViewItem("");return;}
                var row=visible[e.ItemIndex];
                e.Item=new ListViewItem(new[]{row.Name,row.Folder?"文件夹":SizeText(row.size.Value),row.Parent,row.alias??""});
                if(row.Folder)e.Item.ForeColor=teal;
            };
            navigation.Controls.Add(list);
            preview=ButtonAt(navigation,"预览",536,425,120,OpenSelected,true);
            download=ButtonAt(navigation,"下载文件",667,425,126,SaveFile,false);
            folder=ButtonAt(navigation,"下载当前目录",804,425,151,SaveFolder,false);
            foreach(var button in new[]{preview,download,folder})button.Anchor=AnchorStyles.Bottom|AnchorStyles.Right;
            AddLabel(this,status,"仅读取归档前缀。文件按需下载并校验。",16,602,749,35);
            status.Anchor=AnchorStyles.Left|AnchorStyles.Bottom|AnchorStyles.Right;
            bar.SetBounds(782,613,202,12);bar.Anchor=AnchorStyles.Right|AnchorStyles.Bottom;Controls.Add(bar);
            query.TextChanged+=delegate { ShowRows(); };
            list.SelectedIndexChanged+=delegate { UpdateButtons(); };
            list.DoubleClick+=delegate { OpenSelected(); };
            list.KeyDown+=delegate(object s,KeyEventArgs e){ if(e.KeyCode==Keys.Enter){e.Handled=true;OpenSelected();} };
            tree.AfterSelect+=delegate(object sender,TreeViewEventArgs e){
                current=(string)e.Node.Tag;query.Clear();ShowRows();
            };
            refs.SelectedIndexChanged+=delegate { ResetView(); };
            FormClosing+=delegate(object sender,FormClosingEventArgs e){if(busy){e.Cancel=true;status.Text="请等待当前操作结束。";}};
            LoadReferences(preferred);
            UpdateButtons();
            Shown+=delegate { if(refs.SelectedItem!=null)Run("browse",null,null); };
        }

        void AddLabel(Control parent,Label item,string text,int x,int y,int w,int h){
            item.Text=text;item.UseMnemonic=false;item.AutoEllipsis=true;item.TextAlign=ContentAlignment.MiddleLeft;
            item.SetBounds(x,y,w,h);parent.Controls.Add(item);
        }
        Button ButtonAt(Control parent,string title,int x,int y,int width,Action action,bool primary){
            var button=new Button{Text=title,FlatStyle=FlatStyle.Flat,Cursor=Cursors.Hand,BackColor=primary?teal:Color.White,ForeColor=primary?Color.White:ink};
            button.SetBounds(x,y,width,32);
            button.FlatAppearance.BorderColor=primary?teal:Color.FromArgb(187,204,213);
            button.Anchor=AnchorStyles.Top|AnchorStyles.Right;
            button.EnabledChanged+=delegate {button.BackColor=!button.Enabled?Color.FromArgb(235,240,244):primary?teal:Color.White;};
            button.Click+=delegate {if(!busy)action();};
            parent.Controls.Add(button);return button;
        }
        static string SizeText(long size){
            if(size<1024)return size+" B";
            if(size<1048576)return (size/1024.0).ToString("N1")+" KiB";
            return (size/1048576.0).ToString("N2")+" MiB";
        }
        static bool Valid(string value) {return value!=null&&Regex.IsMatch(value,@"\A(online:)?[a-f0-9]{64}:[1-9][0-9]{0,8}\z");}
        static string LoadToken(string file) {
            var info=new FileInfo(file);
            if(info.Length>1024||(info.Attributes&FileAttributes.ReparsePoint)!=0)throw new InvalidDataException();
            string value=File.ReadAllText(file).Trim();
            if(!Valid(value))throw new InvalidDataException();
            return value;
        }
        Reference AddRef(string token,string name){
            var item=new Reference{Token=token,Title=(token.StartsWith("online:",StringComparison.Ordinal)?"在线预传    ":"正式归档    ")+name+"    ·    "+token.Replace("online:","").Substring(0,10)};
            refs.Items.Add(item);
            return item;
        }
        void LoadReferences(string preferred){
            Reference selected=null;
            if(Directory.Exists(records)){
                foreach(var file in Directory.EnumerateFiles(records,"*.txt").Where(f=>Regex.IsMatch(Path.GetFileName(f),@"^(online|receipt)-")).OrderByDescending(File.GetLastWriteTimeUtc).Take(150)){
                    try {
                        var token=LoadToken(file);
                        var item=AddRef(token,File.GetLastWriteTime(file).ToString("yyyy-MM-dd  HH:mm:ss"));
                        if(selected==null&&token==preferred)selected=item;
                    }catch(IOException){}catch(UnauthorizedAccessException){}catch(InvalidDataException){}
                }
            }
            if(selected==null&&Valid(preferred))selected=AddRef(preferred,"本次选择");
            if(selected!=null)refs.SelectedItem=selected;
            else if(refs.Items.Count>0)refs.SelectedIndex=0;
        }
        void Pick(){
            using(var dialog=new OpenFileDialog{Filter="在线索引凭据或正式归档凭据 (*.txt)|*.txt",InitialDirectory=records}){
                if(dialog.ShowDialog(this)!=DialogResult.OK)return;
                try{
                    refs.SelectedItem=AddRef(LoadToken(dialog.FileName),Path.GetFileName(dialog.FileName));
                    Run("browse",null,null);
                } catch(Exception){Fail("请选择有效的 online-*.txt 或 receipt-*.txt。");}
            }
        }
        void ResetView(){
            loaded=null;current="";entries.Clear();nodes.Clear();tree.Nodes.Clear();query.Clear();
            note.Text="目录尚未加载。点“加载目录”读取所选版本。";ShowRows();
        }
        BrowserEntry Selected() {
            if(list.SelectedIndices.Count==0)return null;
            int i=list.SelectedIndices[0];return i>=0&&i<visible.Count?visible[i]:null;
        }
        string SelectedDir(){
            var item=Selected();
            if(item!=null&&item.Folder)return item.path;
            return String.IsNullOrWhiteSpace(query.Text)?current:"";
        }
        void UpdateButtons(){
            var item=Selected();
            header.Enabled=!busy;navigation.Enabled=!busy;
            preview.Enabled=!busy&&item!=null;preview.Text=item!=null&&item.Folder?"打开目录":"预览";
            download.Enabled=!busy&&item!=null&&!item.Folder;
            folder.Enabled=!busy&&SelectedDir()!="";
            folder.Text=item!=null&&item.Folder?"下载选中目录":"下载当前目录";
            bar.Style=busy?ProgressBarStyle.Marquee:ProgressBarStyle.Blocks;
        }
        void ShowRows(){
            string q=query.Text.Trim();
            var matches=q.Length==0?entries.Where(r=>r.Parent==current):entries.Where(r=>r.path.IndexOf(q,StringComparison.OrdinalIgnoreCase)>=0||(r.alias??"").IndexOf(q,StringComparison.OrdinalIgnoreCase)>=0);
            list.BeginUpdate();
            list.SelectedIndices.Clear();list.VirtualListSize=0;
            visible=matches.OrderByDescending(r=>r.Folder).ThenBy(r=>r.Name,StringComparer.OrdinalIgnoreCase).ToList();
            list.VirtualListSize=visible.Count;list.EndUpdate();
            breadcrumb.Text=(q.Length>0?"全局搜索结果":current==""?"全部目录":current)+"    ·    "+visible.Count.ToString("N0")+" 项";
            UpdateButtons();
        }
        void BuildTree(){
            tree.BeginUpdate();
            try {
                var root=new TreeNode("全部目录"){Tag=""};nodes.Add("",root);tree.Nodes.Add(root);
                foreach(var row in entries.Where(r=>r.Folder).OrderBy(r=>r.path,StringComparer.Ordinal)){
                    var child=new TreeNode(row.Name){Tag=row.path,ToolTipText=row.path};
                    nodes.Add(row.path,child);nodes[row.Parent].Nodes.Add(child);
                }
                root.Expand();tree.SelectedNode=root;
            } finally {tree.EndUpdate();}
            ShowRows();
        }
        void OpenSelected(){
            var selected=Selected();if(selected==null||busy)return;
            if(selected.Folder){
                query.Clear();tree.SelectedNode=nodes[selected.path];tree.SelectedNode.Expand();tree.SelectedNode.EnsureVisible();
            }else Run("preview",selected.path,null);
        }
        bool SafeDestination(string dest){
            if(!Directory.Exists(job.Source))return true;
            var root=Path.GetFullPath(job.Source).TrimEnd('\\')+"\\";
            if(Path.GetFullPath(dest).StartsWith(root,StringComparison.OrdinalIgnoreCase)){
                Fail("请选择旧服务源目录之外的下载位置。");return false;
            }
            return true;
        }
        void SaveFile(){
            var selected=Selected();if(selected==null||selected.Folder)return;
            using(var dlg=new SaveFileDialog{FileName=selected.Name,Filter="所有文件 (*.*)|*.*",AddExtension=false,OverwritePrompt=false}){
                if(dlg.ShowDialog(this)!=DialogResult.OK)return;
                if(File.Exists(dlg.FileName)){Fail("目标文件已存在，请选择新文件名。");return;}
                if(SafeDestination(dlg.FileName))Run("download",selected.path,dlg.FileName);
            }
        }
        void SaveFolder(){
            var dir=SelectedDir();if(dir=="")return;
            using(var dlg=new FolderBrowserDialog{Description="选择父目录，将新建 "+Path.GetFileName(dir)+" 并下载该目录的全部内容。"}){
                if(dlg.ShowDialog(this)!=DialogResult.OK)return;
                var dest=Path.Combine(dlg.SelectedPath,Path.GetFileName(dir));
                if(Directory.Exists(dest)||File.Exists(dest)){Fail("所选位置已有同名目录或文件，请选择其他父目录。");return;}
                if(SafeDestination(dest))Run("download-folder",dir,dest);
            }
        }
        void Fail(string message){status.ForeColor=Color.Firebrick;status.Text=message;}
        async void Run(string command,string key,string dest){
            if(busy)return;
            var selected=refs.SelectedItem as Reference;
            if(selected==null){Fail("请先选择本机记录或点“读取文件”。");return;}
            if(command!="browse"&&selected.Token!=loaded){Fail("请重新加载所选目录。");return;}
            busy=true;
            try{
                if(command=="browse")ResetView();
                job.Command=command;job.Selection=key;job.Receipt=selected.Token;job.Destination=dest;
                UpdateButtons();status.ForeColor=ink;
                status.Text=command=="browse"?"正在核对索引并加载目录…":command=="preview"?"正在组装并校验预览文件…":"正在下载并校验，请等待完成…";
                string error=null,dialogue=null;int count=0,deferred=0,warnings=0;
                var rows=new List<BrowserEntry>();
                using(var content=new MemoryStream()){
                    bool ok=await Task.Run(delegate{
                        return Engine.Run(job,delegate(Reply reply){
                            if(reply.error!=null)error=reply.error;
                            if(reply.entries!=null)rows.AddRange(reply.entries);
                            if(reply.files.HasValue){count=reply.files.Value;deferred=reply.deferred;warnings=reply.aliasWarnings;}
                            if(reply.block!=null){var bytes=Convert.FromBase64String(reply.block);content.Write(bytes,0,bytes.Length);}
                            if(reply.dialogue!=null)dialogue=reply.dialogue;
                            if(reply.downloaded!=0)count=reply.downloaded;
                        });
                    });
                    if(!ok){Fail(error??"读取失败，请检查网络、磁盘和归档权限。");return;}
                    status.ForeColor=teal;
                    if(command=="browse"){
                        entries.AddRange(rows);loaded=selected.Token;BuildTree();
                        note.Text=(loaded.StartsWith("online:",StringComparison.Ordinal)?
                            "在线预传  ·  暂缓 "+deferred+" 项  ·  仅供查阅，不能用作整机恢复":
                            "正式归档  ·  完整性检查请使用「凭据与恢复」")+"    |    "+count.ToString("N0")+" 个文件    |    "+job.Bucket+"/"+job.ArchivePrefix;
                        status.Text=warnings==0?"索引已校验。双击文件预览，下载时逐块核对内容。":
                            "目录已加载。"+warnings+" 个会话索引不可用或超过上限，可按路径查找文件。";
                    }else if(command=="preview"){
                        status.Text="已校验文件内容。";
                        using(var viewer=new PreviewWindow(key,content.ToArray(),dialogue))viewer.ShowDialog(this);
                    }else{
                        status.Text="已下载并校验 "+count+" 个文件。  "+dest;
                    }
                }
            }catch(Exception){Fail("操作未完成。请检查文件格式、下载路径和剩余磁盘空间。");}
            finally {busy=false;UpdateButtons();}
        }
    }
}
