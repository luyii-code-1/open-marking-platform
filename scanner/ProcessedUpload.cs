using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace OMP.Scanner;

public sealed partial class ApiClient
{
    private static readonly HttpClient DirectRosHttp = new() { Timeout = TimeSpan.FromMinutes(3) };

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
            }, cancel);
        }
        catch (ApiException ex) when (ex.StatusCode is 404 or 405)
        {
            // Fallback gracefully for servers without UUID presigned direct upload.
            return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
        }

        var mode = reg.TryGetProperty("mode", out var modeEl) ? modeEl.GetString() : "server";
        if (mode == "already_uploaded" && reg.TryGetProperty("page", out var existingPage))
            return existingPage.Clone();

        if (mode == "ros_presigned" && reg.TryGetProperty("upload_url", out var urlEl))
        {
            var uploadUrl = urlEl.GetString();
            if (!string.IsNullOrWhiteSpace(uploadUrl))
            {
                using var putReq = new HttpRequestMessage(HttpMethod.Put, uploadUrl);
                var content = new ByteArrayContent(jpegBytes);
                content.Headers.ContentType = new MediaTypeHeaderValue("image/jpeg");
                putReq.Content = content;
                using var putResp = await DirectRosHttp.SendAsync(putReq, cancel);
                if (!putResp.IsSuccessStatusCode)
                    throw new HttpRequestException($"直传对象存储失败（HTTP {(int)putResp.StatusCode}）。", null, putResp.StatusCode);

                return await PostCore($"scanner/batches/{page.BatchId}/pages/commit", new
                {
                    capture_id = page.CaptureId,
                    side = page.Side,
                    sequence = page.Sequence,
                    manifest = JsonSerializer.Deserialize<JsonElement>(uploadManifest.ToJsonString()),
                }, cancel);
            }
        }

        return await PostMultipartPageAsync(page, jpegBytes, uploadManifest, cancel);
    }
}
