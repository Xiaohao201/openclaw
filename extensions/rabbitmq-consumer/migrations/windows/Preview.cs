using System;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Windows.Forms;
using System.Xml;
using System.Xml.Linq;
using Windows.Graphics.Imaging;

namespace OpenClawMigration {
    // Render bytes in memory. Never execute scripts, navigate links, or start a file association.
    internal sealed class PreviewWindow : Form {
        readonly byte[] bytes;
        readonly string ext;
        readonly Panel body=new Panel {Dock=DockStyle.Fill,BackColor=Color.White};
        readonly Panel tools=new Panel {Dock=DockStyle.Top,Height=49,BackColor=Color.FromArgb(240,245,249)};
        readonly Label caption=new Label {Left=14,Top=9,Height=30,AutoEllipsis=true,UseMnemonic=false,TextAlign=ContentAlignment.MiddleLeft};
        readonly PictureBox picture=new PictureBox { Dock=DockStyle.Fill,SizeMode=PictureBoxSizeMode.Zoom,BackColor=Color.FromArgb(229,235,239) };
        readonly Button prev,next;
        PdfRenderer pdf;
        uint page;
        bool rendering;

        internal PreviewWindow(string key,byte[] content,string dialogue) {
            Text="只读预览   /   "+Path.GetFileName(key);bytes=content;ext=Path.GetExtension(key).ToLowerInvariant();
            AutoScaleMode=AutoScaleMode.None;Font=new Font("Microsoft YaHei UI",9F);
            StartPosition=FormStartPosition.CenterParent;MinimumSize=new Size(630,430);
            var area=Screen.FromControl(this).WorkingArea;
            Size=new Size(Math.Min(955,area.Width-36),Math.Min(752,area.Height-42));
            Controls.Add(body);Controls.Add(tools);tools.Controls.Add(caption);
            caption.Width=tools.Width-259;caption.Anchor=AnchorStyles.Left|AnchorStyles.Right|AnchorStyles.Top;
            caption.Text=key;
            prev=PageButton("上一页",214);next=PageButton("下一页",110);
            prev.Click+=async delegate{if(page>0)await RenderPage(page-1);};
            next.Click+=async delegate{if(pdf!=null&&page+1<pdf.PageCount)await RenderPage(page+1);};
            FormClosing+=delegate(object sender,FormClosingEventArgs args){if(rendering)args.Cancel=true;};
            FormClosed+=delegate{
                if(picture.Image!=null)picture.Image.Dispose();
                if(pdf!=null)pdf.Dispose();
                picture.Dispose();
            };
            Shown+=async delegate {
                rendering=true;
                try{
                    if(ext==".pdf") {
                        pdf=new PdfRenderer();
                        body.Controls.Add(picture);await RenderPage(0);
                    }else if(new[]{".png",".jpg",".jpeg",".bmp",".gif"}.Contains(ext)){
                        using(var stream=new MemoryStream(bytes,false).AsRandomAccessStream()){
                            var decoder=await BitmapDecoder.CreateAsync(stream);
                            if((long)decoder.PixelWidth*decoder.PixelHeight>25000000||decoder.PixelWidth>16000||decoder.PixelHeight>16000)
                                throw new InvalidDataException();
                        }
                        using(var stream=new MemoryStream(bytes,false))SetImage(stream);
                        body.Controls.Add(picture);
                    }else if(ext==".xlsx"){
                        body.Controls.Add(Spreadsheet());
                        caption.Text="工作表预览  ·  前 200 行、前 52 列  ·  只读缓存值，不执行公式";
                    }else{
                        var text=Decode();
                        if(ext==".jsonl"&&!String.IsNullOrEmpty(dialogue)){
                            var tabs=new TabControl{Dock=DockStyle.Fill};
                            var chat=new TabPage("对话记录");chat.Controls.Add(TextView(dialogue));
                            var original=new TabPage("原始 JSONL");original.Controls.Add(TextView(text));
                            tabs.TabPages.Add(chat);tabs.TabPages.Add(original);body.Controls.Add(tabs);
                        }else body.Controls.Add(TextView(text));
                    }
                }catch(Exception){
                    body.Controls.Clear();body.Controls.Add(TextView("该格式无法安全预览，或文件过大、已加密。请返回浏览器下载原文件。"));
                }finally {rendering=false;}
            };
        }

        Button PageButton(string text,int offset) {
            var control=new Button {Text=text,Left=tools.Width-offset,Top=9,Width=94,Height=31,
                Visible=ext==".pdf",Enabled=false,Anchor=AnchorStyles.Top|AnchorStyles.Right};
            tools.Controls.Add(control);return control;
        }
        void SetImage(Stream stream) {
            using(var image=Image.FromStream(stream,false,true)){
                var previous=picture.Image;picture.Image=new Bitmap(image);
                if(previous!=null)previous.Dispose();
            }
        }
        async Task RenderPage(uint number){
            rendering=true;prev.Enabled=next.Enabled=false;
            try{
                var png=await pdf.Page(bytes,number);
                using(var image=new MemoryStream(png,false))SetImage(image);
                page=number;caption.Text="PDF    /    第 "+(page+1)+" 页，共 "+pdf.PageCount+" 页";
            }catch(Exception){caption.Text="此页无法渲染，请下载原文件查看。";}
            finally{rendering=false;prev.Enabled=page>0;next.Enabled=page+1<pdf.PageCount;}
        }
        string Decode(){
            using(var reader=new StreamReader(new MemoryStream(bytes,false),new UTF8Encoding(false,true),true)){
                var value=reader.ReadToEnd();
                if(value.Contains('\0'))throw new InvalidDataException();
                return value;
            }
        }
        static RichTextBox TextView(string text) {
            if(text.Length>1000000)text=text.Substring(0,1000000)+"\n\n已截断预览，请下载完整文件。";
            return new RichTextBox {ReadOnly=true,DetectUrls=false,EnableAutoDragDrop=false,
                BorderStyle=BorderStyle.None,BackColor=Color.White,ForeColor=Color.FromArgb(23,46,66),
                Dock=DockStyle.Fill,Font=new Font("Microsoft YaHei UI",10.5F),Text=text};
        }

        static XDocument ReadXml(ZipArchiveEntry entry){
            if(entry.Length>8*1024*1024)throw new InvalidDataException();
            var settings=new XmlReaderSettings {XmlResolver=null,DtdProcessing=DtdProcessing.Prohibit,MaxCharactersInDocument=8*1024*1024};
            using(var input=entry.Open())
            using(var reader=XmlReader.Create(input,settings))return XDocument.Load(reader,LoadOptions.None);
        }
        static string CellText(XElement node,XNamespace ns){
            return String.Concat(node.Descendants(ns+"t").Select(n=>n.Value));
        }
        Control Spreadsheet(){
            using(var zip=new ZipArchive(new MemoryStream(bytes,false),ZipArchiveMode.Read)){
                var sheet=zip.GetEntry("xl/worksheets/sheet1.xml");
                if(sheet==null)throw new InvalidDataException();
                var sheetDoc=ReadXml(sheet);XNamespace ns=sheetDoc.Root.Name.Namespace;
                var shared=zip.GetEntry("xl/sharedStrings.xml");
                string[] names=shared==null?new string[0]:ReadXml(shared).Descendants(ns+"si").Select(n=>CellText(n,ns)).ToArray();
                var rows=new List<string[]>();int width=1;
                foreach(var row in sheetDoc.Descendants(ns+"row").Take(200)){
                    var cells=new string[52];int fallback=0;
                    foreach(var item in row.Elements(ns+"c").Take(52)){
                        int pos=0;
                        foreach(char ch in (string)item.Attribute("r")??""){
                            if(ch<'A'||ch>'Z'||pos>52)break;
                            pos=pos*26+(ch-'A'+1);
                        }
                        int col=pos==0?fallback:pos-1;
                        if(col>=52)continue;
                        fallback=col+1;
                        var type=(string)item.Attribute("t");
                        string value=type=="inlineStr"?CellText(item,ns):(string)item.Element(ns+"v")??"";
                        int index;
                        if(type=="s"&&Int32.TryParse(value,out index)&&index>=0&&index<names.Length)value=names[index];
                        cells[col]=value.Length>2000?value.Substring(0,2000)+"…":value;
                        width=Math.Max(width,col+1);
                    }
                    rows.Add(cells);
                }
                var grid=new DataGridView {Dock=DockStyle.Fill,ReadOnly=true,AllowUserToAddRows=false,AllowUserToDeleteRows=false,BackgroundColor=Color.White};
                for(int i=0;i<width;i++){
                    string title=(i>=26?"A":"")+(char)('A'+i%26);
                    grid.Columns.Add(title,title);grid.Columns[i].Width=140;
                }
                foreach(var row in rows)grid.Rows.Add(row.Take(width).Cast<object>().ToArray());
                return grid;
            }
        }
    }
}
