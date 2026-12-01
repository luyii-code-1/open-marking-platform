using System.IO;
using System.Reflection.PortableExecutable;
using System.Text;
using System.Text.Json;
using NAPS2.Images;
using NAPS2.Scan;

namespace OMP.Scanner;

internal static class ScannerBridgeSelfTest
{
    private const int FixturePageCount = 7;
    internal const string FixtureArgument = "--scan-bridge-fixture";

    private static void Check(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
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
        }, cancel.Token, gracefulStop: true, executableArgument: FixtureArgument);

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

    public static async Task Run(bool discover)
    {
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
            Check(options.Dpi==300&&options.BitDepth==BitDepth.Grayscale,"TWAIN capture must use 300 dpi grayscale.");
            Check(options.TwainOptions.Dsm==discovery.TwainOptions.Dsm&&options.TwainOptions.TransferMode==TwainTransferMode.Native,"Capture and discovery must share the x86 DSM and native transfer.");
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
            await CheckDeviceCancellation(settingsRoot, ignoreStop: false);
            await CheckDeviceCancellation(settingsRoot, ignoreStop: true);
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
                Check(controller.ScanSettings.JpegQuality==80,"Legacy scan settings must use JPEG quality 80.");
                await controller.Invoke("scanSettings",JsonSerializer.SerializeToElement(new{jpeg_quality=90}));
                await controller.Invoke("setDefaultServer",JsonSerializer.SerializeToElement(new{server_url=second}));
                var state=JsonSerializer.SerializeToElement(await controller.Invoke("state",JsonSerializer.SerializeToElement(new{})));
                Check(state.GetProperty("capabilities").GetProperty("update_check").GetBoolean(),"Update check capability flag was missing.");
                Check(state.GetProperty("client_update").GetProperty("variant").GetString() is "webview2" or "electron","Client variant was not reported.");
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
        }
        finally{Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();System.IO.Directory.Delete(settingsRoot,true);}
        await PluginMarketSelfTest.Run();
        int? count=null;
        if(discover){using var scanner=new ScannerService();count=(await scanner.Devices(Driver.Twain)).Count;}
        Console.WriteLine(JsonSerializer.Serialize(new{worker_arch="x86",dsm="New",transfer="Native",dpi=300,bit_depth="8-bit grayscale",discovery_executed=discover,devices=count}));
    }
}
