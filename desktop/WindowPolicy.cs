using System;
using System.IO;
using System.Threading.Tasks;

internal static class WindowPolicy {
    // Disposing a native WebView does not run the browser's beforeunload
    // confirmation. Only ask for presence flags, never text or credentials.
    internal const string Probe = "(function(){if(!document.body)return -1;" +
        "var draft=document.querySelector('dialog.corrections[open][data-unsaved=true]');" +
        "var pending=document.querySelector('dialog[open] fieldset:disabled,.submit-paper .paper-input input:disabled,.paper-head .actions .spin');" +
        "return (draft?1:0)+(pending?2:0);})()";

    internal const string Unknown = "暂时无法确认窗口是否有未保存的内容。";

    static async Task<string> ReadFlags(Func<string, Task<string>> read) {
        try {
            return await read(Probe);
        } catch (Exception) {
            // The renderer may have stopped or navigated during the check.
            return null;
        }
    }

    internal static async Task<string> CloseWarning(Func<string, Task<string>> read, int timeout) {
        var task = ReadFlags(read);
        if (await Task.WhenAny(task, Task.Delay(timeout)) != task) return Unknown;
        switch (await task) {
            case "0": return "";
            case "1": return "还有未保存的校对。退出前可先在校对窗口导出草稿 TXT。";
            case "2": return "窗口仍在提交修改或处理请求，退出后可能无法确认结果。";
            case "3": return "校对操作尚未完成。请等待结果或导出草稿 TXT，避免丢失修改。";
            default: return Unknown;
        }
    }

    internal static bool IsLocal(Uri url, Uri origin) {
        return url != null && url.IsAbsoluteUri && url.Scheme == origin.Scheme && url.Host == origin.Host &&
            url.Port == origin.Port && url.UserInfo.Length == 0;
    }

    internal static bool IsExternal(Uri url) {
        return url != null && url.IsAbsoluteUri && url.Scheme == "https" && url.UserInfo.Length == 0 &&
            url.IsDefaultPort && (url.Host == "arxiv.org" || url.Host == "platform.deepseek.com");
    }

    internal static bool IsPaperPdf(Uri localUrl) {
        return localUrl.AbsolutePath.StartsWith("/api/papers/", StringComparison.Ordinal) &&
            localUrl.AbsolutePath.EndsWith("/pdf", StringComparison.Ordinal);
    }

    internal static bool Download(Uri origin, string source, string path, out string name, out string ext) {
        name = ext = "";
        if (String.IsNullOrEmpty(source) || String.IsNullOrEmpty(path)) return false;
        if (source.StartsWith("blob:", StringComparison.OrdinalIgnoreCase)) source = source.Substring(5);
        Uri dest;
        if (!Uri.TryCreate(source, UriKind.Absolute, out dest) || !IsLocal(dest, origin)) return false;
        try {
            // Path.GetFileName on older .NET also treats a colon as a
            // separator. Do not turn an invalid original name into a valid one.
            name = path.Substring(Math.Max(path.LastIndexOf('\\'), path.LastIndexOf('/')) + 1);
            if (String.IsNullOrWhiteSpace(name) || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
            ext = Path.GetExtension(name).ToLowerInvariant();
            return ext == ".pdf" || ext == ".txt";
        } catch (ArgumentException) { return false; }
        catch (PathTooLongException) { return false; }
    }
}
