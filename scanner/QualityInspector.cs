using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;

namespace OMP.Scanner;

public sealed record QualityOptions(bool CheckQr = true, bool CheckCorners = true, bool CheckSharpness = true, double MinDpi = 150, double MinSharpness = 35)
{
    public static QualityOptions Load(string root)
    {
        var path = Path.Combine(root, "quality-options.json");
        if (!File.Exists(path)) File.WriteAllText(path, JsonSerializer.Serialize(new QualityOptions(), new JsonSerializerOptions { WriteIndented = true }));
        var value = JsonSerializer.Deserialize<QualityOptions>(File.ReadAllText(path)) ?? throw new InvalidDataException("质量检查配置为空。");
        if (!double.IsFinite(value.MinDpi) || value.MinDpi < 100 || value.MinDpi > 600 || !double.IsFinite(value.MinSharpness) || value.MinSharpness < 0 || value.MinSharpness > 10000)
            throw new InvalidDataException("质量检查配置无效：DPI应为100至600，清晰度阈值应为0至10000。");
        return value;
    }
}

public sealed record CornerDiagnostic(
    string Corner,
    string Label,
    bool Found,
    int PassUsed,
    int MinGray,
    int PaperP85,
    int Candidates);

public sealed record QualityReport(
    string[] Issues,
    double Dpi,
    double Sharpness,
    int Corners,
    QualityOptions Options,
    string[]? MissingCorners = null,
    CornerDiagnostic[]? CornerDiagnostics = null)
{
    public static bool IsFatalIssue(string issue) =>
        issue is "low_resolution" or "missing_binding" or "missing_qr" or "wrong_paper"
            or "multiple_qr" or "missing_markers" or "too_large" or "inspection_failed";

    public bool Passed => Issues.Length == 0;
    public bool HasFatalPositioningIssue => Issues.Any(IsFatalIssue);
    public string Summary => Passed ? "本地检查通过" : string.Join("；", Issues.Select(x => x switch
    {
        "low_resolution" => "页面分辨率不足", "missing_binding" => "缺少考卷版本绑定", "missing_qr" => "二维码未读出",
        "wrong_paper" => "二维码与所选考卷或面不符", "multiple_qr" => "混有多个题卡二维码",
        "missing_markers" => MissingCorners is { Length: > 0 }
            ? $"检测到 {Corners}/4 个定位标记（缺失：{string.Join("、", MissingCorners)}），请核对原图"
            : $"检测到 {Corners}/4 个定位标记，请核对原图",
        "blur" => "页面可能模糊", "too_large" => "上传文件超过30MB", "inspection_failed" => "本地检查未完成，请检查配置或扫描图像", _ => "质量检查异常"
    }));

    public string FormatCornerDetail()
    {
        if (CornerDiagnostics is null || CornerDiagnostics.Length == 0) return "";
        return string.Join(" ", CornerDiagnostics.Select(c =>
            c.Found
                ? $"{c.Corner}:ok(p{c.PassUsed},min={c.MinGray},n={c.Candidates})"
                : $"{c.Corner}:miss(min={c.MinGray},bg={c.PaperP85},n=0)"));
    }
}

public static class QualityInspector
{
    private static Bitmap Preview(Image source)
    {
        var scale = Math.Min(1, 1800.0 / Math.Max(source.Width, source.Height));
        var bitmap = new Bitmap(Math.Max(1, (int)(source.Width * scale)), Math.Max(1, (int)(source.Height * scale)), PixelFormat.Format24bppRgb);
        using var graphics = Graphics.FromImage(bitmap);
        graphics.Clear(Color.White); graphics.DrawImage(source, new Rectangle(0, 0, bitmap.Width, bitmap.Height));
        return bitmap;
    }

    private static string[] Codes(Bitmap bitmap)
    {
        var reader = new ZXing.Windows.Compatibility.BarcodeReader { AutoRotate = true, Options = new ZXing.Common.DecodingOptions { TryHarder = true, PossibleFormats = [ZXing.BarcodeFormat.QR_CODE] } };
        return (reader.DecodeMultiple(bitmap) ?? []).Select(x => x.Text).Where(x => x.StartsWith("OMP1:", StringComparison.Ordinal)).Distinct().ToArray();
    }

    public static string? ReadSide(Image source, BatchRow batch)
    {
        if(batch.ManualBinding)return null;
        using var bitmap = Preview(source);
        var codes = Codes(bitmap);
        if (codes.Length != 1) return null;
        return new[] { "front", "back" }.FirstOrDefault(side => codes[0] == $"OMP1:{batch.TemplateId}:{batch.TemplateRevision}:{side}");
    }

    public static QualityReport Inspect(Image source, BatchRow batch, string side, QualityOptions options)
    {
        if (source.Width < 16 || source.Height < 16)
        {
            return new QualityReport(["low_resolution"], 0, 0, 0, options);
        }
        var issues = new List<string>();
        double paperWidth = batch.Paper == "A3" ? 420 : 210, paperHeight = 297;
        if ((source.Width > source.Height) != (paperWidth > paperHeight)) (paperWidth, paperHeight) = (paperHeight, paperWidth);
        var dpi = Math.Min(source.Width / paperWidth, source.Height / paperHeight) * 25.4;
        if (dpi + 1 < options.MinDpi) issues.Add("low_resolution");
        using var bitmap = Preview(source);
        if(batch.ManualBinding&&(string.IsNullOrEmpty(batch.TemplateId)||batch.TemplateRevision<1))issues.Add("missing_binding");
        if (options.CheckQr&&!batch.ManualBinding)
        {
            if (string.IsNullOrEmpty(batch.TemplateId) || batch.TemplateRevision < 1) issues.Add("missing_binding");
            var codes = Codes(bitmap);
            if (codes.Length == 0) issues.Add("missing_qr");
            else if (codes.Length > 1) issues.Add("multiple_qr");
            else if (codes[0] != $"OMP1:{batch.TemplateId}:{batch.TemplateRevision}:{side}") issues.Add("wrong_paper");
        }
        var gray = Grayscale(bitmap);
        var skipCornerCheck = batch.ExternalSheet || batch.UsesAnchorFiducials || batch.UsesSimple5Pt;
        int corners;
        string[] missingCorners;
        CornerDiagnostic[] cornerDiags;
        if (skipCornerCheck)
        {
            (corners, missingCorners, cornerDiags) = (0, Array.Empty<string>(), Array.Empty<CornerDiagnostic>());
        }
        else if (batch.IsV4Layout)
        {
            (corners, missingCorners, cornerDiags) = InspectV4EdgeFiducials(gray, bitmap.Width, bitmap.Height, paperWidth, paperHeight, batch, side);
        }
        else
        {
            (corners, missingCorners, cornerDiags) = InspectCorners(gray, bitmap.Width, bitmap.Height, paperWidth, paperHeight);
        }
        if (!skipCornerCheck && options.CheckCorners && corners < 4) issues.Add("missing_markers");
        var sharpness = Sharpness(gray, bitmap.Width, bitmap.Height);
        if (options.CheckSharpness && sharpness < options.MinSharpness) issues.Add("blur");
        return new QualityReport(
            issues.ToArray(),
            Math.Round(dpi, 2),
            Math.Round(sharpness, 2),
            corners,
            options,
            missingCorners.Length > 0 ? missingCorners : null,
            cornerDiags.Length > 0 ? cornerDiags : null);
    }

    private static byte[] Grayscale(Bitmap bitmap)
    {
        var data = bitmap.LockBits(new Rectangle(0, 0, bitmap.Width, bitmap.Height), ImageLockMode.ReadOnly, PixelFormat.Format24bppRgb);
        try
        {
            var row = new byte[bitmap.Width * 3]; var result = new byte[bitmap.Width * bitmap.Height];
            for (int y = 0; y < bitmap.Height; y++)
            {
                Marshal.Copy(data.Scan0 + y * data.Stride, row, 0, row.Length);
                for (int x = 0; x < bitmap.Width; x++) result[y * bitmap.Width + x] = (byte)((row[3 * x] + 2 * row[3 * x + 1] + row[3 * x + 2]) / 4);
            }
            return result;
        }
        finally { bitmap.UnlockBits(data); }
    }

    private static (int Count, string[] Missing, CornerDiagnostic[] Diagnostics) InspectV4EdgeFiducials(
        byte[] gray, int width, int height, double paperWidth, double paperHeight, BatchRow batch, string side)
    {
        var sx = width / paperWidth;
        var sy = height / paperHeight;
        var pageNum = side == "back" ? 2 : 1;
        var customMarkers = batch.PositioningMarkers
            .Where(m => m.Page <= 0 || m.Page == pageNum)
            .Where(m => m.X >= 0 && m.X <= paperWidth && m.Y >= 0 && m.Y <= paperHeight)
            .ToArray();

        (string Code, double X, double Y)[] expected;
        if (customMarkers.Length >= 4)
        {
            expected = customMarkers
                .Select((m, idx) => (string.IsNullOrWhiteSpace(m.Id) ? $"M{idx + 1}" : m.Id!, m.X + m.Width / 2.0, m.Y + m.Height / 2.0))
                .ToArray();
        }
        else if (paperWidth >= 350)
        {
            var yTop = 7.0;
            var yBot = paperHeight - 5.5;
            expected =
            [
                ("M1", 7.0, yTop), ("M2", paperWidth / 2.0, yTop), ("M3", paperWidth - 7.0, yTop),
                ("M4", 7.0, 102.0), ("M5", paperWidth - 7.0, 102.0),
                ("M6", 7.0, 196.0), ("M7", paperWidth - 7.0, 196.0),
                ("M8", 7.0, yBot), ("M9", 145.0, yBot), ("M10", paperWidth / 2.0, yBot), ("M11", 275.0, yBot), ("M12", paperWidth - 7.0, yBot),
            ];
        }
        else
        {
            var yTop = 7.0;
            var yBot = paperHeight - 5.5;
            expected =
            [
                ("M1", 7.0, yTop), ("M2", paperWidth - 7.0, yTop),
                ("M3", 7.0, 102.0), ("M4", paperWidth - 7.0, 102.0),
                ("M5", 7.0, 196.0), ("M6", paperWidth - 7.0, 196.0),
                ("M7", 7.0, yBot), ("M8", paperWidth / 2.0, yBot), ("M9", paperWidth - 7.0, yBot),
            ];
        }

        const double marginMm = 20.0;
        var matchedPts = new List<(double X, double Y)>();
        var missing = new List<string>();
        var diags = new List<CornerDiagnostic>(expected.Length);

        foreach (var (code, fx, fy) in expected)
        {
            int x0 = Math.Clamp((int)Math.Floor((fx - marginMm) * sx), 0, width - 1);
            int y0 = Math.Clamp((int)Math.Floor((fy - marginMm) * sy), 0, height - 1);
            int x1 = Math.Clamp((int)Math.Ceiling((fx + marginMm) * sx), x0 + 1, width);
            int y1 = Math.Clamp((int)Math.Ceiling((fy + marginMm) * sy), y0 + 1, height);
            int rw = x1 - x0;
            int rh = y1 - y0;
            var isRight = fx > paperWidth / 2.0;
            var isBottom = fy > paperHeight / 2.0;

            var (minGray, bgP85) = RoiStats(gray, width, x0, y0, rw, rh);
            var pass1Count = CountPass1Candidates(gray, width, x0, y0, rw, rh, sx, sy);
            if (pass1Count > 0)
            {
                matchedPts.Add((fx, fy));
                diags.Add(new CornerDiagnostic(code, code, true, 1, minGray, bgP85, pass1Count));
                continue;
            }
            var pass2Count = CountPass2Candidates(gray, width, x0, y0, rw, rh, sx, sy, bgP85, isRight, isBottom);
            if (pass2Count > 0)
            {
                matchedPts.Add((fx, fy));
                diags.Add(new CornerDiagnostic(code, code, true, 2, minGray, bgP85, pass2Count));
            }
            else
            {
                missing.Add(code);
                diags.Add(new CornerDiagnostic(code, code, false, 0, minGray, bgP85, 0));
            }
        }

        // V4 RANSAC needs >= 4 non-collinear fiducials across both axes; single-corner loss must pass.
        bool nonCollinear = HasNonCollinearQuad(matchedPts, paperWidth, paperHeight);
        if (nonCollinear)
        {
            return (Math.Min(4, matchedPts.Count), Array.Empty<string>(), diags.ToArray());
        }
        return (Math.Min(3, matchedPts.Count), missing.ToArray(), diags.ToArray());
    }

    private static bool HasNonCollinearQuad(List<(double X, double Y)> points, double paperWidth, double paperHeight)
    {
        if (points.Count < 4) return false;
        double spanX = points.Max(p => p.X) - points.Min(p => p.X);
        double spanY = points.Max(p => p.Y) - points.Min(p => p.Y);
        if (spanX < paperWidth * 0.30 || spanY < paperHeight * 0.30) return false;
        double minArea = paperWidth * paperHeight * 0.08;
        for (int i = 0; i < points.Count - 2; i++)
        {
            for (int j = i + 1; j < points.Count - 1; j++)
            {
                for (int k = j + 1; k < points.Count; k++)
                {
                    var area = Math.Abs(
                        (points[j].X - points[i].X) * (points[k].Y - points[i].Y) -
                        (points[k].X - points[i].X) * (points[j].Y - points[i].Y)) * 0.5;
                    if (area >= minArea) return true;
                }
            }
        }
        return false;
    }

    private static (int Count, string[] Missing, CornerDiagnostic[] Diagnostics) InspectCorners(
        byte[] gray, int width, int height, double paperWidth, double paperHeight)
    {
        var sx = width / paperWidth;
        var sy = height / paperHeight;
        // Symmetrical Pass 1 (strict fast path) + Pass 2 (adaptive p85 + 3x3 close + outer-edge tolerance)
        // matching scan_core/omr.py so local pre-check is never stricter than OMR alignment.
        int rw = Math.Min(width, (int)Math.Ceiling(Math.Min(40, paperWidth * .16) * sx));
        int rh = Math.Min(height, (int)Math.Ceiling(Math.Min(40, paperHeight * .16) * sy));
        var regions = new (string Code, string Label, int Ox, int Oy, bool IsRight, bool IsBottom)[]
        {
            ("TL", "左上", 0, 0, false, false),
            ("TR", "右上", Math.Max(0, width - rw), 0, true, false),
            ("BR", "右下", Math.Max(0, width - rw), Math.Max(0, height - rh), true, true),
            ("BL", "左下", 0, Math.Max(0, height - rh), false, true),
        };

        int count = 0;
        var missing = new List<string>();
        var diags = new List<CornerDiagnostic>(4);

        foreach (var (code, label, ox, oy, isRight, isBottom) in regions)
        {
            var (minGray, bgP85) = RoiStats(gray, width, ox, oy, rw, rh);
            var pass1Count = CountPass1Candidates(gray, width, ox, oy, rw, rh, sx, sy);
            if (pass1Count > 0)
            {
                count++;
                diags.Add(new CornerDiagnostic(code, label, true, 1, minGray, bgP85, pass1Count));
                continue;
            }

            var pass2Count = CountPass2Candidates(gray, width, ox, oy, rw, rh, sx, sy, bgP85, isRight, isBottom);
            if (pass2Count > 0)
            {
                count++;
                diags.Add(new CornerDiagnostic(code, label, true, 2, minGray, bgP85, pass2Count));
            }
            else
            {
                missing.Add($"{label} {code}");
                diags.Add(new CornerDiagnostic(code, label, false, 0, minGray, bgP85, 0));
            }
        }

        return (count, missing.ToArray(), diags.ToArray());
    }

    private static (int MinGray, int PaperP85) RoiStats(byte[] gray, int width, int ox, int oy, int rw, int rh)
    {
        var hist = new int[256];
        int minGray = 255;
        int total = rw * rh;
        for (int y = 0; y < rh; y++)
        {
            int rowStart = (oy + y) * width + ox;
            for (int x = 0; x < rw; x++)
            {
                int v = gray[rowStart + x];
                hist[v]++;
                if (v < minGray) minGray = v;
            }
        }
        int target = (int)(total * 0.85);
        int acc = 0;
        int p85 = 255;
        for (int v = 0; v < 256; v++)
        {
            acc += hist[v];
            if (acc >= target) { p85 = v; break; }
        }
        return (minGray, p85);
    }

    private static int CountPass1Candidates(byte[] gray, int width, int ox, int oy, int rw, int rh, double sx, double sy)
    {
        var seen = new bool[rw * rh];
        var pending = new Queue<(int, int)>();
        int found = 0;
        for (int y = 0; y < rh; y++)
        {
            for (int x = 0; x < rw; x++)
            {
                if (seen[y * rw + x] || gray[(oy + y) * width + ox + x] > 90) continue;
                pending.Clear();
                pending.Enqueue((x, y));
                seen[y * rw + x] = true;
                int minX = x, maxX = x, minY = y, maxY = y, pixels = 0;
                while (pending.TryDequeue(out var point))
                {
                    var (px, py) = point;
                    pixels++;
                    if (px < minX) minX = px;
                    if (px > maxX) maxX = px;
                    if (py < minY) minY = py;
                    if (py > maxY) maxY = py;
                    if (px > 0 && !seen[py * rw + px - 1] && gray[(oy + py) * width + ox + px - 1] <= 90) { seen[py * rw + px - 1] = true; pending.Enqueue((px - 1, py)); }
                    if (px + 1 < rw && !seen[py * rw + px + 1] && gray[(oy + py) * width + ox + px + 1] <= 90) { seen[py * rw + px + 1] = true; pending.Enqueue((px + 1, py)); }
                    if (py > 0 && !seen[(py - 1) * rw + px] && gray[(oy + py - 1) * width + ox + px] <= 90) { seen[(py - 1) * rw + px] = true; pending.Enqueue((px, py - 1)); }
                    if (py + 1 < rh && !seen[(py + 1) * rw + px] && gray[(oy + py + 1) * width + ox + px] <= 90) { seen[(py + 1) * rw + px] = true; pending.Enqueue((px, py + 1)); }
                }
                double bw = (maxX - minX + 1) / sx, bh = (maxY - minY + 1) / sy;
                if (minX > 0 && minY > 0 && maxX < rw - 1 && maxY < rh - 1 &&
                    bw >= 2.5 && bw <= 6.5 && bh >= 2.5 && bh <= 6.5 &&
                    bw / bh >= .6 && bw / bh <= 1.6 &&
                    pixels >= .7 * (maxX - minX + 1) * (maxY - minY + 1))
                {
                    found++;
                }
            }
        }
        return found;
    }

    private static int CountPass2Candidates(
        byte[] gray, int width, int ox, int oy, int rw, int rh,
        double sx, double sy, int bgP85, bool isRight, bool isBottom)
    {
        int t1 = Math.Clamp(bgP85 - 90, 105, 130);
        int t2 = Math.Clamp(bgP85 - 65, 120, 155);
        int[] thresholds = t2 > t1 ? [t1, t2] : [t1];
        var rawMask = new byte[rw * rh];
        var dilated = new byte[rw * rh];
        var closed = new byte[rw * rh];
        var pending = new Queue<(int, int)>();

        foreach (var thr in thresholds)
        {
            for (int y = 0; y < rh; y++)
            {
                int srcRow = (oy + y) * width + ox;
                int dstRow = y * rw;
                for (int x = 0; x < rw; x++)
                    rawMask[dstRow + x] = gray[srcRow + x] <= thr ? (byte)1 : (byte)0;
            }
            // Lightweight 3x3 morphological close (1px dilate then 1px erode) to seal print pinholes.
            for (int y = 0; y < rh; y++)
            {
                int y0 = Math.Max(0, y - 1), y1 = Math.Min(rh - 1, y + 1);
                for (int x = 0; x < rw; x++)
                {
                    int x0 = Math.Max(0, x - 1), x1 = Math.Min(rw - 1, x + 1);
                    byte v = 0;
                    for (int ny = y0; ny <= y1 && v == 0; ny++)
                    {
                        int r = ny * rw;
                        for (int nx = x0; nx <= x1; nx++)
                            if (rawMask[r + nx] != 0) { v = 1; break; }
                    }
                    dilated[y * rw + x] = v;
                }
            }
            for (int y = 0; y < rh; y++)
            {
                int y0 = Math.Max(0, y - 1), y1 = Math.Min(rh - 1, y + 1);
                for (int x = 0; x < rw; x++)
                {
                    if (dilated[y * rw + x] == 0) { closed[y * rw + x] = 0; continue; }
                    int x0 = Math.Max(0, x - 1), x1 = Math.Min(rw - 1, x + 1);
                    byte v = 1;
                    for (int ny = y0; ny <= y1 && v == 1; ny++)
                    {
                        int r = ny * rw;
                        for (int nx = x0; nx <= x1; nx++)
                            if (dilated[r + nx] == 0) { v = 0; break; }
                    }
                    closed[y * rw + x] = v;
                }
            }

            var seen = new bool[rw * rh];
            int found = 0;
            for (int y = 0; y < rh; y++)
            {
                for (int x = 0; x < rw; x++)
                {
                    if (seen[y * rw + x] || closed[y * rw + x] == 0) continue;
                    pending.Clear();
                    pending.Enqueue((x, y));
                    seen[y * rw + x] = true;
                    int minX = x, maxX = x, minY = y, maxY = y, pixels = 0;
                    while (pending.TryDequeue(out var point))
                    {
                        var (px, py) = point;
                        pixels++;
                        if (px < minX) minX = px;
                        if (px > maxX) maxX = px;
                        if (py < minY) minY = py;
                        if (py > maxY) maxY = py;
                        if (px > 0 && !seen[py * rw + px - 1] && closed[py * rw + px - 1] != 0) { seen[py * rw + px - 1] = true; pending.Enqueue((px - 1, py)); }
                        if (px + 1 < rw && !seen[py * rw + px + 1] && closed[py * rw + px + 1] != 0) { seen[py * rw + px + 1] = true; pending.Enqueue((px + 1, py)); }
                        if (py > 0 && !seen[(py - 1) * rw + px] && closed[(py - 1) * rw + px] != 0) { seen[(py - 1) * rw + px] = true; pending.Enqueue((px, py - 1)); }
                        if (py + 1 < rh && !seen[(py + 1) * rw + px] && closed[(py + 1) * rw + px] != 0) { seen[(py + 1) * rw + px] = true; pending.Enqueue((px, py + 1)); }
                    }
                    // Reject only inner ROI boundary contact; allow slight outer paper-edge shift.
                    bool touchesInnerX = isRight ? (minX == 0) : (maxX >= rw - 1);
                    bool touchesInnerY = isBottom ? (minY == 0) : (maxY >= rh - 1);
                    if (touchesInnerX || touchesInnerY) continue;

                    double bw = (maxX - minX + 1) / sx, bh = (maxY - minY + 1) / sy;
                    if (bw < 2.3 || bw > 6.8 || bh < 2.3 || bh > 6.8) continue;
                    var ratio = bw / bh;
                    if (ratio < .55 || ratio > 1.75) continue;
                    if (pixels < .55 * (maxX - minX + 1) * (maxY - minY + 1)) continue;

                    // Verify real dark ink contrast inside bbox relative to local corner paper white.
                    var compHist = new int[256];
                    int compTotal = 0;
                    for (int cy = minY; cy <= maxY; cy++)
                    {
                        int r = (oy + cy) * width + ox;
                        for (int cx = minX; cx <= maxX; cx++)
                        {
                            compHist[gray[r + cx]]++;
                            compTotal++;
                        }
                    }
                    int p25Target = Math.Max(1, compTotal / 4);
                    int acc = 0, p25 = 255;
                    for (int v = 0; v < 256; v++)
                    {
                        acc += compHist[v];
                        if (acc >= p25Target) { p25 = v; break; }
                    }
                    if (bgP85 - p25 < 40) continue;
                    found++;
                }
            }
            if (found > 0) return found;
        }
        return 0;
    }

    private static double Sharpness(byte[] gray, int width, int height)
    {
        double best = 0;
        for (int ty = 0; ty < 3; ty++) for (int tx = 0; tx < 3; tx++)
        {
            double sum = 0, squares = 0; int count = 0;
            for (int y = Math.Max(1, ty * height / 3); y < Math.Min(height - 1, (ty + 1) * height / 3); y++)
                for (int x = Math.Max(1, tx * width / 3); x < Math.Min(width - 1, (tx + 1) * width / 3); x++)
                {
                    int i = y * width + x, laplacian = gray[i - 1] + gray[i + 1] + gray[i - width] + gray[i + width] - 4 * gray[i];
                    sum += laplacian; squares += laplacian * laplacian; count++;
                }
            if (count > 0) best = Math.Max(best, squares / count - Math.Pow(sum / count, 2));
        }
        return best;
    }
}
