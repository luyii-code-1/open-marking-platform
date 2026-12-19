using Microsoft.Data.Sqlite;
using System.Drawing.Imaging;
using System.IO;
using System.Security.Cryptography;

namespace OMP.Scanner;

public sealed partial class LocalQueue
{
    public string Root { get; }
    private readonly string _connectionString;

    public LocalQueue(string? root = null)
    {
        Root = root ?? System.IO.Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OpenMarkingPlatform", "Scanner");
        Directory.CreateDirectory(Root);
        _connectionString = new SqliteConnectionStringBuilder { DataSource = System.IO.Path.Combine(Root, "queue.sqlite3"), Mode = SqliteOpenMode.ReadWriteCreate }.ToString();
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS batches(
              id TEXT PRIMARY KEY,server_url TEXT NOT NULL,group_id TEXT NOT NULL,label TEXT NOT NULL,
              room TEXT NOT NULL,paper TEXT NOT NULL,sides INTEGER NOT NULL,back_order TEXT NOT NULL,
              status TEXT NOT NULL DEFAULT 'open',error TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL);
            CREATE TABLE IF NOT EXISTS pages(
              capture_id TEXT PRIMARY KEY,batch_id TEXT NOT NULL REFERENCES batches(id),side TEXT NOT NULL,
              sequence INTEGER NOT NULL,path TEXT NOT NULL,sha256 TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',
              error TEXT NOT NULL DEFAULT '',server_id TEXT, UNIQUE(batch_id,side,sequence));
            """;
        cmd.ExecuteNonQuery();
        EnsureColumn(db, "batches", "template_id", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "batches", "template_revision", "INTEGER NOT NULL DEFAULT 0");
        EnsureColumn(db, "batches", "capture_mode", "TEXT NOT NULL DEFAULT 'separate'");
        EnsureColumn(db, "batches", "duplex_first_side", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "pages", "quality_report", "TEXT NOT NULL DEFAULT '{}'");
        foreach (var column in new[] { "project_id", "subject_id", "config_sha256" }) EnsureColumn(db, "batches", column, "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "batches", "template_json", "TEXT NOT NULL DEFAULT '{}'");
        EnsureColumn(db, "batches", "template_key", "TEXT");
        EnsureColumn(db, "batches", "roster_json", "TEXT NOT NULL DEFAULT 'null'");
        EnsureColumn(db, "batches", "roster_mode", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "batches", "local_pairs_json", "TEXT NOT NULL DEFAULT '[]'");
        EnsureColumn(db, "batches", "room_tags_json", "TEXT NOT NULL DEFAULT '[]'");
        EnsureColumn(db, "batches", "local_group_id", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "batches", "statistics_grade_id", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "batches", "expected_count", "INTEGER NOT NULL DEFAULT 0");
        EnsureBatchIndexes(db);
        EnsureColumn(db, "pages", "admitted", "INTEGER NOT NULL DEFAULT 0");
        EnsureColumn(db, "pages", "recognition_json", "TEXT NOT NULL DEFAULT '{}'");
        EnsureColumn(db, "pages", "jpeg_quality", "INTEGER");
        EnsureColumn(db, "pages", "upload_sha256", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "pages", "upload_normalized_sha256", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "pages", "ros_release_sha256", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "pages", "created_at", "TEXT NOT NULL DEFAULT ''");
        EnsureColumn(db, "pages", "capture_state", "TEXT NOT NULL DEFAULT ''");
        cmd.CommandText = """
            CREATE INDEX IF NOT EXISTS unfinished_captures ON pages(capture_state) WHERE capture_state<>'';
            CREATE TABLE IF NOT EXISTS pending_file_removals(
                area TEXT NOT NULL, folder_id TEXT NOT NULL, PRIMARY KEY(area,folder_id));
            """;
        cmd.ExecuteNonQuery();
        RecoverCaptures(db);
        FinishFileRemovals(db);
        FinishRosImageRemovals(db);
    }

    private static void EnsureColumn(SqliteConnection db, string table, string name, string definition)
    {
        using var cmd = db.CreateCommand(); cmd.CommandText = $"PRAGMA table_info({table})";
        using (var reader = cmd.ExecuteReader()) { while (reader.Read()) if (reader.GetString(1) == name) return; }
        cmd.CommandText = $"ALTER TABLE {table} ADD COLUMN {name} {definition}"; cmd.ExecuteNonQuery();
    }

    private SqliteConnection Open()
    {
        var db = new SqliteConnection(_connectionString);
        db.Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000;";
        cmd.ExecuteNonQuery();
        return db;
    }

    private void Execute(string sql, params (string, object?)[] parameters)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = sql;
        foreach (var (key, value) in parameters) cmd.Parameters.AddWithValue(key, value ?? DBNull.Value);
        cmd.ExecuteNonQuery();
    }

    public void AddBatch(BatchRow batch) => Execute("""
        INSERT INTO batches(id,server_url,group_id,label,room,paper,sides,back_order,status,created_at,template_id,template_revision,capture_mode,duplex_first_side,statistics_grade_id)
        VALUES($id,$server,$group,$label,$room,$paper,$sides,$ordering,'open',$at,$template,$revision,$mode,$first,$statistics_grade)
        """, ("$id", batch.Id), ("$server", batch.ServerUrl), ("$group", batch.GroupId), ("$label", batch.Label),
        ("$room", batch.Room), ("$paper", batch.Paper), ("$sides", batch.Sides), ("$ordering", batch.BackOrder), ("$at", CaptureTimestamp()), ("$template", batch.TemplateId), ("$revision", batch.TemplateRevision), ("$mode", batch.CaptureMode), ("$first", batch.DuplexFirstSide), ("$statistics_grade", batch.StatisticsGradeId));

    public void BindTemplate(BatchRow batch) => Execute("UPDATE batches SET template_id=$template,template_revision=$revision WHERE id=$id", ("$template", batch.TemplateId), ("$revision", batch.TemplateRevision), ("$id", batch.Id));

    public List<BatchRow> Batches(string? server = null, string? project = null, string? group = null,
        string? batchId = null, bool summaries = false, bool unfinished = false)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        var filters = new List<string>();
        foreach (var (field,value) in new[]{("server_url",server),("project_id",project),("group_id",group),("id",batchId)})
        {
            if (value is null) continue;
            filters.Add($"b.{field}=${field}");
            cmd.Parameters.AddWithValue($"${field}", value);
        }
        if (unfinished) filters.Add("""
            EXISTS(SELECT 1 FROM pages p WHERE p.batch_id=b.id AND p.status<>'excluded'
                AND p.admitted=0 AND NOT (b.status='paired' AND p.status='uploaded'))
            """);
        var where = filters.Count == 0 ? "" : " WHERE " + string.Join(" AND ", filters);
        // Historical rows have an inline template. Current rows share one immutable snapshot.
        var projection = summaries ? "'{}',NULL,'[]'" : "COALESCE(t.body,b.template_json),b.template_key,b.local_pairs_json";
        var join = summaries ? "" : " LEFT JOIN batch_templates t ON b.template_key=t.digest";
        cmd.CommandText = $"""
            SELECT id,server_url,group_id,label,room,paper,sides,back_order,status,error,created_at,template_id,
                template_revision,capture_mode,duplex_first_side,project_id,subject_id,config_sha256,
                {projection},room_tags_json,local_group_id,expected_count,
                roster_mode,statistics_grade_id
            FROM batches b{join}{where} ORDER BY created_at DESC
            """;
        using var row = cmd.ExecuteReader();
        var list = new List<BatchRow>();
        var snapshots = new Dictionary<string,string>();
        string ReadTemplate()
        {
            if (row.IsDBNull(19)) return row.GetString(18);
            var key = row.GetString(19);
            if (!snapshots.TryGetValue(key, out var template)) snapshots[key] = template = row.GetString(18);
            return template;
        }
        while (row.Read()) list.Add(new BatchRow {
            Id = row.GetString(0), ServerUrl = row.GetString(1), GroupId = row.GetString(2), Label = row.GetString(3),
            Room = row.GetString(4), Paper = row.GetString(5), Sides = row.GetInt32(6), BackOrder = row.GetString(7),
            Status = row.GetString(8), Error = row.GetString(9), CreatedAt = row.GetString(10), TemplateId = row.GetString(11),
            TemplateRevision = row.GetInt32(12), CaptureMode = row.GetString(13), DuplexFirstSide = row.GetString(14),
            ProjectId = row.GetString(15), SubjectId = row.GetString(16), ConfigSha256 = row.GetString(17),
            TemplateJson = ReadTemplate(), LocalPairsJson = row.GetString(20),
            RoomTagsJson = row.GetString(21), LocalGroupId = row.GetString(22), ExpectedCount = row.GetInt32(23),
            RosterMode = row.GetString(24), StatisticsGradeId = row.GetString(25)
        });
        return list;
    }

    public Dictionary<string,(int Total,int Front,int Back,int Pending,int Blocked,int Uploaded,int Scanned)> Counts(string server, string project)
    {
        using var db=Open();using var cmd=db.CreateCommand();
        cmd.CommandText="""
            SELECT batch_id,COUNT(*),SUM(side='front'),SUM(side='back'),SUM(status='pending'),
                SUM(status='blocked'),SUM(status='uploaded'),SUM(side='front' AND status!='excluded')
            FROM pages WHERE batch_id IN (SELECT id FROM batches WHERE server_url=$server AND project_id=$project)
            GROUP BY batch_id
            """;
        cmd.Parameters.AddWithValue("$server",server);
        cmd.Parameters.AddWithValue("$project",project);
        using var rows=cmd.ExecuteReader();
        var counts=new Dictionary<string,(int Total,int Front,int Back,int Pending,int Blocked,int Uploaded,int Scanned)>();
        while(rows.Read())counts[rows.GetString(0)]=(rows.GetInt32(1),rows.GetInt32(2),rows.GetInt32(3),rows.GetInt32(4),rows.GetInt32(5),rows.GetInt32(6),rows.GetInt32(7));
        return counts;
    }

    internal sealed record PendingPages(int Pending, int LocalBlocked, int CloudBlocked, int ToConfirm);

    internal Dictionary<string, PendingPages> PendingByBatch()
    {
        using var db = Open();
        using var command = db.CreateCommand();
        command.CommandText = """
            WITH unfinished AS (
                SELECT p.batch_id, p.status = 'blocked' AS blocked,
                       (p.server_id IS NOT NULL OR p.status = 'uploaded') AS received
                FROM pages p JOIN batches b ON b.id=p.batch_id
                WHERE p.status <> 'excluded' AND p.admitted = 0
                  AND NOT (b.status = 'paired' AND p.status = 'uploaded')
            )
            SELECT batch_id, SUM(NOT received AND NOT blocked), SUM(NOT received AND blocked),
                   SUM(received AND blocked), SUM(received AND NOT blocked)
            FROM unfinished GROUP BY batch_id
            """;
        using var row = command.ExecuteReader();
        var result = new Dictionary<string, PendingPages>();
        while (row.Read()) result[row.GetString(0)] = new(row.GetInt32(1),row.GetInt32(2),row.GetInt32(3),row.GetInt32(4));
        return result;
    }

    internal (int Unuploaded, int Unconfirmed) ExitPageCounts()
    {
        var pending = PendingByBatch().Values;
        return (pending.Sum(p => p.Pending + p.LocalBlocked), pending.Sum(p => p.ToConfirm + p.CloudBlocked));
    }

    // The result records identify individual captures. A closed batch alone cannot acknowledge an extra local page.
    internal void ApplyAdmissionReceipt(string batchId, IEnumerable<string> admitted, IEnumerable<string> excluded, bool paired)
    {
        using var db = Open();
        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.Parameters.AddWithValue("$batch", batchId);
        var id = cmd.Parameters.Add("$id", SqliteType.Text);
        cmd.CommandText = """
            UPDATE pages SET admitted=1,status='uploaded',error='',server_id=capture_id
            WHERE batch_id=$batch AND capture_id=$id AND (admitted=0 OR status<>'uploaded')
            """;
        foreach (var capture in admitted) { id.Value = capture; cmd.ExecuteNonQuery(); }
        cmd.CommandText = """
            UPDATE pages SET status='excluded',server_id=capture_id,error='管理员已排除该页，原始文件保留'
            WHERE batch_id=$batch AND capture_id=$id AND admitted=0 AND status<>'excluded'
            """;
        foreach (var capture in excluded) { id.Value = capture; cmd.ExecuteNonQuery(); }
        if (paired)
        {
            cmd.Parameters.Remove(id);
            cmd.CommandText = """
                UPDATE batches SET status='paired',error='' WHERE id=$batch AND status<>'paired'
                AND NOT EXISTS (SELECT 1 FROM pages WHERE batch_id=$batch AND status<>'excluded' AND admitted=0)
                """;
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }

    internal void ReleaseConfirmedRosImages(string batchId, IReadOnlyDictionary<string, string> receipts)
    {
        if (receipts.Count == 0) return;
        using var db = Open();
        using (var tx = db.BeginTransaction())
        using (var cmd = db.CreateCommand())
        {
            cmd.Transaction = tx;
            cmd.CommandText = """
                UPDATE pages SET ros_release_sha256=upload_sha256
                WHERE batch_id=$batch AND capture_id=$id AND admitted=1 AND status='uploaded'
                AND length(upload_sha256)=64 AND upload_sha256=$hash COLLATE NOCASE
                AND EXISTS(SELECT 1 FROM batches WHERE id=$batch AND status='paired')
                """;
            cmd.Parameters.AddWithValue("$batch", batchId);
            var id = cmd.Parameters.Add("$id", SqliteType.Text);
            var hash = cmd.Parameters.Add("$hash", SqliteType.Text);
            foreach (var (captureId, digest) in receipts)
            {
                id.Value = captureId;
                hash.Value = digest;
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
        }
        FinishRosImageRemovals(db);
    }

    private void FinishRosImageRemovals(SqliteConnection db)
    {
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT p.batch_id,p.capture_id,p.path,p.ros_release_sha256
            FROM pages p JOIN batches b ON b.id=p.batch_id
            WHERE p.ros_release_sha256<>'' AND p.ros_release_sha256=p.upload_sha256
            AND p.admitted=1 AND p.status='uploaded' AND b.status='paired'
            """;
        var pending = new List<(string Batch, string Capture, string Path, string Sha)>();
        using (var rows = cmd.ExecuteReader())
            while (rows.Read())
                pending.Add((rows.GetString(0), rows.GetString(1), rows.GetString(2), rows.GetString(3)));
        cmd.CommandText = "UPDATE pages SET ros_release_sha256='' WHERE capture_id=$id AND ros_release_sha256=$hash";
        var id = cmd.Parameters.Add("$id", SqliteType.Text);
        var hash = cmd.Parameters.Add("$hash", SqliteType.Text);
        foreach (var page in pending)
        {
            try
            {
                var original = CapturePath(page.Batch, page.Capture);
                if (!string.Equals(Path.GetFullPath(page.Path), original, StringComparison.OrdinalIgnoreCase)) continue;
                var images = CheckQueueFolder("processed", page.Capture);
                if (Directory.Exists(images))
                {
                    foreach (var path in Directory.EnumerateFiles(images))
                        DeleteScanFile(path);
                    if (!Directory.EnumerateFileSystemEntries(images).Any()) Directory.Delete(images);
                }
                if (File.Exists(original)) DeleteScanFile(original);
                id.Value = page.Capture;
                hash.Value = page.Sha;
                cmd.ExecuteNonQuery();
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                // A restart or another receipt retries locked files.
            }
        }
    }

    private static void DeleteScanFile(string path)
    {
        if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return;
        File.Delete(path);
    }

    internal void PageReceived(string id, bool review) => Execute("""
        UPDATE pages SET server_id=capture_id,status=CASE WHEN $review THEN 'blocked' ELSE status END
        WHERE capture_id=$id AND admitted=0 AND status<>'excluded'
        """, ("$id",id), ("$review",review));

    public List<PageRow> Pages(string batchId)
    {
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = "SELECT capture_id,batch_id,side,sequence,path,sha256,status,error,quality_report,recognition_json,jpeg_quality,upload_sha256,upload_normalized_sha256,created_at,server_id IS NOT NULL,admitted FROM pages WHERE batch_id=$batch ORDER BY CASE side WHEN 'front' THEN 0 ELSE 1 END,sequence";
        cmd.Parameters.AddWithValue("$batch", batchId);
        using var row = cmd.ExecuteReader();
        var list = new List<PageRow>();
        while (row.Read()) list.Add(new PageRow { CaptureId = row.GetString(0), BatchId = row.GetString(1), Side = row.GetString(2), Sequence = row.GetInt32(3), Path = row.GetString(4), Sha256 = row.GetString(5), Status = row.GetString(6), Error = row.GetString(7), QualityJson = row.GetString(8), RecognitionJson = row.GetString(9),
            LegacyJpeg = row.IsDBNull(10), JpegQuality = row.IsDBNull(10) ? 80 : row.GetInt32(10),
            UploadSha256 = row.GetString(11), UploadNormalizedSha256 = row.GetString(12), CreatedAt = row.GetString(13),
            CloudReceived = row.GetBoolean(14) || row.GetString(6) == "uploaded", Admitted = row.GetBoolean(15) });
        return list;
    }

    public PageRow AddPage(BatchRow batch, string side, System.Drawing.Image image, bool deferInspection = false, int jpegQuality = 80)
    {
        ScanCaptureSettings.CheckJpegQuality(jpegQuality);
        if (batch.Status != "open") throw new InvalidOperationException("当前批次已关闭或冻结，请新建批次。");
        var automatic = side == "auto";
        if ((automatic && batch.CaptureMode != "duplex") || (!automatic && batch.CaptureMode == "duplex")) throw new InvalidOperationException("采集方式与批次不一致。");
        if (automatic && (batch.Sides != 2 || batch.BackOrder != "same")) throw new InvalidOperationException("自动双面要求双面题卡及同序配对。");
        if (side == "back" && batch.Sides != 2) throw new InvalidOperationException("单面题卡不需要扫描背面。");
        if (side is not ("front" or "back" or "auto")) throw new ArgumentException("扫描面无效。");
        var captureId = Guid.NewGuid().ToString();
        var original = CapturePath(batch.Id, captureId);
        var capturedAt = CaptureTimestamp();
        DuplexSlot? slot = null;
        var sideReadFailed = false;
        string? detected = null;
        if (automatic)
        {
            try { if(!deferInspection)detected = QualityInspector.ReadSide(image, batch); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { sideReadFailed = true; }
        }
        // Reserve the exact physical slot before writing bytes. Only the final PNG
        // name is a completion signal, never a partially written .tmp file.
        using var db = Open();
        int sequence;
        using (var tx = db.BeginTransaction())
        {
            if (automatic)
            {
                slot = DuplexOrder.Next(batch, Pages(batch.Id), detected);
                side = slot.Side; batch.DuplexFirstSide = slot.FirstSide;
            }
            using var cmd = db.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "SELECT COALESCE(MAX(sequence),0)+1 FROM pages WHERE batch_id=$batch AND side=$side";
            cmd.Parameters.AddWithValue("$batch", batch.Id);
            cmd.Parameters.AddWithValue("$side", side);
            sequence = slot?.Sequence ?? Convert.ToInt32(cmd.ExecuteScalar());
            cmd.CommandText = """
                INSERT INTO pages(capture_id,batch_id,side,sequence,path,sha256,status,error,capture_state,jpeg_quality,created_at)
                VALUES($id,$batch,$side,$sequence,$path,'','blocked',$error,$state,$jpeg,$at)
                """;
            cmd.Parameters.AddWithValue("$id", captureId);
            cmd.Parameters.AddWithValue("$sequence", sequence);
            cmd.Parameters.AddWithValue("$path", original);
            cmd.Parameters.AddWithValue("$error", InterruptedCapture);
            cmd.Parameters.AddWithValue("$state", deferInspection && slot?.InvalidState != true ? "deferred" : "inspect");
            cmd.Parameters.AddWithValue("$jpeg", jpegQuality);
            cmd.Parameters.AddWithValue("$at", capturedAt);
            cmd.ExecuteNonQuery();
            if (automatic)
            {
                cmd.CommandText = "UPDATE batches SET duplex_first_side=$first WHERE id=$batch";
                cmd.Parameters.AddWithValue("$first", batch.DuplexFirstSide);
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
        }
        Directory.CreateDirectory(Path.GetDirectoryName(original)!);
        SaveDurably(original, stream => ScannerService.SaveImage(image, stream));
        using var file = File.OpenRead(original);
        var sha = Convert.ToHexString(SHA256.HashData(file)).ToLowerInvariant();
        QualityReport report;
        try
        {
            var options = deferInspection ? new QualityOptions() : QualityOptions.Load(Root);
            report = deferInspection ? new QualityReport([],0,0,0,options) : QualityInspector.Inspect(image, batch, side, automatic ? options with { CheckQr = true } : options);
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        { report = new QualityReport(["inspection_failed"], 0, 0, 0, new QualityOptions()); }
        if (!deferInspection && file.Length > 160 * 1024 * 1024) report = report with { Issues = [.. report.Issues, "too_large"] };
        if (sideReadFailed || slot?.InvalidState == true) report = report with { Issues = [.. report.Issues, "inspection_failed"] };
        var quality = deferInspection ? "{}" : System.Text.Json.JsonSerializer.Serialize(report, new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase });
        FinalizeCapture(db, batch.Id, captureId, sha, quality, report.Passed ? "" : report.Summary);
        if (!report.Passed) { batch.Status = "frozen"; batch.Error = report.Summary; }
        return new PageRow { CaptureId = captureId, BatchId = batch.Id, Side = side, Sequence = sequence, Path = original, Sha256 = sha, QualityJson = quality, JpegQuality = jpegQuality, Status = report.Passed ? "pending" : "blocked", Error = report.Passed ? "" : report.Summary, CreatedAt = capturedAt };
    }

    public PageRow AddPageFromFile(BatchRow batch, string side, string sourceFilePath, bool deferInspection = true, int jpegQuality = 80, bool allowFrozenRecovery = false)
    {
        ScanCaptureSettings.CheckJpegQuality(jpegQuality);
        if (batch.Status != "open" && !(allowFrozenRecovery && batch.Status == "frozen")) throw new InvalidOperationException("当前扫描单元已关闭或冻结。");
        var automatic = side == "auto";
        if ((automatic && batch.CaptureMode != "duplex") || (!automatic && batch.CaptureMode == "duplex")) throw new InvalidOperationException("采集方式与题卡模式不一致。");
        if (automatic && (batch.Sides != 2 || batch.BackOrder != "same")) throw new InvalidOperationException("自动双面要求双面题卡及同序配对。");
        if (side == "back" && batch.Sides != 2) throw new InvalidOperationException("单面题卡不需要扫描背面。");
        if (side is not ("front" or "back" or "auto")) throw new ArgumentException("扫描面无效。");
        var captureId = Guid.NewGuid().ToString();
        var original = CapturePath(batch.Id, captureId);
        var capturedAt = CaptureTimestamp();
        DuplexSlot? slot = null;
        using var db = Open();
        int sequence;
        using (var tx = db.BeginTransaction())
        {
            if (automatic)
            {
                slot = DuplexOrder.Next(batch, Pages(batch.Id), null);
                side = slot.Side;
                batch.DuplexFirstSide = slot.FirstSide;
            }
            using var cmd = db.CreateCommand();
            cmd.Transaction = tx;
            cmd.CommandText = "SELECT COALESCE(MAX(sequence),0)+1 FROM pages WHERE batch_id=$batch AND side=$side";
            cmd.Parameters.AddWithValue("$batch", batch.Id);
            cmd.Parameters.AddWithValue("$side", side);
            sequence = slot?.Sequence ?? Convert.ToInt32(cmd.ExecuteScalar());
            cmd.CommandText = """
                INSERT INTO pages(capture_id,batch_id,side,sequence,path,sha256,status,error,capture_state,jpeg_quality,created_at)
                VALUES($id,$batch,$side,$sequence,$path,'','blocked',$error,$state,$jpeg,$at)
                """;
            cmd.Parameters.AddWithValue("$id", captureId);
            cmd.Parameters.AddWithValue("$sequence", sequence);
            cmd.Parameters.AddWithValue("$path", original);
            cmd.Parameters.AddWithValue("$error", InterruptedCapture);
            cmd.Parameters.AddWithValue("$state", deferInspection && slot?.InvalidState != true ? "deferred" : "inspect");
            cmd.Parameters.AddWithValue("$jpeg", jpegQuality);
            cmd.Parameters.AddWithValue("$at", capturedAt);
            cmd.ExecuteNonQuery();
            if (automatic)
            {
                cmd.CommandText = "UPDATE batches SET duplex_first_side=$first WHERE id=$batch";
                cmd.Parameters.AddWithValue("$first", batch.DuplexFirstSide);
                cmd.ExecuteNonQuery();
            }
            tx.Commit();
        }
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(original)!);
            File.Move(sourceFilePath, original, overwrite: true);
        }
        catch
        {
            // If moving out of spool failed while sourceFilePath is still intact and destination was not written,
            // roll back the reserved placeholder DB row so restart spool recovery re-ingests cleanly without ghost rows.
            if (File.Exists(sourceFilePath) && !File.Exists(original))
            {
                try
                {
                    using var cleanup = db.CreateCommand();
                    cleanup.CommandText = "DELETE FROM pages WHERE capture_id=$id AND batch_id=$batch AND capture_state<>''";
                    cleanup.Parameters.AddWithValue("$id", captureId);
                    cleanup.Parameters.AddWithValue("$batch", batch.Id);
                    cleanup.ExecuteNonQuery();
                }
                catch { }
            }
            throw;
        }
        string sha;
        using (var file = File.OpenRead(original))
        {
            sha = Convert.ToHexString(SHA256.HashData(file)).ToLowerInvariant();
        }
        var report = new QualityReport([], 0, 0, 0, new QualityOptions());
        if (slot?.InvalidState == true) report = report with { Issues = ["inspection_failed"] };
        var quality = deferInspection ? "{}" : System.Text.Json.JsonSerializer.Serialize(report, new System.Text.Json.JsonSerializerOptions { PropertyNamingPolicy = System.Text.Json.JsonNamingPolicy.CamelCase });
        FinalizeCapture(db, batch.Id, captureId, sha, quality, report.Passed ? "" : report.Summary);
        if (!report.Passed) { batch.Status = "frozen"; batch.Error = report.Summary; }
        return new PageRow { CaptureId = captureId, BatchId = batch.Id, Side = side, Sequence = sequence, Path = original, Sha256 = sha, QualityJson = quality, JpegQuality = jpegQuality, Status = report.Passed ? "pending" : "blocked", Error = report.Passed ? "" : report.Summary, CreatedAt = capturedAt };
    }

    public void DeletePages(string batchId, IEnumerable<string> captureIds)
    {
        var ids = captureIds.Where(x => !string.IsNullOrWhiteSpace(x)).Distinct(StringComparer.Ordinal).ToArray();
        if (ids.Length == 0) return;
        var pathsToDelete = new List<string>();
        bool batchRemoved = false;
        using (var db = Open())
        using (var tx = db.BeginTransaction())
        using (var cmd = db.CreateCommand())
        {
            cmd.Transaction = tx;
            foreach (var id in ids)
            {
                cmd.Parameters.Clear();
                cmd.CommandText = "SELECT path FROM pages WHERE batch_id=$batch AND capture_id=$id";
                cmd.Parameters.AddWithValue("$batch", batchId);
                cmd.Parameters.AddWithValue("$id", id);
                if (cmd.ExecuteScalar() is string p && p.Length > 0) pathsToDelete.Add(p);
                cmd.CommandText = "DELETE FROM pages WHERE batch_id=$batch AND capture_id=$id";
                cmd.ExecuteNonQuery();
            }
            cmd.Parameters.Clear();
            cmd.CommandText = "SELECT COUNT(*) FROM pages WHERE batch_id=$batch";
            cmd.Parameters.AddWithValue("$batch", batchId);
            var remaining = Convert.ToInt64(cmd.ExecuteScalar());
            if (remaining == 0)
            {
                cmd.CommandText = "DELETE FROM batches WHERE id=$batch";
                cmd.ExecuteNonQuery();
                batchRemoved = true;
            }
            tx.Commit();
        }
        foreach (var p in pathsToDelete)
        {
            try { if (File.Exists(p)) File.Delete(p); } catch { }
        }
        foreach (var id in ids)
        {
            var processedDir = Path.Combine(Root, "processed", id);
            try { if (Directory.Exists(processedDir)) Directory.Delete(processedDir, recursive: true); } catch { }
        }
        if (batchRemoved)
        {
            var batchPagesDir = Path.Combine(Root, "pages", batchId);
            try { if (Directory.Exists(batchPagesDir)) Directory.Delete(batchPagesDir, recursive: true); } catch { }
        }
    }

    private static void SaveDurably(string path, Action<FileStream> write)
    {
        var temporary = path + ".tmp";
        using (var stream = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None)) { write(stream); stream.Flush(true); }
        File.Move(temporary, path);
    }

    public void PageUploaded(string id, string serverId) => Execute("UPDATE pages SET status='uploaded',error='',server_id=$server WHERE capture_id=$id", ("$id", id), ("$server", serverId));
    internal void SaveReceivedRecognition(string id, string result) => Execute("""
        UPDATE pages SET recognition_json=$result,status='uploaded',error='',server_id=capture_id
        WHERE capture_id=$id AND status<>'excluded'
          AND (status<>'uploaded' OR recognition_json<>$result OR server_id IS NULL)
        """, ("$id",id), ("$result",result));

    public void UpdateQualityReport(string id, QualityReport report) =>
        Execute("UPDATE pages SET quality_report=$report WHERE capture_id=$id AND status='blocked'",
            ("$id", id), ("$report", System.Text.Json.JsonSerializer.Serialize(report, System.Text.Json.JsonSerializerOptions.Web)));
    public void PageExcluded(string id) => Execute("UPDATE pages SET status='excluded',error='管理员已排除该页，原始文件保留' WHERE capture_id=$id AND admitted=0", ("$id", id));
    public void ExcludePages(IEnumerable<string> ids, string reason = "操作员已排除该页，原始文件保留")
    {
        var list = ids.Where(id => !string.IsNullOrWhiteSpace(id)).Distinct().ToArray();
        if (list.Length == 0) return;
        using var db = Open();
        using var tx = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = tx;
        cmd.CommandText = "UPDATE pages SET status='excluded',error=$reason WHERE capture_id=$id AND admitted=0";
        foreach (var id in list)
        {
            cmd.Parameters.Clear();
            cmd.Parameters.AddWithValue("$id", id);
            cmd.Parameters.AddWithValue("$reason", reason);
            cmd.ExecuteNonQuery();
        }
        tx.Commit();
    }
    public void PageError(string id, string error, bool blocked = false) => Execute("UPDATE pages SET error=$error,status=$status WHERE capture_id=$id AND admitted=0 AND server_id IS NULL", ("$id", id), ("$error", error), ("$status", blocked ? "blocked" : "pending"));
    public void RetryBlocked(string batchId) => Execute("UPDATE pages SET status='pending',error='' WHERE batch_id=$batch AND status='blocked' AND server_id IS NULL AND admitted=0", ("$batch", batchId));
    private static string CaptureTimestamp() => DateTimeOffset.Now.ToString("yyyy-MM-dd HH:mm:ss.fffffff", System.Globalization.CultureInfo.InvariantCulture);
    public void BatchStatus(string id, string status, string error = "") => Execute("UPDATE batches SET status=$status,error=$error WHERE id=$id", ("$id", id), ("$status", status), ("$error", error));
    public void MarkCaptureIncomplete(string id) => Execute("UPDATE batches SET status='frozen',error='双面缺页，请核对原图' WHERE id=$id AND status='open'", ("$id", id));
}
