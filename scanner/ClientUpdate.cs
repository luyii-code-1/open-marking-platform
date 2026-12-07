using System.Globalization;
using System.Reflection;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace OMP.Scanner;

public sealed record UpdateSnapshot(
    [property: JsonPropertyName("variant")] string Variant,
    [property: JsonPropertyName("local_version")] string LocalVersion,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("available")] bool Available,
    [property: JsonPropertyName("latest_version")] string? LatestVersion,
    [property: JsonPropertyName("comparison")] string Comparison,
    [property: JsonPropertyName("checked_at")] string? CheckedAt,
    [property: JsonPropertyName("error")] string Error
);

public static partial class ClientUpdate
{
    [GeneratedRegex(@"^[vV]?([0-9]+(?:\.[0-9]+){1,3})(?:\+[0-9A-Za-z.-]+)?$")]
    private static partial Regex NumericVersionRegex();

    private static readonly AssemblyName InstalledAssembly = typeof(ClientUpdate).Assembly.GetName();

    public static bool IsBridgeMode { get; set; }

    public static string InstalledVariant => IsBridgeMode ? "plugin" : "webview2";

    public static string InstalledVersion => InstalledAssembly.Version is { Build: >= 0 } version
        ? version.ToString(version.Revision > 0 ? 4 : 3)
        : "";

    public static bool TryParseNumericVersion(string? raw, out long[] parts)
    {
        parts = [];
        if (string.IsNullOrWhiteSpace(raw)) return false;
        var match = NumericVersionRegex().Match(raw.Trim());
        if (!match.Success) return false;
        var segments = match.Groups[1].Value.Split('.');
        var parsed = new long[segments.Length];
        for (var i = 0; i < segments.Length; i++)
        {
            if (!long.TryParse(segments[i], NumberStyles.None, CultureInfo.InvariantCulture, out var num))
                return false;
            parsed[i] = num;
        }
        parts = parsed;
        return true;
    }

    public static (string Comparison, string Reason) CompareVersions(string localVersion, bool available, string? remoteVersion)
    {
        if (!available)
            return ("unconfirmed", "服务器尚未发布该版本客户端安装包，无法确认更新。");
        if (string.IsNullOrWhiteSpace(remoteVersion))
            return ("unconfirmed", "服务器发布清单缺少版本号，无法确认是否为新版本。");
        if (!TryParseNumericVersion(localVersion, out var localParts))
            return ("unconfirmed", "本机客户端版本号格式无法比较，请在管理后台「扫描台」核对版本。");
        if (!TryParseNumericVersion(remoteVersion, out var remoteParts))
            return ("unconfirmed", "服务器发布清单版本号格式不规范，无法确认是否为新版本。");

        var length = Math.Max(localParts.Length, remoteParts.Length);
        for (var i = 0; i < length; i++)
        {
            var l = i < localParts.Length ? localParts[i] : 0;
            var r = i < remoteParts.Length ? remoteParts[i] : 0;
            if (r > l) return ("update_available", "");
            if (r < l) return ("local_newer", "服务器当前发布版本早于本机已安装版本，无需更新。");
        }
        return ("up_to_date", "");
    }

    public static UpdateSnapshot Initial(string variant, string localVersion) =>
        new(
            Variant: variant,
            LocalVersion: localVersion,
            Status: "idle",
            Available: false,
            LatestVersion: null,
            Comparison: "not_checked",
            CheckedAt: null,
            Error: ""
        );
}
