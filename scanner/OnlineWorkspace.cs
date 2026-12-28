using System.IO;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace OMP.Scanner;

internal sealed record RemoteBatchData(
    JsonElement Batch,
    IReadOnlyList<JsonElement> Pages
);

internal sealed record RemoteGroupSnapshot(
    string GroupId,
    long SyncedAtTick,
    IReadOnlyDictionary<string, RemoteBatchData> Batches,
    string Error = ""
);

public sealed record BatchJobItem(
    [property: JsonPropertyName("paper_key")] string PaperKey,
    [property: JsonPropertyName("batch_id")] string BatchId,
    [property: JsonPropertyName("sheet_number")] int SheetNumber,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("reason")] string Reason
);

public sealed record BatchJobSnapshot(
    [property: JsonPropertyName("job_id")] string JobId,
    [property: JsonPropertyName("job_key")] string JobKey,
    [property: JsonPropertyName("operation")] string Operation,
    [property: JsonPropertyName("group_id")] string GroupId,
    [property: JsonPropertyName("running")] bool Running,
    [property: JsonPropertyName("completed")] bool Completed,
    [property: JsonPropertyName("total")] int Total,
    [property: JsonPropertyName("done")] int Done,
    [property: JsonPropertyName("succeeded_count")] int SucceededCount,
    [property: JsonPropertyName("skipped_count")] int SkippedCount,
    [property: JsonPropertyName("failed_count")] int FailedCount,
    [property: JsonPropertyName("items")] IReadOnlyList<BatchJobItem> Items,
    [property: JsonPropertyName("paused_reason")] string PausedReason = "",
    [property: JsonPropertyName("scope_key")] string ScopeKey = "",
    [property: JsonPropertyName("remaining_pending_count")] int RemainingPendingCount = 0
);

internal sealed record NormalUploadUnit(
    string BatchId,
    string PaperKey,
    int SheetNumber,
    int SheetCount,
    int PendingFaceCount,
    string ModeLabel
);

internal sealed record NormalUploadSkippedItem(
    [property: JsonPropertyName("paper_key")] string PaperKey,
    [property: JsonPropertyName("batch_id")] string BatchId,
    [property: JsonPropertyName("sheet_number")] int SheetNumber,
    [property: JsonPropertyName("reason")] string Reason
);

internal sealed record NormalUploadPlan(
    string ScopeKey,
    bool GroupFrozen,
    int UploadableSheets,
    int UploadableBatches,
    int RemainingPendingSheets,
    int ConfirmedSheets,
    IReadOnlyList<NormalUploadUnit> Units,
    IReadOnlyList<NormalUploadSkippedItem> Skipped,
    int AnomalySheets = 0
);

internal sealed record SubjectCandidateIndex(
    HashSet<string> ServerConfirmedCandidates,
    Dictionary<string, HashSet<string>> LocalUnpairedOccurrences,
    HashSet<string> SameGroupConfirmedCandidates,
    HashSet<string> SameGroupScoredCandidates,
    HashSet<string> OtherGroupConfirmedCandidates,
    Dictionary<string, HashSet<string>> SameGroupLocalUnpaired,
    Dictionary<string, HashSet<string>> OtherGroupLocalUnpaired
)
{
    public HashSet<string> KnownDuplicates { get; } = new(StringComparer.Ordinal);
    public HashSet<string> OtherPending { get; } = new(StringComparer.Ordinal);
    public bool HasOtherGroupConflict(string number) =>
        OtherGroupConfirmedCandidates.Contains(number)
        || (OtherGroupLocalUnpaired.TryGetValue(number, out var other) && other.Count > 0)
        || OtherPending.Contains(number);
    public bool HasSameGroupServer(string number) => SameGroupConfirmedCandidates.Contains(number);
    public bool HasSameGroupLocalDuplicate(string number) =>
        SameGroupLocalUnpaired.TryGetValue(number, out var occ) && occ.Count > 1;
    public bool Duplicate(string number) => KnownDuplicates.Contains(number) || OtherPending.Contains(number) ||
        LocalUnpairedOccurrences.TryGetValue(number,out var occurrences) && (occurrences.Count > 1 || ServerConfirmedCandidates.Contains(number));
}

internal static class OnlineWorkspace
{
    private static string Text(JsonElement obj, string key, string fallback = "") =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var val) && val.ValueKind is not (JsonValueKind.Null or JsonValueKind.Undefined)
            ? (val.ValueKind == JsonValueKind.String ? val.GetString() ?? fallback : val.ToString())
            : fallback;

    private static bool Bool(JsonElement obj, string key, bool fallback = false) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var val) && val.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? val.GetBoolean()
            : fallback;

    private static int Int(JsonElement obj, string key, int fallback = 0) =>
        obj.ValueKind == JsonValueKind.Object && obj.TryGetProperty(key, out var val) && val.ValueKind == JsonValueKind.Number && val.TryGetInt32(out var num)
            ? num
            : fallback;

    private static JsonElement ParseJson(string raw)
    {
        try { return JsonSerializer.Deserialize<JsonElement>(raw); }
        catch (JsonException) { return JsonSerializer.Deserialize<JsonElement>("{}"); }
    }

    public static bool ValidCandidateNumber(string? number, int expectedLength) =>
        !string.IsNullOrEmpty(number) && (expectedLength > 0 ? number.Length == expectedLength : number.Length <= 20) &&
        number.All(c => c is >= '0' and <= '9');

    public static int CandidateLength(string templateJson) => Int(ParseJson(templateJson), "candidate_length");

    internal sealed record RosterEntry(string Name, bool InRoster);

    internal static Dictionary<string, RosterEntry> ReadRoster(JsonElement group)
    {
        var entries = new Dictionary<string, RosterEntry>(StringComparer.Ordinal);
        if (group.ValueKind != JsonValueKind.Object || !group.TryGetProperty("roster", out var roster) ||
            roster.ValueKind != JsonValueKind.Array) return entries;
        var ambiguous = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in roster.EnumerateArray())
        {
            var number = Text(row, "candidate_number");
            if (number.Length == 0 || ambiguous.Contains(number)) continue;
            if (!entries.TryAdd(number, new(Text(row, "name"), Bool(row, "in_roster", true))))
            {
                entries.Remove(number);
                ambiguous.Add(number);
            }
        }
        return entries;
    }

    public static string PoolScopeKey(string groupId) => "pool:" + groupId;

    public static bool IsPoolScope(string? scopeKey, string groupId) =>
        !string.IsNullOrEmpty(scopeKey) &&
        (scopeKey == "pool" || scopeKey == PoolScopeKey(groupId));

    public static string ScopeKeyForLocal(BatchRow b) => b.LocalGroupId.Length > 0
        ? GroupScopeKey(b.LocalGroupId, b.StatisticsGradeId) : "batch:" + b.Id;

    public static string ScopeKeyForRemote(JsonElement rb)
    {
        var lgid = Text(rb, "local_group_id");
        return lgid.Length > 0 ? GroupScopeKey(lgid, Text(rb, "statistics_grade_id")) : "batch:" + Text(rb, "id");
    }

    private static string GroupScopeKey(string localGroupId, string gradeId) =>
        "group:" + localGroupId + (gradeId.Length > 0 ? ":grade:" + gradeId : "");

    public static string BatchDisplayName(BatchRow? local, JsonElement? remote)
    {
        if (local is not null && !string.IsNullOrWhiteSpace(local.Label)) return local.Label.Trim();
        if (remote is JsonElement rb)
        {
            var name = Text(rb, "local_batch_name").Trim();
            if (name.Length > 0) return name;
            var room = Text(rb, "room").Trim();
            if (room.Length > 0) return room;
            var id = Text(rb, "id");
            return id.Length >= 8 ? $"历史批次 {id[..8]}" : "历史批次";
        }
        return local is not null && local.Id.Length >= 8 ? $"批次 {local.Id[..8]}" : "扫描批次";
    }

    public static IReadOnlyList<object> BuildLocalRecovery(
        IEnumerable<BatchRow> serverBatches,
        IReadOnlyDictionary<string,LocalQueue.PendingPages> counts,
        HashSet<string> catalogProjectIds)
    {
        var result = new List<object>();
        foreach (var b in serverBatches)
        {
            if (!counts.TryGetValue(b.Id,out var c)) continue;
            result.Add(new
            {
                batch_id = b.Id,
                scope_key = ScopeKeyForLocal(b),
                project_id = b.ProjectId,
                subject_id = b.SubjectId,
                group_id = b.GroupId,
                statistics_grade_id = b.StatisticsGradeId,
                label = b.Label,
                status = b.Status,
                error = b.Error,
                pending = c.Pending,
                blocked = c.LocalBlocked+c.CloudBlocked,
                unconfirmed = c.ToConfirm,
                in_catalog = catalogProjectIds.Contains(b.ProjectId),
                created_at = b.CreatedAt,
            });
        }
        return result;
    }

    internal static bool IsDuplicateBlockError(string? message) =>
        !string.IsNullOrWhiteSpace(message) && (
            message.Contains("已扫描此准考证号", StringComparison.Ordinal) ||
            message.Contains("重复考号", StringComparison.Ordinal) ||
            message.Contains("已有相同准考证号", StringComparison.Ordinal));

    internal static (string[] Reasons, bool CandidateIssue, bool UnmatchedCandidate, string CandidateStatus) ReadAnomalyMeta(
        JsonElement primary, JsonElement fallback = default)
    {
        var reasons = new List<string>();
        bool candidateIssue = false;
        bool unmatched = false;
        string status = "";

        void Merge(JsonElement el)
        {
            if (el.ValueKind != JsonValueKind.Object) return;
            if (el.TryGetProperty("anomaly_reasons", out var arr) && arr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in arr.EnumerateArray())
                {
                    var text = item.ValueKind == JsonValueKind.String ? item.GetString() : item.ToString();
                    if (!string.IsNullOrWhiteSpace(text) && !reasons.Contains(text)) reasons.Add(text);
                }
            }
            if (el.TryGetProperty("scanner_anomalies", out var sArr) && sArr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in sArr.EnumerateArray())
                {
                    var text = item.ValueKind == JsonValueKind.String ? item.GetString() : item.ToString();
                    if (!string.IsNullOrWhiteSpace(text) && !reasons.Contains(text)) reasons.Add(text);
                }
            }
            if (el.TryGetProperty("identity_review", out var ir) && ir.ValueKind == JsonValueKind.Object
                && ir.TryGetProperty("reasons", out var irArr) && irArr.ValueKind == JsonValueKind.Array)
            {
                foreach (var item in irArr.EnumerateArray())
                {
                    var text = item.ValueKind == JsonValueKind.String ? item.GetString() : item.ToString();
                    if (!string.IsNullOrWhiteSpace(text) && !reasons.Contains(text)) reasons.Add(text);
                }
            }
            if (el.TryGetProperty("scanner_issue", out var si) && si.ValueKind == JsonValueKind.String)
            {
                var s = si.GetString();
                if (!string.IsNullOrWhiteSpace(s) && !reasons.Contains(s)) reasons.Add(s);
            }
            if (el.TryGetProperty("candidate_issue", out var ci) && ci.ValueKind == JsonValueKind.True)
                candidateIssue = true;
            if (el.TryGetProperty("unmatched_candidate", out var um) && um.ValueKind == JsonValueKind.True)
                unmatched = true;
            if (status.Length == 0 && el.TryGetProperty("candidate_status", out var cs) && cs.ValueKind == JsonValueKind.String)
                status = cs.GetString() ?? "";
        }

        Merge(primary);
        if (fallback.ValueKind == JsonValueKind.Object && !fallback.Equals(primary))
            Merge(fallback);
        return (reasons.ToArray(), candidateIssue, unmatched, status);
    }

    internal static bool HasFatalQualityReport(string? qualityJson)
    {
        if (string.IsNullOrWhiteSpace(qualityJson) || qualityJson == "{}") return false;
        try
        {
            var report = JsonSerializer.Deserialize<QualityReport>(qualityJson, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
            return report is not null && report.HasFatalPositioningIssue;
        }
        catch (JsonException) { return false; }
    }

    internal static bool HasBlurOnlyQualityReport(string? qualityJson)
    {
        if (string.IsNullOrWhiteSpace(qualityJson) || qualityJson == "{}") return false;
        try
        {
            var report = JsonSerializer.Deserialize<QualityReport>(qualityJson, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
            return report is not null && report.Issues.Length > 0 && !report.HasFatalPositioningIssue;
        }
        catch (JsonException) { return false; }
    }

    public static string BuildDeterministicPairsJson(BatchRow batch, IReadOnlyList<PageRow> pages)
    {
        var active = pages.Where(p => p.Status != "excluded").ToList();
        if (active.Count == 0 || active.Any(p => p.RecognitionJson == "{}"))
            throw new InvalidOperationException("请先完成本地识读后再配对。");
        var fronts = active.Where(p => p.Side == "front").OrderBy(p => p.Sequence).ToArray();
        var backs = active.Where(p => p.Side == "back").OrderBy(p => p.Sequence).ToArray();
        if (batch.BackOrder == "reverse") Array.Reverse(backs);
        if (fronts.Length == 0 || (batch.Sides == 2 && fronts.Length != backs.Length))
            throw new InvalidOperationException("正反面数量不符，请处理缺面后再确认。");
        if (batch.CaptureMode == "duplex" && fronts.Any(p => !backs.Any(b => b.Sequence == p.Sequence)))
            throw new InvalidOperationException("自动双面的纸张序号不完整。");

        var anonymous = batch.StatisticsSheet;
        var pairs = new List<object>(fronts.Length);
        for (var i = 0; i < fronts.Length; i++)
        {
            string? candidate = null;
            if (!anonymous)
            {
                var rec = ParseJson(fronts[i].RecognitionJson);
                candidate = rec.ValueKind == JsonValueKind.Object && rec.TryGetProperty("candidate_number", out var cEl) && cEl.ValueKind == JsonValueKind.String
                    ? cEl.GetString() ?? ""
                    : "";
            }
            var pageIds = batch.Sides == 2
                ? new[] { fronts[i].CaptureId, (batch.CaptureMode == "duplex" ? backs.Single(b => b.Sequence == fronts[i].Sequence) : backs[i]).CaptureId }
                : new[] { fronts[i].CaptureId };
            pairs.Add(new { candidate_number = candidate, pages = pageIds });
        }
        return JsonSerializer.Serialize(pairs);
    }

    public static SubjectCandidateIndex BuildSubjectCandidateIndex(
        string subjectId,
        BatchRow[] allServerProjectBatches,
        Func<string, List<PageRow>> getLocalPages,
        JsonElement? activeProjectPackage,
        IReadOnlyDictionary<string, RemoteGroupSnapshot> remoteGroups,
        HashSet<string> deletedServerBatchIds,
        string activeGroupId = "")
    {
        var serverConfirmed = new HashSet<string>(StringComparer.Ordinal);
        var sameGroupConfirmed = new HashSet<string>(StringComparer.Ordinal);
        var sameGroupScored = new HashSet<string>(StringComparer.Ordinal);
        var otherGroupConfirmed = new HashSet<string>(StringComparer.Ordinal);
        if (activeProjectPackage is JsonElement pkg && pkg.ValueKind == JsonValueKind.Object && pkg.TryGetProperty("groups", out var pkgGroups) && pkgGroups.ValueKind == JsonValueKind.Array)
        {
            foreach (var g in pkgGroups.EnumerateArray())
            {
                if (subjectId.Length > 0 && Text(g, "subject_id") != subjectId) continue;
                var gid = Text(g, "id");
                var isSameGroup = activeGroupId.Length == 0 || gid == activeGroupId;
                if (g.TryGetProperty("confirmed_candidates", out var conf) && conf.ValueKind == JsonValueKind.Array)
                {
                    foreach (var c in conf.EnumerateArray())
                    {
                        var val = c.GetString() ?? "";
                        if (val.Length > 0)
                        {
                            serverConfirmed.Add(val);
                            if (isSameGroup) sameGroupConfirmed.Add(val);
                            else otherGroupConfirmed.Add(val);
                        }
                    }
                }
                if (isSameGroup && g.TryGetProperty("scored_candidates", out var scored) && scored.ValueKind == JsonValueKind.Array)
                {
                    foreach (var c in scored.EnumerateArray())
                    {
                        var val = c.GetString() ?? "";
                        if (val.Length > 0) sameGroupScored.Add(val);
                    }
                }
            }
        }

        var localUnpaired = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        var sameGroupLocal = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        var otherGroupLocal = new Dictionary<string, HashSet<string>>(StringComparer.Ordinal);
        void AddOccurrence(string candidate, string groupId, string batchId, string captureId)
        {
            if (candidate.Length == 0 || candidate.Contains('?')) return;
            var key = $"{batchId}:{captureId}";
            if (!localUnpaired.TryGetValue(candidate, out var occurrences))
                localUnpaired[candidate] = occurrences = new(StringComparer.Ordinal);
            occurrences.Add(key);
            var target = (activeGroupId.Length == 0 || groupId == activeGroupId) ? sameGroupLocal : otherGroupLocal;
            if (!target.TryGetValue(candidate, out var scoped))
                target[candidate] = scoped = new(StringComparer.Ordinal);
            scoped.Add(key);
        }
        var subjectGroups = allServerProjectBatches.Where(b => b.SubjectId == subjectId).Select(b => b.GroupId).ToHashSet();
        if (activeProjectPackage is JsonElement project && project.ValueKind == JsonValueKind.Object && project.TryGetProperty("groups", out var groups) && groups.ValueKind == JsonValueKind.Array)
            foreach (var group in groups.EnumerateArray().Where(g => Text(g, "subject_id") == subjectId))
                subjectGroups.Add(Text(group, "id"));
        foreach (var snapshot in remoteGroups.Values.Where(g => subjectGroups.Contains(g.GroupId)))
            foreach (var (batchId, remote) in snapshot.Batches)
            {
                if (deletedServerBatchIds.Contains(batchId)) continue;
                var isSameGroup = activeGroupId.Length == 0 || snapshot.GroupId == activeGroupId;
                foreach (var page in remote.Pages.Where(p => Text(p, "side") == "front" && !Bool(p, "excluded") && !Bool(p, "superseded")))
                {
                    var number = Text(page, "candidate_number");
                    if (Bool(page,"admitted") || Text(page, "linked_submission_id").Length > 0 || Text(remote.Batch, "status") == "paired")
                    {
                        if (number.Length > 0)
                        {
                            serverConfirmed.Add(number);
                            if (isSameGroup) sameGroupConfirmed.Add(number);
                            else otherGroupConfirmed.Add(number);
                        }
                    }
                    else AddOccurrence(number, snapshot.GroupId, batchId, Text(page, "id"));
                }
            }
        foreach (var b in allServerProjectBatches)
        {
            if (subjectId.Length > 0 && b.SubjectId != subjectId) continue;
            if (deletedServerBatchIds.Contains(b.Id)) continue;
            var snap = remoteGroups.TryGetValue(b.GroupId, out var rg) ? rg : null;
            RemoteBatchData? remote = null;
            snap?.Batches.TryGetValue(b.Id, out remote);
            if (b.Status == "paired" || (remote is not null && Text(remote.Batch, "status") == "paired")) continue;

            var isSameGroup = activeGroupId.Length == 0 || b.GroupId == activeGroupId;
            var remotePageMap = remote?.Pages.ToDictionary(p => Text(p, "id"), StringComparer.Ordinal);
            foreach (var p in getLocalPages(b.Id))
            {
                if (p.Side != "front" || p.Status == "excluded" || p.RecognitionJson == "{}") continue;
                if (remotePageMap is not null && remotePageMap.ContainsKey(p.CaptureId))
                {
                    continue; // The server snapshot already supplies the current identity for this face.
                }
                var cand = Text(ParseJson(p.RecognitionJson), "candidate_number");
                if (p.Admitted)
                {
                    serverConfirmed.Add(cand);
                    if (isSameGroup) sameGroupConfirmed.Add(cand);
                    else otherGroupConfirmed.Add(cand);
                }
                else AddOccurrence(cand, b.GroupId, b.Id, p.CaptureId);
            }
        }

        var index = new SubjectCandidateIndex(
            serverConfirmed,
            localUnpaired,
            sameGroupConfirmed,
            sameGroupScored,
            otherGroupConfirmed,
            sameGroupLocal,
            otherGroupLocal);
        if (activeProjectPackage is JsonElement package && package.ValueKind == JsonValueKind.Object && package.TryGetProperty("subject_candidate_flags",out var perSubject)
            && perSubject.TryGetProperty(subjectId,out var flags))
        {
            foreach (var v in flags.GetProperty("duplicates").EnumerateArray()) index.KnownDuplicates.Add(v.GetString()!);
            foreach (var v in flags.GetProperty("other_pending").EnumerateArray()) index.OtherPending.Add(v.GetString()!);
        }
        return index;
    }

    public static IReadOnlyList<object> BuildMergedGroupBatches(
        string groupId,
        BatchRow[] localBatches,
        RemoteGroupSnapshot? remoteSnapshot,
        Func<string, List<PageRow>> getLocalPages,
        JsonElement? activeGroupPackage,
        HashSet<string> deletedServerBatchIds,
        SubjectCandidateIndex? subjectIndex = null,
        bool anonymous = false)
    {
        var groupFrozen = activeGroupPackage is JsonElement ag && Bool(ag, "frozen");
        var activeTemplate = activeGroupPackage is JsonElement ag2 && ag2.TryGetProperty("template", out var tplEl) ? tplEl : default;
        var activeTemplateId = activeTemplate.ValueKind == JsonValueKind.Object ? Text(activeTemplate, "id") : "";
        var activeTemplateRev = activeTemplate.ValueKind == JsonValueKind.Object ? Int(activeTemplate, "revision") : 0;

        var localById = localBatches.ToDictionary(b => b.Id);
        var remoteById = remoteSnapshot?.Batches ?? new Dictionary<string, RemoteBatchData>();
        var allIds = localById.Keys.Union(remoteById.Keys).ToArray();

        var scopeBuckets = new Dictionary<string, List<(string BatchId, BatchRow? Local, RemoteBatchData? Remote)>>();
        foreach (var bid in allIds)
        {
            localById.TryGetValue(bid, out var local);
            remoteById.TryGetValue(bid, out var remote);
            var key = local is not null ? ScopeKeyForLocal(local) : ScopeKeyForRemote(remote!.Batch);
            if (!scopeBuckets.TryGetValue(key, out var list))
            {
                list = new List<(string, BatchRow?, RemoteBatchData?)>();
                scopeBuckets[key] = list;
            }
            list.Add((bid, local, remote));
        }

        var merged = new List<(string CreatedAt, object Item)>();
        foreach (var (scopeKey, entries) in scopeBuckets)
        {
            var anchorLocal = entries.Select(e => e.Local).Where(b => b is not null).OrderByDescending(b => b!.CreatedAt).FirstOrDefault();
            var anchorRemote = entries.Select(e => e.Remote).Where(r => r is not null).FirstOrDefault();
            var anchorId = anchorLocal?.Id ?? entries[0].BatchId;
            var statisticsGradeId = anchorLocal?.StatisticsGradeId ?? (anchorRemote is not null ? Text(anchorRemote.Batch, "statistics_grade_id") : "");
            var displayName = BatchDisplayName(anchorLocal, anchorRemote?.Batch);
            var expected = anchorLocal?.ExpectedCount > 0 ? anchorLocal.ExpectedCount : (anchorRemote is not null ? Int(anchorRemote.Batch, "expected_count") : 0);
            var createdAt = anchorLocal?.CreatedAt ?? (anchorRemote is not null ? Text(anchorRemote.Batch, "created_at") : "");
            var hasConflict = false;
            var conflictReasons = new List<string>();

            var scannedSheets = 0;
            var blockedSheets = 0;
            var anomalySheets = 0;
            var pendingUploadSheets = 0;
            var receivedSheets = 0;
            var preparingSheets = 0;
            var confirmedSheets = 0;
            var excludedSheets = 0;
            var hasRemote = false;
            var hasLocalOnly = false;
            var retryableReject = false;

            foreach (var (bid, local, remote) in entries)
            {
                if (remote is not null) hasRemote = true;
                else hasLocalOnly = true;

                var batchConflict = "";
                if (local is not null)
                {
                    if (activeTemplateId.Length > 0 && (local.TemplateId != activeTemplateId || local.TemplateRevision != activeTemplateRev))
                    {
                        hasConflict = true;
                        batchConflict = "题卡版式已更新，部分历史待传记录与当前版本不一致";
                        conflictReasons.Add(batchConflict);
                    }
                    else if (deletedServerBatchIds.Contains(bid))
                    {
                        hasConflict = true;
                        batchConflict = "服务器批次已不存在，本地原图保留";
                        conflictReasons.Add(batchConflict);
                    }
                    else if (groupFrozen && local.Status != "paired")
                    {
                        hasConflict = true;
                        batchConflict = "本题卡成绩已发布，尚未上传的本地记录需先发起成绩复核后才可处理";
                        conflictReasons.Add(batchConflict);
                    }
                    if (local.Status == "frozen" && local.Error.StartsWith("同步被服务器拒绝"))
                    {
                        retryableReject = true;
                    }
                }

                var localPages = local is not null ? getLocalPages(bid) : new List<PageRow>();
                var remotePages = remote?.Pages ?? Array.Empty<JsonElement>();
                var remoteStatus = remote is not null ? Text(remote.Batch, "status") : "";

                if (remote is not null && remotePages.Count == 0 && Int(remote.Batch, "received_pages") > 0 && localPages.Count == 0)
                {
                    // Summary-only remote batch (pages are loaded on demand when entering this scope).
                    var sidesCount = Math.Max(1, Int(remote.Batch, "sides", Int(activeTemplate,"sides",2)));
                    var frontCount = Int(remote.Batch, "front_pages");
                    var backCount = Int(remote.Batch, "back_pages");
                    var totalSheets = Math.Max(frontCount, backCount);
                    if (totalSheets == 0)
                    {
                        var rec = Int(remote.Batch, "received_pages");
                        totalSheets = sidesCount == 2 ? (rec + 1) / 2 : rec;
                    }
                    var linkedPages = Int(remote.Batch, "linked_pages");
                    var excPages = Int(remote.Batch, "exception_pages");
                    var confirmedEst = remoteStatus == "paired" && !remote.Batch.TryGetProperty("linked_pages",out _)
                        ? totalSheets : Math.Min(totalSheets,sidesCount == 2 ? linkedPages / 2 : linkedPages);
                    var blockedEst = Math.Min(totalSheets-confirmedEst,remoteStatus == "frozen" ? Math.Max(1, excPages) : excPages);
                    scannedSheets += totalSheets;
                    confirmedSheets += confirmedEst;
                    blockedSheets += blockedEst;
                    receivedSheets += Math.Max(0, totalSheets - confirmedEst - blockedEst);
                }
                else
                {
                    var sheets = BuildBatchPapers(bid, local, remote, localPages, remotePages, null, null, null, Int(activeTemplate, "candidate_length"), batchConflict, groupFrozen, anonymous, subjectIndex, activeTemplate);
                    foreach (var sheet in sheets)
                    {
                        if (sheet.StageGroup == "excluded") excludedSheets++;
                        else
                        {
                            scannedSheets++;
                            if (sheet.HasAnomaly) anomalySheets++;
                            if (sheet.StageGroup == "blocked") blockedSheets++;
                            else if (sheet.StageGroup == "uploaded") confirmedSheets++;
                            else if (sheet.StageGroup == "received") receivedSheets++;
                            else if (sheet.StageGroup == "preparing") preparingSheets++;
                            else pendingUploadSheets++;
                        }
                    }
                    if (remoteStatus == "frozen" && remotePages.Count == 0 && localPages.Count == 0)
                    {
                        blockedSheets++;
                    }
                }
            }

            if (groupFrozen && pendingUploadSheets > 0)
            {
                hasConflict = true;
                conflictReasons.Add("本题卡成绩已发布，尚未上传的本地记录需先发起成绩复核后才可处理");
            }

            var tagStatus = blockedSheets > 0 || hasConflict ? "blocked"
                : pendingUploadSheets > 0 ? "local_paired"
                : receivedSheets > 0 ? "received"
                : preparingSheets > 0 ? "preparing"
                : confirmedSheets > 0 ? "paired"
                : "open";

            merged.Add((createdAt, new
            {
                id = anchorId,
                scope_key = scopeKey,
                group_id = groupId,
                statistics_grade_id = statisticsGradeId,
                name = displayName,
                local_group_id = anchorLocal?.LocalGroupId ?? (anchorRemote is not null ? Text(anchorRemote.Batch, "local_group_id") : ""),
                expected_count = expected,
                created_at = createdAt,
                status = tagStatus,
                scanned_sheets = scannedSheets,
                blocked_sheets = blockedSheets,
                anomaly_sheets = anomalySheets,
                pending_sheets = pendingUploadSheets,
                received_sheets = receivedSheets,
                preparing_sheets = preparingSheets,
                confirmed_sheets = confirmedSheets,
                excluded_sheets = excludedSheets,
                has_remote = hasRemote,
                has_local = entries.Any(e => e.Local is not null),
                has_local_only = hasLocalOnly,
                retryable = retryableReject,
                conflict = hasConflict,
                conflict_reason = string.Join("；", conflictReasons.Distinct()),
                batch_ids = entries.Select(e => e.BatchId).ToArray(),
            }));
        }

        return merged.OrderByDescending(x => x.CreatedAt).Select(x => x.Item).ToArray();
    }

    internal sealed record MergedFace(
        string CaptureId,
        string BatchId,
        string Side,
        int Sequence,
        string Status,
        string ServerStatus,
        string Error,
        string Candidate,
        bool? Absent,
        bool Excluded,
        bool Superseded,
        string ExclusionReason,
        string LinkedSubmissionId,
        bool Admitted,
        bool Synced,
        bool CloudReviewPending,
        bool LocalFileAvailable,
        bool Recognized,
        bool LocalCutAvailable,
        bool RosterMatched,
        bool InSchoolDirectory,
        string StudentName,
        string CreatedAt,
        string BatchStatus,
        string BatchError,
        string RosterMode,
        bool Editable,
        JsonElement? Selections,
        bool ReviewEditable,
        JsonElement? PendingMarks,
        bool SingleOvermark,
        JsonElement? RecognitionOsd = null,
        string[]? AnomalyReasons = null,
        bool CandidateIssue = false,
        bool UnmatchedCandidate = false,
        string CandidateStatus = ""
    );

    internal sealed record MergedPaperInternal(
        string Key,
        string BatchId,
        int Number,
        bool Duplex,
        string StageGroup,
        string StageLabel,
        string StageColor,
        string IssueDetail,
        string ActionHint,
        bool Conflict,
        string ConflictReason,
        string Source,
        string CreatedAt,
        MergedFace? Front,
        MergedFace? Back,
        string DuplicateKind = "",
        bool DuplicateScored = false,
        bool CanOverwrite = false,
        string DuplicateDefaultAction = "",
        bool HasIntrinsicIssue = false,
        bool HasAnomaly = false,
        string[]? AnomalyReasons = null,
        bool CandidateIssue = false,
        bool UnmatchedCandidate = false
    );

    public static IReadOnlyList<object> BuildMergedScopePapers(
        string groupId,
        string scopeKey,
        BatchRow[] localBatches,
        RemoteGroupSnapshot? remoteSnapshot,
        Func<string, List<PageRow>> getLocalPages,
        string queueRoot,
        Dictionary<string, RosterEntry> rosterNames,
        string groupRosterMode,
        int candidateLength,
        bool anonymous,
        bool groupFrozen,
        string activeTemplateId,
        int activeTemplateRev,
        string activeConfigSha256,
        HashSet<string> deletedServerBatchIds,
        HashSet<string>? runFilterIds = null,
        SubjectCandidateIndex? subjectIndex = null,
        JsonElement template = default)
    {
        var isPool = IsPoolScope(scopeKey, groupId);
        var localById = localBatches.ToDictionary(b => b.Id);
        var remoteById = remoteSnapshot?.Batches ?? new Dictionary<string, RemoteBatchData>();
        var matchingIds = localById.Keys.Union(remoteById.Keys).Where(bid =>
        {
            if (deletedServerBatchIds.Contains(bid)) return false;
            localById.TryGetValue(bid, out var local);
            remoteById.TryGetValue(bid, out var remote);
            if (runFilterIds is not null && !runFilterIds.Contains(bid)) return false;
            if (isPool) return true;
            var key = local is not null ? ScopeKeyForLocal(local) : ScopeKeyForRemote(remote!.Batch);
            return key == scopeKey;
        }).ToArray();

        // Order chronologically so sheet numbers and first-vs-repeat duplicate order remain deterministic.
        var ordered = matchingIds.Select(bid =>
        {
            localById.TryGetValue(bid, out var local);
            remoteById.TryGetValue(bid, out var remote);
            var created = local?.CreatedAt ?? (remote is not null ? Text(remote.Batch, "created_at") : "");
            return (Bid: bid, Local: local, Remote: remote, CreatedAt: created);
        }).OrderBy(x => x.CreatedAt, StringComparer.Ordinal).ThenBy(x => x.Bid, StringComparer.Ordinal).ToArray();

        var rawPapers = new List<MergedPaperInternal>();
        foreach (var entry in ordered)
        {
            var conflictReason = "";
            if (entry.Local is not null)
            {
                if (activeTemplateId.Length > 0 && (entry.Local.TemplateId != activeTemplateId || entry.Local.TemplateRevision != activeTemplateRev || (activeConfigSha256.Length > 0 && entry.Local.ConfigSha256.Length > 0 && entry.Local.ConfigSha256 != activeConfigSha256)))
                {
                    conflictReason = "所属记录题卡版式已更新，此记录不能上传到当前版式";
                }
                else if (deletedServerBatchIds.Contains(entry.Bid))
                {
                    conflictReason = "服务器上已不存在该记录（可能已被删除），本地原图保留";
                }
                else if (groupFrozen && entry.Local.Status != "paired")
                {
                    conflictReason = "本题卡成绩已发布，尚未确认记录需在管理后台发起复核后处理";
                }
            }

            var localPages = entry.Local is not null ? getLocalPages(entry.Bid) : new List<PageRow>();
            var remotePages = entry.Remote?.Pages ?? Array.Empty<JsonElement>();
            var papers = BuildBatchPapers(
                entry.Bid,
                entry.Local,
                entry.Remote,
                localPages,
                remotePages,
                queueRoot,
                rosterNames,
                groupRosterMode,
                candidateLength,
                conflictReason,
                groupFrozen,
                anonymous,
                subjectIndex, template);

            foreach (var p in papers)
            {
                if (isPool && p.StageGroup == "excluded") continue;
                rawPapers.Add(p);
            }
        }

        var resolvedPapers = ApplyPoolDuplicatePolicy(rawPapers, anonymous, groupFrozen, subjectIndex);

        var allPapers = new List<object>(resolvedPapers.Count);
        var nextSheetNumber = 1;
        foreach (var p in resolvedPapers)
        {
            var number = nextSheetNumber++;
            var candidate = p.Front?.Candidate ?? "";
            var admitted = p.StageGroup == "uploaded" || (p.Front?.Admitted == true) || (p.Back?.Admitted == true);
            var isScored = admitted && candidate.Length > 0 && subjectIndex?.SameGroupScoredCandidates.Contains(candidate) == true;
            var canDelete = !groupFrozen && p.StageGroup != "excluded" && !isScored;
            allPapers.Add(new
            {
                id = p.Key,
                batch_id = p.BatchId,
                number,
                duplex = p.Duplex,
                stage_group = p.StageGroup,
                stage_label = p.StageLabel,
                stage_color = p.StageColor,
                issue_detail = p.IssueDetail,
                action_hint = p.ActionHint,
                conflict = p.Conflict,
                conflict_reason = p.ConflictReason,
                duplicate_candidate = p.DuplicateKind.Length > 0,
                duplicate_kind = p.DuplicateKind,
                duplicate_default_action = p.DuplicateDefaultAction,
                duplicate_scored = p.DuplicateScored || isScored,
                can_overwrite = p.CanOverwrite,
                can_delete = canDelete,
                anomaly = p.HasAnomaly,
                anomaly_reasons = p.AnomalyReasons ?? Array.Empty<string>(),
                candidate_issue = p.CandidateIssue,
                unmatched_candidate = p.UnmatchedCandidate,
                source = p.Source,
                created_at = p.CreatedAt,
                front = p.Front is null ? null : FaceDto(p.Front, number),
                back = p.Back is null ? null : FaceDto(p.Back, number),
            });
        }
        return allPapers;
    }

    /// <summary>
    /// Applies the unified pool duplicate strategy in chronological order:
    /// - If the first occurrence for a candidate is healthy (normal or admitted cleanly), the first stays normal/uploadable and subsequent repeats default to "skip" (still overridable manually).
    /// - If the first occurrence has an exception, a subsequent healthy scan defaults to "overwrite" (replacing the abnormal record).
    /// </summary>
    private static List<MergedPaperInternal> ApplyPoolDuplicatePolicy(
        List<MergedPaperInternal> papers,
        bool anonymous,
        bool groupFrozen,
        SubjectCandidateIndex? subjectIndex)
    {
        if (anonymous || papers.Count == 0) return papers;
        var byCandidate = new Dictionary<string, List<int>>(StringComparer.Ordinal);
        for (var i = 0; i < papers.Count; i++)
        {
            var p = papers[i];
            if (p.StageGroup == "excluded") continue;
            var cand = p.Front?.Candidate ?? "";
            if (cand.Length == 0 || cand.Contains('?')) continue;
            if (p.Front is { Excluded: true } or { Superseded: true }) continue;
            if (!byCandidate.TryGetValue(cand, out var list)) byCandidate[cand] = list = new List<int>();
            list.Add(i);
        }

        var output = new List<MergedPaperInternal>(papers);
        foreach (var (cand, indices) in byCandidate)
        {
            var hasOtherGroup = subjectIndex?.HasOtherGroupConflict(cand) == true;
            if (hasOtherGroup) continue;
            var hasSameServer = subjectIndex?.HasSameGroupServer(cand) == true;
            var scored = hasSameServer && subjectIndex?.SameGroupScoredCandidates.Contains(cand) == true;

            if (indices.Count <= 1 && !hasSameServer) continue;

            // Determine whether an earlier occurrence (either admitted on server or earlier in pool) is healthy or abnormal.
            bool seenHealthy = false;
            bool seenAbnormal = false;
            bool hasAdmittedInPool = indices.Any(idx => output[idx].StageGroup == "uploaded");
            if (hasSameServer && !hasAdmittedInPool)
            {
                // Server already has an admitted submission not currently in the local slice -> treat first as healthy.
                seenHealthy = true;
            }

            foreach (var idx in indices)
            {
                var p = output[idx];
                var isAdmitted = p.StageGroup == "uploaded";
                if (isAdmitted)
                {
                    if (p.HasIntrinsicIssue) seenAbnormal = true;
                    else seenHealthy = true;
                    continue;
                }

                var canOverwriteBase = !groupFrozen && !p.HasIntrinsicIssue && !p.Conflict && p.Source != "server"
                    && p.Front is not null && (!p.Duplex || p.Back is not null);

                if (!seenHealthy && !seenAbnormal)
                {
                    // This is the very first occurrence in the pool.
                    if (p.HasIntrinsicIssue)
                    {
                        seenAbnormal = true;
                        // Keep its original abnormal classification; if a later healthy scan exists, hint that it can be overwritten.
                        if (indices.Count > 1)
                        {
                            output[idx] = p with
                            {
                                ActionHint = "后续已扫到同考号记录，可由新扫卷默认覆盖或直接删除本条",
                            };
                        }
                    }
                    else
                    {
                        // First occurrence is healthy -> allow it to proceed normally as uploadable (not blocked by later duplicates!).
                        seenHealthy = true;
                        if (p.DuplicateKind == "local_duplicate")
                        {
                            var pendingRoster = !(p.Front?.RosterMatched ?? false);
                            var allSynced = (p.Front?.Synced ?? false) && (!p.Duplex || (p.Back?.Synced ?? false));
                            var anySynced = (p.Front?.Synced ?? false) || (p.Duplex && (p.Back?.Synced ?? false));
                            output[idx] = p with
                            {
                                StageGroup = allSynced ? "received" : "pending",
                                StageLabel = allSynced ? "已上传 · 待入库" : anySynced ? "部分已上传" : pendingRoster ? "待上传匹配纳入" : "待上传",
                                StageColor = "blue",
                                IssueDetail = "",
                                ActionHint = allSynced ? "云端已收到全部扫描面" : "首次扫描正常，可直接上传入库（后续重复扫描将默认跳过）",
                                DuplicateKind = "",
                                DuplicateDefaultAction = "",
                                CanOverwrite = false,
                            };
                        }
                    }
                    continue;
                }

                if (seenHealthy)
                {
                    // First scan was healthy -> subsequent repeat defaults to "skip", with manual override to "overwrite" or "delete".
                    var dupKind = hasSameServer ? (indices.Count > 1 ? "same_group_both" : "same_group_server") : "local_duplicate";
                    var label = scored ? "重复 · 默认跳过（已有评分）" : "重复 · 默认跳过";
                    var detail = scored
                        ? "该考生首次扫描已正常入库（且已有教师评分），默认跳过本次重复；可删除或人工改为覆盖"
                        : hasSameServer
                            ? "该考生首次扫描已正常入库，默认跳过本次重复扫描；可直接删除或改为覆盖原卷"
                            : "该考生首次扫描已正常，默认跳过本次重复扫描；可直接删除或改为覆盖首次记录";
                    output[idx] = p with
                    {
                        StageGroup = "blocked",
                        StageLabel = label,
                        StageColor = "default",
                        IssueDetail = detail,
                        ActionHint = "默认跳过（不阻塞正常上传）；可删除本条或点「改为覆盖」",
                        DuplicateKind = dupKind,
                        DuplicateDefaultAction = "skip",
                        DuplicateScored = scored,
                        CanOverwrite = canOverwriteBase,
                    };
                }
                else if (seenAbnormal)
                {
                    // First scan had an exception -> a subsequent healthy scan defaults to "overwrite"!
                    if (!p.HasIntrinsicIssue && canOverwriteBase)
                    {
                        var dupKind = hasSameServer ? "same_group_both" : "local_duplicate";
                        output[idx] = p with
                        {
                            StageGroup = "blocked",
                            StageLabel = "重复 · 默认覆盖",
                            StageColor = "blue",
                            IssueDetail = "该考生首次扫描存在异常，本次扫描正常，默认操作为覆盖旧异常记录",
                            ActionHint = "点击「执行覆盖」或顶栏一键处理重复，将自动替换旧异常并入库",
                            DuplicateKind = dupKind,
                            DuplicateDefaultAction = "overwrite",
                            DuplicateScored = scored,
                            CanOverwrite = true,
                        };
                        seenHealthy = true;
                    }
                    else
                    {
                        // Repeat is also abnormal -> keep its abnormal reason.
                        output[idx] = p with
                        {
                            DuplicateKind = "local_duplicate",
                            DuplicateDefaultAction = "skip",
                            CanOverwrite = false,
                        };
                    }
                }
            }
        }
        return output;
    }

    private static object FaceDto(MergedFace f, int sheetNumber) => new
    {
        id = f.CaptureId,
        batch_id = f.BatchId,
        sheet_number = sheetNumber,
        side = f.Side,
        sequence = f.Sequence,
        status = f.Status,
        server_status = f.ServerStatus,
        cloud_review_pending = f.CloudReviewPending,
        error = f.Error,
        candidate = f.Candidate,
        absent = f.Absent,
        excluded = f.Excluded,
        superseded = f.Superseded,
        exclusion_reason = f.ExclusionReason,
        linked_submission_id = f.LinkedSubmissionId,
        synced = f.Synced,
        admitted = f.Admitted,
        local_file_available = f.LocalFileAvailable,
        recognized = f.Recognized,
        local_cut_available = f.LocalCutAvailable,
        roster_matched = f.RosterMatched,
        in_roster = f.RosterMatched,
        student_name = f.StudentName,
        created_at = f.CreatedAt,
        batch_status = f.BatchStatus,
        batch_error = f.BatchError,
        roster_mode = f.RosterMode,
        editable = f.Editable,
        selections = f.Selections,
        recognition_osd = f.RecognitionOsd,
        review_editable = f.ReviewEditable,
        pending_marks = f.PendingMarks,
        anomaly_reasons = f.AnomalyReasons ?? Array.Empty<string>(),
        candidate_issue = f.CandidateIssue,
        unmatched_candidate = f.UnmatchedCandidate,
        candidate_status = f.CandidateStatus,
    };

    private static List<MergedPaperInternal> BuildBatchPapers(
        string batchId,
        BatchRow? local,
        RemoteBatchData? remote,
        List<PageRow> localPages,
        IReadOnlyList<JsonElement> remotePages,
        string? queueRoot,
        Dictionary<string, RosterEntry>? rosterNames,
        string? groupRosterMode,
        int candidateLength,
        string conflictReason,
        bool groupFrozen = false,
        bool anonymous = false,
        SubjectCandidateIndex? subjectIndex = null,
        JsonElement template = default)
    {
        if (local is not null && (template.ValueKind != JsonValueKind.Object || Text(template,"id") != local.TemplateId)) template = ParseJson(local.TemplateJson);
        var singles = template.ValueKind == JsonValueKind.Object && template.TryGetProperty("questions",out var qs) ?
            qs.EnumerateArray().Where(q=>Text(q,"type")=="single").Select(q=>Text(q,"id")).ToHashSet(StringComparer.Ordinal) : [];
        var remoteStatus = remote is not null ? Text(remote.Batch, "status") : "";
        var batchStatus = remoteStatus is "paired" or "frozen" ? remoteStatus : (local?.Status ?? (remoteStatus.Length > 0 ? remoteStatus : "open"));
        var batchError = local?.Error ?? "";
        var rosterMode = local?.RosterMode is { Length: > 0 } ? local.RosterMode : (groupRosterMode ?? "");
        var duplex = (local?.Sides ?? Int(template, "sides", remotePages.Any(p => Text(p, "side") == "back") ? 2 : 1)) == 2;
        var captureMode = local?.CaptureMode ?? (remote is not null ? Text(remote.Batch, "capture_mode", "duplex") : "duplex");
        var backOrder = local?.BackOrder ?? (remote is not null ? Text(remote.Batch, "back_order", "same") : "same");

        var localByCapture = localPages.ToDictionary(p => p.CaptureId);
        var remoteByCapture = remotePages.ToDictionary(p => Text(p, "id"));
        HashSet<string>? receiptIds = remote is not null && remote.Batch.TryGetProperty("admitted_page_ids",out var receipts) && receipts.ValueKind==JsonValueKind.Array
            ? receipts.EnumerateArray().Select(v=>v.GetString()!).ToHashSet(StringComparer.Ordinal) : null;
        var allCaptures = localByCapture.Keys.Union(remoteByCapture.Keys).ToArray();
        var mergedFaces = new Dictionary<string, MergedFace>(StringComparer.Ordinal);

        foreach (var cid in allCaptures)
        {
            localByCapture.TryGetValue(cid, out var lp);
            var hasRemote = remoteByCapture.TryGetValue(cid, out var rp);

            var side = hasRemote ? Text(rp, "side", lp?.Side ?? "front") : (lp?.Side ?? "front");
            var sequence = hasRemote ? Int(rp, "sequence", lp?.Sequence ?? 1) : (lp?.Sequence ?? 1);
            var localRec = lp is not null && lp.RecognitionJson != "{}" ? ParseJson(lp.RecognitionJson) : default;
            var localRecognized = lp is not null && lp.RecognitionJson != "{}";
            var localCandidate = localRecognized ? Text(localRec, "candidate_number") : "";
            bool? localAbsent = localRecognized && localRec.TryGetProperty("absence_layout_known", out var ak) && ak.ValueKind == JsonValueKind.True
                && localRec.TryGetProperty("absent_mark", out var am) && am.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? am.GetBoolean()
                : null;

            var excluded = hasRemote ? Bool(rp, "excluded") : (lp?.Status == "excluded");
            var superseded = hasRemote && Bool(rp, "superseded");
            var exclusionReason = hasRemote ? Text(rp, "exclusion_reason") : (excluded ? (lp?.Error ?? "已排除") : "");
            var serverStatus = hasRemote ? Text(rp, "status") : "";
            var linkedSubId = hasRemote ? Text(rp, "linked_submission_id") : "";
            var remoteCandidate = hasRemote ? Text(rp, "candidate_number") : "";
            var candidate = hasRemote ? remoteCandidate : localCandidate;

            bool? absent = hasRemote ? null : localAbsent;
            if (hasRemote && rp.TryGetProperty("absent_mark", out var rAbsent) && rAbsent.ValueKind is JsonValueKind.True or JsonValueKind.False)
            {
                absent = rAbsent.GetBoolean();
            }

            var exceptionReason = hasRemote ? Text(rp, "exception_reason") : "";
            var cloudReviewPending = hasRemote && rp.TryGetProperty("cloud_review_pending", out var pendingReview) && pendingReview.ValueKind == JsonValueKind.True;
            var admittedByReceipt = receiptIds?.Contains(cid) == true;
            var received = hasRemote || admittedByReceipt || lp?.CloudReceived == true || lp?.Status == "uploaded";
            var admitted = lp?.Admitted == true || admittedByReceipt || linkedSubId.Length > 0 || (hasRemote && Bool(rp, "admitted"))
                || (received && batchStatus == "paired" && (receiptIds is null || remoteStatus!="paired") && (!hasRemote || !rp.TryGetProperty("admitted", out _)));
            var status = lp?.Status ?? "pending";
            var error = lp?.Error ?? "";
            if (hasRemote)
            {
                if (excluded)
                {
                    status = "excluded";
                    error = exclusionReason.Length > 0 ? exclusionReason : "已排除，原图保留";
                }
                else if (serverStatus == "quarantined" || (cloudReviewPending && serverStatus == "received"))
                {
                    status = "blocked";
                    error = exceptionReason.Length > 0 ? exceptionReason : "页面已隔离，请人工核查";
                }
                else
                {
                    status = "uploaded";
                    error = exceptionReason.Length > 0 ? exceptionReason : (batchStatus == "frozen" ? batchError : "");
                }
            }

            var matched = false;
            var inSchoolDirectory = rosterNames is null || rosterNames.Count == 0;
            var studentName = "";
            if (candidate.Length > 0 && rosterNames is { Count: > 0 })
            {
                if (rosterNames.TryGetValue(candidate, out var found))
                {
                    inSchoolDirectory = true;
                    matched = found.InRoster;
                    studentName = found.Name;
                }
                else
                {
                    inSchoolDirectory = false;
                }
            }

            var localFileAvailable = lp is not null && File.Exists(lp.Path);
            var localCutAvailable = lp is not null && !string.IsNullOrEmpty(queueRoot) && File.Exists(Path.Combine(queueRoot, "processed", lp.CaptureId, "cuts.zip"));
            var editable = !anonymous && !groupFrozen && !received && lp is not null && side == "front" && localRecognized && status is "pending" or "blocked" && batchStatus != "paired"
                && !batchError.StartsWith("同步被服务器拒绝") && !batchError.StartsWith("原图已送交");

            var recognizedData = hasRemote ? rp : localRec;
            var (anomalyReasons, candidateIssue, unmatchedCandidate, candidateStatus) = ReadAnomalyMeta(recognizedData, localRec);
            var anomalyList = anomalyReasons.ToList();
            if (lp is not null && HasBlurOnlyQualityReport(lp.QualityJson) && !anomalyList.Contains("页面可能模糊"))
                anomalyList.Add("页面可能模糊");
            if (exceptionReason.Length > 0 && !anomalyList.Contains(exceptionReason))
                anomalyList.Add(exceptionReason);
            if (!anonymous && side == "front" && (hasRemote ? serverStatus != "received" : localRecognized))
            {
                if (string.IsNullOrEmpty(candidate) || candidate.All(c => c == '?'))
                {
                    candidateIssue = true;
                    unmatchedCandidate = true;
                    if (candidateStatus.Length == 0) candidateStatus = "blank";
                    if (!anomalyList.Any(r => r.Contains("准考证号未填涂", StringComparison.Ordinal)))
                        anomalyList.Add("准考证号未填涂（空白）");
                }
                else if (!ValidCandidateNumber(candidate, candidateLength))
                {
                    candidateIssue = true;
                    unmatchedCandidate = true;
                    if (candidateStatus.Length == 0) candidateStatus = "invalid";
                    if (!anomalyList.Any(r => r.Contains("位数不符", StringComparison.Ordinal) || r.Contains("缺填", StringComparison.Ordinal)))
                        anomalyList.Add($"准考证号缺填、多涂或位数不符（当前识读：{candidate}）");
                }
                else if (rosterNames is { Count: > 0 } && !inSchoolDirectory)
                {
                    candidateIssue = true;
                    unmatchedCandidate = true;
                    if (candidateStatus.Length == 0) candidateStatus = "not_in_school";
                    if (!anomalyList.Any(r => r.Contains("全校学生库", StringComparison.Ordinal)))
                        anomalyList.Add($"准考证号 {candidate} 未在全校学生库中匹配到");
                }
            }
            JsonElement? answers = recognizedData.ValueKind == JsonValueKind.Object && recognizedData.TryGetProperty("selections",out var opts) && opts.ValueKind == JsonValueKind.Object ? opts : null;
            JsonElement? recognitionOsd = recognizedData.ValueKind == JsonValueKind.Object && recognizedData.TryGetProperty("recognition_osd", out var osdEl) && osdEl.ValueKind == JsonValueKind.Object
                ? osdEl.Clone()
                : (localRec.ValueKind == JsonValueKind.Object && localRec.TryGetProperty("recognition_osd", out var localOsdEl) && localOsdEl.ValueKind == JsonValueKind.Object ? localOsdEl.Clone() : null);
            var overmarked = answers.HasValue && answers.Value.EnumerateObject().Any(a=>singles.Contains(a.Name) && a.Value.ValueKind == JsonValueKind.Array && a.Value.GetArrayLength()>1);
            mergedFaces[cid] = new MergedFace(
                CaptureId: cid,
                BatchId: batchId,
                Side: side,
                Sequence: sequence,
                Status: status,
                ServerStatus: serverStatus,
                Error: error,
                Candidate: candidate,
                Absent: absent,
                Excluded: excluded,
                Superseded: superseded,
                ExclusionReason: exclusionReason,
                LinkedSubmissionId: linkedSubId,
                Admitted: admitted,
                Synced: received,
                CloudReviewPending: cloudReviewPending || (!hasRemote && received && serverStatus == "quarantined"),
                LocalFileAvailable: localFileAvailable,
                Recognized: hasRemote ? serverStatus != "received" : localRecognized,
                LocalCutAvailable: localCutAvailable,
                RosterMatched: matched,
                InSchoolDirectory: inSchoolDirectory,
                StudentName: studentName,
                CreatedAt: lp?.CreatedAt is { Length: > 0 } ? lp.CreatedAt : (local?.CreatedAt ?? ""),
                BatchStatus: batchStatus,
                BatchError: batchError,
                RosterMode: rosterMode,
                Editable: editable,
                Selections: answers,
                SingleOvermark: overmarked,
                RecognitionOsd: recognitionOsd,
                ReviewEditable: !groupFrozen && conflictReason.Length == 0 && !excluded && !superseded
                    && (hasRemote ? serverStatus is not ("received" or "quarantined")
                        : !received && localRecognized && status is "pending" or "blocked"),
                PendingMarks: hasRemote && rp.TryGetProperty("external_mark_review",out var pendingMarks) ? pendingMarks : null,
                AnomalyReasons: anomalyList.ToArray(),
                CandidateIssue: candidateIssue,
                UnmatchedCandidate: unmatchedCandidate,
                CandidateStatus: candidateStatus
            );
        }

        // Pair faces strictly within this batchId
        var pairedGroups = new List<List<MergedFace>>();
        var remaining = new Dictionary<string, MergedFace>(mergedFaces, StringComparer.Ordinal);
        if (local is not null && local.LocalPairsJson != "[]" && local.LocalPairsJson.Length > 2)
        {
            var localPairs = ParseJson(local.LocalPairsJson);
            if (localPairs.ValueKind == JsonValueKind.Array)
            {
                foreach (var pair in localPairs.EnumerateArray())
                {
                    if (!pair.TryGetProperty("pages", out var pageIds) || pageIds.ValueKind != JsonValueKind.Array) continue;
                    var group = new List<MergedFace>();
                    foreach (var pid in pageIds.EnumerateArray())
                    {
                        var cid = pid.GetString() ?? "";
                        if (remaining.Remove(cid, out var face)) group.Add(face);
                    }
                    if (group.Count > 0) pairedGroups.Add(group);
                }
            }
        }

        if (remaining.Count > 0)
        {
            if (captureMode == "separate" && duplex)
            {
                var excludedList = remaining.Values.Where(f => f.Excluded).OrderBy(f => f.Sequence).ThenBy(f => f.Side).ToList();
                var activeFronts = remaining.Values.Where(f => !f.Excluded && f.Side == "front").OrderBy(f => f.Sequence).ToList();
                var activeBacks = remaining.Values.Where(f => !f.Excluded && f.Side == "back").OrderBy(f => f.Sequence).ToList();
                if (backOrder == "reverse") activeBacks.Reverse();
                var len = Math.Max(activeFronts.Count, activeBacks.Count);
                for (var i = 0; i < len; i++)
                {
                    var group = new List<MergedFace>();
                    if (i < activeFronts.Count) group.Add(activeFronts[i]);
                    if (i < activeBacks.Count) group.Add(activeBacks[i]);
                    if (group.Count > 0) pairedGroups.Add(group);
                }
                foreach (var ex in excludedList) pairedGroups.Add([ex]);
            }
            else
            {
                foreach (var seqGroup in remaining.Values.GroupBy(f => f.Sequence).OrderBy(g => g.Key))
                {
                    pairedGroups.Add(seqGroup.OrderByDescending(f => f.Side == "front").ToList());
                }
            }
        }

        var result = new List<MergedPaperInternal>(pairedGroups.Count);
        var hasSchoolDirectory = rosterNames is { Count: > 0 };
        foreach (var faces in pairedGroups)
        {
            var front = faces.FirstOrDefault(f => f.Side == "front");
            var back = faces.FirstOrDefault(f => f.Side == "back");
            var primary = front ?? back!;
            var key = $"{batchId}:{primary.CaptureId}";
            var source = faces.All(f => f.Synced) ? "server" : faces.Any(f => f.Synced) ? "mixed" : "local";

            var (stageGroup, stageLabel, stageColor, issueDetail, actionHint, duplicateKind, duplicateScored, canOverwrite) = ClassifyPaper(
                faces, front, back, duplex, batchStatus, batchError, candidateLength, conflictReason, groupFrozen, anonymous, local is not null, subjectIndex, hasSchoolDirectory);

            var paperAnomalyReasons = faces.Where(f => !f.Excluded)
                .SelectMany(f => f.AnomalyReasons ?? Array.Empty<string>())
                .Where(s => !string.IsNullOrWhiteSpace(s))
                .Distinct()
                .ToArray();
            var paperCandidateIssue = faces.Any(f => !f.Excluded && f.CandidateIssue);
            var paperUnmatched = faces.Any(f => !f.Excluded && f.UnmatchedCandidate);
            var hasAnomaly = paperAnomalyReasons.Length > 0 || paperCandidateIssue || paperUnmatched
                || faces.Any(f => !f.Excluded && f.ServerStatus == "needs_review");

            var hasIntrinsicIssue =
                conflictReason.Length > 0 ||
                (duplex && (front is null || back is null || front.Excluded != back.Excluded)) ||
                faces.Any(f => f.Status == "blocked" && !IsDuplicateBlockError(f.Error)) ||
                (batchStatus == "frozen" && !IsDuplicateBlockError(batchError)) ||
                faces.Any(f => !f.Excluded && !f.Recognized) ||
                hasAnomaly;

            result.Add(new MergedPaperInternal(
                Key: key,
                BatchId: batchId,
                Number: 0,
                Duplex: duplex,
                StageGroup: stageGroup,
                StageLabel: stageLabel,
                StageColor: stageColor,
                IssueDetail: issueDetail,
                ActionHint: actionHint,
                Conflict: conflictReason.Length > 0,
                ConflictReason: conflictReason,
                Source: source,
                CreatedAt: primary.CreatedAt,
                Front: front,
                Back: back,
                DuplicateKind: duplicateKind,
                DuplicateScored: duplicateScored,
                CanOverwrite: canOverwrite,
                HasIntrinsicIssue: hasIntrinsicIssue,
                HasAnomaly: hasAnomaly,
                AnomalyReasons: paperAnomalyReasons,
                CandidateIssue: paperCandidateIssue,
                UnmatchedCandidate: paperUnmatched
            ));
        }
        return result;
    }

    private static (string Group, string Label, string Color, string IssueDetail, string ActionHint, string DuplicateKind, bool DuplicateScored, bool CanOverwrite) ClassifyPaper(
        List<MergedFace> faces,
        MergedFace? front,
        MergedFace? back,
        bool duplex,
        string batchStatus,
        string batchError,
        int candidateLength,
        string conflictReason,
        bool groupFrozen = false,
        bool anonymous = false,
        bool hasLocalBatch = false,
        SubjectCandidateIndex? subjectIndex = null,
        bool hasSchoolDirectory = false)
    {
        var active = faces.Where(f => !f.Excluded).ToList();
        if (faces.Count > 0 && active.Count == 0)
        {
            var reason = faces.Select(f => f.ExclusionReason).FirstOrDefault(s => s.Length > 0) ?? "原图已保留，可整张重扫";
            return ("excluded", "已排除", "default", reason, "原图已保留，不计入配页", "", false, false);
        }

        if (active.Count > 0 && active.All(f => f.Superseded))
        {
            return ("excluded", "已被新扫覆盖", "default", "该张答卷已由后续重扫覆盖入库", "原图已保留用于历史审计", "", false, false);
        }

        var faceAnomalies = active
            .SelectMany(f => f.AnomalyReasons ?? Array.Empty<string>())
            .Where(s => !string.IsNullOrWhiteSpace(s))
            .Distinct()
            .ToArray();
        var hasFaceAnomaly = faceAnomalies.Length > 0
            || active.Any(f => f.CandidateIssue || f.UnmatchedCandidate || f.ServerStatus == "needs_review");
        if (active.Count > 0 && active.All(f => f.Admitted) && !conflictReason.Contains("不存在"))
        {
            if (hasFaceAnomaly)
                return ("uploaded", "已入库 · 异常卷", "orange", string.Join("；", faceAnomalies), "已入库并隔离，请在后台纠错区处理", "", false, false);
            return ("uploaded", "已入库", "green", "", "可在后台查看结果", "", false, false);
        }
        if (conflictReason.Length > 0)
        {
            return ("blocked", "版本/状态冲突", "orange", conflictReason, "不可直接上传，请核对或清理", "", false, false);
        }

        if (batchStatus == "paired")
            return ("blocked", "需核对入库记录", "orange", "云端批次已结束，仍有扫描面缺少入库回执", "请核对该张题卡的正反面", "", false, false);

        var missingFace = duplex && (front is null || back is null || front.Excluded != back.Excluded);
        if (missingFace && !active.Any(f => f.CloudReviewPending))
        {
            var missingLabel = front is not null && !front.Excluded ? "缺背面（不可上传）" : "缺正面（不可上传）";
            return ("preparing", missingLabel, "orange", "双面题卡页面不完整，不允许上传云端", "请排除后重扫整张题卡", "", false, false);
        }

        var nonDupBlockedFace = faces.Any(f => f.Status == "blocked" && !IsDuplicateBlockError(f.Error));
        var nonDupFrozenBatch = batchStatus == "frozen" && !IsDuplicateBlockError(batchError);
        var errors = faces.Select(f => f.Error).Where(s => s.Length > 0).Distinct().ToList();
        if (nonDupBlockedFace || nonDupFrozenBatch)
        {
            var detail = errors.Count > 0 ? string.Join(" · ", errors) : (batchError.Length > 0 ? batchError : "请核对原图与考号");
            if(active.Any(f=>f.CloudReviewPending))
                return ("blocked", "云端待处理", "orange", detail, "请在管理后台的异常卷中查看和处理", "", false, false);
            var rejected = detail.StartsWith("同步被服务器拒绝");
            return ("blocked", "需人工核对", "orange", detail, rejected ? "核对考号或学生档案后重传" : "可本地修正，或确认提醒后强制上传云端处理", "", false, false);
        }

        if (missingFace)
        {
            return ("preparing", front is not null && !front.Excluded ? "缺背面（不可上传）" : "缺正面（不可上传）", "orange", "双面题卡页面不完整，不允许上传云端", "请排除后重扫整张题卡", "", false, false);
        }

        if (active.Any(f => !f.Recognized))
        {
            var serverProc = active.Any(f => f.Synced && f.ServerStatus == "received");
            return (active.All(f => f.Synced) ? "received" : "preparing", serverProc ? "已上传 · 云端识读中" : "正在识读", "blue", "", serverProc ? "等待服务端识别完成" : "后台识读中，请稍候", "", false, false);
        }

        var candidate = front?.Candidate ?? "";
        var nonFatalCandidateReasons = new List<string>(faceAnomalies);
        var dupKind = "";
        var dupScored = false;
        var canOverwriteDup = false;
        if (!anonymous && !ValidCandidateNumber(candidate, candidateLength))
        {
            var reason = string.IsNullOrEmpty(candidate) || candidate.All(c => c == '?')
                ? "准考证号未填涂（空白）"
                : $"准考证号缺填、多涂或位数不符（当前识读：{candidate}）";
            if (!nonFatalCandidateReasons.Contains(reason)) nonFatalCandidateReasons.Add(reason);
        }
        else if (!anonymous && hasSchoolDirectory && front is not null && !front.InSchoolDirectory)
        {
            var reason = $"准考证号 {candidate} 未在全校学生库中匹配到";
            if (!nonFatalCandidateReasons.Contains(reason)) nonFatalCandidateReasons.Add(reason);
        }
        if (!anonymous && subjectIndex is not null && ValidCandidateNumber(candidate, candidateLength))
        {
            if (subjectIndex.HasOtherGroupConflict(candidate))
            {
                dupKind = "other_group_server";
                if (!nonFatalCandidateReasons.Any(r => r.Contains("重复", StringComparison.Ordinal) || r.Contains("已有", StringComparison.Ordinal)))
                    nonFatalCandidateReasons.Add("同科目其他题卡已有该考生答卷（将作为异常卷上传核查）");
            }
            else
            {
                var hasSameServer = subjectIndex.HasSameGroupServer(candidate);
                var hasSameLocal = subjectIndex.HasSameGroupLocalDuplicate(candidate);
                dupScored = hasSameServer && subjectIndex.SameGroupScoredCandidates.Contains(candidate);
                canOverwriteDup = hasLocalBatch && !groupFrozen && active.All(f => !f.Admitted && !f.Superseded && !f.CloudReviewPending);
                if (hasSameServer && hasSameLocal)
                {
                    dupKind = "same_group_both";
                    nonFatalCandidateReasons.Add("本题卡云端及本机队列均有该考生答卷（将作为异常卷上传核查）");
                }
                else if (hasSameServer)
                {
                    dupKind = "same_group_server";
                    nonFatalCandidateReasons.Add("本题卡服务端已有该考生答卷（将作为异常卷上传核查）");
                }
                else if (hasSameLocal)
                {
                    dupKind = "local_duplicate";
                    nonFatalCandidateReasons.Add("当前队列存在重复准考证号（将作为异常卷上传核查）");
                }
                else if (subjectIndex.Duplicate(candidate))
                {
                    dupKind = "other_group_server";
                    nonFatalCandidateReasons.Add("同科或同批存在重复考号（将作为异常卷上传核查）");
                }
            }
        }

        if (faces.Any(f => f.Status == "blocked" && !IsDuplicateBlockError(f.Error)) || (batchStatus == "frozen" && !IsDuplicateBlockError(batchError)))
        {
            var detail = errors.Count > 0 ? string.Join(" · ", errors) : (batchError.Length > 0 ? batchError : "请核对原图与考号");
            return ("blocked", "需人工核对", "orange", detail, "查看原图核对、重识读或排除重扫", "", false, false);
        }

        var pendingRosterMatch = !anonymous && !(front?.RosterMatched ?? false);
        var hasUploadAnomaly = hasFaceAnomaly || nonFatalCandidateReasons.Count > 0;
        var anomalyDetail = string.Join("；", nonFatalCandidateReasons.Distinct());

        if (active.All(f => f.Synced))
        {
            return hasUploadAnomaly
                ? ("received", "已上传 · 异常待入库", "orange", anomalyDetail, "云端已收到，配对入库时将标记为异常卷", dupKind, dupScored, canOverwriteDup)
                : ("received", "已上传 · 待入库", "blue", "", pendingRosterMatch ? "入库时按全校学生库核对考号" : "云端已收到全部扫描面", "", false, false);
        }

        if (active.Any(f => f.Synced))
            return ("pending", hasUploadAnomaly ? "部分已上传 · 异常卷" : "部分已上传", hasUploadAnomaly ? "orange" : "blue", anomalyDetail, $"已收到 {active.Count(f => f.Synced)}/{active.Count} 面，继续上传剩余面", dupKind, dupScored, canOverwriteDup);
        if (hasUploadAnomaly)
            return ("pending", "待上传 · 异常卷", "orange", anomalyDetail, "将随批次自动编号上传至后台纠错区处理", dupKind, dupScored, canOverwriteDup);
        if (pendingRosterMatch)
        {
            return ("pending", "待上传匹配纳入", "blue", "", "确认上传后按全校学生库匹配并纳入本题卡名单", "", false, false);
        }

        return ("pending", "待上传", "blue", "", "核对无误后点击确认上传", "", false, false);
    }

    public static NormalUploadPlan EvaluateNormalUploadScope(
        string groupId,
        string scopeKey,
        BatchRow[] allProjectBatches,
        Func<string, List<PageRow>> getLocalPages,
        RemoteGroupSnapshot? remoteSnapshot,
        JsonElement? activeGroupPackage,
        JsonElement? activeProjectPackage,
        IReadOnlyDictionary<string, RemoteGroupSnapshot> remoteGroups,
        HashSet<string> deletedServerBatchIds,
        HashSet<string>? retryRejectedBatchIds = null,
        SubjectCandidateIndex? existingCandidateIndex = null)
    {
        if (string.IsNullOrEmpty(groupId) || string.IsNullOrEmpty(scopeKey))
        {
            return new NormalUploadPlan(scopeKey, false, 0, 0, 0, 0, Array.Empty<NormalUploadUnit>(), Array.Empty<NormalUploadSkippedItem>());
        }

        var groupFrozen = activeGroupPackage is JsonElement ag && Bool(ag, "frozen");
        var subjectId = activeGroupPackage is JsonElement agSubj ? Text(agSubj, "subject_id") : "";
        var tpl = activeGroupPackage is JsonElement agTpl && agTpl.TryGetProperty("template", out var tplEl) ? tplEl : default;
        var activeTplId = tpl.ValueKind == JsonValueKind.Object ? Text(tpl, "id") : "";
        var activeTplRev = tpl.ValueKind == JsonValueKind.Object ? Int(tpl, "revision") : 0;
        var activeConfigSha = activeGroupPackage is JsonElement agHash ? Text(agHash, "config_sha256") : "";
        var rosterMode = activeGroupPackage is JsonElement agMode ? Text(agMode, "roster_mode") : "";
        var schoolDirectory = activeGroupPackage is JsonElement agRoster ? ReadRoster(agRoster) : new Dictionary<string, RosterEntry>(StringComparer.Ordinal);
        var anonymous = tpl.ValueKind == JsonValueKind.Object && Bool(tpl, "statistics_sheet");
        var expectedCandLen = tpl.ValueKind == JsonValueKind.Object ? Int(tpl, "candidate_length") : 0;

        var subjectIndex = existingCandidateIndex ?? BuildSubjectCandidateIndex(subjectId, allProjectBatches, getLocalPages, activeProjectPackage, remoteGroups, deletedServerBatchIds, groupId);

        var isPool = IsPoolScope(scopeKey, groupId);
        var scopeLocal = allProjectBatches.Where(b => b.GroupId == groupId && (isPool || ScopeKeyForLocal(b) == scopeKey)).ToArray();
        var localById = scopeLocal.ToDictionary(b => b.Id);
        var remoteById = remoteSnapshot?.Batches ?? new Dictionary<string, RemoteBatchData>();
        var orderedIds = localById.Keys.Union(remoteById.Keys).Where(bid =>
        {
            if (deletedServerBatchIds.Contains(bid)) return false;
            localById.TryGetValue(bid, out var local);
            remoteById.TryGetValue(bid, out var remote);
            if (isPool) return true;
            var key = local is not null ? ScopeKeyForLocal(local) : ScopeKeyForRemote(remote!.Batch);
            return key == scopeKey;
        }).Select(bid =>
        {
            localById.TryGetValue(bid, out var local);
            remoteById.TryGetValue(bid, out var remote);
            var created = local?.CreatedAt ?? (remote is not null ? Text(remote.Batch, "created_at") : "");
            return (Bid: bid, Local: local, Remote: remote, CreatedAt: created);
        }).OrderBy(x => x.CreatedAt, StringComparer.Ordinal).ThenBy(x => x.Bid, StringComparer.Ordinal).ToArray();

        // Track chronological first-seen healthy candidates across the pool so the FIRST healthy scan
        // uploads normally while subsequent duplicates default to "skip".
        var claimedHealthyCandidates = new HashSet<string>(StringComparer.Ordinal);
        var seenAbnormalCandidates = new HashSet<string>(StringComparer.Ordinal);

        var units = new List<NormalUploadUnit>();
        var skipped = new List<NormalUploadSkippedItem>();
        int uploadableSheets = 0, remainingPending = 0, confirmedSheets = 0, anomalySheets = 0;
        var nextSheetNumber = 1;

        foreach (var entry in orderedIds)
        {
            var lp = entry.Local is not null ? getLocalPages(entry.Bid) : new List<PageRow>();
            var rp = entry.Remote?.Pages ?? Array.Empty<JsonElement>();
            var papers = BuildBatchPapers(
                entry.Bid, entry.Local, entry.Remote, lp, rp, null, null, rosterMode, expectedCandLen, "", groupFrozen, anonymous, subjectIndex, tpl);
            var batchAnomalyCount = papers.Count(p => p.StageGroup != "excluded" && p.HasAnomaly);
            var sheetNumbers = new Dictionary<string, int>(StringComparer.Ordinal);
            foreach (var p in papers)
            {
                if (p.StageGroup != "excluded") sheetNumbers[p.Key] = nextSheetNumber;
                nextSheetNumber++;
            }

            if (entry.Local is null)
            {
                foreach (var p in papers)
                {
                    if (p.StageGroup == "excluded") continue;
                    if (p.StageGroup == "uploaded") confirmedSheets++;
                    else
                    {
                        remainingPending++;
                        skipped.Add(new NormalUploadSkippedItem(p.Key, entry.Bid, sheetNumbers.GetValueOrDefault(p.Key), p.IssueDetail.Length > 0 ? p.IssueDetail : "本机无此批次原图记录"));
                    }
                }
                continue;
            }

            var b = entry.Local;
            var rStatus = entry.Remote is not null ? Text(entry.Remote.Batch, "status") : "";
            var remotePageMap = rp.ToDictionary(x => Text(x, "id"), StringComparer.Ordinal);
            var activePages = lp.Where(p => p.Status != "excluded").ToList();
            if (activePages.Count == 0) continue;

            var settledPapers = papers.Count(p => p.StageGroup == "uploaded");
            if (b.Status == "paired" || rStatus == "paired" || settledPapers == papers.Count(p => p.StageGroup != "excluded"))
            {
                confirmedSheets += settledPapers;
                anomalySheets += batchAnomalyCount;
                foreach(var paper in papers.Where(p => p.StageGroup != "excluded" && p.StageGroup != "uploaded"))
                {
                    remainingPending++;
                    skipped.Add(new(paper.Key,b.Id,sheetNumbers[paper.Key],"请核对云端批次中的入库记录"));
                }
                continue;
            }

            var fronts = activePages.Where(p => p.Side == "front").OrderBy(p => p.Sequence).ToArray();
            var backs = activePages.Where(p => p.Side == "back").OrderBy(p => p.Sequence).ToArray();
            var paperCount = Math.Max(1, Math.Max(fronts.Length, backs.Length));
            var primaryKey = fronts.Length > 0 ? $"{b.Id}:{fronts[0].CaptureId}" : $"{b.Id}:{activePages[0].CaptureId}";
            var firstNumber = sheetNumbers.TryGetValue(primaryKey, out var sn) ? sn : Math.Max(1, nextSheetNumber - paperCount);
            var isSplitOrReverseOrMulti = activePages.Count > (b.Sides == 2 ? 2 : 1) || (b.Sides == 2 && (b.CaptureMode != "duplex" || b.BackOrder != "same"));
            var modeLabel = b.Sides == 1 ? "单面" : b.CaptureMode == "duplex" ? "自动双面" : (b.BackOrder == "reverse" ? "历史分面反序" : "历史分面同序");

            var batchBlocker = "";
            if (deletedServerBatchIds.Contains(b.Id)) batchBlocker = "服务器批次已不存在，本地原图保留";
            else if (groupFrozen) batchBlocker = "当前题卡成绩已发布锁定，需先发起成绩复核";
            else if (activeGroupPackage is null || activeTplId.Length == 0) batchBlocker = "当前题卡未发布或配置不可用";
            else if (b.TemplateId != activeTplId || b.TemplateRevision != activeTplRev || (activeConfigSha.Length > 0 && b.ConfigSha256.Length > 0 && b.ConfigSha256 != activeConfigSha))
                batchBlocker = "题卡版式或配置已更新，当前记录不可上传到新版本";
            else if (rStatus == "frozen") batchBlocker = "云端批次需先核对";
            else if (b.Status == "frozen")
            {
                var allowRejectedRetry = retryRejectedBatchIds is not null
                    && retryRejectedBatchIds.Contains(b.Id)
                    && b.Error.StartsWith("同步被服务器拒绝");
                var isPureDupFreeze = IsDuplicateBlockError(b.Error)
                    && activePages.All(p => p.Status != "blocked" || IsDuplicateBlockError(p.Error));
                if (!allowRejectedRetry && !isPureDupFreeze)
                    batchBlocker = b.Error.Length > 0 ? b.Error : "该扫描单元处于待核对状态";
            }

            var unitReasons = new List<string>();
            if (batchBlocker.Length > 0) unitReasons.Add(batchBlocker);

            if (batchBlocker.Length == 0)
            {
                if (b.Sides == 1 && (fronts.Length == 0 || backs.Length > 0)) unitReasons.Add("单面答卷页面不完整");
                else if (b.Sides == 2 && (fronts.Length == 0 || fronts.Length != backs.Length)) unitReasons.Add("双面缺页，正反面数量不匹配");
                else if (b.Sides == 2 && b.CaptureMode == "duplex" && fronts.Any(f => !backs.Any(bk => bk.Sequence == f.Sequence)))
                    unitReasons.Add("自动双面正反页序号不一致");

                var batchSeenCandidates = new HashSet<string>(StringComparer.Ordinal);
                foreach (var p in activePages)
                {
                    if (remotePageMap.TryGetValue(p.CaptureId, out var rPage))
                    {
                        var rPageStatus = Text(rPage, "status");
                        if (rPageStatus == "quarantined" || (Bool(rPage, "cloud_review_pending") && rPageStatus == "received"))
                        {
                            unitReasons.Add(Text(rPage, "exception_reason", "服务端已隔离该页，请人工核查"));
                            continue;
                        }
                    }
                    if (p.Status == "blocked" || (p.CloudReceived && p.Status != "uploaded"))
                    {
                        if (!IsDuplicateBlockError(p.Error) && !p.HasUploadableAnomaly && p.IsFatalPositioningError)
                        {
                            unitReasons.Add(p.Error.Length > 0 ? p.Error : "存在定位或纸张异常，需核对原图");
                            continue;
                        }
                        if (!IsDuplicateBlockError(p.Error) && !p.HasUploadableAnomaly && p.RecognitionJson == "{}")
                        {
                            unitReasons.Add(p.Error.Length > 0 ? p.Error : "存在异常页面，需核对原图");
                            continue;
                        }
                    }
                    if (p.RecognitionJson == "{}")
                    {
                        unitReasons.Add("存在尚未完成本地识读的页面");
                        continue;
                    }
                    if (p.Status != "uploaded" && !File.Exists(p.Path))
                    {
                        unitReasons.Add("本机原图文件缺失");
                        continue;
                    }
                    var rec = ParseJson(p.RecognitionJson);
                    if (p.Status != "uploaded" && Text(rec, "normalized_sha256").Length != 64)
                    {
                        unitReasons.Add("缺少有效校正图校验值");
                        continue;
                    }
                    if (p.Status == "pending" && p.QualityJson != "{}" && !rec.TryGetProperty("operator_correction", out _))
                    {
                        // Non-fatal quality warnings (e.g., blur alone) proceed as anomaly sheets;
                        // only fatal positioning/paper/resolution issues hold back auto-upload.
                        if (HasFatalQualityReport(p.QualityJson))
                        {
                            var qEl = ParseJson(p.QualityJson);
                            unitReasons.Add(Text(qEl, "summary", "未通过定位或分辨率检查"));
                            continue;
                        }
                    }
                    if (p.Side == "front" && !anonymous)
                    {
                        var cand = Text(rec, "candidate_number");
                        if (ValidCandidateNumber(cand, expectedCandLen))
                        {
                            batchSeenCandidates.Add(cand);
                        }
                    }
                }
                // Non-positioning candidate/school-directory/duplicate/elective anomalies are
                // uploaded normally and tagged as anomaly sheets for the backend correction workbench.
                if (unitReasons.Count > 0)
                {
                    foreach (var cand in batchSeenCandidates) seenAbnormalCandidates.Add(cand);
                }
                else
                {
                    foreach (var cand in batchSeenCandidates) claimedHealthyCandidates.Add(cand);
                }

                // Check deterministic pairing mapping when no lower-level error prevented pairing.
                if (unitReasons.Count == 0)
                {
                    var orderedBacks = b.Sides == 2 ? (b.BackOrder == "reverse" ? backs.Reverse().ToArray() : backs) : Array.Empty<PageRow>();
                    var hasLocalPairs = b.LocalPairsJson != "[]" && b.LocalPairsJson.Length > 2;
                    if (!hasLocalPairs)
                    {
                        if (b.Sides == 2 && b.CaptureMode != "duplex")
                            unitReasons.Add("历史分面/反序批次尚未形成确定配页映射，暂不拆分上传");
                    }
                    else
                    {
                        var pairsJson = ParseJson(b.LocalPairsJson);
                        if (pairsJson.ValueKind != JsonValueKind.Array || pairsJson.GetArrayLength() != fronts.Length)
                        {
                            unitReasons.Add("本地配页映射数量与当前页面不一致");
                        }
                        else
                        {
                            var idx = 0;
                            foreach (var pair in pairsJson.EnumerateArray())
                            {
                                var pids = pair.TryGetProperty("pages", out var pe) && pe.ValueKind == JsonValueKind.Array
                                    ? pe.EnumerateArray().Select(x => x.GetString() ?? "").ToArray()
                                    : Array.Empty<string>();
                                var expectedPids = b.Sides == 2
                                    ? new[] { fronts[idx].CaptureId, orderedBacks[idx].CaptureId }
                                    : new[] { fronts[idx].CaptureId };
                                if (!pids.SequenceEqual(expectedPids))
                                {
                                    unitReasons.Add("配页顺序或反序映射与服务端配对规则不一致");
                                    break;
                                }
                                idx++;
                            }
                        }
                    }
                }
            }

            if (unitReasons.Count > 0)
            {
                remainingPending += paperCount;
                var summaryReason = string.Join("；", unitReasons.Distinct());
                if (isSplitOrReverseOrMulti && papers.Count(p => p.StageGroup != "excluded") > 1)
                    summaryReason = $"[{modeLabel}整批] {summaryReason}（保留原图与批次号，暂不拆分上传）";
                foreach (var p in papers.Where(x => x.StageGroup != "excluded" && x.StageGroup != "uploaded"))
                {
                    skipped.Add(new NormalUploadSkippedItem(
                        p.Key,
                        b.Id,
                        sheetNumbers.GetValueOrDefault(p.Key, firstNumber),
                        p.IssueDetail.Length > 0 ? p.IssueDetail : summaryReason));
                }
                if (!papers.Any(x => x.StageGroup != "excluded" && x.StageGroup != "uploaded"))
                {
                    skipped.Add(new NormalUploadSkippedItem(primaryKey, b.Id, firstNumber, summaryReason));
                }
            }
            else
            {
                var pendingFaceCount = activePages.Count(p => !p.CloudReceived && p.Status != "uploaded" && !remotePageMap.ContainsKey(p.CaptureId));
                units.Add(new NormalUploadUnit(b.Id, primaryKey, firstNumber, paperCount, pendingFaceCount, modeLabel));
                uploadableSheets += paperCount;
                anomalySheets += batchAnomalyCount;
            }
        }

        return new NormalUploadPlan(
            ScopeKey: scopeKey,
            GroupFrozen: groupFrozen,
            UploadableSheets: uploadableSheets,
            UploadableBatches: units.Count,
            RemainingPendingSheets: remainingPending,
            ConfirmedSheets: confirmedSheets,
            Units: units,
            Skipped: skipped,
            AnomalySheets: anomalySheets
        );
    }
}
