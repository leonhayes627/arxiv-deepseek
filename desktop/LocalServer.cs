using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

internal sealed class LocalServer : IDisposable {
    readonly string session = Guid.NewGuid().ToString("N");
    Process child;
    IntPtr job;
    public Uri Origin { get; private set; }
    public bool Exited { get { return child == null || child.HasExited; } }

    static HttpWebRequest Request(Uri url, int timeout) {
        var request = (HttpWebRequest)WebRequest.Create(url);
        request.Proxy = null;
        request.Timeout = request.ReadWriteTimeout = timeout;
        request.KeepAlive = false;
        request.AllowAutoRedirect = false;
        return request;
    }

    // HttpWebRequest.ReadWriteTimeout only limits each individual read.
    // An unrelated listener on a reused port can otherwise hold startup or
    // the close check open indefinitely by trickling bytes.
    static string ReadPrefix(HttpWebRequest request, int length) {
        using (var timer = new Timer(delegate { request.Abort(); }, null, request.Timeout, Timeout.Infinite))
        using (var response = (HttpWebResponse)request.GetResponse()) {
            if (response.StatusCode != HttpStatusCode.OK) return "";
            using (var input = new StreamReader(response.GetResponseStream())) {
                var chars = new char[length];
                return new string(chars, 0, input.ReadBlock(chars, 0, chars.Length));
            }
        }
    }

    static int Port(int requested) {
        var listener = new TcpListener(IPAddress.Loopback, requested);
        try {
            listener.ExclusiveAddressUse = true;
            listener.Start();
            return ((IPEndPoint)listener.LocalEndpoint).Port;
        } finally { listener.Stop(); }
    }

    static int SelectPort() {
        int preferred;
        if (!Int32.TryParse(Environment.GetEnvironmentVariable("ARXIV_DESKTOP_PORT"), out preferred) ||
            preferred < 0 || preferred > 65535) preferred = 3000;
        try { return Port(preferred); }
        catch (SocketException) {
            // Avoid two independent task queues modifying a library served by the browser edition.
            var address = new Uri("http://127.0.0.1:" + preferred + "/api/papers");
            try {
                const string marker = "{\"papers\":[";
                if (ReadPrefix(Request(address, 1300), marker.Length) == marker) {
                    throw new InvalidOperationException("浏览器版正在运行。请先确认翻译已完成，再关闭它的启动窗口并重新打开桌面版。");
                }
            } catch (WebException) {} catch (IOException) {} catch (ObjectDisposedException) {}
            return Port(0);
        }
    }

    public async Task StartAsync(string library, CancellationToken token) {
        int port = await Task.Run(() => SelectPort());
        token.ThrowIfCancellationRequested();
        Origin = new Uri("http://127.0.0.1:" + port + "/");
        var start = new ProcessStartInfo(Path.Combine(Program.Runtime, "node.exe"), "server.js") {
            WorkingDirectory = Path.Combine(Program.Runtime, "app"),
            CreateNoWindow = true, UseShellExecute = false, WindowStyle = ProcessWindowStyle.Hidden,
            RedirectStandardError = true, RedirectStandardOutput = true
        };
        var env = start.EnvironmentVariables;
        env.Remove("NODE_OPTIONS");
        env.Remove("NODE_PATH");
        env.Remove("__NEXT_PRIVATE_STANDALONE_CONFIG");
        env["HOSTNAME"] = "127.0.0.1";
        env["PORT"] = port.ToString();
        env["NODE_ENV"] = "production";
        env["NEXT_TELEMETRY_DISABLED"] = "1";
        env["ARXIV_CACHE_ROOT"] = library;
        env["ARXIV_PDFTEX_ROOT"] = Path.Combine(Program.Runtime, "pdftex");
        env.Remove("HJFY_BIN");
        env["ARXIV_DESKTOP_SESSION"] = session;
        child = Process.Start(start);
        job = JobObject.Attach(child);
        child.BeginErrorReadLine();
        child.BeginOutputReadLine();
        var watch = Stopwatch.StartNew();
        while (watch.Elapsed.TotalSeconds < 35) {
            token.ThrowIfCancellationRequested();
            if (Exited) throw new IOException("本地服务启动失败。请重新打开程序，或检查是否有其他软件占用了端口 " + port + "。");
            if (await Task.Run(() => Active(1000)) >= 0) return;
            await Task.Delay(140, token);
        }
        throw new IOException("等待本地服务超时。请确认本机允许访问 127.0.0.1。");
    }

    // The WebView never receives this value. A stale server or an unrelated process cannot pass this check.
    public int Active(int timeout) {
        try {
            var current = child;
            if (current == null || current.HasExited) return -1;
            var request = Request(new Uri(Origin, "api/desktop"), timeout);
            request.Headers.Set("X-Arxiv-Session", session);
            var text = ReadPrefix(request, 257);
            if (text.Length == 0 || text.Length > 256) return -1;
            var json = new JavaScriptSerializer { MaxJsonLength = 256, RecursionLimit = 4 };
            var info = json.DeserializeObject(text) as Dictionary<string, object>;
            object pid, jobs;
            if (info != null && info.TryGetValue("pid", out pid) && pid is int && (int)pid == current.Id &&
                info.TryGetValue("jobs", out jobs) && jobs is int && (int)jobs >= 0) return (int)jobs;
        } catch (WebException) {} catch (IOException) {} catch (ArgumentException) {} catch (InvalidOperationException) {}
        catch (FormatException) {} catch (OverflowException) {}
        return -1;
    }

    public void Dispose() {
        if (job != IntPtr.Zero) { JobObject.CloseHandle(job); job = IntPtr.Zero; }
        var current = child;
        child = null;
        if (current == null) return;
        try {
            if (!current.WaitForExit(300)) { current.Kill(); current.WaitForExit(2000); }
        } catch (InvalidOperationException) {} catch (System.ComponentModel.Win32Exception) {}
        finally { current.Dispose(); }
    }

    // Windows automatically closes the private job if the desktop process exits unexpectedly.
    static class JobObject {
        [StructLayout(LayoutKind.Sequential)]
        struct Limits {
            public long processTime, jobTime;
            public uint flags;
            public UIntPtr min, max;
            public uint active;
            public UIntPtr affinity;
            public uint priority, schedule;
            public ulong readOps, writeOps, otherOps, readBytes, writeBytes, otherBytes;
            public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
        }
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
        static extern IntPtr CreateJobObject(IntPtr attributes, string name);
        [DllImport("kernel32.dll")]
        static extern bool SetInformationJobObject(IntPtr handle, int info, ref Limits data, int size);
        [DllImport("kernel32.dll")]
        static extern bool AssignProcessToJobObject(IntPtr handle, IntPtr process);
        [DllImport("kernel32.dll")]
        internal static extern bool CloseHandle(IntPtr handle);
        public static IntPtr Attach(Process p) {
            var limits = new Limits { flags = 0x2000 };
            IntPtr handle = CreateJobObject(IntPtr.Zero, null);
            if (handle != IntPtr.Zero) {
                if (SetInformationJobObject(handle, 9, ref limits, Marshal.SizeOf(limits)) &&
                    AssignProcessToJobObject(handle, p.Handle)) return handle;
                CloseHandle(handle);
            }
            return IntPtr.Zero;
        }
    }
}
