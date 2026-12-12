using Microsoft.Data.Sqlite;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;

namespace OMP.Scanner;

internal static class QueueRecoverySelfTest
{
    private static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    internal static void Run(string settingsRoot)
    {
        var root = Path.Combine(settingsRoot, "queue-recovery");
        var queue = new LocalQueue(root);
        var duplex = new BatchRow { Id = Guid.NewGuid().ToString(), Sides = 2, CaptureMode = "duplex", DuplexFirstSide = "back" };
        var missing = new BatchRow { Id = Guid.NewGuid().ToString(), Sides = 1 };
        queue.AddBatch(duplex);
        queue.AddBatch(missing);
        using var image = new Bitmap(32, 32);
        using var db = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = Path.Combine(root, "queue.sqlite3") }.ToString());
        db.Open();
        using var cmd = db.CreateCommand();

        // Fail precisely between publishing the durable PNG and acknowledging reception.
        cmd.CommandText = """
            CREATE TRIGGER interrupt_capture BEFORE UPDATE OF capture_state ON pages
            BEGIN SELECT RAISE(ABORT, 'capture interruption'); END
            """;
        cmd.ExecuteNonQuery();
        try { queue.AddPage(duplex, "auto", image, deferInspection: true, jpegQuality: 60); }
        catch (SqliteException ex) when (ex.Message.Contains("capture interruption")) { }
        cmd.CommandText = "DROP TRIGGER interrupt_capture";
        cmd.ExecuteNonQuery();
        var reserved = queue.Pages(duplex.Id).Single();
        Check(reserved.Status == "blocked" && File.Exists(reserved.Path), "Uncommitted image was eligible for upload.");
        var bytes = File.ReadAllBytes(reserved.Path);

        // Leave only a partial file by failing the source read before the rename.
        using (var stream = new MemoryStream(bytes))
        using (var unavailable = Image.FromStream(stream))
        {
            unavailable.Tag = new ScannerImageFile(Path.Combine(root, "unavailable.png"));
            try { queue.AddPage(missing, "front", unavailable, deferInspection: true); }
            catch (FileNotFoundException) { }
        }
        queue = new LocalQueue(root);
        var restored = queue.Pages(duplex.Id).Single();
        Check(restored.CaptureId == reserved.CaptureId && restored.Side == "back" && restored.Sequence == 1
            && restored.Status == "pending" && restored.JpegQuality == 60
            && restored.Sha256 == Convert.ToHexStringLower(SHA256.HashData(bytes)), "Captured page lost its identity or bytes on restart.");
        var blocked = queue.Pages(missing.Id).Single();
        Check(blocked.Status == "blocked" && blocked.Error.Contains("补扫") && !File.Exists(blocked.Path)
            && File.Exists(blocked.Path + ".tmp"), "Incomplete bytes were promoted or the rescan warning was lost.");
        queue.AddPage(duplex, "auto", image, deferInspection: true);
        queue = new LocalQueue(root);
        DuplexOrder.RequireComplete(duplex, queue.Pages(duplex.Id));
        Check(queue.Pages(duplex.Id).Count == 2, "Queue restart duplicated a completed capture.");

        // A failed transaction must leave both original and processed bytes in place.
        var processed = Directory.CreateDirectory(Path.Combine(root, "processed", restored.CaptureId));
        var normalized = Path.Combine(processed.FullName, "normalized.png");
        File.WriteAllBytes(normalized, bytes);
        var unrelated = Directory.CreateDirectory(Path.Combine(root, "trash", "old-untracked"));
        cmd.CommandText = """
            CREATE TRIGGER interrupt_clear BEFORE DELETE ON batches
            BEGIN SELECT RAISE(ABORT, 'clear interruption'); END
            """;
        cmd.ExecuteNonQuery();
        try { queue.ClearLocalSheets([duplex]); }
        catch (SqliteException ex) when (ex.Message.Contains("clear interruption")) { }
        cmd.CommandText = "DROP TRIGGER interrupt_clear";
        cmd.ExecuteNonQuery();
        queue = new LocalQueue(root);
        Check(queue.ClearLocalSheets([missing]) && Directory.Exists(unrelated.FullName)
            && queue.Pages(duplex.Id).Count == 2 && File.ReadAllBytes(restored.Path).SequenceEqual(bytes)
            && File.ReadAllBytes(normalized).SequenceEqual(bytes), "Another cleanup removed data outside its committed scope.");

        // A locked file leaves a committed retry record across restarts.
        using (File.Open(normalized, FileMode.Open, FileAccess.Read, FileShare.None))
            Check(!queue.ClearLocalSheets([duplex]) && !queue.Pages(duplex.Id).Any(), "A blocked removal lost the committed deletion.");
        queue = new LocalQueue(root);
        Check(!Directory.Exists(processed.FullName) && !File.Exists(restored.Path) && Directory.Exists(unrelated.FullName),
            "Committed removals were not resumed exactly on restart.");
    }
}
