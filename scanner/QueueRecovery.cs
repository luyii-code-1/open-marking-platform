using Microsoft.Data.Sqlite;
using System.IO;
using System.Security.Cryptography;

namespace OMP.Scanner;

public sealed partial class LocalQueue
{
    private const string InterruptedCapture = "采集未完成，请重启扫描台核对原图，缺图时请整张补扫。";

    private string CheckQueueFolder(string area, string id)
    {
        if (area is not ("pages" or "processed") || !Guid.TryParseExact(id, "D", out var key))
            throw new InvalidDataException("扫描目录编号无效。");
        var root = Path.GetFullPath(Root);
        var parent = Path.Combine(root, area);
        var folder = Path.Combine(parent, key.ToString());
        foreach (var path in new[] { root, parent, folder })
        {
            try
            {
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("请先处理本地扫描目录的链接。");
            }
            catch (FileNotFoundException) { break; }
            catch (DirectoryNotFoundException) { break; }
        }
        return folder;
    }

    private string CapturePath(string batch, string capture) =>
        Path.Combine(CheckQueueFolder("pages", batch), Guid.ParseExact(capture, "D") + ".png");

    private static void FinalizeCapture(SqliteConnection db, string batch, string id, string sha, string quality, string error)
    {
        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            UPDATE pages SET capture_state='',sha256=$sha,status=$status,error=$error,quality_report=$quality
            WHERE capture_id=$id AND batch_id=$batch AND capture_state<>'' AND status='blocked'
            """;
        cmd.Parameters.AddWithValue("$id", id);
        cmd.Parameters.AddWithValue("$batch", batch);
        cmd.Parameters.AddWithValue("$sha", sha);
        cmd.Parameters.AddWithValue("$status", error.Length == 0 ? "pending" : "blocked");
        cmd.Parameters.AddWithValue("$error", error);
        cmd.Parameters.AddWithValue("$quality", quality);
        if (cmd.ExecuteNonQuery() != 1) throw new InvalidOperationException("扫描记录已变化，请刷新后核对。");
        if (error.Length != 0)
        {
            cmd.CommandText = "UPDATE batches SET status='frozen',error=$error WHERE id=$batch AND status='open'";
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    private void RecoverCaptures(SqliteConnection db)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT batch_id,capture_id,capture_state FROM pages
            WHERE capture_state<>'' AND status='blocked' ORDER BY rowid
            """;
        var pending = new List<(string Batch, string Id, string State)>();
        using (var rows = cmd.ExecuteReader())
            while (rows.Read()) pending.Add((rows.GetString(0), rows.GetString(1), rows.GetString(2)));
        foreach (var page in pending)
        {
            string sha;
            try
            {
                var path = CapturePath(page.Batch, page.Id);
                if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new IOException("扫描原图为链接。");
                using var file = File.OpenRead(path);
                sha = Convert.ToHexString(SHA256.HashData(file)).ToLowerInvariant();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                FinalizeCapture(db, page.Batch, page.Id, "", "{}", "采集时中断，原图缺失或无法读取，请核对并整张补扫。");
                continue;
            }
            // Deferred pages still go through the normal quality and recognition pipeline.
            // A legacy synchronous capture interrupted before inspection needs a manual check.
            FinalizeCapture(db, page.Batch, page.Id, sha, "{}",
                page.State == "deferred" ? "" : "已找回采集原图，请核对面别并重新识读。");
        }
    }

    private bool FinishFileRemovals(SqliteConnection db)
    {
        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = """
            SELECT area,folder_id FROM pending_file_removals
            WHERE (area='pages' AND NOT EXISTS (SELECT 1 FROM batches WHERE id=folder_id))
               OR (area='processed' AND NOT EXISTS (SELECT 1 FROM pages WHERE capture_id=folder_id))
            """;
        var pending = new List<(string Area, string Id)>();
        using (var rows = cmd.ExecuteReader())
            while (rows.Read()) pending.Add((rows.GetString(0), rows.GetString(1)));
        cmd.CommandText = "DELETE FROM pending_file_removals WHERE area=$area AND folder_id=$id";
        var area = cmd.Parameters.Add("$area", SqliteType.Text);
        var id = cmd.Parameters.Add("$id", SqliteType.Text);
        var complete = true;
        foreach (var item in pending)
        {
            try { Directory.Delete(CheckQueueFolder(item.Area, item.Id), recursive: true); }
            catch (DirectoryNotFoundException) { /* Already removed before the last interruption. */ }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                complete = false;
                continue;
            }
            area.Value = item.Area;
            id.Value = item.Id;
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
        return complete;
    }
}
