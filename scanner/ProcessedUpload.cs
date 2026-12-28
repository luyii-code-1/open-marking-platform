using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace OMP.Scanner;

public sealed class DirectStorageException(string message, Exception? inner = null) : Exception(message, inner);

public sealed class TransientUploadException(string message, int statusCode = 0, Exception? inner = null) : Exception(message, inner)
{
    public int StatusCode { get; } = statusCode;
}

public sealed partial class ApiClient
{
    private static readonly HttpClient DirectRosHttp = new() { Timeout = TimeSpan.FromSeconds(45) };

    public Task<JsonElement> RegisterBatch(BatchRow batch, CancellationToken cancel = default)
    {
        var request = JsonSerializer.SerializeToNode(new { group_id = batch.GroupId, template_id = batch.TemplateId, template_revision = batch.TemplateRevision, config_sha256 = batch.ConfigSha256, capture_mode = batch.CaptureMode, back_order = batch.BackOrder, local_batch_name = batch.Label, local_group_id = batch.LocalGroupId, expected_count = batch.ExpectedCount, room = batch.LocalGroupId.Length > 0 ? "" : batch.Room, room_tag_ids = batch.LocalGroupId.Length > 0 ? Array.Empty<string>() : JsonSerializer.Deserialize<JsonElement>(batch.RoomTagsJson).EnumerateArray().Select(t => t.GetProperty("id").GetString() ?? "").ToArray() })!.AsObject();
        if (batch.StatisticsGradeId.Length > 0) request["statistics_grade_id"] = batch.StatisticsGradeId;
        return Post($"scanner/batches/{batch.Id}", request, cancel);
    }

    private static async Task<(byte[] JpegBytes, string JpegHash, JsonObject ManifestNode)> PrepareUploadPayloadAsync(
        PageRow page, string queueRoot, JsonElement sheet, CancellationToken cancel)
    {
        using var manifest = JsonDocument.Parse(page.RecognitionJson);
        var derived = Path.Combine(queueRoot, "processed", page.CaptureId);
        var uploadManifest = JsonNode.Parse(page.RecognitionJson)!.AsObject();
        await using (var source = File.OpenRead(page.Path))
        {
            var sourceHash = Convert.ToHexString(await SHA256.HashDataAsync(source, cancel)).ToLowerInvariant();
            if (sourceHash != page.Sha256 || page.Sha256 != manifest.RootElement.GetProperty("source_sha256").GetString())
                throw new InvalidDataException("本地原图与识读清单不一致。");
        }
        var jpegPath = Path.Combine(derived, "sheet.jpg");
        var jpegBytes = await File.ReadAllBytesAsync(jpegPath, cancel);
        if (jpegBytes.Length > 30 * 1024 * 1024) throw new InvalidDataException("压缩后的扫描页超过 30 MB。");
        var jpegHash = Convert.ToHexString(SHA256.HashData(jpegBytes)).ToLowerInvariant();
        if (jpegHash != sheet.GetProperty("sha256").GetString()) throw new InvalidDataException("上传校正图校验失败。");
        uploadManifest["upload_format"] = "jpeg-sheet-1";
        uploadManifest["normalized_sha256"] = jpegHash;
        uploadManifest.Remove("cuts");
        uploadManifest.Remove("local_cuts_sha256");
        return (jpegBytes, jpegHash, uploadManifest);
    }

    private async Task<JsonElement> PostMultipartPageAsync(PageRow page, byte[] jpegBytes, JsonObject uploadManifest, CancellationToken cancel)
    {
        using var form = new MultipartFormDataContent();
        var original = new ByteArrayContent(jpegBytes);
        original.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
        form.Add(original, "normalized", page.CaptureId + ".jpg");
        form.Add(new StringContent(page.CaptureId), "capture_id");
        form.Add(new StringContent(page.Side), "side");
        form.Add(new StringContent(page.Sequence.ToString(System.Globalization.CultureInfo.InvariantCulture)), "sequence");
        form.Add(new StringContent(uploadManifest.ToJsonString()), "manifest");
        using var response = await _http.PostAsync($"scanner/batches/{page.BatchId}/pages", form, cancel);
        return await Read(response, cancel);
    }

    public async Task<JsonElement> UploadProcessed(PageRow page, string queueRoot, JsonElement sheet, CancellationToken cancel = default)
    {
        await EnsureIdentity(cancel);
        var (jpegBytes, _, uploadManifest) = await PrepareUploadPayloadAsync(page, queueRoot, sheet, cancel);
        return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
    }

    public async Task<JsonElement> UploadProcessedSmart(PageRow page, string queueRoot, JsonElement sheet, bool directRosUpload = true, CancellationToken cancel = default)
    {
        await EnsureIdentity(cancel);
        var (jpegBytes, jpegHash, uploadManifest) = await PrepareUploadPayloadAsync(page, queueRoot, sheet, cancel);
        if (!directRosUpload)
            return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);

        var manifestPayload = JsonSerializer.Deserialize<JsonElement>(uploadManifest.ToJsonString());
        JsonElement reg;
        try
        {
            reg = await PostCore($"scanner/batches/{page.BatchId}/pages/register", new
            {
                capture_id = page.CaptureId,
                side = page.Side,
                sequence = page.Sequence,
                sha256 = jpegHash,
                size = jpegBytes.Length,
                content_type = "image/jpeg",
                upload_format = "jpeg-sheet-1",
                manifest = manifestPayload,
            }, cancel);
        }
        catch (ApiException ex) when (ex.StatusCode is 404 or 405)
        {
            // Fallback gracefully for servers without UUID presigned direct upload.
            return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
        }

        var mode = reg.TryGetProperty("mode", out var modeEl) ? modeEl.GetString() : "server";
        if (mode == "already_uploaded" && reg.TryGetProperty("page", out var existingPage))
        {
            VerifyExistingPageMatchesManifest(existingPage, uploadManifest);
            return existingPage.Clone();
        }

        if (mode == "ros_presigned" && reg.TryGetProperty("upload_url", out var urlEl))
        {
            var uploadUrl = urlEl.GetString();
            if (!string.IsNullOrWhiteSpace(uploadUrl))
            {
                Exception? directFailure = null;
                for (var attempt = 0; attempt < 2; attempt++)
                {
                    try
                    {
                        using var putReq = new HttpRequestMessage(HttpMethod.Put, uploadUrl);
                        var content = new ByteArrayContent(jpegBytes);
                        content.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
                        putReq.Content = content;
                        using var putResp = await DirectRosHttp.SendAsync(putReq, cancel);
                        if (putResp.IsSuccessStatusCode)
                        {
                            directFailure = null;
                            break;
                        }
                        var code = (int)putResp.StatusCode;
                        directFailure = new DirectStorageException($"对象存储直传被拒绝（HTTP {code}）。");
                        // Only retry transient 429/5xx responses; 403/400 fall back immediately.
                        if (attempt == 0 && (code == 429 || code >= 500))
                        {
                            await Task.Delay(500, cancel);
                            continue;
                        }
                        break;
                    }
                    catch (OperationCanceledException) when (cancel.IsCancellationRequested)
                    {
                        throw;
                    }
                    catch (Exception ex) when (ex is HttpRequestException or TaskCanceledException)
                    {
                        directFailure = new DirectStorageException("对象存储直传连接异常或超时：" + ex.Message, ex);
                        if (attempt == 0)
                        {
                            await Task.Delay(500, cancel);
                            continue;
                        }
                        break;
                    }
                }

                if (directFailure is null)
                {
                    var registrationId = reg.TryGetProperty("registration_id", out var regIdEl) ? regIdEl.GetString() : null;
                    return await PostCore($"scanner/batches/{page.BatchId}/pages/commit", new
                    {
                        capture_id = page.CaptureId,
                        side = page.Side,
                        sequence = page.Sequence,
                        registration_id = registrationId,
                        manifest = JsonSerializer.Deserialize<JsonElement>(uploadManifest.ToJsonString()),
                    }, cancel);
                }

                // Direct storage failed while OMP API may still be healthy.
                // Re-check idempotently on OMP server first, then safely fall back to server relay
                // using the exact same capture_id and normalized_sha256.
                try
                {
                    var recheck = await PostCore($"scanner/batches/{page.BatchId}/pages/register", new
                    {
                        capture_id = page.CaptureId,
                        side = page.Side,
                        sequence = page.Sequence,
                        sha256 = jpegHash,
                        size = jpegBytes.Length,
                        content_type = "image/jpeg",
                        upload_format = "jpeg-sheet-1",
                        manifest = manifestPayload,
                    }, cancel);
                    if (recheck.TryGetProperty("mode", out var recheckMode) &&
                        recheckMode.GetString() == "already_uploaded" &&
                        recheck.TryGetProperty("page", out var recheckPage))
                    {
                        VerifyExistingPageMatchesManifest(recheckPage, uploadManifest);
                        return recheckPage.Clone();
                    }
                }
                catch (ApiException ex) when (ex.StatusCode is 404 or 405 or 429 || ex.StatusCode >= 500)
                {
                    // Proceed to server relay with the same capture_id and normalized_sha256.
                }

                try
                {
                    return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
                }
                catch (ApiException ex) when (ex.StatusCode is 429 || ex.StatusCode >= 500)
                {
                    throw new TransientUploadException(
                        $"{directFailure.Message} 回退服务端中转暂时不可用（HTTP {ex.StatusCode}），本地原图已保留待重试。",
                        ex.StatusCode,
                        ex);
                }
                catch (HttpRequestException ex)
                {
                    throw new DirectStorageException(
                        $"{directFailure.Message} 回退服务端中转网络异常：{ex.Message}",
                        ex);
                }
                catch (TaskCanceledException ex) when (!cancel.IsCancellationRequested)
                {
                    throw new DirectStorageException(
                        $"{directFailure.Message} 回退服务端中转超时，本地原图已保留待重试。",
                        ex);
                }
            }
        }

        try
        {
            return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
        }
        catch (ApiException ex) when (ex.StatusCode is 429 || ex.StatusCode >= 500)
        {
            throw new TransientUploadException($"服务端暂时繁忙（HTTP {ex.StatusCode}），本地原图已保留待重试。", ex.StatusCode, ex);
        }
    }

    private static void VerifyExistingPageMatchesManifest(JsonElement existingPage, JsonObject uploadManifest)
    {
        static string? Str(JsonElement el, string prop) =>
            el.TryGetProperty(prop, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;
        static string? NodeStr(JsonNode? node, string prop) =>
            node?[prop] is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        static bool? Bool(JsonElement el, string prop) =>
            el.TryGetProperty(prop, out var v) && v.ValueKind is JsonValueKind.True or JsonValueKind.False ? v.GetBoolean() : null;
        static bool? NodeBool(JsonNode? node, string prop) =>
            node?[prop] is JsonValue v && v.TryGetValue<bool>(out var b) ? b : null;

        var localSourceHash = NodeStr(uploadManifest, "source_sha256");
        var remoteSourceHash = Str(existingPage, "sha256");
        if (!string.IsNullOrEmpty(localSourceHash) && !string.IsNullOrEmpty(remoteSourceHash) && localSourceHash != remoteSourceHash)
            throw new ApiException(409, "云端已有该页记录且原图摘要不一致，已保留本地编辑，请先在管理后台核查云端记录。");

        var localCandidate = NodeStr(uploadManifest, "candidate_number");
        var remoteCandidate = Str(existingPage, "candidate_number");
        var localHasValidCandidate = !string.IsNullOrEmpty(localCandidate) && !localCandidate.Contains('?') && localCandidate.All(c => c is >= '0' and <= '9');
        if (localHasValidCandidate && !string.IsNullOrEmpty(remoteCandidate) && localCandidate != remoteCandidate)
            throw new ApiException(409, "云端已有该页记录且与本地准考证号不一致，已保留本地编辑，请先在管理后台核查云端记录。");

        var localAbsent = NodeBool(uploadManifest, "absent_mark");
        var remoteAbsent = Bool(existingPage, "client_absent_mark") ?? Bool(existingPage, "absent_mark");
        if (localAbsent.HasValue && remoteAbsent.HasValue && localAbsent.Value != remoteAbsent.Value)
            throw new ApiException(409, "云端已有该页记录且与本地缺考标记不一致，已保留本地编辑，请先在管理后台核查云端记录。");

        var localReviewId = NodeStr(uploadManifest, "recognition_review_id");
        var remoteReviewId = Str(existingPage, "recognition_review_id");
        if (localReviewId != remoteReviewId)
            throw new ApiException(409, "云端已有该页记录且与本地审核状态不一致，已保留本地编辑，请先在管理后台核查云端记录。");

        var localHasCorr = uploadManifest["operator_correction"] is JsonObject;
        var remoteHasCorr = existingPage.TryGetProperty("operator_correction", out var remoteCorrEl) && remoteCorrEl.ValueKind == JsonValueKind.Object;
        if (localHasCorr != remoteHasCorr)
            throw new ApiException(409, "云端已有该页记录且与本地人工更正状态不一致，已保留本地编辑，请先在管理后台核查云端记录。");
        if (localHasCorr && remoteHasCorr)
        {
            var localCorr = uploadManifest["operator_correction"]!;
            if (NodeStr(localCorr, "original_number") != Str(remoteCorrEl, "original_number")
                || NodeBool(localCorr, "original_absent") != Bool(remoteCorrEl, "original_absent"))
                throw new ApiException(409, "云端已有该页记录且与本地人工更正明细不一致，已保留本地编辑，请先在管理后台核查云端记录。");
        }
    }
}
