using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading.Channels;
using NAPS2.Scan;
using NAPS2.Scan.Exceptions;

namespace OMP.Scanner;

internal static class DevicePlugin
{
    public const string Protocol="omp-device-1";
    private const string ContinueScan = "{\"continue\":true}";
    private const string StopScan = "{\"continue\":false}";
    private static readonly TimeSpan FirstPageTimeout = TimeSpan.FromSeconds(90);
    private static readonly TimeSpan InterPageTimeout = TimeSpan.FromSeconds(60);

    internal static async Task<ScanDevice> ResolveCaptureDevice(Driver driver, string? id, Func<Driver, Task<List<ScanDevice>>> findDevices)
    {
        if (string.IsNullOrWhiteSpace(id)) throw new DeviceNotFoundException();
        // The TWAIN source is resolved by ID when it opens. A second discovery would create a separate DSM session.
        if (driver == Driver.Twain) return new ScanDevice(driver, id, id);
        return (await findDevices(driver)).FirstOrDefault(device => device.ID == id) ?? throw new DeviceNotFoundException();
    }

    internal static string DescribeDeviceError(Exception error) => error switch
    {
        DeviceNotFoundException => "未找到选中的扫描仪。请检查连接并重新查找设备。",
        DeviceOfflineException => "扫描仪未连接或处于离线状态。请检查电源与连接后重试。",
        DeviceCommunicationException => "与扫描仪的连接已中断。请检查连接后在原批次续扫。",
        DevicePaperJamException => "扫描仪报告卡纸。请按设备面板提示处理后在原批次续扫。",
        AlreadyHandledDriverException => "扫描驱动报告错误。请检查设备面板、进纸和连接后重试。",
        _ => error.Message,
    };

    public static async Task<int> Serve()
    {
        Console.InputEncoding=new UTF8Encoding(false);Console.OutputEncoding=new UTF8Encoding(false);
        void Emit(object data){Console.WriteLine(JsonSerializer.Serialize(data));Console.Out.Flush();}
        try
        {
            using var job=JsonDocument.Parse(await Console.In.ReadLineAsync()??"");
            var r=job.RootElement;
            if(r.GetProperty("protocol").GetString()!=Protocol)throw new InvalidDataException("设备协议版本不匹配");
            using var scanner=new ScannerService();
            var driver=Enum.Parse<Driver>(r.GetProperty("driver").GetString()!,true);
            if(r.GetProperty("command").GetString()=="devices")
            {
                var devices = await scanner.Devices(driver);
                Emit(new{type="devices",devices=devices.Select(d=>new{id=d.ID,name=d.Name})});
            }
            else
            {
                var device = await ResolveCaptureDevice(driver, r.GetProperty("device_id").GetString(), scanner.Devices);
                var folder=r.GetProperty("directory").GetString()!;
                var duplex=r.GetProperty("duplex").GetBoolean();
                var feeder=await scanner.UseFeeder(device,duplex);
                using var stop = new CancellationTokenSource();
                var acknowledgements = Channel.CreateUnbounded<bool>(new UnboundedChannelOptions { SingleReader = true, SingleWriter = true });
                // Read control messages even while the driver is waiting for its next page.
                _ = Task.Run(async () =>
                {
                    try
                    {
                        while (Console.ReadLine() == ContinueScan) acknowledgements.Writer.TryWrite(true);
                    }
                    catch (IOException) { }
                    finally
                    {
                        try { await stop.CancelAsync(); }
                        catch (ObjectDisposedException) { }
                    }
                });
                try
                {
                    await scanner.Acquire(device,r.GetProperty("paper").GetString()!,feeder,async image=>{
                        if (stop.IsCancellationRequested) return;
                        var name=Guid.NewGuid().ToString("N")+".png";
                        using(var output=File.Create(Path.Combine(folder,name)))ScannerService.SaveImage(image,output);
                        Emit(new{type="page",file=name});
                        try { await acknowledgements.Reader.ReadAsync(stop.Token); }
                        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
                    },stop.Token,duplex,new ScanCaptureSettings(r.GetProperty("dpi").GetInt32(),r.GetProperty("color").GetString()!));
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            }
            Emit(new{type="done"});return 0;
        }
        catch(Exception error){Emit(new{type="error",message=DescribeDeviceError(error)});return 1;}
    }

    public static async Task Run(string? executable,object request,Func<JsonElement,Task> handle,CancellationToken cancel,
        bool gracefulStop = false, string? executableArgument = null, TimeSpan? outputTimeout = null, TimeSpan? firstPageTimeout = null)
    {
        var marketPackage = executable?.EndsWith(".b64", StringComparison.OrdinalIgnoreCase) == true;
        var info=new ProcessStartInfo(marketPackage ? Environment.ProcessPath! : executable??Environment.ProcessPath!){UseShellExecute=false,RedirectStandardInput=true,RedirectStandardOutput=true,
            StandardInputEncoding=new UTF8Encoding(false),StandardOutputEncoding=Encoding.UTF8,CreateNoWindow=true};
        if(marketPackage){info.ArgumentList.Add("--market-plugin");info.ArgumentList.Add(executable!);}
        else if(executable==null)info.ArgumentList.Add("--device-plugin");
        if(executableArgument is not null)info.ArgumentList.Add(executableArgument);
        cancel.ThrowIfCancellationRequested();
        using var process=Process.Start(info)??throw new IOException("设备插件启动失败");
        using var inputGate = new SemaphoreSlim(1);
        async Task Send(string message, CancellationToken token)
        {
            await inputGate.WaitAsync(token).ConfigureAwait(false);
            try { await process.StandardInput.WriteLineAsync(message.AsMemory(), token).ConfigureAwait(false); }
            finally { inputGate.Release(); }
        }
        async Task<bool> WaitForExit(TimeSpan timeout)
        {
            using var deadline = new CancellationTokenSource(timeout);
            try { await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false); return true; }
            catch (OperationCanceledException) { return false; }
        }
        async Task<bool> StopProcess()
        {
            if (gracefulStop)
            {
                using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                try
                {
                    if (!process.HasExited) await Send(StopScan, deadline.Token).ConfigureAwait(false);
                    await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false);
                    if (process.ExitCode == 0) return true;
                }
                catch (Exception error) when (error is IOException or OperationCanceledException or InvalidOperationException) { }
            }
            try { if (!process.HasExited) process.Kill(entireProcessTree: true); }
            catch (InvalidOperationException) when (process.HasExited) { }
            if (!await WaitForExit(TimeSpan.FromSeconds(3)).ConfigureAwait(false))
                throw new IOException("扫描设备进程未退出，请用扫描仪上的停止键停止进纸。");
            return false;
        }
        var receivedAnyPage = false;
        async Task<string?> ReadDeviceMessage()
        {
            var effectiveTimeout = receivedAnyPage ? outputTimeout : (firstPageTimeout ?? outputTimeout);
            if (effectiveTimeout is not TimeSpan timeout)
                return await process.StandardOutput.ReadLineAsync(cancel).ConfigureAwait(false);
            using var waiting = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            waiting.CancelAfter(timeout);
            try { return await process.StandardOutput.ReadLineAsync(waiting.Token).ConfigureAwait(false); }
            catch (OperationCanceledException) when (!cancel.IsCancellationRequested)
            {
                var detail = receivedAnyPage
                    ? "页间长时间未收到新扫描页，已结束本次采集并完整保留已落盘页面。请检查扫描仪是否停纸或卡纸，处理后回到原批次续扫。"
                    : "等待扫描仪首张出图超时，已安全结束本次采集。请确认扫描仪已就绪并放好纸张（若使用 600 DPI 较慢可改用 300 DPI 灰度后重试）。";
                throw new IOException(detail);
            }
        }
        var shutdown = new Lazy<Task<bool>>(() => Task.Run(StopProcess));
        using var registration = cancel.Register(() => { _ = shutdown.Value; });
        var completed = false;
        try
        {
            await Send(JsonSerializer.Serialize(request), cancel).ConfigureAwait(false);
            while(await ReadDeviceMessage().ConfigureAwait(false) is string line)
            {
                using var doc=JsonDocument.Parse(line);
                var msg=doc.RootElement;var type=msg.GetProperty("type").GetString();
                if (type == "error")
                {
                    var message = msg.TryGetProperty("message", out var detail) && detail.ValueKind == JsonValueKind.String
                        ? detail.GetString()
                        : null;
                    completed = true;
                    throw new IOException(string.IsNullOrWhiteSpace(message) ? "扫描设备报告错误。请检查设备状态后重试。" : message);
                }
                if(type=="done"){completed=true;cancel.ThrowIfCancellationRequested();return;}
                if(type is not ("devices" or "page"))throw new IOException("插件消息无效");
                cancel.ThrowIfCancellationRequested();
                await handle(msg).ConfigureAwait(false);
                if(type=="page"){receivedAnyPage=true;await Send(ContinueScan, cancel).ConfigureAwait(false);}
            }
            cancel.ThrowIfCancellationRequested();throw new IOException("设备插件意外退出");
        }
        catch (IOException) when (cancel.IsCancellationRequested)
        {
            cancel.ThrowIfCancellationRequested();
            throw;
        }
        finally
        {
            var exitedAfterCompletion = completed && await WaitForExit(TimeSpan.FromSeconds(2)).ConfigureAwait(false);
            registration.Dispose();
            if (!exitedAfterCompletion || shutdown.IsValueCreated)
            {
                var stoppedGracefully = await shutdown.Value.ConfigureAwait(false);
                if (gracefulStop && cancel.IsCancellationRequested && !stoppedGracefully)
                    throw new IOException("驱动未确认停止，采集已结束。如扫描仪仍在走纸，请按设备上的停止键。");
            }
        }
    }

    public static async Task Acquire(string? exe,string driver,string id,string paper,bool duplex,ScanCaptureSettings settings,Func<Image,Task> receive,CancellationToken cancel)
    {
        var directory=Directory.CreateTempSubdirectory("omp-device-");
        try
        {
            await Run(exe,new{protocol=Protocol,command="scan",driver,device_id=id,paper,duplex,dpi=settings.Dpi,color=settings.Color,directory=directory.FullName},async msg=>{
                var file=msg.GetProperty("file").GetString()!;
                if(Path.GetFileName(file)!=file||file.Length==0)throw new IOException("插件返回的文件名无效");
                var path=Path.Combine(directory.FullName,file);
                using(var image=Image.FromFile(path)){image.Tag=new ScannerImageFile(path);await receive(image);}
                File.Delete(path);
            },cancel,gracefulStop:exe is null,outputTimeout:InterPageTimeout,firstPageTimeout:FirstPageTimeout);
        }
        catch (Exception error) when (error is not OutOfMemoryException && directory.EnumerateFileSystemInfos().Any())
        {
            // The driver hands off a page only after receive has committed it.
            // Keep an unacknowledged source if the queue or disk write failed.
            throw new IOException($"采集未完成，请先核对本地记录和保留的设备原图，再补扫缺页。原图目录 {directory.FullName}。{error.Message}", error);
        }
        finally
        {
            try { directory.Delete(recursive: false); }
            catch (IOException) { /* An unacknowledged image may still be in use. */ }
            catch (UnauthorizedAccessException) { }
        }
    }
}
