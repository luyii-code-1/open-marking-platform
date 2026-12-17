using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

namespace OMP.Scanner;

public sealed partial class ApiClient : IDisposable
{
    private static readonly HttpClient ReleaseHttp = new(new HttpClientHandler { AllowAutoRedirect = false });
    private readonly HttpClient _http;
    private readonly SemaphoreSlim _identityLock = new(1, 1);
    private readonly string? _deviceRoot;
    private readonly bool _selfTest;
    private DeviceIdentity? _identity;
    private string? _accessToken;
    private long _renewAt;
    public string ServerUrl { get; }
    public bool LoggedIn { get; private set; }
    internal Guid? RegisteredDeviceId => Guid.TryParse(_identity?.DeviceId, out var id) ? id : null;

    public ApiClient(string url, string? deviceRoot = null, bool selfTest = false, HttpMessageHandler? handler = null)
    {
        if (!Uri.TryCreate(url.Trim().TrimEnd('/') + "/", UriKind.Absolute, out var uri) || (uri.Scheme != "http" && uri.Scheme != "https") || !string.IsNullOrEmpty(uri.UserInfo))
            throw new ArgumentException("请输入有效的 HTTP 或 HTTPS 服务器地址。");
        if (uri.Scheme != "https" && !uri.IsLoopback) throw new ArgumentException("扫描服务器需要HTTPS；仅本机调试允许HTTP。");
        if (!string.IsNullOrEmpty(uri.Query) || !string.IsNullOrEmpty(uri.Fragment)) throw new ArgumentException("服务器地址不能包含查询参数或片段。");
        ServerUrl = uri.AbsoluteUri.EndsWith("/api/v1/", StringComparison.OrdinalIgnoreCase) ? uri.AbsoluteUri : uri.AbsoluteUri + "api/v1/";
        _http = handler is null ? new HttpClient() : new HttpClient(handler);
        _http.BaseAddress = new Uri(ServerUrl); _http.Timeout = TimeSpan.FromMinutes(2);
        _deviceRoot = deviceRoot; _selfTest = selfTest;
    }

    public async Task<string> Login(string username, string password, CancellationToken cancel = default, IEnumerable<string>? adoptBatches = null)
    {
        var body = await PostCore("auth/login", new { username, password }, cancel);
        var token = body.GetProperty("token").GetString();
        if (string.IsNullOrWhiteSpace(token)) throw new InvalidDataException("登录响应缺少访问令牌。");
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        try
        {
            var role = body.GetProperty("user").GetProperty("role").GetString();
            if (role != "admin")
                throw new InvalidOperationException("设备首次登记需要系统管理员权限。请使用系统管理员账号，或由系统管理员在管理后台「扫描台」生成一次性配对码连接。");
            _identity?.Dispose(); _identity = new DeviceIdentity(ServerUrl, _deviceRoot, selfTest: _selfTest);
            JsonElement device;
            try
            {
                device = await PostCore("scanner/devices", new { label = Environment.MachineName, public_key = _identity.PublicKey, password, protocol = DeviceIdentity.WebView2Protocol }, cancel);
            }
            catch (ApiException ex) when (ex.StatusCode == 403)
            {
                throw new InvalidOperationException("设备首次登记需要系统管理员权限（服务器拒绝登记）。请使用系统管理员账号或通过管理后台「扫描台」配对码连接。", ex);
            }
            _identity.SetDevice(device.GetProperty("id").GetString()!);
            var batches = adoptBatches?.Distinct().ToArray() ?? Array.Empty<string>();
            if (batches.Length > 0) await PostCore($"scanner/devices/{_identity.DeviceId}/adopt-batches", new { batch_ids = batches }, cancel);
        }
        finally
        {
            try { await PostCore("auth/logout", new { }, cancel); } catch { }
            _http.DefaultRequestHeaders.Authorization = null;
        }
        await AuthenticateDevice(cancel);
        return body.GetProperty("user").GetProperty("name").GetString() ?? username;
    }

    public async Task<string> ConnectDevice(CancellationToken cancel = default)
    {
        _identity?.Dispose(); _identity = new DeviceIdentity(ServerUrl, _deviceRoot, create: false, selfTest: _selfTest);
        if (string.IsNullOrWhiteSpace(_identity.DeviceId)) throw new InvalidOperationException("请先使用管理员账号登记此设备。");
        return await AuthenticateDevice(cancel);
    }

    public async Task<string> Pair(string code,CancellationToken cancel=default)
    {
        _identity?.Dispose();_identity=new DeviceIdentity(ServerUrl,_deviceRoot,selfTest:_selfTest);
        var result = await PostCore("scanner/pair", new { code, public_key = _identity.PublicKey, label = Environment.MachineName, protocol = DeviceIdentity.WebView2Protocol }, cancel);
        _identity.SetDevice(result.GetProperty("device").GetProperty("id").GetString()!);
        await AuthenticateDevice(cancel);return result.GetProperty("owner_name").GetString()??"";
    }

    private async Task<string> AuthenticateDevice(CancellationToken cancel, bool updateLoginOnFailure = true)
    {
        if (_identity is null) throw new InvalidOperationException("设备密钥未初始化。");
        var challenge = await PostCore("scanner/challenge", new { device_id = _identity.DeviceId, protocol = DeviceIdentity.WebView2Protocol }, cancel, updateLoginOnFailure);
        var session = await PostCore("scanner/authenticate", new { challenge_id = challenge.GetProperty("id").GetString(), signature = _identity.Sign(challenge) }, cancel, updateLoginOnFailure);
        var token = session.GetProperty("token").GetString();
        _accessToken = token;
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        _renewAt = Environment.TickCount64 + Math.Max(1, session.GetProperty("expires_in").GetInt64() - 60) * 1000;
        LoggedIn = true;
        return session.GetProperty("device").GetProperty("label").GetString() ?? "扫描设备";
    }

    private async Task EnsureIdentity(CancellationToken cancel, bool updateLoginOnFailure = true)
    {
        if (!LoggedIn || _identity is null) throw new InvalidOperationException("请先连接已注册设备。");
        if (Environment.TickCount64 < _renewAt && !string.IsNullOrEmpty(_accessToken)) return;
        await _identityLock.WaitAsync(cancel);
        try { if (Environment.TickCount64 >= _renewAt || string.IsNullOrEmpty(_accessToken)) await AuthenticateDevice(cancel, updateLoginOnFailure); }
        finally { _identityLock.Release(); }
    }

    internal async Task<(int StatusCode, JsonElement? Body)> GetScannerRelease(string variant, CancellationToken cancel)
    {
        await EnsureIdentity(cancel, updateLoginOnFailure: false);
        var uri = new Uri(new Uri(ServerUrl), "scanner/release?variant=" + Uri.EscapeDataString(variant));
        using var request = new HttpRequestMessage(HttpMethod.Get, uri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _accessToken);
        using var response = await ReleaseHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
        var status = (int)response.StatusCode;
        if (response.StatusCode == HttpStatusCode.UpgradeRequired) _renewAt = 0;
        if (!response.IsSuccessStatusCode) return (status, null);

        await response.Content.LoadIntoBufferAsync(4096, cancel);
        using var manifest = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancel));
        return (status, manifest.RootElement.Clone());
    }

    internal enum DiagnosticSubmitResult { Accepted, Rejected, RetryLater }

    internal async Task<DiagnosticSubmitResult> SubmitScannerDiagnostics(Guid deviceId, string version, ScannerDiagnosticEvent[] events, CancellationToken cancel)
    {
        if (RegisteredDeviceId != deviceId) return DiagnosticSubmitResult.RetryLater;
        await EnsureIdentity(cancel);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(ServerUrl), "scanner/diagnostic-logs"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _accessToken);
        request.Content = JsonContent.Create(new { client_version = version, events });
        using var response = await ReleaseHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
        if (RequiresRenewal(response.StatusCode)) _renewAt = 0;
        if (response.StatusCode == HttpStatusCode.Forbidden) LoggedIn = false;
        if (response.StatusCode is HttpStatusCode.BadRequest or HttpStatusCode.RequestEntityTooLarge
            or HttpStatusCode.UnsupportedMediaType or HttpStatusCode.UnprocessableEntity)
            return DiagnosticSubmitResult.Rejected;
        if (!response.IsSuccessStatusCode) return DiagnosticSubmitResult.RetryLater;
        await response.Content.LoadIntoBufferAsync(4096, cancel);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: cancel);
        return AcknowledgesDiagnostics(body, events.Length)
            ? DiagnosticSubmitResult.Accepted
            : DiagnosticSubmitResult.RetryLater;
    }

    internal static bool AcknowledgesDiagnostics(JsonElement body, int batchSize) =>
        body.ValueKind == JsonValueKind.Object && body.TryGetProperty("accepted", out var accepted) &&
        accepted.ValueKind == JsonValueKind.Number && accepted.TryGetInt32(out var count) && count == batchSize;

    internal sealed record SystemBuildInfo(string Commit, string ShellVersion, string BuildNumber)
    {
        public string Fingerprint => $"{Commit}|{ShellVersion}";
    }

    internal async Task<SystemBuildInfo?> FetchSystemBuildAsync(CancellationToken cancel = default)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(new Uri(ServerUrl), "system/build"));
        request.Headers.CacheControl = new CacheControlHeaderValue { NoCache = true, NoStore = true };
        using var response = await ReleaseHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
        if (!response.IsSuccessStatusCode) return null;
        await response.Content.LoadIntoBufferAsync(8192, cancel);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: cancel);
        if (body.ValueKind != JsonValueKind.Object) return null;
        var commit = body.TryGetProperty("commit", out var c) && c.ValueKind == JsonValueKind.String ? c.GetString() ?? "" : "";
        var shell = body.TryGetProperty("shell_version", out var s) && s.ValueKind == JsonValueKind.String ? s.GetString() ?? "" : "";
        var buildNumber = body.TryGetProperty("build_number", out var b) && b.ValueKind == JsonValueKind.String ? b.GetString() ?? "" : "";
        if (commit.Length == 0 && shell.Length == 0) return null;
        return new SystemBuildInfo(commit, shell, buildNumber);
    }

    public async Task<JsonElement> Get(string route, CancellationToken cancel = default)
    {
        await EnsureIdentity(cancel);
        using var response = await _http.GetAsync(route, cancel);
        return await Read(response, cancel);
    }

    internal async Task<object> CloudPagePreview(Guid batch,Guid page,bool corrected,CancellationToken cancel)
    {
        await EnsureIdentity(cancel);
        using var response=await _http.GetAsync($"scanner/batches/{batch}/pages/{page}/preview?corrected={(corrected?"true":"false")}",HttpCompletionOption.ResponseHeadersRead,cancel);
        if(!response.IsSuccessStatusCode)await Read(response,cancel);
        await response.Content.LoadIntoBufferAsync(40*1024*1024,cancel);
        var bytes=await response.Content.ReadAsByteArrayAsync(cancel);
        var mime=bytes.AsSpan().StartsWith(new byte[]{137,80,78,71})?"image/png":"image/jpeg";
        return new{url=$"data:{mime};base64,"+Convert.ToBase64String(bytes),
            corrected=response.Headers.TryGetValues("X-OMP-Corrected",out var values)&&values.FirstOrDefault()=="1"};
    }

    // The human session is independent of the scanner device session.
    internal async Task<JsonElement> SubmitAdministratorReview(string username, string password, Guid? cloudPage,
        object body, CancellationToken cancel)
    {
        var login = await PostCore("auth/login", new { username, password, portal = "system_admin" }, cancel);
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", login.GetProperty("token").GetString());
        try
        {
            if (cloudPage is not Guid page) return await PostCore("scanner/recognition-reviews", body, cancel);
            using var response = await _http.PutAsJsonAsync($"pages/{page}", body, cancel);
            return await Read(response, cancel);
        }
        finally
        {
            try { await PostCore("auth/logout", new { }, cancel); }
            catch (Exception error) when (error is HttpRequestException or OperationCanceledException or ApiException) { }
            _http.DefaultRequestHeaders.Authorization = null;
        }
    }

    public async Task<JsonElement> Post(string route, object? value = null, CancellationToken cancel = default)
    {
        await EnsureIdentity(cancel);
        return await PostCore(route, value ?? new { }, cancel);
    }

    public async Task<JsonElement> Put(string route, object? value = null, CancellationToken cancel = default)
    {
        await EnsureIdentity(cancel);
        using var response = await _http.PutAsJsonAsync(route, value ?? new { }, cancel);
        return await Read(response, cancel);
    }

    private async Task<JsonElement> PostCore(string route, object value, CancellationToken cancel, bool updateLoginOnFailure = true)
    {
        using var response = await _http.PostAsJsonAsync(route, value ?? new { }, cancel);
        return await Read(response, cancel, updateLoginOnFailure);
    }

    private static async Task<Stream> VerifiedJpeg(PageRow page,CancellationToken cancel,bool pendingReview)
    {
        using var source=File.OpenRead(page.Path);
        var digest=Convert.ToHexString(await System.Security.Cryptography.SHA256.HashDataAsync(source,cancel)).ToLowerInvariant();
        if(digest!=page.Sha256)throw new InvalidDataException("本地原图校验失败。");
        source.Position=0;
        var result=new MemoryStream();
        try{
            if(Path.GetExtension(page.Path).Equals(".jpg",StringComparison.OrdinalIgnoreCase))
                await source.CopyToAsync(result,cancel);
            else{
                using var image=System.Drawing.Image.FromStream(source);
                var codec=System.Drawing.Imaging.ImageCodecInfo.GetImageEncoders().Single(c=>c.FormatID==System.Drawing.Imaging.ImageFormat.Jpeg.Guid);
                using var settings=new System.Drawing.Imaging.EncoderParameters(1);
                settings.Param[0]=new System.Drawing.Imaging.EncoderParameter(System.Drawing.Imaging.Encoder.Quality,90L);
                image.Save(result,codec,settings);
            }
            const int uploadLimit=30*1024*1024;
            if(result.Length>uploadLimit&&pendingReview)
            {
                source.Position=0;
                using var image=System.Drawing.Image.FromStream(source);
                var scale=Math.Min(1,5000d/Math.Max(image.Width,image.Height));
                using var reduced=new System.Drawing.Bitmap(image,Math.Max(1,(int)(image.Width*scale)),Math.Max(1,(int)(image.Height*scale)));
                result.SetLength(0);
                result.Position=0;
                reduced.Save(result,System.Drawing.Imaging.ImageFormat.Jpeg);
            }
            if(result.Length>uploadLimit)throw new InvalidDataException("压缩后的扫描页超过 30 MB。");
            result.Position=0;
            return result;
        }catch{result.Dispose();throw;}
    }

    public async Task<JsonElement> Upload(
        PageRow page,
        CancellationToken cancel = default,
        bool pendingReview = false,
        string? scannerError = null,
        string? scannerRecognition = null)
    {
        await EnsureIdentity(cancel);
        using var content = new MultipartFormDataContent();
        using var stream = await VerifiedJpeg(page,cancel,pendingReview);
        var file = new StreamContent(stream);
        file.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        content.Add(file, "file", page.CaptureId + ".jpg");
        content.Add(new StringContent(page.CaptureId), "capture_id");
        content.Add(new StringContent(page.Side), "side");
        content.Add(new StringContent(page.QualityJson), "quality_report");
        if(pendingReview)content.Add(new StringContent("true"),"pending_review");
        if(!string.IsNullOrWhiteSpace(scannerError))content.Add(new StringContent(scannerError.Trim()),"scanner_error");
        if(!string.IsNullOrWhiteSpace(scannerRecognition))content.Add(new StringContent(scannerRecognition),"scanner_recognition");
        content.Add(new StringContent(page.Sequence.ToString(System.Globalization.CultureInfo.InvariantCulture)), "sequence");
        using var response = await _http.PostAsync($"scan-batches/{page.BatchId}/pages", content, cancel);
        return await Read(response, cancel);
    }

    private async Task<JsonElement> Read(HttpResponseMessage response, CancellationToken cancel, bool updateLoginOnFailure = true)
    {
        var text = await response.Content.ReadAsStringAsync(cancel);
        JsonElement body;
        try { body = JsonDocument.Parse(text).RootElement.Clone(); }
        catch (JsonException) { throw new ApiException((int)response.StatusCode, $"服务器返回无法解析的响应（HTTP {(int)response.StatusCode}）。"); }
        if (!response.IsSuccessStatusCode)
        {
            if (updateLoginOnFailure && RequiresRenewal(response.StatusCode)) _renewAt = 0;
            if (updateLoginOnFailure && response.StatusCode == HttpStatusCode.Forbidden) LoggedIn = false;
            var message = body.TryGetProperty("detail", out var detail) ? detail.ToString() : $"HTTP {(int)response.StatusCode}";
            throw new ApiException((int)response.StatusCode, message);
        }
        return body;
    }

    private static bool RequiresRenewal(HttpStatusCode code) => code is HttpStatusCode.Unauthorized or HttpStatusCode.UpgradeRequired;

    internal void CheckTestKey() => _identity!.CheckTestExportPolicy();
    internal void DeleteTestKey() => _identity?.DeleteTestKey();
    public void Dispose() { _identity?.Dispose(); _http.Dispose(); _identityLock.Dispose(); }
}
