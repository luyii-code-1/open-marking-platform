using System.IO;
using System.Diagnostics;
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
        var body = await RegisterRequest("auth/login", new { username, password }, cancel);
        var token = body.GetProperty("token").GetString();
        if (string.IsNullOrWhiteSpace(token)) throw new InvalidDataException("登录响应缺少访问令牌。");
        _http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        try
        {
            if (body.GetProperty("user").GetProperty("role").GetString() is not ("admin" or "manager")) throw new InvalidOperationException("设备注册需要管理账号。");
            _identity?.Dispose(); _identity = new DeviceIdentity(ServerUrl, _deviceRoot, selfTest: _selfTest);
            var device = await PostCore("scanner/devices", new { label = Environment.MachineName, public_key = _identity.PublicKey, password }, cancel);
            _identity.SetDevice(device.GetProperty("id").GetString()!);
            var batches = adoptBatches?.Distinct().ToArray() ?? Array.Empty<string>();
            if (batches.Length > 0) await PostCore($"scanner/devices/{_identity.DeviceId}/adopt-batches", new { batch_ids = batches }, cancel);
        }
        finally
        {
            try { await PostCore("auth/logout", new { }, cancel); } catch { }
            _http.DefaultRequestHeaders.Authorization = null;
            _http.DefaultRequestHeaders.Remove("X-OMP-PoW");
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
        JsonElement result;
        try
        {
            result = await RegisterRequest("scanner/pair", new { code, public_key = _identity.PublicKey, label = Environment.MachineName }, cancel);
        }
        finally { _http.DefaultRequestHeaders.Remove("X-OMP-PoW"); }
        _identity.SetDevice(result.GetProperty("device").GetProperty("id").GetString()!);
        await AuthenticateDevice(cancel);return result.GetProperty("owner_name").GetString()??"";
    }

    private async Task<JsonElement> RegisterRequest(string route, object body, CancellationToken cancel)
    {
        using var initial = await _http.PostAsJsonAsync(route, body, cancel);
        if (initial.StatusCode != HttpStatusCode.Unauthorized || _selfTest)
            return await Read(initial, cancel);

        var responseText = await initial.Content.ReadAsStringAsync(cancel);
        if (!RequiresProof(responseText))
            return await Read(initial, cancel);

        _http.DefaultRequestHeaders.Remove("X-OMP-PoW");
        _http.DefaultRequestHeaders.Add("X-OMP-PoW", await BrowserProof(cancel));
        using var admitted = await _http.PostAsJsonAsync(route, body, cancel);
        try { return await Read(admitted, cancel); }
        catch
        {
            _http.DefaultRequestHeaders.Remove("X-OMP-PoW");
            throw;
        }
    }

    private static bool RequiresProof(string body)
    {
        try
        {
            using var document = JsonDocument.Parse(body);
            return document.RootElement.ValueKind == JsonValueKind.Object
                && document.RootElement.TryGetProperty("code", out var code)
                && code.ValueKind == JsonValueKind.String && code.GetString() == "pow_required";
        }
        catch (JsonException) { return false; }
    }

    private async Task<string> BrowserProof(CancellationToken cancel)
    {
        var origin = new Uri(new Uri(ServerUrl), "/");
        var handoffUri = new Uri(origin, "api/waf-pow/handoff");
        using var response = await _http.PostAsJsonAsync(handoffUri, new { }, cancel);
        var handoff = await Read(response, cancel);
        var verification = handoff.GetProperty("verification_url").GetString() ?? "";
        if (!verification.StartsWith("/api/waf-pow/?handoff=", StringComparison.Ordinal)
            || !Uri.TryCreate(origin, verification, out var browserUrl) || browserUrl.Authority != origin.Authority)
            throw new InvalidDataException("安全验证链接无效");
        using var shell = Process.Start(new ProcessStartInfo(browserUrl.AbsoluteUri) { UseShellExecute = true });

        var pollUri = new Uri(origin, "api/waf-pow/redeem");
        var poll = new
        {
            handoff_id = handoff.GetProperty("handoff_id").GetString(),
            poll_token = handoff.GetProperty("poll_token").GetString()
        };
        var expiresAt = Environment.TickCount64 + Math.Clamp(handoff.GetProperty("expires_in").GetInt32(), 1, 600) * 1000L;
        var interval = TimeSpan.FromSeconds(Math.Clamp(handoff.GetProperty("interval").GetInt32(), 5, 30));
        var delay = interval;
        while (Environment.TickCount64 < expiresAt)
        {
            await Task.Delay(delay, cancel);
            using var result = await _http.PostAsJsonAsync(pollUri, poll, cancel);
            if (result.StatusCode is HttpStatusCode.Accepted or HttpStatusCode.TooManyRequests)
            {
                var retry = result.Headers.RetryAfter?.Delta ?? interval;
                delay = retry >= interval && retry <= TimeSpan.FromSeconds(60) ? retry : interval;
                continue;
            }
            var verified = await Read(result, cancel);
            return verified.GetProperty("pass_token").GetString() ?? throw new InvalidDataException("安全验证结果无效");
        }
        throw new TimeoutException("安全验证已超时，请重新开始登记");
    }

    private async Task<string> AuthenticateDevice(CancellationToken cancel, bool updateLoginOnFailure = true)
    {
        if (_identity is null) throw new InvalidOperationException("设备密钥未初始化。");
        var challenge = await PostCore("scanner/challenge", new { device_id = _identity.DeviceId }, cancel, updateLoginOnFailure);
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
        if (!response.IsSuccessStatusCode) return (status, null);

        await response.Content.LoadIntoBufferAsync(4096, cancel);
        using var manifest = JsonDocument.Parse(await response.Content.ReadAsStringAsync(cancel));
        return (status, manifest.RootElement.Clone());
    }

    internal async Task<bool> SubmitScannerDiagnostics(Guid deviceId, string version, ScannerDiagnosticEvent[] events, CancellationToken cancel)
    {
        if (RegisteredDeviceId != deviceId) return false;
        await EnsureIdentity(cancel);
        using var request = new HttpRequestMessage(HttpMethod.Post, new Uri(new Uri(ServerUrl), "scanner/diagnostic-logs"));
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", _accessToken);
        request.Content = JsonContent.Create(new { client_version = version, events });
        using var response = await ReleaseHttp.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, cancel);
        if (response.StatusCode == HttpStatusCode.Unauthorized) _renewAt = 0;
        if (response.StatusCode == HttpStatusCode.Forbidden) LoggedIn = false;
        if (!response.IsSuccessStatusCode) return false;
        await response.Content.LoadIntoBufferAsync(4096, cancel);
        var body = await response.Content.ReadFromJsonAsync<JsonElement>(cancellationToken: cancel);
        return AcknowledgesDiagnostics(body, events.Length);
    }

    internal static bool AcknowledgesDiagnostics(JsonElement body, int batchSize) =>
        body.ValueKind == JsonValueKind.Object && body.TryGetProperty("accepted", out var accepted) &&
        accepted.ValueKind == JsonValueKind.Number && accepted.TryGetInt32(out var count) && count == batchSize;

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
        var login = await RegisterRequest("auth/login", new { username, password, portal = "system_admin" }, cancel);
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

    public async Task<JsonElement> Upload(PageRow page, CancellationToken cancel = default, bool pendingReview = false)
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
            if (updateLoginOnFailure && response.StatusCode == HttpStatusCode.Unauthorized) _renewAt = 0;
            if (updateLoginOnFailure && response.StatusCode == HttpStatusCode.Forbidden) LoggedIn = false;
            var message = body.TryGetProperty("detail", out var detail) ? detail.ToString() : $"HTTP {(int)response.StatusCode}";
            throw new ApiException((int)response.StatusCode, message);
        }
        return body;
    }

    internal void CheckTestKey() => _identity!.CheckTestExportPolicy();
    internal void DeleteTestKey() => _identity?.DeleteTestKey();
    public void Dispose() { _identity?.Dispose(); _http.Dispose(); _identityLock.Dispose(); }
}
