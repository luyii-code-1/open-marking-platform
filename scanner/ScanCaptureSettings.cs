namespace OMP.Scanner;

public sealed record ScanProfilePreset(
    int Dpi = 300,
    string Color = "gray",
    int JpegQuality = 90)
{
    public static ScanProfilePreset ExamDefault => new(300, "gray", 90);
    public static ScanProfilePreset StatisticsDefault => new(300, "gray", 60);

    public ScanProfilePreset Validate()
    {
        var dpi = Dpi is 150 or 200 ? 300 : Dpi;
        if (dpi is not (300 or 600))
            throw new ArgumentException("请选择标清（300 DPI）或高清（600 DPI，扫描较慢）。");
        var color = string.IsNullOrEmpty(Color) ? "gray" : Color;
        if (color is not ("bw" or "gray" or "color"))
            throw new ArgumentException("请选择黑白、灰度或彩色。");
        var quality = ScanCaptureSettings.CheckJpegQuality(JpegQuality);
        return new ScanProfilePreset(dpi, color, quality);
    }
}

public sealed record ScanCaptureSettings(
    int Dpi = 300,
    string Color = "gray",
    int JpegQuality = 90,
    string ThreadMode = "auto",
    int UploadThreads = 4,
    int RecognitionThreads = 4,
    bool DirectRosUpload = true,
    ScanProfilePreset? ExamPreset = null,
    ScanProfilePreset? StatisticsPreset = null)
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

    public ScanProfilePreset EffectiveExamPreset => (ExamPreset ?? ScanProfilePreset.ExamDefault).Validate();
    public ScanProfilePreset EffectiveStatisticsPreset => (StatisticsPreset ?? ScanProfilePreset.StatisticsDefault).Validate();

    public ScanProfilePreset PresetFor(string? profile) =>
        string.Equals(profile, "statistics", StringComparison.OrdinalIgnoreCase)
            ? EffectiveStatisticsPreset
            : EffectiveExamPreset;

    public ScanCaptureSettings ResolveForProfile(string? profile)
    {
        var preset = PresetFor(profile);
        return this with
        {
            Dpi = preset.Dpi,
            Color = preset.Color,
            JpegQuality = preset.JpegQuality,
        };
    }

    public ScanCaptureSettings WithProfilePreset(string profile, ScanProfilePreset preset)
    {
        var valid = preset.Validate();
        return string.Equals(profile, "statistics", StringComparison.OrdinalIgnoreCase)
            ? this with { StatisticsPreset = valid }
            : this with { ExamPreset = valid, Dpi = valid.Dpi, Color = valid.Color, JpegQuality = valid.JpegQuality };
    }

    public ScanCaptureSettings ResetProfilePresets() =>
        this with
        {
            Dpi = ScanProfilePreset.ExamDefault.Dpi,
            Color = ScanProfilePreset.ExamDefault.Color,
            JpegQuality = ScanProfilePreset.ExamDefault.JpegQuality,
            ExamPreset = ScanProfilePreset.ExamDefault,
            StatisticsPreset = ScanProfilePreset.StatisticsDefault,
        };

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
        var color = string.IsNullOrEmpty(Color) ? "gray" : Color;
        if (color is not ("bw" or "gray" or "color")) throw new ArgumentException("请选择黑白、灰度或彩色。");
        CheckJpegQuality(JpegQuality);
        var mode = string.IsNullOrEmpty(ThreadMode) ? "auto" : ThreadMode;
        if (mode is not ("auto" or "max" or "manual"))
            throw new ArgumentException("请选择有效的线程调度模式（auto、max 或 manual）。");
        var up = UploadThreads == 0 ? 4 : UploadThreads;
        if (up < 1 || up > 12) throw new ArgumentException("上传并发线程需在 1 至 12 之间。");
        var rec = RecognitionThreads == 0 ? 4 : RecognitionThreads;
        if (rec < 1 || rec > 24) throw new ArgumentException("识别并发线程需在 1 至 24 之间。");
        var exam = (ExamPreset ?? ScanProfilePreset.ExamDefault).Validate();
        var stats = (StatisticsPreset ?? ScanProfilePreset.StatisticsDefault).Validate();
        return this with
        {
            Dpi = dpi,
            Color = color,
            ThreadMode = mode,
            UploadThreads = up,
            RecognitionThreads = rec,
            ExamPreset = exam,
            StatisticsPreset = stats,
        };
    }
}
