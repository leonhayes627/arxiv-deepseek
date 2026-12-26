using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

internal static class Browser {
    internal static async Task OpenAsync(Form owner, Uri origin, CancellationToken token) {
        CoreWebView2Environment.SetLoaderDllFolderPath(Program.Runtime);
        var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(Program.Home, "WebView"));
        token.ThrowIfCancellationRequested();
        await Attach(owner, origin, origin, env, token);
    }

    static bool IsLocal(Uri url, Uri origin) {
        return url != null && url.Scheme == origin.Scheme && url.Host == origin.Host &&
            url.Port == origin.Port && url.UserInfo.Length == 0;
    }

    static void External(Uri url) {
        if (url == null || url.Scheme != "https" || url.UserInfo.Length != 0 || !url.IsDefaultPort) return;
        if (url.Host != "arxiv.org" && url.Host != "platform.deepseek.com") return;
        try { Process.Start(new ProcessStartInfo(url.AbsoluteUri) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) {
            MessageBox.Show("请先设置默认浏览器再打开外部链接。", Program.Title);
        }
    }

    static async Task Attach(Form owner, Uri url, Uri origin, CoreWebView2Environment env, CancellationToken token) {
        var view = new WebView2 { Dock = DockStyle.Fill, DefaultBackgroundColor = owner.BackColor };
        owner.Controls.Add(view);
        await view.EnsureCoreWebView2Async(env);
        token.ThrowIfCancellationRequested();
        if (owner.IsDisposed) return;
        var core = view.CoreWebView2;
        view.AllowExternalDrop = false;
        core.Settings.AreDevToolsEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsStatusBarEnabled = false;
        core.Settings.AreHostObjectsAllowed = false;
        core.Settings.IsWebMessageEnabled = false;
        core.PermissionRequested += (s, e) => e.State = CoreWebView2PermissionState.Deny;
        core.NavigationStarting += (s, e) => {
            Uri dest;
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out dest) || !IsLocal(dest, origin)) {
                e.Cancel = true;
                if (e.IsUserInitiated) External(dest);
            }
        };
        core.NewWindowRequested += (s, e) => {
            e.Handled = true;
            Uri dest;
            if (!e.IsUserInitiated || !Uri.TryCreate(e.Uri, UriKind.Absolute, out dest)) return;
            if (IsLocal(dest, origin)) {
                if (dest.AbsolutePath.StartsWith("/api/papers/", StringComparison.Ordinal) &&
                    dest.AbsolutePath.EndsWith("/pdf", StringComparison.Ordinal))
                    owner.BeginInvoke(new Action(() => ShowPdf(owner, origin, dest, env, token)));
                else core.Navigate(dest.AbsoluteUri);
            } else External(dest);
        };
        core.DownloadStarting += (s, e) => {
            string name = Path.GetFileName(e.ResultFilePath);
            string ext = Path.GetExtension(name).ToLowerInvariant();
            Uri dest;
            string source = e.DownloadOperation.Uri;
            if (source.StartsWith("blob:", StringComparison.OrdinalIgnoreCase)) source = source.Substring(5);
            if (!Uri.TryCreate(source, UriKind.Absolute, out dest) || !IsLocal(dest, origin) ||
                (ext != ".pdf" && ext != ".txt")) { e.Cancel = true; return; }
            var deferral = e.GetDeferral();
            e.Handled = true;
            owner.BeginInvoke(new Action(delegate {
                try {
                    using (var save = new SaveFileDialog()) {
                        save.Title = ext == ".pdf" ? "保存论文 PDF" :
                            (name.EndsWith("-校对草稿.txt", StringComparison.OrdinalIgnoreCase) ? "保存校对草稿" : "保存论文文本");
                        save.FileName = name;
                        save.Filter = ext == ".pdf" ? "PDF 文档|*.pdf" : "文本文件|*.txt";
                        save.DefaultExt = ext.Substring(1);
                        save.AddExtension = true;
                        save.OverwritePrompt = true;
                        save.RestoreDirectory = true;
                        if (save.ShowDialog(owner) == DialogResult.OK &&
                            String.Equals(Path.GetExtension(save.FileName), ext, StringComparison.OrdinalIgnoreCase))
                            e.ResultFilePath = save.FileName;
                        else e.Cancel = true;
                    }
                } catch (Exception) { e.Cancel = true; }
                finally { deferral.Complete(); }
            }));
        };
        var firstPage = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        core.NavigationCompleted += (s, e) => {
            if (!firstPage.Task.IsCompleted) firstPage.TrySetResult(e.IsSuccess);
        };
        core.ProcessFailed += (s, e) => {
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited && !owner.IsDisposed) {
                owner.BeginInvoke(new Action(() => { if (!view.IsDisposed) view.Reload(); }));
            }
        };
        core.Navigate(url.AbsoluteUri);
        var loaded = await Task.WhenAny(firstPage.Task, Task.Delay(30000, token));
        token.ThrowIfCancellationRequested();
        if (owner.IsDisposed) return;
        if (loaded != firstPage.Task || !firstPage.Task.Result) throw new IOException("阅读页面加载失败，请重新打开应用。");
        view.BringToFront();
        view.Focus();
    }

    static async void ShowPdf(Form parent, Uri origin, Uri dest, CoreWebView2Environment env, CancellationToken token) {
        if (parent.IsDisposed || token.IsCancellationRequested) return;
        var window = new Form {
            Text = "PDF 阅读 · " + Program.Title, StartPosition = FormStartPosition.CenterParent,
            Size = new Size(Math.Min(1050, parent.Width), parent.Height), Icon = parent.Icon, BackColor = parent.BackColor
        };
        window.Show(parent);
        ReaderForm.DarkTitle(window);
        try { await Attach(window, dest, origin, env, token); }
        catch (Exception e) {
            if (!window.IsDisposed && !token.IsCancellationRequested) {
                MessageBox.Show(window, e.GetBaseException().Message, window.Text);
                window.Close();
            }
        }
    }
}
