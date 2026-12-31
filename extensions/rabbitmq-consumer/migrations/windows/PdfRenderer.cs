using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Threading.Tasks;

namespace OpenClawMigration {
    // One renderer per open document. Only the generic runtime is unpacked.
    // The document travels over a pipe and the process receives no store credentials.
    internal sealed class PdfRenderer : IDisposable {
        readonly string root;
        readonly Process child=new Process();
        bool running,disposed;
        internal uint PageCount { get; private set; }
        internal PdfRenderer(){
            root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OpenClaw","Migration","pdf-"+Guid.NewGuid().ToString("N"));
        }
        void Start(byte[] document){
            Directory.CreateDirectory(root);
            using(var archive=new ZipArchive(Engine.Resource("pdf.zip"),ZipArchiveMode.Read)){
                foreach(var entry in archive.Entries){
                    string dest=Path.GetFullPath(Path.Combine(root,entry.FullName));
                    if(!dest.StartsWith(root+"\\",StringComparison.OrdinalIgnoreCase))throw new InvalidDataException();
                    if(String.IsNullOrEmpty(entry.Name))continue;
                    Directory.CreateDirectory(Path.GetDirectoryName(dest));
                    using(var src=entry.Open())
                    using(var file=new FileStream(dest,FileMode.CreateNew,FileAccess.Write,FileShare.None))src.CopyTo(file);
                }
            }
            var node=Path.Combine(root,"node.exe");
            Engine.Extract(node);
            using(var stream=new FileStream(node,FileMode.Open,FileAccess.Read,FileShare.Read))
            using(var sha=SHA256.Create()){
                var hash=BitConverter.ToString(sha.ComputeHash(stream)).Replace("-","").ToLowerInvariant();
                if(hash!=Engine.ReadText("node.sha256"))throw new InvalidDataException();
                child.StartInfo=Engine.StartInfo(node,new Job{Command="scan"});
                child.StartInfo.Arguments="--max-old-space-size=480 viewer.mjs";
                child.Start();running=true;
            }
            child.ErrorDataReceived+=delegate{};child.BeginErrorReadLine();
            var input=child.StandardInput.BaseStream;
            var size=BitConverter.GetBytes(document.Length);
            input.Write(size,0,size.Length);input.Write(document,0,document.Length);
        }
        internal async Task<byte[]> Page(byte[] document,uint page){
            if(disposed)throw new ObjectDisposedException("renderer");
            var work=Task.Run(delegate{
                if(!running)Start(document);
                var input=child.StandardInput.BaseStream;
                var code=BitConverter.GetBytes(page);
                input.Write(code,0,4);input.Flush();
                string line;
                while((line=child.StandardOutput.ReadLine())!=null){
                    if(!line.StartsWith("PAGE ",StringComparison.Ordinal))continue;
                    int end=line.IndexOf(' ',5);
                    uint total;
                    if(end<6||!UInt32.TryParse(line.Substring(5,end-5),out total)||total<=page)throw new InvalidDataException();
                    PageCount=total;
                    return Convert.FromBase64String(line.Substring(end+1));
                }
                throw new InvalidDataException();
            });
            if(await Task.WhenAny(work,Task.Delay(60000))!=work){
                if(running&&!child.HasExited)child.Kill();
                throw new TimeoutException();
            }
            return await work;
        }
        public void Dispose(){
            if(disposed)return;
            disposed=true;
            try{
                if(running&&!child.HasExited){
                    var end=BitConverter.GetBytes(UInt32.MaxValue);
                    child.StandardInput.BaseStream.Write(end,0,end.Length);
                    child.StandardInput.Close();
                    if(!child.WaitForExit(1000)){child.Kill();child.WaitForExit(2000);}
                }
            }catch(InvalidOperationException){}catch(IOException){}
            finally{
                child.Dispose();
                // Temporary path is created by this instance, never supplied by the archive.
                for(int i=0;i<4;i++){
                    try{if(Directory.Exists(root))Directory.Delete(root,true);break;}
                    catch(IOException){System.Threading.Thread.Sleep(100);}
                    catch(UnauthorizedAccessException){break;}
                }
            }
        }
    }
}
