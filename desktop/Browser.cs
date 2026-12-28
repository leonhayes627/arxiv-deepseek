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

    internal static Task<string> CloseWarning(Form owner, Uri origin) {
        return WindowPolicy.CloseWarning(delegate(string probe) {
            foreach (Control control in owner.Controls) {
                var view = control as WebView2;
                if (view == null || view.IsDisposed || view.CoreWebView2 == null) continue;
                Uri page;
                if (Uri.TryCreate(view.CoreWebView2.Source, UriKind.Absolute, out page) && WindowPolicy.IsLocal(page, origin))
                    return view.CoreWebView2.ExecuteScriptAsync(probe);
            }
            return Task.FromResult("null");
        }, 1400);
    }

    static bool Post(Form owner, Action action) {
        if (owner.IsDisposed || owner.Disposing || !owner.IsHandleCreated) return false;
        try { owner.BeginInvoke(action); return true; }
        catch (InvalidOperationException) { return false; }
    }

    static void External(Uri url) {
        if (!WindowPolicy.IsExternal(url)) return;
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
            if (!Uri.TryCreate(e.Uri, UriKind.Absolute, out dest) || !WindowPolicy.IsLocal(dest, origin)) {
                e.Cancel = true;
                if (e.IsUserInitiated) External(dest);
            }
        };
        core.NewWindowRequested += (s, e) => {
            e.Handled = true;
            Uri dest;
            if (!e.IsUserInitiated || !Uri.TryCreate(e.Uri, UriKind.Absolute, out dest)) return;
            if (WindowPolicy.IsLocal(dest, origin)) {
                if (WindowPolicy.IsPaperPdf(dest))
                    Post(owner, () => ShowPdf(owner, origin, dest, env, token));
                else core.Navigate(dest.AbsoluteUri);
            } else External(dest);
        };
        core.DownloadStarting += (s, e) => {
            string name, ext;
            if (!WindowPolicy.Download(origin, e.DownloadOperation.Uri, e.ResultFilePath, out name, out ext)) {
                e.Cancel = true;
                return;
            }
            var deferral = e.GetDeferral();
            e.Handled = true;
            if (!Post(owner, delegate {
                try {
                    if (owner.IsDisposed || view.IsDisposed || token.IsCancellationRequested) { e.Cancel = true; return; }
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
                            String.Equals(Path.GetExtension(save.FileName), ext, StringComparison.OrdinalIgnoreCase)) {
                            e.ResultFilePath = save.FileName;
                            WatchDownload(owner, e.DownloadOperation);
                        } else e.Cancel = true;
                    }
                } catch (Exception) { e.Cancel = true; }
                finally { deferral.Complete(); }
            })) {
                e.Cancel = true;
                deferral.Complete();
            }
        };
        var firstPage = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        core.NavigationCompleted += (s, e) => {
            if (!firstPage.Task.IsCompleted) firstPage.TrySetResult(e.IsSuccess);
        };
        core.ProcessFailed += (s, e) => {
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited && !owner.IsDisposed) {
                Post(owner, () => { if (!view.IsDisposed && !token.IsCancellationRequested) view.Reload(); });
            }
        };
        core.Navigate(url.AbsoluteUri);
        var loaded = await Task.WhenAny(firstPage.Task, Task.Delay(30000, token));
        token.ThrowIfCancellationRequested();
        if (owner.IsDisposed) return;
        if (loaded != firstPage.Task || !firstPage.Task.Result) {
            if (WindowPolicy.IsPaperPdf(url))
                throw new IOException("无法打开这一版 PDF。请返回论文页检查译本是否已更新或仍在编译，再重新打开 PDF。");
            throw new IOException("阅读页面加载失败，请重新打开应用。");
        }
        view.BringToFront();
        view.Focus();
    }

    // Handled downloads have no default WebView prompt on write failure.
    static void WatchDownload(Form owner, CoreWebView2DownloadOperation download) {
        EventHandler<object> changed = null;
        changed = delegate {
            if (download.State == CoreWebView2DownloadState.InProgress) return;
            download.StateChanged -= changed;
            if (download.State != CoreWebView2DownloadState.Interrupted ||
                download.InterruptReason == CoreWebView2DownloadInterruptReason.UserCanceled ||
                download.InterruptReason == CoreWebView2DownloadInterruptReason.UserShutdown) return;
            Post(owner, delegate {
                if (!owner.IsDisposed) MessageBox.Show(owner,
                    "文件未能完整保存。请检查目标目录的写入权限和剩余空间，再重新导出或下载。",
                    Program.Title, MessageBoxButtons.OK, MessageBoxIcon.Warning);
            });
        };
        download.StateChanged += changed;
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
