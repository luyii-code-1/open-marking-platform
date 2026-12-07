namespace OMP.Scanner;

public sealed record ScanCaptureSettings(
    int Dpi = 300,
    string Color = "gray",
    int JpegQuality = 80,
    string ThreadMode = "auto",
    int UploadThreads = 4,
    int RecognitionThreads = 4,
    bool DirectRosUpload = true)
{
    public static int CheckJpegQuality(int value) => value is 60 or 80 or 90
        ? value : throw new ArgumentException("请选择 60、80 或 90 的 JPEG 上传质量。");

    public static double GetMemoryLoadPercent()
    {
        var info = GC.GetGCMemoryInfo();
        if (info.TotalAvailableMemoryBytes <= 0) return 0;
        var pct = 100.0 * info.MemoryLoadBytes / info.TotalAvailableMemoryBytes;
        return Math.Clamp(Math.Round(pct, 1), 0, 100);
    }

    public int ResolveUploadThreads()
    {
        return ThreadMode switch
        {
            "max" => 12,
            "manual" => Math.Clamp(UploadThreads, 1, 12),
            _ => Math.Clamp(Environment.ProcessorCount, 2, 8),
        };
    }

    public int ResolveRecognitionTarget(double? memoryLoadPct = null)
    {
        var cores = Math.Max(1, Environment.ProcessorCount);
        var mem = memoryLoadPct ?? GetMemoryLoadPercent();
        if (ThreadMode == "manual")
            return Math.Clamp(RecognitionThreads, 1, 24);
        if (ThreadMode == "max")
        {
            var raw = Math.Clamp(cores * 2, 4, 24);
            if (mem >= 88) return Math.Clamp(cores / 2, 2, 8);
            if (mem >= 78) return Math.Clamp(cores, 2, 16);
            return raw;
        }
        var autoTarget = Math.Clamp(cores / 2 + 2, 2, 12);
        return mem >= 85 ? Math.Clamp(autoTarget / 2, 1, 6) : autoTarget;
    }

    public ScanCaptureSettings Validate()
    {
        var dpi = Dpi is 150 or 200 ? 300 : Dpi;
        if (dpi is not (300 or 600)) throw new ArgumentException("请选择标清（300 DPI）或高清（600 DPI，扫描较慢）。");
        if (Color is not ("bw" or "gray" or "color")) throw new ArgumentException("请选择黑白、灰度或彩色。");
        CheckJpegQuality(JpegQuality);
        var mode = string.IsNullOrEmpty(ThreadMode) ? "auto" : ThreadMode;
        if (mode is not ("auto" or "max" or "manual"))
            throw new ArgumentException("请选择有效的线程调度模式（auto、max 或 manual）。");
        var up = UploadThreads == 0 ? 4 : UploadThreads;
        if (up < 1 || up > 12) throw new ArgumentException("上传并发线程需在 1 至 12 之间。");
        var rec = RecognitionThreads == 0 ? 4 : RecognitionThreads;
        if (rec < 1 || rec > 24) throw new ArgumentException("识别并发线程需在 1 至 24 之间。");
        return this with { Dpi = dpi, ThreadMode = mode, UploadThreads = up, RecognitionThreads = rec };
    }
}
