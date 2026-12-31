using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;

namespace OpenClawMigration {
    internal sealed class Transfer {
        public int files { get; set; }
        public int uploaded { get; set; }
        public int reused { get; set; }
        public int deferred { get; set; }
        public long uploadedBytes { get; set; }
        public long reusedBytes { get; set; }
    }
    internal sealed class BrowserEntry {
        public string path { get; set; }
        public string alias { get; set; }
        public long? size { get; set; }
        internal bool Folder { get { return !size.HasValue; } }
        internal string Name { get { return path.Substring(path.LastIndexOf('/')+1); } }
        internal string Parent { get { int k=path.LastIndexOf('/'); return k==-1?"":path.Substring(0,k); } }
    }
    internal sealed class Reply {
        public BrowserEntry[] entries { get; set; }
        public int deferred { get; set; }
        public int downloaded { get; set; }
        public int aliasWarnings { get; set; }
        public string onlineIndex { get; set; }
        public string block { get; set; }
        public string dialogue { get; set; }
        public Transfer transfer { get; set; }
        public string message { get; set; }
        public string error { get; set; }
        public string receipt { get; set; }
        public string scanReceipt { get; set; }
        public string plannedReceipt { get; set; }
        public string[] roots { get; set; }
        public string[] locks { get; set; }
        public string[] issues { get; set; }
        public int rootCount { get; set; }
        public int lockCount { get; set; }
        public int trees { get; set; }
        public int rabbit { get; set; }
        public int? files { get; set; }
        public int? verified { get; set; }
        public int eligible { get; set; }
        public int archiveOnly { get; set; }
        public int review { get; set; }
        public long bytes { get; set; }
        public bool done { get; set; }
    }

    internal sealed class Job {
        public string Command, Source, Endpoint, Bucket, Space, RuntimePrefix, ArchivePrefix;
        public string DbHost, DbPort, DbUser, DbPassword, RuntimeUser, RuntimeSecret, ArchiveUser, ArchiveSecret;
        public string Plan, Receipt, Destination, Selection;
    }

    internal static class Engine {
        internal static Stream Resource(string name) {
            var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(name);
            if (stream == null) throw new InvalidDataException();
            return stream;
        }

        internal static string ReadText(string name) {
            using (var reader = new StreamReader(Resource(name), Encoding.UTF8)) return reader.ReadToEnd().Trim();
        }

        internal static void Extract(string node) {
            using (var output = new FileStream(node,FileMode.CreateNew,FileAccess.Write,FileShare.None))
            using (var source = new GZipStream(Resource("node.gz"),CompressionMode.Decompress)) {
                source.CopyTo(output);
            }
        }

        internal static ProcessStartInfo StartInfo(string node, Job job) {
            var p = new ProcessStartInfo {
                FileName=node, WorkingDirectory=Path.GetDirectoryName(node), Arguments="--input-type=module -",
                UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=true, RedirectStandardOutput=true,
                RedirectStandardError=true, StandardOutputEncoding=Encoding.UTF8, StandardErrorEncoding=Encoding.UTF8
            };
            var env=p.EnvironmentVariables;
            env.Clear();
            foreach (var k in new[]{"SystemRoot","WINDIR","TEMP","TMP","USERPROFILE","LOCALAPPDATA","SystemDrive"}) {
                var value=Environment.GetEnvironmentVariable(k);
                if(!String.IsNullOrEmpty(value)) env[k]=value;
            }
            env["PATH"]=Environment.SystemDirectory;
            env["AWS_EC2_METADATA_DISABLED"]="true";
            env["AWS_CONFIG_FILE"]=Path.Combine(p.WorkingDirectory,"no-config");
            env["AWS_SHARED_CREDENTIALS_FILE"]=Path.Combine(p.WorkingDirectory,"no-credentials");
            env["MIG_COMMAND"]=job.Command;
            if(job.Source!=null) env["OC_STATE"]=job.Source;
            if(job.Command=="scan") return p;
            env["OC_NAMESPACE"]=job.Space;
            env["OC_MINIO_ENDPOINT"]=job.Endpoint;
            env["OC_ALLOW_INSECURE_HTTP"]=job.Endpoint.StartsWith("http://", StringComparison.OrdinalIgnoreCase) ? "1":"0";
            env["OC_MINIO_BUCKET"]=job.Bucket;
            env["OC_ARCHIVE_BUCKET"]=job.Bucket;
            env["OC_MINIO_PREFIX"]=job.RuntimePrefix;
            env["OC_ARCHIVE_PREFIX"]=job.ArchivePrefix;
            if(job.Command=="plan"||job.Command=="sync"||job.Command=="finish"||job.Command=="apply"||job.Command=="verify") {
                env["MYSQL_HOST"]=job.DbHost;
                env["MYSQL_PORT"]=job.DbPort;
                env["MYSQL_USER"]=job.DbUser;
                env["MYSQL_PASSWORD"]=job.DbPassword;
                env["MYSQL_DATABASE"]="agentscope_service";
                env["MIG_PLAN"]=job.Plan;
                if(job.Command!="plan"&&job.Command!="sync") {
                    env["OPENCLAW_CLUSTER_ACCESS_KEY_ID"]=job.RuntimeUser;
                    env["OPENCLAW_CLUSTER_ACCESS_KEY_SECRET"]=job.RuntimeSecret;
                }
            }
            if(job.Command!="plan") {
                env["OPENCLAW_ARCHIVE_ACCESS_KEY_ID"]=job.ArchiveUser;
                env["OPENCLAW_ARCHIVE_ACCESS_KEY_SECRET"]=job.ArchiveSecret;
            }
            if(job.Receipt!=null) env["MIG_RECEIPT"]=job.Receipt;
            if(job.Selection!=null) env["MIG_SELECTION"]=job.Selection;
            if(job.Destination!=null) env["MIG_DEST"]=job.Destination;
            return p;
        }

        internal static bool Run(Job job, Action<Reply> report) {
            var root=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "OpenClaw","Migration","engine-"+Guid.NewGuid().ToString("N"));
            var node=Path.Combine(root,"node.exe");
            Directory.CreateDirectory(root);
            try {
                Extract(node);
                using(var handle=new FileStream(node,FileMode.Open,FileAccess.Read,FileShare.Read))
                using(var sha=SHA256.Create())
                using(var child=new Process()) {
                    string hash=BitConverter.ToString(sha.ComputeHash(handle)).Replace("-","").ToLowerInvariant();
                    if(hash!=ReadText("node.sha256")) throw new InvalidDataException();
                    child.StartInfo=StartInfo(node,job);
                    child.Start();
                    var errors=child.StandardError.ReadToEndAsync();
                    using(var stream=Resource("engine.mjs")) {
                        stream.CopyTo(child.StandardInput.BaseStream);
                    }
                    child.StandardInput.Close();
                    var json=new JavaScriptSerializer { MaxJsonLength=16777216 };
                    bool ok=false;
                    string line;
                    while((line=child.StandardOutput.ReadLine())!=null) {
                        var reply=json.Deserialize<Reply>(line);
                        report(reply);
                        if(reply.done) ok=true;
                    }
                    child.WaitForExit();
                    errors.GetAwaiter().GetResult();
                    return child.ExitCode==0 && ok;
                }
            } finally {
                // Delete only this run's two known paths. Never recurse through user data.
                try { File.Delete(node); Directory.Delete(root,false); } catch (IOException) {}
                catch(UnauthorizedAccessException) {}
            }
        }
    }
}
