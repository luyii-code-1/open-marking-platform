using Microsoft.Data.Sqlite;
using System.IO;
using System.Net.Http;
using System.Text.Json.Serialization;
using System.Threading.Channels;

namespace OMP.Scanner;

internal sealed record ScannerDiagnosticScope(string Server, Guid DeviceId);

internal sealed record ScannerDiagnosticEvent(
    [property: JsonPropertyName("id")] Guid Id,
    [property: JsonPropertyName("occurred_at")] long OccurredAt,
    [property: JsonPropertyName("event")] string Event,
    [property: JsonPropertyName("level")] string Level,
    [property: JsonPropertyName("pages"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Pages,
    [property: JsonPropertyName("failed"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] int? Failed,
    [property: JsonPropertyName("reason"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Reason,
    [property: JsonPropertyName("detail"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] string? Detail = null);

internal sealed class ScannerDiagnostics
{
    private const int BatchLimit = 50;
    private const int LocalLimit = 6000;
    private const int RetentionSeconds = 30 * 24 * 60 * 60;
    private readonly string _deviceRoot;
    private readonly string _clientVersion;
    private readonly string _databasePath;
    private readonly bool _selfTest;
    private readonly Channel<(ScannerDiagnosticScope Scope, ScannerDiagnosticEvent Event)> _pending =
        Channel.CreateBounded<(ScannerDiagnosticScope, ScannerDiagnosticEvent)>(
            new BoundedChannelOptions(2048) { SingleReader = true, FullMode = BoundedChannelFullMode.DropOldest });
    private readonly CancellationTokenSource _senderStop = new();
    private readonly Task _writer;
    private readonly Task _sender;
    private readonly HashSet<ScannerDiagnosticScope> _started = [];
    private volatile ScannerDiagnosticScope? _selected;
    private volatile ScannerDiagnosticScope? _online;
    private int _stopped;

    internal ScannerDiagnostics(string root, string clientVersion, bool selfTest)
    {
        _deviceRoot = Path.Combine(root, "devices");
        _databasePath = Path.Combine(root, "diagnostics.sqlite3");
        _clientVersion = clientVersion;
        _selfTest = selfTest;
        _writer = Task.Run(Persist);
        _sender = selfTest ? Task.CompletedTask : Task.Run(Send);
    }

    internal void Select(string server, Guid? authenticatedDevice = null)
    {
        _online = null;
        var deviceId = authenticatedDevice ?? DeviceIdentity.ReadRegistration(server, _deviceRoot);
        _selected = deviceId is Guid id ? new ScannerDiagnosticScope(server, id) : null;
        if (_selected is { } scope && _started.Add(scope)) Record(scope, "client_started");
    }

    internal void SetOnline(string server, Guid? deviceId)
    {
        var selected = _selected;
        _online = selected is not null && selected.Server == server && selected.DeviceId == deviceId ? selected : null;
    }

    internal ScannerDiagnosticScope? ScopeFor(string server)
    {
        var selected = _selected;
        return selected?.Server == server ? selected : null;
    }

    internal void Record(ScannerDiagnosticScope? scope, string name, string level = "info",
        int? pages = null, int? failed = null, string? reason = null, string? detail = null)
    {
        if (scope is null) return;
        var cleanDetail = string.IsNullOrWhiteSpace(detail) ? null : (detail.Trim().Length > 240 ? detail.Trim()[..240] : detail.Trim());
        _pending.Writer.TryWrite((scope, new ScannerDiagnosticEvent(Guid.NewGuid(), DateTimeOffset.UtcNow.ToUnixTimeSeconds(),
            name, level, Limit(pages), Limit(failed), reason, cleanDetail)));
    }

    private static int? Limit(int? value) => value is int number ? Math.Clamp(number, 0, 100000) : null;

    internal static string CaptureFailure(Exception error)
    {
        var message = error.Message;
        if (error is TimeoutException || message.Contains("未收到新扫描页") || message.Contains("超时")) return "timeout";
        if (message.Contains("卡纸")) return "paper_jam";
        if (message.Contains("未连接") || message.Contains("离线") || message.Contains("连接已中断") || message.Contains("未找到选中的扫描仪"))
            return "device_offline";
        if (message.Contains("忙") || message.Contains("占用")) return "device_busy";
        if (error is IOException or UnauthorizedAccessException or SqliteException || message.Contains("写盘") || message.Contains("磁盘"))
            return "disk_write_error";
        return "driver_error";
    }

    internal static string RecognitionFailure(string issue) =>
        issue is "missing_binding" or "missing_qr" or "wrong_paper" or "multiple_qr" or "missing_markers"
            or "low_resolution" or "low_dpi" or "blur" or "blurry" or "too_large" ? issue : "recognition_error";

    internal static string NetworkFailure(Exception error, string fallback) => error switch
    {
        OperationCanceledException or TimeoutException => "timeout",
        ApiException => "server_rejected",
        HttpRequestException => "offline",
        _ => fallback
    };

    private static long Cutoff() => DateTimeOffset.UtcNow.ToUnixTimeSeconds() - RetentionSeconds;

    private SqliteConnection Open()
    {
        var db = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = _databasePath, DefaultTimeout = 1, Pooling = false
        }.ToString());
        try
        {
            db.Open();
            using var cmd = db.CreateCommand();
            cmd.CommandText = """
                CREATE TABLE IF NOT EXISTS events(
                    seq INTEGER PRIMARY KEY, id TEXT NOT NULL, server TEXT NOT NULL, device TEXT NOT NULL,
                    version TEXT NOT NULL, occurred_at INTEGER NOT NULL, event TEXT NOT NULL, level TEXT NOT NULL,
                    pages INTEGER, failed INTEGER, reason TEXT, detail TEXT);
                CREATE INDEX IF NOT EXISTS events_scope ON events(server,device,seq);
                """;
            cmd.ExecuteNonQuery();
            try
            {
                using var alter = db.CreateCommand();
                alter.CommandText = "ALTER TABLE events ADD COLUMN detail TEXT";
                alter.ExecuteNonQuery();
            }
            catch (SqliteException) { }
            return db;
        }
        catch { db.Dispose(); throw; }
    }

    private async Task Persist()
    {
        await foreach (var first in _pending.Reader.ReadAllAsync())
        {
            try
            {
                using var db = Open();
                using var transaction = db.BeginTransaction();
                using var cmd = db.CreateCommand();
                cmd.Transaction = transaction;
                Write(first);
                for (var count = 1; count < BatchLimit && _pending.Reader.TryRead(out var row); count++) Write(row);
                cmd.Parameters.Clear();
                cmd.CommandText = """
                    DELETE FROM events WHERE occurred_at < $cutoff;
                    DELETE FROM events WHERE seq <= (
                       SELECT seq FROM events ORDER BY seq DESC LIMIT 1 OFFSET $limit
                    );
                    """;
                cmd.Parameters.AddWithValue("$cutoff", Cutoff());
                cmd.Parameters.AddWithValue("$limit", LocalLimit);
                cmd.ExecuteNonQuery();
                transaction.Commit();

                void Write((ScannerDiagnosticScope Scope, ScannerDiagnosticEvent Event) row)
                {
                    var entry = row.Event;
                    cmd.Parameters.Clear();
                    cmd.CommandText = """
                        INSERT INTO events(id,server,device,version,occurred_at,event,level,pages,failed,reason,detail)
                        VALUES($id,$server,$device,$version,$time,$event,$level,$pages,$failed,$reason,$detail)
                        """;
                    cmd.Parameters.AddWithValue("$id", entry.Id.ToString());
                    cmd.Parameters.AddWithValue("$server", row.Scope.Server);
                    cmd.Parameters.AddWithValue("$device", row.Scope.DeviceId.ToString());
                    cmd.Parameters.AddWithValue("$version", _clientVersion);
                    cmd.Parameters.AddWithValue("$time", entry.OccurredAt);
                    cmd.Parameters.AddWithValue("$event", entry.Event);
                    cmd.Parameters.AddWithValue("$level", entry.Level);
                    cmd.Parameters.AddWithValue("$pages", (object?)entry.Pages ?? DBNull.Value);
                    cmd.Parameters.AddWithValue("$failed", (object?)entry.Failed ?? DBNull.Value);
                    cmd.Parameters.AddWithValue("$reason", (object?)entry.Reason ?? DBNull.Value);
                    cmd.Parameters.AddWithValue("$detail", (object?)entry.Detail ?? DBNull.Value);
                    cmd.ExecuteNonQuery();
                }
            }
            catch (Exception error) when (error is SqliteException or IOException or UnauthorizedAccessException)
            {
                // A diagnostic write may fail independently of the scan queue.
            }
        }
    }

    internal (string Version, ScannerDiagnosticEvent[] Events) ReadPending(ScannerDiagnosticScope scope)
    {
        if (!File.Exists(_databasePath)) return ("", []);
        using var db = Open();
        using var cmd = db.CreateCommand();
        cmd.CommandText = """
            SELECT id,version,occurred_at,event,level,pages,failed,reason,detail FROM events
            WHERE server=$server AND device=$device AND occurred_at >= $cutoff AND version=(
                SELECT version FROM events WHERE server=$server AND device=$device AND occurred_at >= $cutoff ORDER BY seq LIMIT 1
            )
            ORDER BY seq LIMIT $limit
            """;
        cmd.Parameters.AddWithValue("$server", scope.Server);
        cmd.Parameters.AddWithValue("$device", scope.DeviceId.ToString());
        cmd.Parameters.AddWithValue("$cutoff", Cutoff());
        cmd.Parameters.AddWithValue("$limit", BatchLimit);
        using var reader = cmd.ExecuteReader();
        var version = "";
        var result = new List<ScannerDiagnosticEvent>(BatchLimit);
        while (reader.Read())
        {
            version = reader.GetString(1);
            result.Add(new ScannerDiagnosticEvent(Guid.Parse(reader.GetString(0)), reader.GetInt64(2), reader.GetString(3),
                reader.GetString(4), reader.IsDBNull(5) ? null : reader.GetInt32(5), reader.IsDBNull(6) ? null : reader.GetInt32(6),
                reader.IsDBNull(7) ? null : reader.GetString(7), reader.IsDBNull(8) ? null : reader.GetString(8)));
        }
        return (version, result.ToArray());
    }

    internal void Acknowledge(ScannerDiagnosticScope scope, ScannerDiagnosticEvent[] events)
    {
        using var db = Open();
        using var transaction = db.BeginTransaction();
        using var cmd = db.CreateCommand();
        cmd.Transaction = transaction;
        cmd.CommandText = "DELETE FROM events WHERE server=$server AND device=$device AND id=$id";
        cmd.Parameters.AddWithValue("$server", scope.Server);
        cmd.Parameters.AddWithValue("$device", scope.DeviceId.ToString());
        var id = cmd.Parameters.AddWithValue("$id", "");
        foreach (var entry in events)
        {
            id.Value = entry.Id.ToString();
            cmd.ExecuteNonQuery();
        }
        transaction.Commit();
    }

    private async Task Send()
    {
        var cancel = _senderStop.Token;
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        ScannerDiagnosticScope? connected = null;
        ApiClient? api = null;
        int failures = 0;
        long nextAttempt = 0;
        try
        {
            while (await timer.WaitForNextTickAsync(cancel))
            {
                var scope = _online;
                if (scope is null) continue;
                if (scope != connected)
                {
                    api?.Dispose();
                    api = null;
                    connected = scope;
                    nextAttempt = 0;
                    failures = 0;
                }
                if (Environment.TickCount64 < nextAttempt) continue;

                try
                {
                    var batch = ReadPending(scope);
                    if (batch.Events.Length == 0) continue;
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
                    deadline.CancelAfter(TimeSpan.FromSeconds(8));
                    api ??= new ApiClient(scope.Server, _deviceRoot, selfTest: _selfTest);
                    if (!api.LoggedIn) await api.ConnectDevice(deadline.Token);
                    if (_online == scope)
                    {
                        var result = await api.SubmitScannerDiagnostics(scope.DeviceId, batch.Version, batch.Events, deadline.Token);
                        if (result == ApiClient.DiagnosticSubmitResult.Accepted)
                        {
                            Acknowledge(scope, batch.Events);
                            failures = 0;
                            continue;
                        }
                        if (result == ApiClient.DiagnosticSubmitResult.Rejected)
                        {
                            if (batch.Events.Length == 1)
                            {
                                Acknowledge(scope, batch.Events);
                                failures = 0;
                                continue;
                            }
                            var retryLater = false;
                            foreach (var single in batch.Events)
                            {
                                if (_online != scope) { retryLater = true; break; }
                                var one = new[] { single };
                                using var singleDeadline = CancellationTokenSource.CreateLinkedTokenSource(cancel);
                                singleDeadline.CancelAfter(TimeSpan.FromSeconds(6));
                                var singleResult = await api.SubmitScannerDiagnostics(scope.DeviceId, batch.Version, one, singleDeadline.Token);
                                if (singleResult == ApiClient.DiagnosticSubmitResult.RetryLater)
                                {
                                    retryLater = true;
                                    break;
                                }
                                Acknowledge(scope, one);
                            }
                            if (!retryLater)
                            {
                                failures = 0;
                                continue;
                            }
                        }
                    }
                }
                catch (OperationCanceledException) when (cancel.IsCancellationRequested) { break; }
                catch (Exception error) when (error is not OutOfMemoryException) { }

                failures = Math.Min(failures + 1, 4);
                nextAttempt = Environment.TickCount64 + Math.Min(300000, 20000L << failures);
            }
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        finally { api?.Dispose(); }
    }

    internal void Stop()
    {
        if (Interlocked.Exchange(ref _stopped, 1) != 0) return;
        _pending.Writer.TryComplete();
        _senderStop.Cancel();
        _ = _sender.ContinueWith(_ => _senderStop.Dispose(), TaskScheduler.Default);
    }

    internal Task DrainLocalWrites() => _writer;
}
