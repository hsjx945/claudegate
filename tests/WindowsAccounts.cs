using System;
using System.IO;
using System.Threading.Tasks;
using ClaudeGateTray;
class Probe {
    [STAThread]
    static void Main(string[] args) {
        string path = Path.GetTempFileName();
        try {
            var a = new byte[]{1};
            var b = new byte[]{2};
            File.WriteAllBytes(path,a);
            CodexAccounts.ReplaceVerified(path,a,b,()=>Task.FromResult(File.ReadAllBytes(path)[0]==2)).GetAwaiter().GetResult();
            try {
                CodexAccounts.ReplaceVerified(path,b,a,()=>Task.FromResult(false)).GetAwaiter().GetResult();
                throw new Exception("bad verification");
            } catch(InvalidOperationException) {}
            if(File.ReadAllBytes(path)[0]!=2) throw new Exception("rollback");
            try {
                CodexAccounts.ReplaceVerified(path,b,a,delegate {
                    File.WriteAllBytes(path,new byte[]{3});
                    return Task.FromResult(false);
                }).GetAwaiter().GetResult();
                throw new Exception("unexpected verification");
            } catch(InvalidOperationException) {}
            if(File.ReadAllBytes(path)[0]!=3) throw new Exception("concurrent login overwritten");
            Console.WriteLine("Switch, rollback and concurrent login OK");
        } finally { File.Delete(path); }
        WorkbenchTests.Run(args);
        if(Array.IndexOf(args,"--live")>=0) {
            var entry=CodexAccounts.Inspect(Environment.GetEnvironmentVariable("CODEX_HOME") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),".codex"),true).GetAwaiter().GetResult();
            Console.WriteLine(entry.Plan+" "+entry.Five+" "+entry.Week+" reset "+entry.WeekReset);
            if(!entry.Loaded) Environment.ExitCode=1;
        }
    }
}
