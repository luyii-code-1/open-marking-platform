using System.IO;

namespace OMP.Scanner;

internal sealed record CaptureCapacity(long PendingBytes, long BackReserveBytes, long FreeBytes)
{
    internal const long MiB = 1024L * 1024;
    internal const long Limit = 4096 * MiB;
    private const long MinimumFreeBytes = 2048 * MiB;
    private const long BackReservePerFace = 160 * MiB;

    internal string? PauseReason(bool completingBack, long limit = Limit)
    {
        if (FreeBytes < MinimumFreeBytes)
            return "扫描磁盘剩余空间低于 2 GiB，请先上传或腾出磁盘空间。";
        if (PendingBytes >= limit)
            return "待传队列已达容量上限。待答卷入库并释放空间后，可继续扫描。";
        if (!completingBack && PendingBytes + BackReserveBytes >= limit)
            return "剩余队列空间已预留给待扫的背面。请先补扫背面并提交入库。";
        return null;
    }

    internal static long BackReserve(long faces) => Math.Max(0, faces) * BackReservePerFace;
}

public sealed partial class LocalQueue
{
    internal CaptureCapacity ReadCaptureCapacity()
    {
        // Read the spool first. An image moving into the queue during the check may be counted
        // twice for one sample, but still occupies budget while the move completes.
        var usage = DirectoryBytes(Path.Combine(Root, "spool"), recursive: true);
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT p.batch_id,p.capture_id
            FROM pages p JOIN batches b ON b.id=p.batch_id
            WHERE p.admitted=0 AND p.status<>'excluded' AND b.status<>'paired'
            """;
        var pending = new List<(string Batch, string Page)>();
        using (var reader = cmd.ExecuteReader())
            while (reader.Read()) pending.Add((reader.GetString(0), reader.GetString(1)));
        cmd.CommandText = """
            SELECT coalesce(sum(max(0,fronts-backs)),0) FROM (
                SELECT sum(p.side='front') AS fronts, sum(p.side='back') AS backs
                FROM pages p JOIN batches b ON b.id=p.batch_id
                WHERE b.sides=2 AND b.capture_mode<>'duplex' AND b.status='open'
                AND p.status<>'excluded' AND p.admitted=0 GROUP BY p.batch_id
            )
            """;
        var reserve = CaptureCapacity.BackReserve(Convert.ToInt64(cmd.ExecuteScalar()));
        foreach (var (batch, page) in pending)
        {
            if (!Guid.TryParseExact(batch, "D", out var batchId) || !Guid.TryParseExact(page, "D", out var pageId)) continue;
            var original = Path.Combine(Root, "pages", batchId.ToString(), pageId + ".png");
            usage += FileBytes(original) + FileBytes(original + ".tmp");
            usage += DirectoryBytes(Path.Combine(Root, "processed", pageId.ToString()), recursive: true);
        }
        var drive = new DriveInfo(Path.GetPathRoot(Path.GetFullPath(Root))!);
        return new CaptureCapacity(usage, reserve, drive.AvailableFreeSpace);
    }

    private static long DirectoryBytes(string path, bool recursive)
    {
        if (!Directory.Exists(path)) return 0;
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return 0;
            return Directory.EnumerateFiles(path, "*", new EnumerationOptions
            {
                RecurseSubdirectories = recursive,
                AttributesToSkip = FileAttributes.ReparsePoint,
                IgnoreInaccessible = false,
            }).Sum(FileBytes);
        }
        catch (DirectoryNotFoundException) { return 0; }
    }

    private static long FileBytes(string path)
    {
        try
        {
            var file = new FileInfo(path);
            return file.Exists ? file.Length : 0;
        }
        catch (FileNotFoundException) { return 0; }
        catch (DirectoryNotFoundException) { return 0; }
    }
}
