using System.IO;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json;
using NAPS2.Images;
using NAPS2.Scan;
using NAPS2.Scan.Exceptions;

namespace OMP.Scanner;

internal static class ScannerBridgeSelfTest
{
    private const int FixturePageCount = 7;
    internal const string FixtureArgument = "--scan-bridge-fixture";

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    private static async Task CheckDiagnosticsOutbox(string settingsRoot)
    {
        var first = new ScannerDiagnosticScope("https://first.example/api/v1/", Guid.NewGuid());
        var second = first with { DeviceId = Guid.NewGuid() };
        var elsewhere = first with { Server = "https://second.example/api/v1/" };
        var writer = new ScannerDiagnostics(settingsRoot, "0.1.25", selfTest: true);
        writer.Select(first.Server, first.DeviceId);
        for (var count = 1; count <= 51; count++) writer.Record(first, "capture_progress", pages: count);
        writer.Record(second, "capture_failed", "warning", reason: "paper_jam");
        writer.Record(elsewhere, "capture_completed", pages: 2);
        writer.Stop();
        await writer.DrainLocalWrites();

        var reader = new ScannerDiagnostics(settingsRoot, "0.1.26", selfTest: true);
        try
        {
            var sent = reader.ReadPending(first);
            Check(sent.Version == "0.1.25" && sent.Events.Length == 50 &&
                sent.Events[0].Event == "client_started" && sent.Events[1].Pages == 1,
                "Queue restart lost diagnostic ordering, version, or upload bound.");
            Check(reader.ReadPending(first).Events.Select(entry => entry.Id).SequenceEqual(sent.Events.Select(entry => entry.Id)),
                "Unacknowledged logs lost retry identity.");
            Check(!ApiClient.AcknowledgesDiagnostics(JsonSerializer.SerializeToElement(new { accepted = 49 }), sent.Events.Length)
                  && ApiClient.AcknowledgesDiagnostics(JsonSerializer.SerializeToElement(new { accepted = 50 }), sent.Events.Length),
                "Diagnostics accepted a partial response or rejected the complete acknowledgement.");
            reader.Acknowledge(first, sent.Events);
            Check(reader.ReadPending(first).Events.Select(entry => entry.Pages).SequenceEqual(new int?[] { 50, 51 }),
                "Acknowledgement removed events outside the submitted batch.");
            Check(reader.ReadPending(second).Events.Single().Reason == "paper_jam" &&
                  reader.ReadPending(elsewhere).Events.Single().Pages == 2,
                "Diagnostic records leaked across the device or server partition.");
        }
        finally
        {
            reader.Stop();
            await reader.DrainLocalWrites();
        }
    }

    private static async Task CheckDeviceSelection()
    {
        const string id = "selected-source";
        var found = new ScanDevice(Driver.Wia, id, "Selected scanner");
        Task<List<ScanDevice>> FindDevices(Driver driver)
        {
            Check(driver == Driver.Wia, "Starting a TWAIN scan should resolve the source without a second discovery.");
            return Task.FromResult(new List<ScanDevice> { found });
        }

        var twain = await DevicePlugin.ResolveCaptureDevice(Driver.Twain, id, FindDevices);
        Check(twain.Driver == Driver.Twain && twain.ID == id, "TWAIN capture did not use the selected source ID.");
        var wia = await DevicePlugin.ResolveCaptureDevice(Driver.Wia, id, FindDevices);
        Check(ReferenceEquals(wia, found), "WIA capture did not keep the discovered device descriptor.");
        try
        {
            await DevicePlugin.ResolveCaptureDevice(Driver.Wia, "missing-source", FindDevices);
            throw new InvalidOperationException("A missing WIA source should fail with a device error.");
        }
        catch (DeviceNotFoundException) { }

        Check(DevicePlugin.DescribeDeviceError(new DeviceOfflineException()).Contains("未连接", StringComparison.Ordinal)
            && DevicePlugin.DescribeDeviceError(new DevicePaperJamException()).Contains("卡纸", StringComparison.Ordinal)
            && DevicePlugin.DescribeDeviceError(new AlreadyHandledDriverException()).Contains("设备面板", StringComparison.Ordinal),
            "A known driver error did not provide an actionable status message.");
    }

    internal static int RunFixture()
    {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        using var request = JsonDocument.Parse(Console.ReadLine() ?? "{}");
        var options = request.RootElement;
        Check(options.GetProperty("protocol").GetString() == DevicePlugin.Protocol, "Unexpected fixture protocol.");
        for (var page = 1; page <= FixturePageCount; page++)
        {
            Console.WriteLine(JsonSerializer.Serialize(new { type = "page", page }));
            Console.Out.Flush();
            Check(Console.ReadLine() == "{\"continue\":true}", $"Scan fixture did not receive acknowledgement for page {page}.");
        }

        // Signal that the seventh page has been acknowledged, then withhold any further page.
        Console.WriteLine("{\"type\":\"devices\",\"ready\":true}");
        Console.Out.Flush();
        Check(Console.ReadLine() == "{\"continue\":false}", "Scan fixture did not receive a stop request.");
        File.WriteAllText(options.GetProperty("stop_marker").GetString()!, "stopped");
        if (options.GetProperty("ignore_stop").GetBoolean()) Thread.Sleep(Timeout.Infinite);
        Console.WriteLine("{\"type\":\"done\"}");
        Console.Out.Flush();
        return 0;
    }

    private static async Task CheckDeviceCancellation(string settingsRoot, bool ignoreStop)
    {
        using var cancel = new CancellationTokenSource();
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var pages = new List<int>();
        var stopMarker = Path.Combine(settingsRoot, ignoreStop ? "forced-stop" : "graceful-stop");
        var request = new { protocol = DevicePlugin.Protocol, stop_marker = stopMarker, ignore_stop = ignoreStop };
        var run = DevicePlugin.Run(Environment.ProcessPath!, request, message =>
        {
            if (message.GetProperty("type").GetString() == "page") pages.Add(message.GetProperty("page").GetInt32());
            else if (message.GetProperty("ready").GetBoolean()) ready.SetResult();
            return Task.CompletedTask;
        }, cancel.Token, gracefulStop: true, executableArgument: FixtureArgument, gracefulStopTimeout: TimeSpan.FromSeconds(3));

        try
        {
            var first = await Task.WhenAny(run, ready.Task).WaitAsync(TimeSpan.FromSeconds(15));
            if (first == run) await run;
            Check(ready.Task.IsCompletedSuccessfully, "Scan fixture exited before it was ready for stop.");
            Check(!run.IsCompleted, "Scan fixture must still be waiting for the next page.");
            await Task.Run(cancel.Cancel).WaitAsync(TimeSpan.FromSeconds(3));

            var expectedStop = false;
            try { await run.WaitAsync(TimeSpan.FromSeconds(10)); }
            catch (OperationCanceledException) when (!ignoreStop && cancel.IsCancellationRequested) { expectedStop = true; }
            catch (IOException error) when (ignoreStop && error.Message.Contains("驱动未确认停止", StringComparison.Ordinal))
            { expectedStop = true; }

            Check(expectedStop, "The scan did not report the expected stop result.");
            Check(File.Exists(stopMarker), "The scanner plugin was terminated before it received the stop request.");
            Check(pages.SequenceEqual(Enumerable.Range(1, FixturePageCount)), "Stopping changed the list of acknowledged pages.");
        }
        finally
        {
            if (!cancel.IsCancellationRequested) await Task.Run(cancel.Cancel).WaitAsync(TimeSpan.FromSeconds(3));
        }
    }

    private static async Task CheckDeviceOutputTimeout(string settingsRoot)
    {
        var idle = TimeSpan.FromSeconds(3);
        using var testDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(16));
        var stopMarker = Path.Combine(settingsRoot, "stalled-output-stop");
        var pages = new List<int>();
        bool timedOut = false;
        try
        {
            await DevicePlugin.Run(Environment.ProcessPath!, new
            {
                protocol = DevicePlugin.Protocol, stop_marker = stopMarker, ignore_stop = false,
            }, async message =>
            {
                if (message.GetProperty("type").GetString() != "page") return;
                pages.Add(message.GetProperty("page").GetInt32());
                if (pages.Count == 1) await Task.Delay(idle + TimeSpan.FromMilliseconds(100), testDeadline.Token);
            }, testDeadline.Token, gracefulStop: true, executableArgument: FixtureArgument, outputTimeout: idle);
        }
        catch (IOException error) when (error.Message.StartsWith("长时间未收到新扫描页", StringComparison.Ordinal))
        { timedOut = true; }
        Check(timedOut && !testDeadline.IsCancellationRequested, "A silent scan driver did not time out within the test deadline.");
        Check(File.Exists(stopMarker) && pages.SequenceEqual(Enumerable.Range(1, FixturePageCount)),
            "The timeout interrupted an in-flight page save or lost an acknowledged page.");
    }

    private static async Task CheckReviewQueue(string settingsRoot)
    {
        var queue=new LocalQueue(Path.Combine(settingsRoot,"recognition-review"));
        var batch=new BatchRow {Id=Guid.NewGuid().ToString(),ServerUrl="https://review.example/api/v1/",
            ProjectId=Guid.NewGuid().ToString(),GroupId=Guid.NewGuid().ToString(),LocalGroupId=Guid.NewGuid().ToString(),Sides=1,
            TemplateJson="""{"candidate_length":3}"""};
        queue.AddBatch(batch);queue.SaveDesktopBatch(batch);
        using var image=new System.Drawing.Bitmap(48,64);
        var captured=queue.AddPage(batch,"front",image,deferInspection:true);
        const string before="""{"candidate_number":"123","selections":{"q":["A","C"]}}""";
        const string after="""{"candidate_number":"123","selections":{"q":["C"]},"recognition_review_id":"review"}""";
        queue.PageRecognized(captured.CaptureId,before);
        var original=queue.Pages(batch.Id).Single();
        queue.SaveCorrection(batch,original,after);
        Check(queue.Pages(batch.Id).Single().RecognitionJson==after && queue.Batches().Single().Status=="local_paired","Approved result lost.");
        var rejected=false;
        try {queue.SaveCorrection(batch,original,before);}
        catch(InvalidOperationException){rejected=true;}
        Check(rejected && queue.Pages(batch.Id).Single().RecognitionJson==after,"Stale edit replaced an approved result.");
        using var controller=new DesktopController(queue,selfTest:true);
        var targets=JsonSerializer.SerializeToElement(await controller.Invoke("pendingTasks",JsonSerializer.SerializeToElement(new{})));
        Check(targets.GetArrayLength()==1 && targets[0].GetProperty("scope_key").GetString()==OnlineWorkspace.ScopeKeyForLocal(batch),"Exit target lost its batch scope.");
    }

    private static async Task CheckStatisticsReceipts(string settingsRoot)
    {
        var queue = new LocalQueue(Path.Combine(settingsRoot,"statistics-receipts"));
        var batch = new BatchRow { Id=Guid.NewGuid().ToString(), GroupId="stats", ProjectId="project",
            LocalGroupId="shared", StatisticsGradeId="grade-a", ServerUrl="https://school.example/",
            Sides=1, TemplateJson="""{"statistics_sheet":true,"sides":1}""" };
        queue.AddBatch(batch);
        queue.SaveDesktopBatch(batch);
        using var image = new System.Drawing.Bitmap(48,64);
        var first = queue.AddPage(batch,"front",image,deferInspection:true);
        var second = queue.AddPage(batch,"front",image,deferInspection:true);
        foreach(var p in new[]{first,second})queue.PageRecognized(p.CaptureId,"""{"candidate_number":null,"selections":{}}""");
        queue.PairLocally(batch);
        queue.SaveReceivedRecognition(first.CaptureId,queue.Pages(batch.Id).Single(p=>p.CaptureId==first.CaptureId).RecognitionJson);
        JsonElement Papers(LocalQueue source,RemoteGroupSnapshot? snapshot=null) => JsonSerializer.SerializeToElement(
            OnlineWorkspace.BuildMergedScopePapers("stats",OnlineWorkspace.ScopeKeyForLocal(batch),source.Batches().ToArray(),
                snapshot,source.Pages,source.Root,[],"",0,true,false,"",0,"",[]));
        string Stage(JsonElement rows,string capture) => rows.EnumerateArray().Single(r=>r.GetProperty("front").GetProperty("id").GetString()==capture).GetProperty("stage_group").GetString()!;
        Check(Stage(Papers(queue),first.CaptureId)=="received" && Stage(Papers(queue),second.CaptureId)=="pending",
            "A statistics upload receipt was counted as a pending image.");
        queue.ApplyAdmissionReceipt("another-batch",[second.CaptureId],[],true);
        queue.ApplyAdmissionReceipt(batch.Id,[first.CaptureId],[],true);
        var reopened = new LocalQueue(queue.Root);
        var partial=Papers(reopened);
        Check(Stage(partial,first.CaptureId)=="uploaded" && Stage(partial,second.CaptureId)=="pending"
            && reopened.ExitPageCounts()==(1,0), "Admission leaked across captures or was lost on restart.");
        queue.PageReceived(second.CaptureId,true);
        Check(queue.ExitPageCounts()==(0,1),"Cloud review was counted as a missing upload.");
        queue.ApplyAdmissionReceipt(batch.Id,[first.CaptureId,second.CaptureId],[],true);
        queue.ApplyAdmissionReceipt(batch.Id,[first.CaptureId,second.CaptureId],[],true);
        var stale = new RemoteGroupSnapshot("stats",0,new Dictionary<string,RemoteBatchData>{
            [batch.Id]=new(JsonSerializer.SerializeToElement(new{id=batch.Id,status="front"}),[]) });
        var directory=JsonSerializer.SerializeToElement(OnlineWorkspace.BuildMergedGroupBatches("stats",queue.Batches().ToArray(),stale,queue.Pages,null,[],anonymous:true));
        Check(Papers(queue,stale).EnumerateArray().All(r=>r.GetProperty("stage_group").GetString()=="uploaded")
            && directory[0].GetProperty("pending_sheets").GetInt32()==0 && directory[0].GetProperty("confirmed_sheets").GetInt32()==2,
            "A stale server summary reset admitted statistics sheets.");
        using var controller=new DesktopController(reopened,selfTest:true);
        var pending=JsonSerializer.SerializeToElement(await controller.Invoke("pendingTasks",JsonSerializer.SerializeToElement(new{})));
        Check(pending.GetArrayLength()==0 && reopened.ExitPageCounts()==(0,0),"Finished statistics sheets remained in exit tasks.");
    }

    private static async Task CheckCaptureResume(string settingsRoot)
    {
        const string feederStop = "Simulated feeder skew";
        var queue = new LocalQueue(Path.Combine(settingsRoot, "resume"));
        var anchor = new BatchRow
        {
            Id = Guid.NewGuid().ToString(), LocalGroupId = Guid.NewGuid().ToString(),
            StatisticsGradeId = "grade", ProjectId = "project", GroupId = "card",
            TemplateId = "template", TemplateRevision = 3, ConfigSha256 = "config",
            ServerUrl = "https://resume.example/api/v1/", Label = "续扫测试", ExpectedCount = 4,
            Sides = 2, CaptureMode = "duplex", DuplexFirstSide = "back",
        };
        queue.AddBatch(anchor);
        queue.SaveDesktopBatch(anchor);
        // Small fixture images exercise durable capture while the resolution gate keeps recognition offline.
        using var back = new System.Drawing.Bitmap(48, 64);
        using var front = new System.Drawing.Bitmap(48, 64);
        front.SetPixel(10, 10, System.Drawing.Color.Black);
        using (var controller = new DesktopController(queue, selfTest: true))
        {
            try
            {
                var error = await controller.Capture(anchor, async receive =>
                {
                    await receive(back);
                    await receive(front);
                    await receive(back);
                    throw new IOException(feederStop);
                }, "auto", resumeInScope: true);
                Check(error == feederStop, "Feeder fault was not reported after saving the received pages.");
                var state=JsonSerializer.SerializeToElement(await controller.Invoke("state", JsonSerializer.SerializeToElement(new{})));
                var issue=state.GetProperty("capture_issue");
                Check(issue.GetProperty("message").GetString()==feederStop
                    && issue.GetProperty("scope_key").GetString()==OnlineWorkspace.ScopeKeyForLocal(anchor),
                    "The driver error did not remain visible in its scan batch.");
            }
            finally { await controller.Close(); }
        }
        var complete = queue.Pages(anchor.Id);
        var incomplete = queue.Batches().Single(batch => batch.Id != anchor.Id);
        var partial = queue.Pages(incomplete.Id).Single();
        Check(complete.Count == 2 && partial.Side == "back" && incomplete.Status == "frozen",
            "The completed sheet and the interrupted sheet did not retain separate records.");
        foreach (var page in complete) queue.PageUploaded(page.CaptureId, page.CaptureId);
        queue.BatchStatus(anchor.Id, "paired");
        var originalPages = complete.Append(partial).ToDictionary(page => page.CaptureId,
            page => (Page: page, Bytes: File.ReadAllBytes(page.Path)));

        using (var controller = new DesktopController(queue, selfTest: true))
        {
            try
            {
                var retryError = await controller.Capture(incomplete, _ => Task.FromException(new IOException(feederStop)),
                    "auto", resumeInScope: true);
                Check(retryError == feederStop && queue.Batches().Count == 2,
                    "A restart that received no image left an empty physical record.");
                foreach (var previous in queue.Batches().ToArray())
                {
                    var error = await controller.Capture(previous, async receive =>
                    {
                        await receive(back);
                        await receive(front);
                    }, "auto", resumeInScope: true);
                    Check(error is null, "The same logical batch could not resume from a prior physical record.");
                }
                var state=JsonSerializer.SerializeToElement(await controller.Invoke("state", JsonSerializer.SerializeToElement(new{})));
                Check(state.GetProperty("capture_issue").ValueKind==JsonValueKind.Null,
                    "A successful new capture kept the previous driver's error.");
            }
            finally { await controller.Close(); }
        }

        var batches = queue.Batches();
        Check(batches.Count == 4 && batches.All(batch =>
            OnlineWorkspace.ScopeKeyForLocal(batch) == OnlineWorkspace.ScopeKeyForLocal(anchor)
            && batch.TemplateId == anchor.TemplateId && batch.TemplateRevision == anchor.TemplateRevision
            && batch.ConfigSha256 == anchor.ConfigSha256 && batch.ExpectedCount == anchor.ExpectedCount
            && batch.DuplexFirstSide == anchor.DuplexFirstSide),
            "Resume changed the logical batch, grade, or saved capture configuration.");
        var pages = batches.SelectMany(batch => queue.Pages(batch.Id)).ToDictionary(page => page.CaptureId);
        var originalChecksums = complete.ToDictionary(page => page.Side, page => page.Sha256);
        Check(pages.Count == 7 && batches.Where(batch => batch.Id != anchor.Id && batch.Id != incomplete.Id).All(batch =>
        {
            var sheet = queue.Pages(batch.Id);
            return sheet.Count == 2 && sheet.All(page => page.Sequence == 1 && page.Sha256 == originalChecksums[page.Side]);
        }), "Rescanned images were discarded, mixed with another sheet, or given duplicate capture IDs.");
        foreach (var (id, previous) in originalPages)
        {
            var saved = pages[id];
            Check(saved.Path == previous.Page.Path && saved.Sha256 == previous.Page.Sha256
                && File.ReadAllBytes(saved.Path).SequenceEqual(previous.Bytes), "Resume changed an existing original image.");
        }
        Check(queue.Pages(anchor.Id).All(page => page.Status == "uploaded")
            && batches.Single(batch => batch.Id == anchor.Id).Status == "paired"
            && batches.Single(batch => batch.Id == incomplete.Id).Status == "frozen"
            && queue.Pages(incomplete.Id).Count == 1, "Resume changed the uploaded sheet or filled a historical missing face.");
    }

    private static async Task CheckDuplexOrderAndBatchStorage(string settingsRoot)
    {
        const string server = "https://order.example/api/v1/";
        var queue = new LocalQueue(Path.Combine(settingsRoot,"duplex-order"));
        var anchor = new BatchRow {
            Id = Guid.NewGuid().ToString(), LocalGroupId = Guid.NewGuid().ToString(),
            ServerUrl = server, GroupId = "group", ProjectId = "project", TemplateId = "template",
            TemplateRevision = 1, Sides = 2, CaptureMode = "duplex", DuplexFirstSide = "front",
            TemplateJson = """{"layout_version":3,"statistics_sheet":true,"candidate_length":0}"""
        };
        queue.AddBatch(anchor);
        queue.SaveDesktopBatch(anchor);
        using var front = new System.Drawing.Bitmap(48,64);
        using var back = new System.Drawing.Bitmap(48,64);
        front.SetPixel(5,5,System.Drawing.Color.Black);
        back.SetPixel(5,5,System.Drawing.Color.White);
        using var controller = new DesktopController(queue,selfTest:true);
        try
        {
            foreach (var first in new[]{"back","front"})
            {
                var current = queue.FindBatch(anchor.Id,server)!;
                DuplexOrder.BindCapture(current,first,startsNewSheet:true);
                var error = await controller.Capture(current, async receive => {
                    await receive(first=="front" ? front : back);
                    await receive(first=="front" ? back : front);
                },"auto",resumeInScope:true);
                Check(error is null,"A changed output order could not start a new physical sheet.");
            }
        }
        finally { await controller.Close(); }

        queue = new LocalQueue(queue.Root);
        var batches = queue.Batches(server,anchor.ProjectId);
        var original = batches.Single(b=>b.Id==anchor.Id);
        var resumed = batches.Single(b=>b.Id!=anchor.Id);
        Check(original.DuplexFirstSide=="back" && resumed.DuplexFirstSide=="front",
            "Resume rewrote a historical sheet or ignored the new output order.");
        var originalPages = queue.Pages(original.Id).ToDictionary(p=>p.Side);
        Check(originalPages.Count==2 && originalPages["front"].Sha256!=originalPages["back"].Sha256
            && queue.Pages(resumed.Id).Count==2 && queue.Pages(resumed.Id).All(p=>p.Sha256==originalPages[p.Side].Sha256),
            "Front and back were swapped between capture sessions.");
        foreach (var invalid in new[] { "", "front" })
        {
            bool refused = false;
            try { DuplexOrder.BindCapture(original,invalid,startsNewSheet:false); }
            catch(InvalidOperationException) { refused = true; }
            Check(refused,"An invalid order was allowed to change an existing physical unit.");
        }
        Check(ReferenceEquals(original.TemplateJson,resumed.TemplateJson) && resumed.TemplateJson==anchor.TemplateJson,
            "The shared template snapshot was lost or loaded more than once.");
        Check(queue.FindBatch(anchor.Id,server+"other")==null && queue.FindBatch(anchor.Id,server,project:"other")==null
            && queue.Batches(server,group:"other").Count==0 && queue.Batches(server,summaries:true).All(b=>b.TemplateJson=="{}"),
            "Batch lookup crossed scopes or fetched template bodies for summaries.");
        resumed.LocalPairsJson = """[{"candidate_number":"001"},{"candidate_number":"002"}]""";
        queue.SaveDesktopBatch(resumed);
        queue.BatchStatus(resumed.Id,"local_paired");
        Check(queue.HasPairedCandidate(original,"001") && queue.HasPairedCandidate(original,"002")
            && !queue.HasPairedCandidate(resumed,"001") && !queue.HasPairedCandidate(original,"003"),
            "Indexed candidate lookup lost a legacy number or matched its own batch.");
        queue.BatchStatus(resumed.Id,"frozen");
        Check(!queue.HasPairedCandidate(original,"001"),"A frozen batch counted as paired.");
    }

    private static async Task CheckStatisticsUnitPool(string settingsRoot)
    {
        const string server = "https://statistics.example/api/v1/";
        const string shared = "shared", single = "single", ordinary = "ordinary";
        const string junior = "junior", senior = "senior";
        var root = Path.Combine(settingsRoot, "statistics-units");
        var queue = new LocalQueue(root);
        var project = Guid.NewGuid().ToString();
        var partition = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Encoding.UTF8.GetBytes(server))).ToLowerInvariant();
        var packageDir = Path.Combine(root, "workspaces", partition, project);
        Directory.CreateDirectory(packageDir);
        File.WriteAllText(Path.Combine(root, "desktop-settings.json"), JsonSerializer.Serialize(new {server_url = server, project_id = project}));
        object Group(string id, bool statistics, params string[] grades) => new
        {
            id, name = id, subject_id = "subject", statistics_mode = statistics, grade_ids = grades, frozen = false,
            roster = Array.Empty<object>(), template = new {id = id + "-card", revision = 1, paper = "A4", sides = 1},
        };
        File.WriteAllText(Path.Combine(packageDir, "package.json"), JsonSerializer.Serialize(new
        {
            project = new { id = project, name = "统计批次验证" },
            groups = new[] {Group(shared, true, junior, senior), Group(single, true, junior), Group(ordinary, false, senior)},
        }));

        using var controller = new DesktopController(queue, selfTest: true);
        Task<object?> Create(string group, string? grade = null, string scope = "new") => controller.Invoke("createBatch",
            JsonSerializer.SerializeToElement(new {group_id = group, local_group_id = scope, statistics_grade_id = grade}));
        async Task ExpectRejection(string group, string grade, string scope = "new")
        {
            try { await Create(group, grade, scope); }
            catch (InvalidOperationException err) when (err.Message.Contains("年级", StringComparison.Ordinal)) { return; }
            throw new InvalidOperationException("An unsupported grade or mixed batch attribution was accepted.");
        }

        try
        {
            var untagged = JsonSerializer.SerializeToElement(await Create(shared));
            var tagged = JsonSerializer.SerializeToElement(await Create(shared, senior));
            var onlyGrade = JsonSerializer.SerializeToElement(await Create(single));
            Check(untagged.GetProperty("statistics_grade_id").GetString() == "" && tagged.GetProperty("statistics_grade_id").GetString() == senior,
                "A shared unit did not retain the optional grade selected for each batch.");
            Check(onlyGrade.GetProperty("statistics_grade_id").GetString() == junior, "A single-grade unit did not select its only grade by default.");
            await ExpectRejection(shared, "another-grade");
            await ExpectRejection(ordinary, senior);
            await ExpectRejection(shared, junior, tagged.GetProperty("local_group_id").GetString()!);

            var historicalScope = Guid.NewGuid().ToString();
            var historical = new BatchRow { Id = Guid.NewGuid().ToString(), LocalGroupId = historicalScope,
                GroupId = single, ProjectId = project, ServerUrl = server, TemplateId = "single-card", TemplateRevision = 1 };
            queue.AddBatch(historical);
            queue.SaveDesktopBatch(historical);
            var sibling = JsonSerializer.SerializeToElement(await Create(single, scope: historicalScope));
            Check(sibling.GetProperty("statistics_grade_id").GetString() == "", "Extending a historical untagged batch changed its grade attribution.");
            var taggedScope = tagged.GetProperty("local_group_id").GetString()!;
            var formerCollision = new BatchRow { Id = Guid.NewGuid().ToString(), LocalGroupId = taggedScope, StatisticsGradeId = junior,
                GroupId = shared, ProjectId = project, ServerUrl = server, TemplateId = "shared-card", TemplateRevision = 1 };
            queue.AddBatch(formerCollision);
            queue.SaveDesktopBatch(formerCollision);
            var state = JsonSerializer.SerializeToElement(await controller.Invoke("state", JsonSerializer.SerializeToElement(new {group_id = shared})));
            Check(state.GetProperty("capabilities").GetProperty("statistics_unit_pool").GetBoolean(), "The unit pool capability is missing.");
            var pool = state.GetProperty("group_batches_merged").EnumerateArray().ToArray();
            Check(pool.Length == 3 && pool.All(b => b.GetProperty("group_id").GetString() == shared)
                && pool.Select(b => b.GetProperty("statistics_grade_id").GetString()).ToHashSet().SetEquals(new[]{"", junior, senior}),
                "A shared unit lost an existing grade scope, lost an untagged batch, or included batches from another unit.");
        }
        finally { await controller.Close(); }
    }

    public static async Task Run(bool discover)
    {
        await CheckDeviceSelection();
        var path=System.IO.Path.Combine(AppContext.BaseDirectory,"NAPS2.Worker.exe");
        using(var stream=System.IO.File.OpenRead(path))
        using(var image=new PEReader(stream))Check(image.PEHeaders.CoffHeader.Machine==Machine.I386,"TWAIN worker must be x86.");
        var discovery=ScannerService.DiscoveryOptions(Driver.Twain);
        Check(discovery.Driver==Driver.Twain&&discovery.TwainOptions.Dsm==TwainDsm.New,"Discovery must use the 32-bit modern DSM.");
        var device=new ScanDevice(Driver.Twain,"self-test","self-test");
        foreach(var paper in new[]{"A3","A4"})
        foreach(var duplex in new[]{false,true})
        {
            var options=ScannerService.CaptureOptions(device,paper,true,duplex);
            Check(options.Dpi==300&&options.BitDepth==BitDepth.Grayscale,"TWAIN default exam capture must use 300 dpi grayscale.");
            var colorOptions=ScannerService.CaptureOptions(device,paper,true,duplex,new(Color:"color"));
            Check(colorOptions.BitDepth==BitDepth.Color,"Explicit color capture option was not applied.");
            Check(options.TwainOptions.Dsm==discovery.TwainOptions.Dsm&&options.TwainOptions.TransferMode==TwainTransferMode.Memory,"Capture and discovery must share the x86 DSM and memory transfer by default.");
            var nativeOptions=ScannerService.CaptureOptions(device,paper,true,duplex,new(TransferMode:"native"));
            Check(nativeOptions.TwainOptions.TransferMode==TwainTransferMode.Native,"Explicit native transfer fallback was not applied.");
            Check(!options.UseNativeUI&&!options.TwainOptions.ShowProgress&&!options.TwainOptions.IncludeWiaDevices,"Driver UI and WIA aliases must be disabled.");
            Check(options.PaperSource==(duplex?PaperSource.Duplex:PaperSource.Feeder),"Batch duplex selection was lost.");
            Check(options.PageSize==(paper=="A3"?PageSize.A3:PageSize.A4),"Batch paper size was lost.");
        }
        using(var buffer=new System.IO.MemoryStream())
        {
            using var original=new System.Drawing.Bitmap(32,32);
            original.Save(buffer,System.Drawing.Imaging.ImageFormat.Png);
            var bytes=buffer.ToArray();
            var temporary=System.IO.Path.Combine(System.IO.Path.GetTempPath(),"omp-png-copy-"+Guid.NewGuid()+".png");
            System.IO.File.WriteAllBytes(temporary,bytes);
            try
            {
                using var loaded=System.Drawing.Image.FromFile(temporary);loaded.Tag=new ScannerImageFile(temporary);
                using var output=new System.IO.MemoryStream();ScannerService.SaveImage(loaded,output);
                Check(output.ToArray().SequenceEqual(bytes),"Raw PNG preservation recompressed or changed the scan.");
            }
            finally{System.IO.File.Delete(temporary);}
        }
        var wia=ScannerService.CaptureOptions(new ScanDevice(Driver.Wia,"self-test","self-test"),"A4",true,false);
        Check(wia.Dpi==300,"WIA capture settings changed.");
        foreach(var dpi in new[]{150,200,300,600})
        foreach(var color in new[]{"bw","gray","color"})
        {
            var options=ScannerService.CaptureOptions(device,"A4",true,false,new(dpi,color));
            Check(options.Dpi==(dpi is 150 or 200 ? 300 : dpi),"Selected resolution was not forwarded to the driver.");
            Check(options.BitDepth==(color=="bw"?BitDepth.BlackAndWhite:color=="color"?BitDepth.Color:BitDepth.Grayscale),"Selected color mode was not forwarded to the driver.");
        }
        foreach(var invalid in new[]{new ScanCaptureSettings(72,"gray"),new ScanCaptureSettings(300,"invalid")})
        {
            var rejected=false;
            try{ScannerService.CaptureOptions(device,"A4",true,false,invalid);}catch(ArgumentException){rejected=true;}
            Check(rejected,"Invalid scan settings were accepted.");
        }
        var settingsRoot=System.IO.Path.Combine(System.IO.Path.GetTempPath(),"omp-scanner-preferences-"+Guid.NewGuid().ToString("N"));
        System.IO.Directory.CreateDirectory(settingsRoot);
        try
        {
            QueueRecoverySelfTest.Run(settingsRoot);
            await CheckDeviceCancellation(settingsRoot, ignoreStop: false);
            await CheckDeviceCancellation(settingsRoot, ignoreStop: true);
            await CheckDeviceOutputTimeout(settingsRoot);
            await CheckCaptureResume(settingsRoot);
            await CheckDuplexOrderAndBatchStorage(settingsRoot);
            await CheckReviewQueue(settingsRoot);
            await CheckStatisticsReceipts(settingsRoot);
            await CheckStatisticsUnitPool(settingsRoot);
            var oldStatisticsBatch = new BatchRow {
                Id = Guid.NewGuid().ToString(), ConfigSha256 = "statistics-old-hash",
                TemplateJson = "{\"candidate_length\":3,\"layout_version\":3}"
            };
            var statisticsGroup = JsonSerializer.SerializeToElement(new { config_sha256 = oldStatisticsBatch.ConfigSha256, statistics_mode = true });
            var wrongHash = JsonSerializer.SerializeToElement(new { config_sha256 = "different", statistics_mode = true });
            Check(!DesktopController.RefreshBatchStatisticsMode(oldStatisticsBatch, wrongHash), "Statistics metadata bypassed the saved hash.");
            var local = new LocalQueue(settingsRoot);
            local.AddBatch(oldStatisticsBatch);
            local.SaveDesktopBatch(oldStatisticsBatch);
            Check(DesktopController.RefreshBatchStatisticsMode(oldStatisticsBatch, statisticsGroup), "An old numbered statistics batch did not gain the recognition mode.");
            local.UpdateBatchStatisticsMode(oldStatisticsBatch);
            var upgraded = JsonSerializer.Deserialize<JsonElement>(new LocalQueue(settingsRoot).Batches().Single(b=>b.Id==oldStatisticsBatch.Id).TemplateJson);
            Check(upgraded.GetProperty("statistics_mode").GetBoolean() && upgraded.GetProperty("candidate_length").GetInt32()==3 && upgraded.GetProperty("layout_version").GetInt32()==3,
                "Statistics metadata update altered the original batch template geometry.");
            await CheckDiagnosticsOutbox(settingsRoot);
            var first="https://first.example/api/v1/";
            var second="https://second.example/api/v1/";
            System.IO.File.WriteAllText(System.IO.Path.Combine(settingsRoot,"desktop-settings.json"),JsonSerializer.Serialize(new{server_url=first,servers=new[]{first,second}}));
            System.IO.File.WriteAllText(System.IO.Path.Combine(settingsRoot,"scan-capture-settings.json"),JsonSerializer.Serialize(new { Dpi=200, Color="gray" }));
            using(var controller=new DesktopController(new LocalQueue(settingsRoot),selfTest:true))
            {
                Check(ClientUpdate.CompareVersions("0.1.18",true,"0.1.19").Comparison=="update_available","Numeric minor/patch bump was not detected.");
                Check(ClientUpdate.CompareVersions("0.1.9",true,"0.1.10").Comparison=="update_available","Multi-digit patch comparison failed.");
                Check(ClientUpdate.CompareVersions("0.1.18",true,"v0.1.18.0+abc").Comparison=="up_to_date","Equivalent version normalization failed.");
                Check(ClientUpdate.CompareVersions("0.1.19",true,"0.1.18").Comparison=="local_newer","Older server release was not distinguished.");
                Check(ClientUpdate.CompareVersions("0.1.18",true,"test").Comparison=="unconfirmed","Non-numeric manifest version was not marked unconfirmed.");
                Check(ClientUpdate.CompareVersions("0.1.18",false,null).Comparison=="unconfirmed","Unpublished release was not marked unconfirmed.");
                Check(controller.ScanSettings.Dpi==300,"Legacy resolution was not migrated to standard quality.");
                Check(controller.ScanSettings.Color=="gray","Legacy default scan settings must migrate to exam default grayscale mode.");
                Check(controller.ScanSettings.JpegQuality==90,"Legacy default scan settings must migrate to exam default JPEG quality 90.");
                Check(controller.ScanSettings.EffectiveStatisticsPreset is { Dpi: 300, Color: "gray", JpegQuality: 60 },
                    "Statistics preset must default to 300 DPI grayscale Q60.");
                await controller.Invoke("scanSettings",JsonSerializer.SerializeToElement(new{jpeg_quality=90}));
                await controller.Invoke("setDefaultServer",JsonSerializer.SerializeToElement(new{server_url=second}));
                var state=JsonSerializer.SerializeToElement(await controller.Invoke("state",JsonSerializer.SerializeToElement(new{})));
                Check(state.GetProperty("capabilities").GetProperty("update_check").GetBoolean(),"Update check capability flag was missing.");
                Check(state.GetProperty("client_update").GetProperty("variant").GetString() == "webview2","Client variant was not reported.");
                Check(state.GetProperty("client_update").GetProperty("local_version").GetString()?.Length>0,"Client version was not reported.");
                Check(state.GetProperty("client_update").GetProperty("comparison").GetString()=="not_checked","Initial update comparison was unexpected.");
                var checkResult=JsonSerializer.SerializeToElement(await controller.Invoke("checkUpdate",JsonSerializer.SerializeToElement(new{manual=true})));
                Check(!checkResult.GetProperty("started").GetBoolean()&&checkResult.GetProperty("offline").GetBoolean(),"Disconnected checkUpdate did not immediately return offline status.");
                Check(state.GetProperty("default_server_url").GetString()==second,"Default server was not saved.");
                Check(controller.Server==first&&!state.GetProperty("session_open").GetBoolean(),"Saving a default server changed the active connection.");
                await controller.Invoke("scanSettings",JsonSerializer.SerializeToElement(new{dpi=600,color="gray"}));
                Check(controller.ScanSettings.JpegQuality==90,"A DPI-only update reset the JPEG preference.");
                try
                {
                    await controller.Invoke("scanSettings",JsonSerializer.SerializeToElement(new{jpeg_quality=70}));
                    throw new InvalidOperationException("Unsupported JPEG quality was accepted.");
                }
                catch(ArgumentException) { }
                await controller.Close();
            }
            using(var restarted=new DesktopController(new LocalQueue(settingsRoot),selfTest:true))
            {
                var state=JsonSerializer.SerializeToElement(await restarted.Invoke("state",JsonSerializer.SerializeToElement(new{})));
                Check(state.GetProperty("default_server_url").GetString()==second,"Restart lost the default server.");
                Check(restarted.ScanSettings.Dpi==600,"Restart lost high quality settings.");
                Check(state.GetProperty("scan_settings").GetProperty("jpeg_quality").GetInt32()==90,"Restart lost the JPEG preference.");
                Check(!state.GetProperty("session_open").GetBoolean(),"Restart bypassed server selection.");
                await restarted.Close();
            }
            var queue = new LocalQueue(settingsRoot);
            var batch = new BatchRow { Id=Guid.NewGuid().ToString(), ServerUrl=first, ProjectId="project",
                GroupId="group", TemplateId="template", Paper="A4", Sides=1 };
            queue.AddBatch(batch);
            queue.SaveDesktopBatch(batch);
            using var bitmap = new System.Drawing.Bitmap(50,50);
            var captured = queue.AddPage(batch,"front",bitmap,deferInspection:true,jpegQuality:60);
            var legacy = queue.AddPage(batch,"front",bitmap,deferInspection:true);
            using(var db = new Microsoft.Data.Sqlite.SqliteConnection("Data Source=" + System.IO.Path.Combine(settingsRoot,"queue.sqlite3")))
            {
                db.Open();
                using var cmd=db.CreateCommand();
                cmd.CommandText="UPDATE pages SET jpeg_quality=NULL WHERE capture_id=$id";
                cmd.Parameters.AddWithValue("$id",legacy.CaptureId);cmd.ExecuteNonQuery();
            }
            var page = queue.Pages(batch.Id).Single(p=>p.CaptureId==captured.CaptureId);
            Check(page.JpegQuality==60 && !page.LegacyJpeg,"Per-page JPEG setting was not preserved.");
            Check(queue.Pages(batch.Id).Any(p=>p.LegacyJpeg && p.JpegQuality==80),"Old queue pages must retain JPEG 80.");
            var normalized = new string('a',64);
            var jpeg = new string('b',64);
            queue.PageRecognized(page.CaptureId,JsonSerializer.Serialize(new { normalized_sha256=normalized }));
            page=queue.Pages(batch.Id).Single(p=>p.CaptureId==captured.CaptureId);
            queue.PinUpload(page,normalized,jpeg);
            Check(queue.Pages(batch.Id).Single(p=>p.CaptureId==page.CaptureId).UploadSha256==jpeg,"Prepared JPEG digest was not durable.");
            bool refused=false;
            try {queue.PinUpload(page,normalized,new string('c',64));}catch(System.IO.InvalidDataException){refused=true;}
            Check(refused,"A second encoding changed a pinned upload digest.");
            var folder=System.IO.Path.Combine(settingsRoot,"processed",page.CaptureId);
            System.IO.Directory.CreateDirectory(folder);
            bitmap.Save(System.IO.Path.Combine(folder,"normalized.png"),System.Drawing.Imaging.ImageFormat.Png);
            Check(queue.LatestJpegSample(first,"project","group","template",batch.Id)?.CaptureId==page.CaptureId,"Current template's sample was not found.");
            Check(queue.LatestJpegSample(second,"project","group","template",batch.Id)==null,"Another server's sample leaked across scopes.");
            var receipt = new Dictionary<string, string> { [page.CaptureId] = jpeg };
            queue.PageUploaded(page.CaptureId, page.CaptureId);
            queue.PageUploaded(legacy.CaptureId, legacy.CaptureId);
            queue.ReleaseConfirmedRosImages(batch.Id, receipt);
            Check(File.Exists(page.Path), "Upload without admission removed the original.");
            queue.ApplyAdmissionReceipt(batch.Id, [page.CaptureId, legacy.CaptureId], [], true);
            queue.ReleaseConfirmedRosImages(batch.Id, new Dictionary<string, string> { [page.CaptureId] = normalized });
            Check(File.Exists(page.Path) && Directory.Exists(folder), "Mismatched JPEG receipt removed local files.");
            using (File.Open(page.Path, FileMode.Open, FileAccess.Read, FileShare.None))
                queue.ReleaseConfirmedRosImages(batch.Id, receipt);
            Check(File.Exists(page.Path), "A locked file unexpectedly disappeared.");
            queue = new LocalQueue(settingsRoot);
            queue.ReleaseConfirmedRosImages(batch.Id, receipt);
            Check(!File.Exists(page.Path) && !Directory.Exists(folder) && File.Exists(legacy.Path)
                && queue.Pages(batch.Id).All(p => p.Admitted), "ROS cleanup touched unmarked files or lost the admission record.");
            CheckQualityCornerFallback();
            await CheckSpoolWriteFailureAndRecovery(settingsRoot);
            await CheckCaptureCapacity(settingsRoot);
        }
        finally{Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();System.IO.Directory.Delete(settingsRoot,true);}
        int? count=null;
        if(discover){using var scanner=new ScannerService();count=(await scanner.Devices(Driver.Twain)).Count;}
        Console.WriteLine(JsonSerializer.Serialize(new{worker_arch="x86",dsm="New",transfer="Memory",dpi=300,bit_depth="24-bit color (exam default)",discovery_executed=discover,devices=count}));
    }

    private static void CheckQualityCornerFallback()
    {
        var opts = new QualityOptions(CheckQr: false, CheckCorners: true, CheckSharpness: false, MinDpi: 100);
        var batch = new BatchRow { Id = "corner-test", ServerUrl = "https://local.test/api/v1/", GroupId = "g", Paper = "A3", Sides = 2, TemplateId = "t", TemplateRevision = 1 };
        const int ppm = 6; // 2520x1782 (~152 DPI)
        int w = 420 * ppm, h = 297 * ppm, half = 2 * ppm;

        System.Drawing.Bitmap MakeBase()
        {
            var bmp = new System.Drawing.Bitmap(w, h, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
            using var g = System.Drawing.Graphics.FromImage(bmp);
            g.Clear(System.Drawing.Color.FromArgb(253, 253, 253));
            using var dark = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(20, 20, 20));
            foreach (var (cxMm, cyMm) in new[] { (7, 7), (413, 7), (413, 290), (7, 290) })
                g.FillRectangle(dark, cxMm * ppm - half, cyMm * ppm - half, half * 2, half * 2);
            return bmp;
        }

        // 1. Clean sheet passes Pass 1.
        using (var clean = MakeBase())
        {
            var rep = QualityInspector.Inspect(clean, batch, "front", opts);
            Check(rep.Passed && rep.Corners == 4, "Clean A3 corner check failed: " + rep.Summary);
        }

        // 2. Faded (gray=128) + internal paper-white pinholes (~60% solidity) on TL passes Pass 2.
        using (var faded = MakeBase())
        {
            var rng = new Random(42);
            int cx = 7 * ppm, cy = 7 * ppm;
            for (int y = cy - half; y < cy + half; y++)
                for (int x = cx - half; x < cx + half; x++)
                    faded.SetPixel(x, y, rng.NextDouble() < 0.36
                        ? System.Drawing.Color.FromArgb(252, 252, 252)
                        : System.Drawing.Color.FromArgb(128, 128, 128));
            var rep = QualityInspector.Inspect(faded, batch, "front", opts);
            Check(rep.Passed && rep.Corners == 4, "Faded+pinholed corner check failed: " + rep.Summary);
        }

        // 3. Outer paper-edge slight shift on TL passes Pass 2.
        using (var shifted = MakeBase())
        {
            using (var g = System.Drawing.Graphics.FromImage(shifted))
            {
                using var white = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(253, 253, 253));
                using var dark = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(25, 25, 25));
                g.FillRectangle(white, 0, 0, 15 * ppm, 15 * ppm);
                g.FillRectangle(dark, 0, 0, half * 2, half * 2);
            }
            var rep = QualityInspector.Inspect(shifted, batch, "front", opts);
            Check(rep.Passed && rep.Corners == 4, "Outer-edge shifted corner check failed: " + rep.Summary);
        }

        // 4. Truly missing TR corner is reliably rejected with missing corner diagnostic.
        using (var missing = MakeBase())
        {
            using (var g = System.Drawing.Graphics.FromImage(missing))
            {
                using var white = new System.Drawing.SolidBrush(System.Drawing.Color.FromArgb(253, 253, 253));
                g.FillRectangle(white, (413 - 6) * ppm, 0, 12 * ppm, 15 * ppm);
            }
            var rep = QualityInspector.Inspect(missing, batch, "front", opts);
            Check(!rep.Passed && rep.Corners == 3 && rep.Issues.Contains("missing_markers") && rep.Summary.Contains("TR"),
                "Missing TR corner was not reliably rejected with TR diagnostic: " + rep.Summary);
        }
    }

    private static async Task CheckCaptureCapacity(string settingsRoot)
    {
        var root = Path.Combine(settingsRoot, "capacity-pause");
        var queue = new LocalQueue(root);
        var anchor = new BatchRow
        {
            Id = Guid.NewGuid().ToString(), GroupId = "capacity", ProjectId = "capacity",
            LocalGroupId = OnlineWorkspace.PoolScopeKey("capacity"), Sides = 2,
            CaptureMode = "duplex", BackOrder = "same", DuplexFirstSide = "front",
            TemplateJson = """{"layout_version":3,"sides":2}""",
        };
        queue.AddBatch(anchor);
        queue.SaveDesktopBatch(anchor);
        var spool = Path.Combine(root, "spool", Guid.NewGuid().ToString("N"));
        var shas = new List<string>();
        string WritePage(int ordinal)
        {
            using var bitmap = new Bitmap(48, 64);
            bitmap.SetPixel(ordinal, ordinal, Color.Blue);
            var path = Path.Combine(spool, $"{ordinal:D6}_{Guid.NewGuid():N}.png");
            bitmap.Save(path, System.Drawing.Imaging.ImageFormat.Png);
            shas.Add(Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(File.ReadAllBytes(path))));
            return path;
        }
        using (var controller = new DesktopController(queue, selfTest: true))
        {
            var result = await controller.CaptureSpoolStreamAsync(anchor, new ScanCaptureSettings(), "auto",
                resumeInScope: true, spool, async (onPage, stop) =>
                {
                    await onPage(WritePage(1));
                    Check(!stop.IsCancellationRequested, "Capacity interrupted the first half of a duplex sheet.");
                    await onPage(WritePage(2));
                    Check(stop.IsCancellationRequested, "Full queue did not signal the feeder.");
                    await onPage(WritePage(3));
                    WritePage(4); // Simulate a completed plugin file with no final acknowledgement.
                    return false;
                }, pendingByteLimit: 1).WaitAsync(TimeSpan.FromSeconds(10));
            Check(result is null && !Directory.Exists(spool), "Completed trailing files did not drain to the queue.");
            await controller.Close();
        }
        queue = new LocalQueue(root);
        const long testLimit = 1;
        Check(queue.ReadCaptureCapacity().PauseReason(false, testLimit) is not null, "Restart forgot the existing backlog.");
        var batches = queue.Batches().ToArray();
        var pages = batches.SelectMany(b => queue.Pages(b.Id)).ToArray();
        Check(batches.Length == 2 && pages.Length == 4 && shas.ToHashSet().SetEquals(pages.Select(p => p.Sha256)),
            "Capacity stop lost or duplicated image bytes.");
        Check(pages.All(p => File.Exists(p.Path)), "A capacity stop deleted an original image.");
        foreach (var batch in batches)
        {
            var faces = queue.Pages(batch.Id);
            foreach (var page in faces) queue.PageUploaded(page.CaptureId, page.CaptureId);
            Check(queue.ReadCaptureCapacity().PauseReason(false, testLimit) is not null, "Upload alone released an unconfirmed page.");
            queue.ApplyAdmissionReceipt(batch.Id, faces.Select(p => p.CaptureId), [], true);
        }
        Check(queue.ReadCaptureCapacity().PauseReason(false, testLimit) is null && pages.All(p => File.Exists(p.Path)),
            "Admission did not reopen the queue or deleted files outside ROS cleanup.");
        Check(new CaptureCapacity(1, 160 * CaptureCapacity.MiB, 8 * CaptureCapacity.MiB * 1024)
              .PauseReason(true, testLimit + 1) is null, "Back-face completion was blocked by its own reserve.");
    }

    private static async Task CheckSpoolWriteFailureAndRecovery(string settingsRoot)
    {
        static (string Path, string Sha256) WriteSpoolPage(string spoolDir, int ordinal)
        {
            var fileName = $"{ordinal:D6}_{Guid.NewGuid():N}.png";
            var fullPath = Path.Combine(spoolDir, fileName);
            using var bmp = new System.Drawing.Bitmap(48, 64, System.Drawing.Imaging.PixelFormat.Format24bppRgb);
            bmp.SetPixel(ordinal % 48, (ordinal / 48) % 64, System.Drawing.Color.FromArgb(10 + (ordinal * 5) % 200, 30, 60));
            bmp.Save(fullPath, System.Drawing.Imaging.ImageFormat.Png);
            using var stream = File.OpenRead(fullPath);
            var sha = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(stream)).ToLowerInvariant();
            return (fullPath, sha);
        }

        // Case A: Write failure on page 3 while fast producer tries to push 40 pages (> 32 bounded channel).
        // Must cancel promptly without deadlock, keep every un-ingested spool file on disk, and recover all on restart.
        {
            var root = Path.Combine(settingsRoot, "spool-fail-backpressure");
            var queue = new LocalQueue(root);
            const string server = "https://spool-a.example/api/v1/";
            var anchor = new BatchRow
            {
                Id = Guid.NewGuid().ToString(),
                LocalGroupId = OnlineWorkspace.PoolScopeKey("card-a"),
                ServerUrl = server,
                ProjectId = "proj-a",
                GroupId = "card-a",
                TemplateId = "tpl-a",
                TemplateRevision = 1,
                ConfigSha256 = "cfg-a",
                Paper = "A3",
                Sides = 2,
                CaptureMode = "duplex",
                DuplexFirstSide = "front",
                BackOrder = "same",
                Label = "写盘故障验证A",
                TemplateJson = """{"layout_version":3,"sides":2}""",
            };
            queue.AddBatch(anchor);
            queue.SaveDesktopBatch(anchor);

            var spoolDir = Path.Combine(root, "spool", Guid.NewGuid().ToString("N"));
            var expectedShas = new List<string>();
            var ingestCalls = 0;
            var producerCancelled = false;

            using (var controller = new DesktopController(queue, selfTest: true))
            {
                try
                {
                    var runTask = controller.CaptureSpoolStreamAsync(
                        anchor,
                        new ScanCaptureSettings(),
                        "auto",
                        resumeInScope: true,
                        spoolDir,
                        async (onPageFile, stopToken) =>
                        {
                            for (var i = 1; i <= 40; i++)
                            {
                                if (stopToken.IsCancellationRequested)
                                {
                                    producerCancelled = true;
                                    return false;
                                }
                                var (path, sha) = WriteSpoolPage(spoolDir, i);
                                expectedShas.Add(sha);
                                try
                                {
                                    await onPageFile(path).ConfigureAwait(false);
                                }
                                catch (OperationCanceledException)
                                {
                                    producerCancelled = true;
                                    return false;
                                }
                            }
                            return true;
                        },
                        ingestFile: (session, side, path, defer, quality) =>
                        {
                            var n = Interlocked.Increment(ref ingestCalls);
                            if (n >= 3) throw new IOException("Simulated disk full");
                            return queue.AddPageFromFile(session, side, path, defer, quality);
                        });

                    var error = await runTask.WaitAsync(TimeSpan.FromSeconds(5));
                    Check(error is not null && error.Contains("Simulated disk full", StringComparison.Ordinal),
                        "Disk write failure was not surfaced to capture caller: " + (error ?? "<null>"));
                    Check(producerCancelled && expectedShas.Count < 40,
                        $"Producer did not stop promptly on ingest write failure (emitted {expectedShas.Count}/40).");
                    Check(Directory.Exists(spoolDir) && File.Exists(Path.Combine(spoolDir, "spool-session.json")),
                        "Spool directory or manifest was prematurely deleted after write failure.");
                    var remainingFiles = Directory.GetFiles(spoolDir, "*.png");
                    Check(remainingFiles.Length == expectedShas.Count - 2,
                        $"Expected {expectedShas.Count - 2} preserved spool PNGs, found {remainingFiles.Length}.");
                }
                finally
                {
                    await controller.Close();
                }
            }

            // Simulate full application restart: constructor must auto-recover all preserved spool files cleanly.
            var reopenedQueue = new LocalQueue(root);
            using (var restarted = new DesktopController(reopenedQueue, selfTest: true))
            {
                try
                {
                    Check(!Directory.Exists(spoolDir), "Recovered spool directory was not cleaned up after all images were ingested.");
                    var batches = reopenedQueue.Batches(server, "proj-a").OrderBy(b => b.CreatedAt).ToArray();
                    var recoveredPages = batches.SelectMany(b => reopenedQueue.Pages(b.Id)).ToArray();
                    Check(recoveredPages.Length == expectedShas.Count,
                        $"Restart recovery lost pages: expected {expectedShas.Count}, got {recoveredPages.Length}.");
                    var recoveredShas = recoveredPages.Select(p => p.Sha256).ToHashSet(StringComparer.Ordinal);
                    Check(expectedShas.All(sha => recoveredShas.Contains(sha)),
                        "Restart recovery altered or missed one or more spooled page checksums.");
                    Check(recoveredPages.All(p => File.Exists(p.Path)),
                        "One or more recovered page files do not exist in queue storage.");
                }
                finally
                {
                    await restarted.Close();
                }
            }
        }

        // Case B: Mid-duplex write failure on page 2 (back face of sheet 1).
        // Sheet 1 must stay open while back face remains in spool; restart completes sheet 1 with exact front+back pairing.
        {
            var root = Path.Combine(settingsRoot, "spool-fail-mid-duplex");
            var queue = new LocalQueue(root);
            const string server = "https://spool-b.example/api/v1/";
            var anchor = new BatchRow
            {
                Id = Guid.NewGuid().ToString(),
                LocalGroupId = OnlineWorkspace.PoolScopeKey("card-b"),
                ServerUrl = server,
                ProjectId = "proj-b",
                GroupId = "card-b",
                TemplateId = "tpl-b",
                TemplateRevision = 1,
                ConfigSha256 = "cfg-b",
                Paper = "A3",
                Sides = 2,
                CaptureMode = "duplex",
                DuplexFirstSide = "front",
                BackOrder = "same",
                Label = "写盘故障验证B",
                TemplateJson = """{"layout_version":3,"sides":2}""",
            };
            queue.AddBatch(anchor);
            queue.SaveDesktopBatch(anchor);

            var spoolDir = Path.Combine(root, "spool", Guid.NewGuid().ToString("N"));
            var shas = new List<string>();
            var calls = 0;

            using (var controller = new DesktopController(queue, selfTest: true))
            {
                try
                {
                    var err = await controller.CaptureSpoolStreamAsync(
                        anchor,
                        new ScanCaptureSettings(),
                        "auto",
                        resumeInScope: true,
                        spoolDir,
                        async (onPageFile, stopToken) =>
                        {
                            for (var i = 1; i <= 4; i++)
                            {
                                var (path, sha) = WriteSpoolPage(spoolDir, i);
                                shas.Add(sha);
                                await onPageFile(path).ConfigureAwait(false);
                            }
                            return true;
                        },
                        ingestFile: (session, side, path, defer, quality) =>
                        {
                            var n = Interlocked.Increment(ref calls);
                            if (n == 2) throw new IOException("Simulated mid-duplex move error");
                            return queue.AddPageFromFile(session, side, path, defer, quality);
                        }).WaitAsync(TimeSpan.FromSeconds(5));

                    Check(err is not null && err.Contains("Simulated mid-duplex move error", StringComparison.Ordinal),
                        "Mid-duplex write error was not reported.");
                    var savedAnchor = queue.FindBatch(anchor.Id, server)!;
                    Check(savedAnchor.Error != "双面缺页，请核对原图" && queue.Pages(anchor.Id).Count == 1,
                        "Mid-duplex failure prematurely marked sheet 1 incomplete instead of awaiting spool recovery.");
                }
                finally
                {
                    await controller.Close();
                }
            }

            var reopenedQueue = new LocalQueue(root);
            using (var restarted = new DesktopController(reopenedQueue, selfTest: true))
            {
                try
                {
                    Check(!Directory.Exists(spoolDir), "Mid-duplex spool directory was not removed after full recovery.");
                    var sheet1Pages = reopenedQueue.Pages(anchor.Id);
                    Check(sheet1Pages.Count == 2
                        && sheet1Pages.Any(p => p.Side == "front" && p.Sha256 == shas[0])
                        && sheet1Pages.Any(p => p.Side == "back" && p.Sha256 == shas[1]),
                        "Restart recovery did not pair recovered back face into sheet 1.");
                    var totalPages = reopenedQueue.Batches(server, "proj-b").SelectMany(b => reopenedQueue.Pages(b.Id)).ToArray();
                    Check(totalPages.Length == shas.Count && shas.All(s => totalPages.Any(p => p.Sha256 == s)),
                        "Mid-duplex restart recovery lost pages.");
                }
                finally
                {
                    await restarted.Close();
                }
            }
        }
    }
}
