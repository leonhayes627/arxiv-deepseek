using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

[assembly: AssemblyTitle("arXiv 译读")]
[assembly: AssemblyProduct("arXiv 译读")]
[assembly: AssemblyDescription("DeepSeek 论文翻译与中英对照阅读")]
[assembly: AssemblyVersion("1.2.0.0")]
[assembly: AssemblyFileVersion("1.2.0.0")]

internal static class Program {
    internal const string Title = "arXiv 译读";
    internal static readonly string Home = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "ArxivReaderDesk");
    internal static string Runtime;
    internal static EventWaitHandle Wake;
    static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

    [STAThread]
    static void Main() {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        string name = @"Local\ArxivReaderDesk-" + WindowsIdentity.GetCurrent().User.Value;
        bool first;
        using (Wake = new EventWaitHandle(false, EventResetMode.AutoReset, name + "-activate"))
        using (var mutex = new Mutex(true, name, out first)) {
            if (!first) { Wake.Set(); return; }
            try {
                AppDomain.CurrentDomain.AssemblyResolve += Resolve;
                using (var form = new ReaderForm()) Application.Run(form);
            } catch (Exception e) {
                MessageBox.Show("无法打开窗口。\n" + e.GetBaseException().Message, Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            } finally {
                mutex.ReleaseMutex();
            }
        }
    }

    static Assembly Resolve(object sender, ResolveEventArgs args) {
        string name = new AssemblyName(args.Name).Name;
        if (Runtime == null || (name != "Microsoft.Web.WebView2.WinForms" && name != "Microsoft.Web.WebView2.Core")) return null;
        return Assembly.LoadFrom(Path.Combine(Runtime, name + ".dll"));
    }

    internal static string Library() {
        string configured = Environment.GetEnvironmentVariable("ARXIV_CACHE_ROOT");
        string file = Path.Combine(Home, "library.txt");
        bool saved = String.IsNullOrWhiteSpace(configured) && File.Exists(file);
        if (saved) configured = File.ReadAllText(file, Utf8).Trim();
        if (String.IsNullOrWhiteSpace(configured)) {
            saved = false;
            configured = Path.Combine(Home, "papers");
        }
        // Explorer's Copy as path includes a pair of quotes. It is still
        // one literal directory, never a command or a list of arguments.
        configured = configured.Trim();
        if (configured.Length > 2 && configured[0] == '"' && configured[configured.Length - 1] == '"')
            configured = configured.Substring(1, configured.Length - 2);
        try {
            string full = Path.GetFullPath(configured);
            if (saved && !Directory.Exists(full))
                throw new IOException("找不到之前的论文目录。请检查 " + file + " 中记录的路径。");
            Directory.CreateDirectory(full);
            return full;
        } catch (PathTooLongException) {
            throw new IOException("论文目录路径过长。请检查 ARXIV_CACHE_ROOT 或 " + file + "，使用较短的目录路径。原有论文未移动。");
        }
    }

    static string Hash(Stream input) {
        using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(input)).Replace("-", "").ToLowerInvariant();
    }

    static bool Valid(string folder) {
        try {
            string stamp = Path.Combine(folder, "complete");
            if (!File.Exists(stamp) || File.ReadAllText(stamp) != Bundle.Id ||
                !File.Exists(Path.Combine(folder, @"app\.next\BUILD_ID"))) return false;
            for (int i = 0; i < Bundle.Files.GetLength(0); i++) {
                using (var input = File.OpenRead(Path.Combine(folder, Bundle.Files[i, 0]))) {
                    if (Hash(input) != Bundle.Files[i, 1]) return false;
                }
            }
            return true;
        } catch (IOException) { return false; }
    }

    // Tens of thousands of small TeX files share their parent directories.
    // Reuse a single buffer and avoid opening each file again to set a timestamp.
    // The complete archive and critical runtime files are still verified.
    internal static void Expand(ZipArchive zip, string temp, CancellationToken stop, IProgress<string> status) {
        var created = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        byte[] buffer = new byte[65536];
        int completed = 0;
        foreach (var entry in zip.Entries) {
            if (++completed % 400 == 1)
                status.Report("正在安装本地组件 " + (100L * completed / zip.Entries.Count) + "%    仅首次启动需要展开文件");
            stop.ThrowIfCancellationRequested();
            string target = Path.GetFullPath(Path.Combine(temp, entry.FullName));
            if (entry.FullName.Contains(":") || !target.StartsWith(temp + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("安装包中包含无效路径。");
            string parent = entry.Name.Length == 0 ? target : Path.GetDirectoryName(target);
            if (created.Add(parent)) Directory.CreateDirectory(parent);
            if (entry.Name.Length == 0) continue;
            using (var source = entry.Open())
            using (var output = new FileStream(target, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                int length;
                while ((length = source.Read(buffer, 0, buffer.Length)) > 0) {
                    stop.ThrowIfCancellationRequested();
                    output.Write(buffer, 0, length);
                }
                if (output.Position != entry.Length) throw new InvalidDataException("安装包文件不完整。");
            }
        }
    }

    internal static void Install(CancellationToken stop, IProgress<string> status) {
        string parent = Path.Combine(Home, "runtime");
        Directory.CreateDirectory(parent);
        string stem = Bundle.Id.Substring(0, 20);
        string folder = Path.Combine(parent, stem);
        int attempt = 0;
        while (Directory.Exists(folder)) {
            if (Valid(folder)) { Runtime = folder; return; }
            // Keep a damaged version untouched. Never erase any part of the paper library.
            folder = Path.Combine(parent, stem + "-" + (++attempt));
        }
        status.Report("正在校验窗口和 pdfLaTeX 排版组件，首次启动需要一些时间…");
        string temp = Path.Combine(parent, "setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(temp);
        try {
            using (var input = Assembly.GetExecutingAssembly().GetManifestResourceStream("Arxiv.Bundle")) {
                if (input == null || Hash(input) != Bundle.Id) throw new InvalidDataException("安装包校验失败，请重新获取完整的 EXE。");
                input.Position = 0;
                using (var zip = new ZipArchive(input, ZipArchiveMode.Read)) {
                    Expand(zip, temp, stop, status);
                }
            }
            File.WriteAllText(Path.Combine(temp, "complete"), Bundle.Id, Utf8);
            if (!Valid(temp)) throw new InvalidDataException("本地组件校验失败。请确认磁盘有足够空间。");
            if (Path.GetDirectoryName(temp) != parent || Path.GetDirectoryName(folder) != parent)
                throw new IOException("本地组件目录无效。");
            Directory.Move(temp, folder);
            Runtime = folder;
        } finally {
            if (Directory.Exists(temp) && Path.GetDirectoryName(Path.GetFullPath(temp)) == parent &&
                Path.GetFileName(temp).StartsWith("setup-", StringComparison.Ordinal)) {
                try { Directory.Delete(temp, true); } catch (IOException) {} catch (UnauthorizedAccessException) {}
            }
        }
    }
}

internal sealed class ReaderForm : Form {
    readonly Label message = new Label();
    readonly TableLayoutPanel panel = new TableLayoutPanel();
    readonly CancellationTokenSource stop = new CancellationTokenSource();
    readonly System.Windows.Forms.Timer timer = new System.Windows.Forms.Timer();
    readonly LocalServer server = new LocalServer();
    FormWindowState previous = FormWindowState.Normal;
    bool ready, allowClose, checking, serviceNotice;

    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr handle);
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

    internal static void DarkTitle(Form form) {
        int dark = 1;
        try { DwmSetWindowAttribute(form.Handle, 20, ref dark, 4); } catch (DllNotFoundException) {}
    }

    internal ReaderForm() {
        Text = Program.Title + " " + Assembly.GetExecutingAssembly().GetName().Version.ToString(3);
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        Rectangle area = Screen.FromPoint(Cursor.Position).WorkingArea;
        Size = new Size(Math.Min(1330, (int)(area.Width * 0.93)), Math.Min(920, (int)(area.Height * 0.92)));
        MinimumSize = new Size(Math.Min(area.Width, 720), Math.Min(area.Height, 490));
        BackColor = Color.FromArgb(15, 18, 26);
        ForeColor = Color.FromArgb(232, 237, 248);
        Font = new Font("Microsoft YaHei UI", 10);
        panel.BackColor = BackColor;
        panel.Dock = DockStyle.Fill;
        panel.ColumnCount = 1;
        panel.RowCount = 5;
        panel.RowStyles.Add(new RowStyle(SizeType.Percent, 47));
        panel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        panel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        panel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        panel.RowStyles.Add(new RowStyle(SizeType.Percent, 53));
        panel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
        panel.Controls.Add(new PictureBox { Width = 58, Height = 58, SizeMode = PictureBoxSizeMode.Zoom,
            Image = new Icon(Icon, 64, 64).ToBitmap(), Anchor = AnchorStyles.None }, 0, 1);
        panel.Controls.Add(new Label { Text = Text, AutoSize = true, Anchor = AnchorStyles.None, Font = new Font(Font.FontFamily, 20, FontStyle.Bold), Padding = new Padding(0, 14, 0, 8) }, 0, 2);
        message.AutoSize = true;
        message.Anchor = AnchorStyles.None;
        message.ForeColor = Color.FromArgb(162, 177, 201);
        message.Text = "正在准备论文库…";
        panel.Controls.Add(message, 0, 3);
        Controls.Add(panel);
        Shown += async delegate { await OpenAsync(); };
        Resize += delegate { if (WindowState != FormWindowState.Minimized) previous = WindowState; };
        FormClosing += BeforeClose;
        timer.Interval = 300;
        timer.Tick += delegate {
            if (Program.Wake.WaitOne(0)) {
                if (WindowState == FormWindowState.Minimized) WindowState = previous;
                Show(); Activate(); SetForegroundWindow(Handle);
            }
            if (ready && !closing && !checking && !serviceNotice && server.Exited) ServiceStopped();
        };
        timer.Start();
    }

    bool closing { get { return stop.IsCancellationRequested || IsDisposed; } }

    async Task OpenAsync() {
        DarkTitle(this);
        bool openingBrowser = false;
        try {
            IProgress<string> info = new Progress<string>(value => { if (!closing) message.Text = value; });
            await Task.Run(() => Program.Install(stop.Token, info));
            if (closing) return;
            message.Text = "正在启动本地服务…";
            await server.StartAsync(Program.Library(), stop.Token);
            if (closing) return;
            message.Text = "正在打开阅读窗口…";
            openingBrowser = true;
            await Browser.OpenAsync(this, server.Origin, stop.Token);
            if (closing) return;
            panel.Hide();
            ready = true;
        } catch (Exception e) {
            if (closing) return;
            string error = e.GetBaseException().Message;
            if ((openingBrowser && !(e.GetBaseException() is IOException)) ||
                error.IndexOf("WebView2", StringComparison.OrdinalIgnoreCase) >= 0) {
                error += "\n请确认已安装 Microsoft Edge WebView2 运行时。";
            }
            MessageBox.Show(this, error, "无法启动 " + Program.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            Close();
        }
    }

    async void ServiceStopped() {
        serviceNotice = checking = true;
        try {
            string warning = await Browser.CloseWarning(this, server.Origin);
            if (closing) return;
            string text = "本地服务意外停止。已保存的译文仍在论文库中。";
            if (warning.Length != 0) {
                // Local TXT export still works without the Node service.
                MessageBox.Show(this, text + "\n" + warning + "\n窗口暂时保留。请核对内容后关闭并重新打开应用。",
                    Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
            MessageBox.Show(this, text + "请重新打开应用并按需继续。", Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            if (!closing) { allowClose = true; Close(); }
        } finally { checking = false; }
    }

    async void BeforeClose(object sender, FormClosingEventArgs e) {
        if (allowClose || !ready || e.CloseReason != CloseReason.UserClosing) return;
        e.Cancel = true;
        if (checking) return;
        checking = true;
        try {
            // Prevent a new submission between inspecting the WebView and
            // reading the native queue. Neither operation submits any work.
            int jobs;
            string warning;
            Enabled = false;
            try {
                warning = await Browser.CloseWarning(this, server.Origin);
                if (closing) return;
                jobs = server.Exited ? 0 : await Task.Run(() => server.Active(1800));
            } finally { if (!closing) Enabled = true; }
            if (closing) return;
            if (jobs != 0) {
                string text = jobs > 0 ? "仍有 " + jobs + " 篇论文正在处理或排队。" : "暂时无法确认是否有正在处理的论文。";
                if (warning.Length != 0) text += "\n" + warning;
                var choice = MessageBox.Show(this, text + "\n\n是　最小化并继续运行\n否　退出程序，未完成的进度可能丢失\n取消　返回窗口",
                    "关闭 " + Program.Title, MessageBoxButtons.YesNoCancel, MessageBoxIcon.Question, MessageBoxDefaultButton.Button1);
                if (choice == DialogResult.Yes) WindowState = FormWindowState.Minimized;
                if (choice != DialogResult.No) return;
            } else if (warning.Length != 0) {
                if (MessageBox.Show(this, warning + "\n\n确定退出并放弃未保存的内容吗？",
                    "关闭 " + Program.Title, MessageBoxButtons.YesNo, MessageBoxIcon.Warning,
                    MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            }
            allowClose = true;
            BeginInvoke(new Action(Close));
        } finally { checking = false; }
    }

    protected override void Dispose(bool disposing) {
        if (disposing && !stop.IsCancellationRequested) {
            stop.Cancel();
            timer.Dispose();
            server.Dispose();
        }
        base.Dispose(disposing);
    }
}
