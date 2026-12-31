import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'

const run = promisify(execFile)
const windows = process.env.SystemRoot || 'C:\\Windows'
const csc = path.join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')

// Use the framework compiler and a tiny fake server. No WebView installation,
// external process lookup, account, real application or packaged files needed.
test('Windows 桌面窗口离线回归', {
  skip: process.platform !== 'win32' || !existsSync(csc) ? '需要 Windows x64 和 .NET Framework 编译器' : false,
}, async t => {
  // The .NET Framework can expand Windows 8.3 aliases in TEMP.
  const temp = await realpath(tmpdir())
  const root = await mkdtemp(path.join(temp, 'arxiv-desktop-test-'))
  t.after(async () => {
    if (path.dirname(root) === temp && path.basename(root).startsWith('arxiv-desktop-test-'))
      await rm(root, { recursive: true, force: true, maxRetries: 3 })
  })
  const runtime = path.join(root, '窗口 A & B')
  await mkdir(path.join(runtime, 'app'), { recursive: true })
  const input = path.join(root, 'Probe.cs')
  const binary = path.join(runtime, 'node.exe')
  const env: NodeJS.ProcessEnv = {
    SystemRoot: windows, WINDIR: windows, TEMP: root, TMP: root, NODE_ENV: 'test', DEEPSEEK_API_KEY: '',
    ARXIV_CACHE_ROOT: root, ARXIV_DESKTOP_PORT: '0',
  }
  await writeFile(input, harness)
  const refs = ['System', 'System.Core', 'System.Drawing', 'System.Windows.Forms', 'System.IO.Compression',
    'System.IO.Compression.FileSystem', 'System.Web.Extensions']
  const sources = ['Program.cs', 'LocalServer.cs', 'WindowPolicy.cs'].map(name => path.resolve('desktop', name))
  await run(csc, ['/nologo', '/utf8output', '/target:exe', '/platform:x64', '/codepage:65001', '/main:Probe',
    '/out:' + binary, ...refs.map(name => '/reference:' + name + '.dll'), ...sources, input],
  { env, cwd: root, windowsHide: true, timeout: 30000 })
  const cases = {
    window: '空闲、未保存校对、保存中和无响应时分别判断，检查不读取文本',
    download: '允许本地 PDF 与草稿 TXT，拒绝异源下载、错误扩展名和未授权外链',
    library: '含中文、空格及资源管理器外层引号的目录都打开同一位置',
    port: '只在自建随机端口测试冲突，区分已启动的浏览器版和无关服务',
    status: '错误进程、超长与畸形响应均不视为空闲，慢流有总超时',
    startup: '含空格和中文的隔离运行目录可启动私有服务并正常回收',
    expand: '首次展开组件能逐字节还原文件，拒绝越界、重复写入和取消后的文件',
  }
  for (const [mode, name] of Object.entries(cases)) {
    await t.test(name, async () => {
      const { stdout } = await run(binary, [mode], { env, cwd: root, windowsHide: true, timeout: 15000 })
      assert.equal(stdout.trim(), 'ok')
    })
  }
})

const harness = String.raw`
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

static class Bundle {
    public const string Id = "test";
    public static readonly string[,] Files = new string[0, 2];
}
static class Browser {
    public static Task OpenAsync(Form form, Uri url, CancellationToken token) { throw new NotSupportedException(); }
    public static Task<string> CloseWarning(Form form, Uri url) { throw new NotSupportedException(); }
}

static class Probe {
    static void Check(bool ok, string name) { if (!ok) throw new Exception(name); }
    static string CheckWindow(string result) {
        return WindowPolicy.CloseWarning(s => Task.FromResult(result), 300).GetAwaiter().GetResult();
    }
    static void Window() {
        Check(CheckWindow("0") == "", "idle");
        Check(CheckWindow("1").Contains("草稿") && CheckWindow("2").Contains("请求") &&
            CheckWindow("3").Contains("校对"), "unsaved");
        Check(CheckWindow("null") == WindowPolicy.Unknown, "unavailable");
        var wait = new TaskCompletionSource<string>();
        Check(WindowPolicy.CloseWarning(s => wait.Task, 50).GetAwaiter().GetResult() == WindowPolicy.Unknown, "timeout");
        wait.SetException(new InvalidOperationException());
        Check(WindowPolicy.CloseWarning(delegate { throw new InvalidOperationException(); }, 100)
            .GetAwaiter().GetResult() == WindowPolicy.Unknown, "renderer");
        string query = WindowPolicy.Probe;
        Check(query.Contains("data-unsaved") && !query.Contains(".value") && !query.Contains("textContent"), "flags only");
    }
    static void Downloads() {
        var origin = new Uri("http://127.0.0.1:53800/");
        string name, ext;
        Check(WindowPolicy.IsPaperPdf(new Uri(origin, "api/papers/math%2F0309136v2/pdf?v=123#page=5")), "versioned pdf");
        Check(!WindowPolicy.IsPaperPdf(new Uri(origin, "api/papers/2501.01111/text?mode=zh")), "text export");
        Check(WindowPolicy.Download(origin, origin + "api/papers/2501.01111/pdf?v=12", @"C:\目录 A\中文译本.PDF", out name, out ext)
            && name == "中文译本.PDF" && ext == ".pdf", "pdf");
        Check(WindowPolicy.Download(origin, "blob:" + origin + "id", "版本 2-校对草稿.txt", out name, out ext), "draft");
        foreach (string file in new string[] { null, "", "fake.pdf.exe", "a\0b.pdf", "x.pdf:y.txt", "bad.bin" })
            Check(!WindowPolicy.Download(origin, origin.AbsoluteUri, file, out name, out ext), "bad name");
        foreach (string url in new string[] { null, "blob:null/data", "http://127.0.0.1:53801/",
            "blob:https://arxiv.org/path", "https://arxiv.org/pdf/2501.01111", "file:///D:/a.pdf" })
            Check(!WindowPolicy.Download(origin, url, "test.pdf", out name, out ext), "bad origin");
        Check(WindowPolicy.IsExternal(new Uri("https://arxiv.org/abs/2501.01111")), "arxiv");
        Check(WindowPolicy.IsExternal(new Uri("https://platform.deepseek.com/api_keys")), "provider");
        foreach (string target in new[] {"http://arxiv.org/", "https://arxiv.org:8443/", "https://arxiv.org.invalid/",
            "https://user@arxiv.org/", "file:///C:/sample.txt"})
            Check(!WindowPolicy.IsExternal(new Uri(target)), "unexpected external");
    }
    static void Library() {
        string dir = Path.Combine(Environment.GetEnvironmentVariable("ARXIV_CACHE_ROOT"), "空间 A & B");
        Environment.SetEnvironmentVariable("ARXIV_CACHE_ROOT", dir);
        Check(Program.Library() == Path.GetFullPath(dir) && Directory.Exists(dir), "unicode directory");
        Environment.SetEnvironmentVariable("ARXIV_CACHE_ROOT", "\"" + dir + "\"");
        Check(Program.Library() == Path.GetFullPath(dir), "quoted directory");
    }
    static TcpListener Listen(int port) {
        var listener = new TcpListener(IPAddress.Loopback, port);
        listener.ExclusiveAddressUse = true;
        listener.Start();
        return listener;
    }
    static void Reply(TcpClient client, string payload, int delay, string session) {
        using (client)
        using (var stream = client.GetStream()) {
            stream.ReadTimeout = 2000;
            var input = new StreamReader(stream);
            string line;
            bool allowed = session == null;
            while (!String.IsNullOrEmpty(line = input.ReadLine()))
                if (String.Equals(line, "X-Arxiv-Session: " + session, StringComparison.OrdinalIgnoreCase)) allowed = true;
            byte[] body = Encoding.ASCII.GetBytes(allowed ? payload : "{}");
            var head = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " + body.Length + "\r\n\r\n");
            stream.Write(head, 0, head.Length);
            if (delay == 0) stream.Write(body, 0, body.Length);
            else foreach (byte b in body) { stream.WriteByte(b); stream.Flush(); Thread.Sleep(delay); }
        }
    }
    static void Mock(string body, int delay, Action<int> check) {
        var listener = Listen(0);
        var work = Task.Run(delegate {
            try { Reply(listener.AcceptTcpClient(), body, delay, null); }
            catch (IOException) {} catch (SocketException) {} catch (ObjectDisposedException) {}
        });
        try { check(((IPEndPoint)listener.LocalEndpoint).Port); }
        finally { listener.Stop(); work.Wait(3000); }
    }
    static void Port() {
        var select = typeof(LocalServer).GetMethod("SelectPort", BindingFlags.Static | BindingFlags.NonPublic);
        Mock("other service", 0, p => {
            Environment.SetEnvironmentVariable("ARXIV_DESKTOP_PORT", p.ToString());
            int port = (int)select.Invoke(null, null);
            Check(port > 0 && port != p, "fallback port");
        });
        Mock("{\"papers\":[]}", 0, p => {
            Environment.SetEnvironmentVariable("ARXIV_DESKTOP_PORT", p.ToString());
            try { select.Invoke(null, null); throw new Exception("two queues"); }
            catch (TargetInvocationException e) { Check(e.InnerException is InvalidOperationException, "browser detected"); }
        });
    }
    static void Status() {
        var server = new LocalServer();
        var field = typeof(LocalServer).GetField("child", BindingFlags.NonPublic | BindingFlags.Instance);
        string prefix = "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"jobs\":";
        // The current harness process supplies a synthetic PID. Never kill or
        // dispose it through the server; there is no real desktop instance.
        field.SetValue(server, Process.GetCurrentProcess());
        try {
            Action<string, int, int> probe = (response, delay, expected) => Mock(response, delay, p => {
                typeof(LocalServer).GetProperty("Origin").SetValue(server, new Uri("http://127.0.0.1:" + p + "/"));
                int jobs = server.Active(delay == 0 ? 1500 : 250);
                Check(jobs == expected, "status");
            });
            probe(prefix + "2}", 0, 2);
            probe(prefix + "0}", 0, 0);
            probe("{\"pid\":-10,\"jobs\":0}", 0, -1);
            foreach (var value in new[] {"-9", "false", "\"0\"", "2147483648", "null", "{}", "1.1"})
                probe(prefix + value + "}", 0, -1);
            probe(prefix + "0}" + new String(' ', 3000), 0, -1);
            probe(new String(' ', 20) + prefix + "0}", 35, -1);
        } finally { field.SetValue(server, null); }
    }
    static void Child() {
        string id = Environment.GetEnvironmentVariable("ARXIV_DESKTOP_SESSION");
        Check(!String.IsNullOrEmpty(id), "session");
        Check(Environment.GetEnvironmentVariable("HOSTNAME") == "127.0.0.1", "address");
        Check(Environment.GetEnvironmentVariable("ARXIV_CACHE_ROOT").EndsWith("中文 目录"), "library");
        Check(String.IsNullOrEmpty(Environment.GetEnvironmentVariable("NODE_OPTIONS")), "node options");
        var listener = Listen(Int32.Parse(Environment.GetEnvironmentVariable("PORT")));
        string body = "{\"pid\":" + Process.GetCurrentProcess().Id + ",\"jobs\":1}";
        var watch = Stopwatch.StartNew();
        try {
            while (watch.ElapsedMilliseconds < 9000) {
                if (listener.Pending()) Reply(listener.AcceptTcpClient(), body, 0, id);
                else Thread.Sleep(20);
            }
        } finally { listener.Stop(); }
    }
    static void Unpack(string folder, CancellationToken cancellation, params string[] names) {
        using (var memory = new MemoryStream()) {
            using (var zip = new ZipArchive(memory, ZipArchiveMode.Create, true)) {
                foreach (var name in names) {
                    var item = zip.CreateEntry(name);
                    if (name.EndsWith("/")) continue;
                    using (var stream = item.Open()) {
                        var contents = Encoding.UTF8.GetBytes(name + new string('x', 180015) + "正文");
                        stream.Write(contents, 0, contents.Length);
                    }
                }
            }
            memory.Position = 0;
            using (var zip = new ZipArchive(memory, ZipArchiveMode.Read)) {
                Program.Expand(zip, folder, cancellation, new Progress<string>());
            }
        }
    }
    static void Expand() {
        var top = Environment.GetEnvironmentVariable("ARXIV_CACHE_ROOT");
        var folder = Path.Combine(top, "临时组件");
        Directory.CreateDirectory(folder);
        var names = new[] { "tex/", "tex/first.sty", "tex/second.sty", "app/sub/程序.js" };
        Unpack(folder, CancellationToken.None, names);
        for (int i = 1; i < names.Length; i++) {
            var value = File.ReadAllText(Path.Combine(folder, names[i]));
            Check(value == names[i] + new string('x', 180015) + "正文", "contents");
        }
        try { Unpack(folder, CancellationToken.None, "../outside.txt"); throw new Exception("outside"); }
        catch (InvalidDataException) {}
        Check(!File.Exists(Path.Combine(top, "outside.txt")), "outside write");
        try { Unpack(folder, CancellationToken.None, names[1]); throw new Exception("duplicate"); }
        catch (IOException) {}
        try { Unpack(folder, new CancellationToken(true), "cancelled"); throw new Exception("cancellation"); }
        catch (OperationCanceledException) {}
        Check(!File.Exists(Path.Combine(folder, "cancelled")), "cancelled write");
    }
    static void Startup() {
        Program.Runtime = AppDomain.CurrentDomain.BaseDirectory;
        var library = Path.Combine(Environment.GetEnvironmentVariable("ARXIV_CACHE_ROOT"), "中文 目录");
        Environment.SetEnvironmentVariable("NODE_OPTIONS", "fixture");
        using (var stop = new CancellationTokenSource(6500))
        using (var service = new LocalServer()) {
            service.StartAsync(library, stop.Token).GetAwaiter().GetResult();
            Check(service.Origin.IsLoopback && service.Origin.Port > 0 && service.Active(1500) == 1, "startup");
        }
    }
    public static int Main(string[] args) {
        try {
            switch (args[0]) {
                case "window": Window(); break;
                case "download": Downloads(); break;
                case "library": Library(); break;
                case "port": Port(); break;
                case "status": Status(); break;
                case "startup": Startup(); break;
                case "expand": Expand(); break;
                case "server.js": Child(); return 0;
                default: return 1;
            }
            Console.WriteLine("ok");
            return 0;
        } catch (Exception e) {
            Console.Error.WriteLine(e.GetType().Name + ": " + e.Message);
            return 1;
        }
    }
}
`
