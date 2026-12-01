namespace OMP.Scanner;

internal sealed record ScannerExitStatus(bool Uploading, bool Capturing, bool Processing, bool Working,
    int UnuploadedPages, int UnconfirmedPages)
{
    public bool IsBusy => Uploading || Capturing || Processing || Working;
    public bool HasPending => UnuploadedPages > 0 || UnconfirmedPages > 0;
    public string Title => Uploading ? "正在上传答卷" : IsBusy ? "扫描台仍在处理" : "还有答卷待处理";

    public string Message
    {
        get
        {
            var lines = new List<string>();
            if (Uploading) lines.Add("请保持扫描台打开，等待上传与入库确认完成后再退出。");
            else if (Capturing) lines.Add("请先停止扫描，待页面保存完成后再退出。");
            else if (Processing) lines.Add("请等待已采集页面识读完成后再退出。");
            else if (Working) lines.Add("请等待当前操作完成后再退出。");
            if (UnuploadedPages > 0) lines.Add($"本机有 {UnuploadedPages} 面待上传或核查。");
            if (UnconfirmedPages > 0) lines.Add($"有 {UnconfirmedPages} 面已上传，等待入库确认。");
            if (!IsBusy && HasPending) lines.Add("退出后，本机队列仍会保留。重新打开扫描台即可继续处理。");
            return string.Join("\n", lines);
        }
    }
}
