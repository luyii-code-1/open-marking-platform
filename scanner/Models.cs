using System.Text.Json;
using System.Text.Json.Serialization;

namespace OMP.Scanner;

public sealed record Choice(string Id, string Label, string? TemplateId = null, int Sides = 1, string Paper = "A4")
{
    public override string ToString() => Label;
}

public sealed record PositioningMarker(string? Id = null, double X = 0, double Y = 0, double Width = 0, double Height = 0, int Page = 1);

public sealed record PageAnomalyInfo(
    string[] AnomalyReasons,
    bool CandidateIssue,
    bool UnmatchedCandidate,
    string CandidateStatus,
    bool IsFatalPositioningError)
{
    public bool HasUploadableAnomaly => AnomalyReasons.Length > 0 || CandidateIssue || UnmatchedCandidate;
}

public sealed class BatchRow
{
    public string Id { get; set; } = "";
    public string ServerUrl { get; set; } = "";
    public string GroupId { get; set; } = "";
    public string StatisticsGradeId { get; set; } = "";
    public string TemplateId { get; set; } = "";
    public int TemplateRevision { get; set; }
    public string Label { get; set; } = "";
    public string LocalGroupId { get; set; } = "";
    public int ExpectedCount { get; set; }
    public string Room { get; set; } = "";
    public string RoomTagsJson { get; set; } = "[]";
    public string Paper { get; set; } = "A4";
    public int Sides { get; set; }
    public string BackOrder { get; set; } = "same";
    public string CaptureMode { get; set; } = "separate";
    public string DuplexFirstSide { get; set; } = "";
    public string ProjectId { get; set; } = "";
    public string SubjectId { get; set; } = "";
    public string ConfigSha256 { get; set; } = "";
    public string TemplateJson { get; set; } = "{}";
    public int LayoutVersion
    {
        get
        {
            if (string.IsNullOrWhiteSpace(TemplateJson)) return 2;
            try
            {
                using var document = JsonDocument.Parse(TemplateJson);
                return document.RootElement.ValueKind == JsonValueKind.Object
                    && document.RootElement.TryGetProperty("layout_version", out var version)
                    && version.ValueKind == JsonValueKind.Number
                    && version.TryGetInt32(out var value)
                    ? value
                    : 2;
            }
            catch (JsonException) { return 2; }
        }
    }
    public string? FiducialMode
    {
        get
        {
            if (string.IsNullOrWhiteSpace(TemplateJson)) return null;
            try
            {
                using var document = JsonDocument.Parse(TemplateJson);
                return document.RootElement.ValueKind == JsonValueKind.Object
                    && document.RootElement.TryGetProperty("fiducial_mode", out var mode)
                    && mode.ValueKind == JsonValueKind.String
                    ? mode.GetString()
                    : null;
            }
            catch (JsonException) { return null; }
        }
    }
    public PositioningMarker[] PositioningMarkers
    {
        get
        {
            if (string.IsNullOrWhiteSpace(TemplateJson)) return [];
            try
            {
                using var document = JsonDocument.Parse(TemplateJson);
                if (document.RootElement.ValueKind != JsonValueKind.Object
                    || !document.RootElement.TryGetProperty("positioning_markers", out var arr)
                    || arr.ValueKind != JsonValueKind.Array)
                    return [];
                var list = new List<PositioningMarker>();
                foreach (var item in arr.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.Object) continue;
                    double ReadNum(string key, double fallback = 0) =>
                        item.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.Number && v.TryGetDouble(out var d) ? d : fallback;
                    var page = item.TryGetProperty("page", out var p) && p.ValueKind == JsonValueKind.Number && p.TryGetInt32(out var pn) ? pn : 1;
                    var id = item.TryGetProperty("id", out var idEl) && idEl.ValueKind == JsonValueKind.String ? idEl.GetString() : null;
                    var x = ReadNum("x", ReadNum("x_mm"));
                    var y = ReadNum("y", ReadNum("y_mm"));
                    var w = ReadNum("width", ReadNum("w"));
                    var h = ReadNum("height", ReadNum("h"));
                    list.Add(new PositioningMarker(id, x, y, w, h, page));
                }
                return list.ToArray();
            }
            catch (JsonException) { return []; }
        }
    }
    public bool ManualBinding => LayoutVersion >= 3;
    public bool ExternalSheet
    {
        get
        {
            if (string.IsNullOrWhiteSpace(TemplateJson)) return false;
            try
            {
                using var document = JsonDocument.Parse(TemplateJson);
                return document.RootElement.ValueKind == JsonValueKind.Object && document.RootElement.TryGetProperty("external_sheet", out _);
            }
            catch (JsonException) { return false; }
        }
    }
    public bool UsesSimple5Pt => string.Equals(FiducialMode, "simple_5pt", StringComparison.OrdinalIgnoreCase);
    public bool UsesAnchorFiducials => ExternalSheet || string.Equals(FiducialMode, "anchors", StringComparison.OrdinalIgnoreCase);
    public bool IsV4Layout => LayoutVersion >= 4 && !UsesSimple5Pt && !UsesAnchorFiducials;
    public bool StatisticsSheet
    {
        get
        {
            if (string.IsNullOrWhiteSpace(TemplateJson)) return false;
            try
            {
                using var document = JsonDocument.Parse(TemplateJson);
                return document.RootElement.ValueKind == JsonValueKind.Object
                    && document.RootElement.TryGetProperty("statistics_sheet", out var value)
                    && value.ValueKind == JsonValueKind.True;
            }
            catch (JsonException) { return false; }
        }
    }
    public string RosterMode { get; set; } = "";
    public bool OpenRoster => RosterMode == "open";
    internal BatchRow CopyForNextSheet() => (BatchRow)MemberwiseClone();
    public string LocalPairsJson { get; set; } = "[]";
    public string Status { get; set; } = "open";
    public string Error { get; set; } = "";
    public string CreatedAt { get; set; } = "";
    public override string ToString() => $"{CreatedAt} · {Label} · {Room} · {Status}";
}

public sealed class PageRow
{
    public string CaptureId { get; set; } = "";
    public string BatchId { get; set; } = "";
    public string Side { get; set; } = "front";
    public int Sequence { get; set; }
    public string Path { get; set; } = "";
    public string Sha256 { get; set; } = "";
    public string Status { get; set; } = "pending";
    public string Error { get; set; } = "";
    public string DisplaySide => Side == "front" ? "正面" : "背面";
    public string QualityJson { get; set; } = "{}";
    public string RecognitionJson { get; set; } = "{}";
    public bool CloudReceived { get; set; }
    public bool Admitted { get; set; }
    public int JpegQuality { get; set; } = 80;
    public bool LegacyJpeg { get; set; }
    public string UploadSha256 { get; set; } = "";
    public string UploadNormalizedSha256 { get; set; } = "";
    public string CreatedAt { get; set; } = "";
    [JsonIgnore]
    public PageAnomalyInfo AnomalyInfo
    {
        get
        {
            var reasons = new List<string>();
            var candidateIssue = false;
            var unmatched = false;
            var candidateStatus = "";
            if (!string.IsNullOrWhiteSpace(RecognitionJson) && RecognitionJson != "{}")
            {
                try
                {
                    using var doc = JsonDocument.Parse(RecognitionJson);
                    var root = doc.RootElement;
                    if (root.ValueKind == JsonValueKind.Object)
                    {
                        if (root.TryGetProperty("anomaly_reasons", out var arr) && arr.ValueKind == JsonValueKind.Array)
                        {
                            foreach (var item in arr.EnumerateArray())
                            {
                                var text = item.ValueKind == JsonValueKind.String ? item.GetString() : item.ToString();
                                if (!string.IsNullOrWhiteSpace(text) && !reasons.Contains(text)) reasons.Add(text);
                            }
                        }
                        if (root.TryGetProperty("candidate_issue", out var ci) && ci.ValueKind == JsonValueKind.True)
                            candidateIssue = true;
                        if (root.TryGetProperty("unmatched_candidate", out var um) && um.ValueKind == JsonValueKind.True)
                            unmatched = true;
                        if (root.TryGetProperty("candidate_status", out var cs) && cs.ValueKind == JsonValueKind.String)
                            candidateStatus = cs.GetString() ?? "";
                    }
                }
                catch (JsonException) { }
            }
            var fatal = false;
            if (!string.IsNullOrWhiteSpace(QualityJson) && QualityJson != "{}")
            {
                try
                {
                    var report = JsonSerializer.Deserialize<QualityReport>(QualityJson, new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
                    if (report is not null)
                        fatal = report.HasFatalPositioningIssue;
                }
                catch (JsonException) { }
            }
            return new PageAnomalyInfo(reasons.ToArray(), candidateIssue, unmatched, candidateStatus, fatal);
        }
    }
    [JsonIgnore]
    public string[] AnomalyReasons => AnomalyInfo.AnomalyReasons;
    [JsonIgnore]
    public bool CandidateIssue => AnomalyInfo.CandidateIssue;
    [JsonIgnore]
    public bool UnmatchedCandidate => AnomalyInfo.UnmatchedCandidate;
    [JsonIgnore]
    public bool HasUploadableAnomaly => AnomalyInfo.HasUploadableAnomaly;
    [JsonIgnore]
    public bool IsFatalPositioningError => AnomalyInfo.IsFatalPositioningError;
    public string QualitySummary
    {
        get
        {
            if (QualityJson == "{}") return RecognitionJson=="{}"?"等待本地识读":"检查记录缺失";
            try { return JsonSerializer.Deserialize<QualityReport>(QualityJson, new JsonSerializerOptions { PropertyNameCaseInsensitive = true })?.Summary ?? "检查记录缺失"; }
            catch (JsonException) { return "检查记录无法读取"; }
        }
    }
    public string DisplayStatus => Status switch
    {
        "pending" => HasUploadableAnomaly ? "异常待传" : "待上传",
        "uploaded" => HasUploadableAnomaly ? "已上传·异常" : "已上传",
        "blocked" => "待处理",
        "excluded" => "已排除",
        _ => Status
    };
}

public sealed class ApiException(int code, string message) : Exception(message)
{
    public int StatusCode { get; } = code;
}
