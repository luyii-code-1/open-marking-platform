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
    public const string Protocol = "omp-device-1";
    public const string HostProtocol = "omp-device-2";
    private const string ContinueScan = "{\"continue\":true}";
    private const string StopScan = "{\"continue\":false}";
    private const int InFlightWindow = 24;
    internal static readonly TimeSpan FirstPageTimeout = TimeSpan.FromSeconds(90);
    internal static readonly TimeSpan InterPageTimeout = TimeSpan.FromSeconds(60);
    internal static readonly TimeSpan DefaultGracefulStopTimeout = TimeSpan.FromSeconds(20);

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
        DeviceCommunicationException => "与扫描仪的连接已中断。请检查连接后重试。",
        DevicePaperJamException => "扫描仪报告卡纸。请按设备面板提示处理后继续扫描。",
        AlreadyHandledDriverException => "扫描驱动报告错误。请检查设备面板、进纸和连接后重试。",
        _ => error.Message,
    };

    /// <summary>
    /// Long-lived device host (--device-host, protocol omp-device-2).
    /// Keeps ScanningContext and the 32-bit NAPS2 worker warm across scans, streams pages with a bounded
    /// sliding window so TWAIN never stalls on downstream SQLite/SHA-256/UI work, and listens continuously
    /// for stop commands so TWAIN can execute TransferReady(CancelAll=true) -> SourceDisabled -> UnloadTwain cleanly.
    /// </summary>
    public static async Task<int> ServeHost()
    {
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);
        var emitLock = new object();
        void Emit(object data)
        {
            lock (emitLock)
            {
                Console.WriteLine(JsonSerializer.Serialize(data));
                Console.Out.Flush();
            }
        }

        using var scanner = new ScannerService();
        object scanLock = new();
        CancellationTokenSource? activeScanCts = null;
        SemaphoreSlim? activeWindow = null;
        Task? activeScanTask = null;

        void TriggerStopActive()
        {
            CancellationTokenSource? cts;
            SemaphoreSlim? win;
            lock (scanLock)
            {
                cts = activeScanCts;
                win = activeWindow;
            }
            if (cts is not null)
            {
                try { cts.Cancel(); }
                catch (ObjectDisposedException) { }
            }
            if (win is not null)
            {
                try { win.Release(); }
                catch (SemaphoreFullException) { }
                catch (ObjectDisposedException) { }
            }
        }

        Emit(new { type = "ready", protocol = HostProtocol });

        while (await Console.In.ReadLineAsync() is string line)
        {
            if (string.IsNullOrWhiteSpace(line)) continue;
            JsonDocument? doc = null;
            try
            {
                doc = JsonDocument.Parse(line);
                var r = doc.RootElement;
                var command = r.TryGetProperty("command", out var cmdEl) ? cmdEl.GetString() : "";
                if (command == "ack")
                {
                    SemaphoreSlim? win;
                    lock (scanLock) { win = activeWindow; }
                    if (win is not null)
                    {
                        try { win.Release(); }
                        catch (SemaphoreFullException) { }
                        catch (ObjectDisposedException) { }
                    }
                    continue;
                }
                if (command == "stop")
                {
                    TriggerStopActive();
                    continue;
                }
                if (command == "ping")
                {
                    Emit(new { type = "pong" });
                    continue;
                }
                if (command == "shutdown")
                {
                    TriggerStopActive();
                    Task? pending;
                    lock (scanLock) { pending = activeScanTask; }
                    if (pending is not null)
                    {
                        try { await pending.WaitAsync(DefaultGracefulStopTimeout); }
                        catch { }
                    }
                    Emit(new { type = "bye" });
                    return 0;
                }

                if (!r.TryGetProperty("protocol", out var protoEl) || protoEl.GetString() != HostProtocol)
                {
                    Emit(new { type = "error", message = "设备宿主协议版本不匹配。" });
                    continue;
                }

                if (command == "devices")
                {
                    Task? running;
                    lock (scanLock) { running = activeScanTask; }
                    if (running is { IsCompleted: false })
                    {
                        Emit(new { type = "error", message = "扫描正在进行，请先停止后再查找设备。" });
                        continue;
                    }
                    try
                    {
                        var driver = Enum.Parse<Driver>(r.GetProperty("driver").GetString()!, true);
                        var devices = await scanner.Devices(driver);
                        Emit(new { type = "devices", devices = devices.Select(d => new { id = d.ID, name = d.Name }) });
                        Emit(new { type = "done" });
                    }
                    catch (Exception error)
                    {
                        Emit(new { type = "error", message = DescribeDeviceError(error) });
                    }
                    continue;
                }

                if (command == "scan")
                {
                    Task? existing;
                    lock (scanLock) { existing = activeScanTask; }
                    if (existing is { IsCompleted: false })
                    {
                        Emit(new { type = "error", message = "扫描仪仍在工作或停止中，请稍候再试。" });
                        continue;
                    }

                    var driver = Enum.Parse<Driver>(r.GetProperty("driver").GetString()!, true);
                    var deviceId = r.GetProperty("device_id").GetString();
                    var folder = r.GetProperty("directory").GetString()!;
                    var paper = r.GetProperty("paper").GetString()!;
                    var duplex = r.GetProperty("duplex").GetBoolean();
                    var dpi = r.GetProperty("dpi").GetInt32();
                    var color = r.GetProperty("color").GetString()!;
                    var transferMode = r.TryGetProperty("transfer_mode", out var tmEl) && tmEl.ValueKind == JsonValueKind.String
                        ? tmEl.GetString() ?? "memory"
                        : "memory";

                    var scanCts = new CancellationTokenSource();
                    var window = new SemaphoreSlim(InFlightWindow, InFlightWindow);
                    var settings = new ScanCaptureSettings(Dpi: dpi, Color: color, TransferMode: transferMode);

                    var task = Task.Run(async () =>
                    {
                        try
                        {
                            var device = await ResolveCaptureDevice(driver, deviceId, scanner.Devices);
                            var feeder = await scanner.UseFeeder(device, duplex);
                            await scanner.AcquireToDirectory(device, paper, feeder, folder, async fileName =>
                            {
                                if (scanCts.IsCancellationRequested)
                                {
                                    try { File.Delete(Path.Combine(folder, fileName)); } catch { }
                                    return;
                                }
                                try { await window.WaitAsync(scanCts.Token).ConfigureAwait(false); }
                                catch (OperationCanceledException) when (scanCts.IsCancellationRequested)
                                {
                                    try { File.Delete(Path.Combine(folder, fileName)); } catch { }
                                    return;
                                }
                                if (scanCts.IsCancellationRequested)
                                {
                                    try { File.Delete(Path.Combine(folder, fileName)); } catch { }
                                    return;
                                }
                                Emit(new { type = "page", file = fileName });
                            }, scanCts.Token, duplex, settings);

                            Emit(new { type = scanCts.IsCancellationRequested ? "stopped" : "done" });
                        }
                        catch (OperationCanceledException) when (scanCts.IsCancellationRequested)
                        {
                            Emit(new { type = "stopped" });
                        }
                        catch (Exception error)
                        {
                            Emit(new { type = "error", message = DescribeDeviceError(error) });
                        }
                        finally
                        {
                            lock (scanLock)
                            {
                                if (ReferenceEquals(activeScanCts, scanCts)) activeScanCts = null;
                                if (ReferenceEquals(activeWindow, window)) activeWindow = null;
                            }
                            scanCts.Dispose();
                            window.Dispose();
                        }
                    });

                    lock (scanLock)
                    {
                        activeScanCts = scanCts;
                        activeWindow = window;
                        activeScanTask = task;
                    }
                    continue;
                }

                Emit(new { type = "error", message = "未知设备宿主命令。" });
            }
            catch (Exception error)
            {
                Emit(new { type = "error", message = DescribeDeviceError(error) });
            }
            finally
            {
                doc?.Dispose();
            }
        }

        // Parent closed stdin -> gracefully stop any active scan before exiting.
        TriggerStopActive();
        Task? trailing;
        lock (scanLock) { trailing = activeScanTask; }
        if (trailing is not null)
        {
            try { await trailing.WaitAsync(DefaultGracefulStopTimeout); }
            catch { }
        }
        return 0;
    }

    public static async Task<int> Serve()
    {
        Console.InputEncoding = new UTF8Encoding(false); Console.OutputEncoding = new UTF8Encoding(false);
        void Emit(object data) { Console.WriteLine(JsonSerializer.Serialize(data)); Console.Out.Flush(); }
        try
        {
            using var job = JsonDocument.Parse(await Console.In.ReadLineAsync() ?? "");
            var r = job.RootElement;
            if (r.GetProperty("protocol").GetString() != Protocol) throw new InvalidDataException("设备协议版本不匹配");
            using var scanner = new ScannerService();
            var driver = Enum.Parse<Driver>(r.GetProperty("driver").GetString()!, true);
            if (r.GetProperty("command").GetString() == "devices")
            {
                var devices = await scanner.Devices(driver);
                Emit(new { type = "devices", devices = devices.Select(d => new { id = d.ID, name = d.Name }) });
            }
            else
            {
                var device = await ResolveCaptureDevice(driver, r.GetProperty("device_id").GetString(), scanner.Devices);
                var folder = r.GetProperty("directory").GetString()!;
                var duplex = r.GetProperty("duplex").GetBoolean();
                var feeder = await scanner.UseFeeder(device, duplex);
                var transferMode = r.TryGetProperty("transfer_mode", out var tmEl) && tmEl.ValueKind == JsonValueKind.String
                    ? tmEl.GetString() ?? "memory"
                    : "memory";
                using var stop = new CancellationTokenSource();
                var acknowledgements = Channel.CreateUnbounded<bool>(new UnboundedChannelOptions { SingleReader = true, SingleWriter = true });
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
                    await scanner.AcquireToDirectory(device, r.GetProperty("paper").GetString()!, feeder, folder, async name =>
                    {
                        if (stop.IsCancellationRequested) return;
                        Emit(new { type = "page", file = name });
                        try { await acknowledgements.Reader.ReadAsync(stop.Token); }
                        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
                    }, stop.Token, duplex, new ScanCaptureSettings(r.GetProperty("dpi").GetInt32(), r.GetProperty("color").GetString()!, TransferMode: transferMode));
                }
                catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
            }
            Emit(new { type = "done" }); return 0;
        }
        catch (Exception error) { Emit(new { type = "error", message = DescribeDeviceError(error) }); return 1; }
    }

    public static async Task Run(string? executable, object request, Func<JsonElement, Task> handle, CancellationToken cancel,
        bool gracefulStop = false, string? executableArgument = null, TimeSpan? outputTimeout = null, TimeSpan? firstPageTimeout = null,
        TimeSpan? gracefulStopTimeout = null)
    {
        var info = new ProcessStartInfo(executable ?? Environment.ProcessPath!)
        {
            UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8, CreateNoWindow = true,
        };
        if (executable == null) info.ArgumentList.Add("--device-plugin");
        if (executableArgument is not null) info.ArgumentList.Add(executableArgument);
        cancel.ThrowIfCancellationRequested();
        using var process = Process.Start(info) ?? throw new IOException("设备插件启动失败");
        using var inputGate = new SemaphoreSlim(1);
        async Task Send(string message, CancellationToken token)
        {
            await inputGate.WaitAsync(token).ConfigureAwait(false);
            try { await process.StandardInput.WriteLineAsync(message.AsMemory(), token).ConfigureAwait(false); await process.StandardInput.FlushAsync(token).ConfigureAwait(false); }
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
                using var deadline = new CancellationTokenSource(gracefulStopTimeout ?? DefaultGracefulStopTimeout);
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
                    ? "长时间未收到新扫描页，已结束本次采集并完整保留已落盘页面。请检查扫描仪是否停纸或卡纸，处理后继续扫描。"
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
            while (await ReadDeviceMessage().ConfigureAwait(false) is string line)
            {
                using var doc = JsonDocument.Parse(line);
                var msg = doc.RootElement; var type = msg.GetProperty("type").GetString();
                if (type == "error")
                {
                    var message = msg.TryGetProperty("message", out var detail) && detail.ValueKind == JsonValueKind.String
                        ? detail.GetString()
                        : null;
                    completed = true;
                    throw new IOException(string.IsNullOrWhiteSpace(message) ? "扫描设备报告错误。请检查设备状态后重试。" : message);
                }
                if (type == "done") { completed = true; cancel.ThrowIfCancellationRequested(); return; }
                if (type is not ("devices" or "page")) throw new IOException("插件消息无效");
                cancel.ThrowIfCancellationRequested();
                await handle(msg).ConfigureAwait(false);
                if (type == "page") { receivedAnyPage = true; await Send(ContinueScan, cancel).ConfigureAwait(false); }
            }
            cancel.ThrowIfCancellationRequested(); throw new IOException("设备插件意外退出");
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

    public static async Task Acquire(string? exe, string driver, string id, string paper, bool duplex, ScanCaptureSettings settings, Func<Image, Task> receive, CancellationToken cancel)
    {
        var directory = Directory.CreateTempSubdirectory("omp-device-");
        try
        {
            await Run(exe, new { protocol = Protocol, command = "scan", driver, device_id = id, paper, duplex, dpi = settings.Dpi, color = settings.Color, transfer_mode = settings.TransferMode, directory = directory.FullName }, async msg =>
            {
                var file = msg.GetProperty("file").GetString()!;
                if (Path.GetFileName(file) != file || file.Length == 0) throw new IOException("插件返回的文件名无效");
                var path = Path.Combine(directory.FullName, file);
                using (var image = Image.FromFile(path)) { image.Tag = new ScannerImageFile(path); await receive(image); }
                File.Delete(path);
            }, cancel, gracefulStop: true, outputTimeout: InterPageTimeout, firstPageTimeout: FirstPageTimeout, gracefulStopTimeout: DefaultGracefulStopTimeout);
        }
        catch (Exception error) when (error is not OutOfMemoryException && directory.EnumerateFileSystemInfos().Any())
        {
            throw new IOException($"采集未完成，请先核对本地记录和保留的设备原图，再补扫缺页。原图目录 {directory.FullName}。{error.Message}", error);
        }
        finally
        {
            try { directory.Delete(recursive: false); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }
}

/// <summary>
/// Manages one persistent warmed-up --device-host child process for built-in TWAIN / WIA / eSCL capture.
/// </summary>
internal sealed class PersistentDeviceHost : IDisposable
{
    private readonly SemaphoreSlim _operationGate = new(1, 1);
    private readonly SemaphoreSlim _stdinGate = new(1, 1);
    private Process? _process;
    private bool _disposed;

    private async Task<Process> EnsureStartedAsync(CancellationToken cancel)
    {
        if (_disposed) throw new ObjectDisposedException(nameof(PersistentDeviceHost));
        if (_process is { HasExited: false }) return _process;
        KillAndClear();
        var info = new ProcessStartInfo(Environment.ProcessPath!)
        {
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            StandardInputEncoding = new UTF8Encoding(false),
            StandardOutputEncoding = Encoding.UTF8,
            CreateNoWindow = true,
        };
        info.ArgumentList.Add("--device-host");
        var proc = Process.Start(info) ?? throw new IOException("扫描设备宿主启动失败。");
        try
        {
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(cancel);
            timeout.CancelAfter(TimeSpan.FromSeconds(15));
            var readyLine = await proc.StandardOutput.ReadLineAsync(timeout.Token).ConfigureAwait(false);
            if (readyLine is null) throw new IOException("扫描设备宿主提前退出。");
            using var doc = JsonDocument.Parse(readyLine);
            if (doc.RootElement.GetProperty("type").GetString() != "ready")
                throw new IOException("扫描设备宿主握手异常。");
            _process = proc;
            return proc;
        }
        catch
        {
            try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
            proc.Dispose();
            throw;
        }
    }

    private async Task SendAsync(Process proc, object payload, CancellationToken token)
    {
        await _stdinGate.WaitAsync(token).ConfigureAwait(false);
        try
        {
            await proc.StandardInput.WriteLineAsync(JsonSerializer.Serialize(payload).AsMemory(), token).ConfigureAwait(false);
            await proc.StandardInput.FlushAsync(token).ConfigureAwait(false);
        }
        finally
        {
            _stdinGate.Release();
        }
    }

    private void KillAndClear()
    {
        var proc = _process;
        _process = null;
        if (proc is null) return;
        try { if (!proc.HasExited) proc.Kill(entireProcessTree: true); } catch { }
        try { proc.WaitForExit(3000); } catch { }
        proc.Dispose();
    }

    public async Task ResetAsync()
    {
        await _operationGate.WaitAsync().ConfigureAwait(false);
        try
        {
            if (_process is { HasExited: false } proc)
            {
                try
                {
                    using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                    await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "shutdown" }, cts.Token).ConfigureAwait(false);
                    await proc.WaitForExitAsync(cts.Token).ConfigureAwait(false);
                }
                catch { }
            }
            KillAndClear();
        }
        finally
        {
            _operationGate.Release();
        }
    }

    public async Task<JsonElement[]> DiscoverAsync(string driver, CancellationToken cancel)
    {
        await _operationGate.WaitAsync(cancel).ConfigureAwait(false);
        try
        {
            var proc = await EnsureStartedAsync(cancel).ConfigureAwait(false);
            await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "devices", driver }, cancel).ConfigureAwait(false);
            JsonElement[] devices = [];
            while (await proc.StandardOutput.ReadLineAsync(cancel).ConfigureAwait(false) is string line)
            {
                using var doc = JsonDocument.Parse(line);
                var msg = doc.RootElement;
                var type = msg.GetProperty("type").GetString();
                if (type == "error")
                    throw new IOException(msg.TryGetProperty("message", out var m) ? m.GetString() ?? "设备枚举失败。" : "设备枚举失败。");
                if (type == "devices")
                    devices = msg.GetProperty("devices").EnumerateArray().Select(d => d.Clone()).ToArray();
                else if (type == "done")
                    return devices;
            }
            KillAndClear();
            throw new IOException("扫描设备宿主意外退出，请重试。");
        }
        catch (OperationCanceledException)
        {
            KillAndClear();
            throw;
        }
        finally
        {
            _operationGate.Release();
        }
    }

    /// <summary>
    /// Runs a scan on the warmed-up persistent device host with sliding-window streaming and a real 20-second graceful stop handshake.
    /// Returns true if completed normally, false if confirmed stopped by driver. Throws IOException on driver error, timeout, or unconfirmed stop.
    /// </summary>
    public async Task<bool> AcquireAsync(
        string driver,
        string deviceId,
        string paper,
        bool duplex,
        ScanCaptureSettings settings,
        string spoolDirectory,
        Func<string, Task> onPageFile,
        CancellationToken stopSignal)
    {
        Directory.CreateDirectory(spoolDirectory);
        await _operationGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            stopSignal.ThrowIfCancellationRequested();
            var proc = await EnsureStartedAsync(stopSignal).ConfigureAwait(false);
            var stopSent = 0;
            void SendStopNow()
            {
                if (Interlocked.Exchange(ref stopSent, 1) != 0) return;
                _ = Task.Run(async () =>
                {
                    try
                    {
                        using var sendDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                        await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "stop" }, sendDeadline.Token).ConfigureAwait(false);
                    }
                    catch { }
                });
            }

            using var stopReg = stopSignal.Register(SendStopNow);
            await SendAsync(proc, new
            {
                protocol = DevicePlugin.HostProtocol,
                command = "scan",
                driver,
                device_id = deviceId,
                paper,
                duplex,
                dpi = settings.Dpi,
                color = settings.Color,
                transfer_mode = settings.TransferMode,
                directory = spoolDirectory,
            }, stopSignal).ConfigureAwait(false);

            var receivedAnyPage = false;
            var stopRequestedAt = (long?)null;

            while (true)
            {
                if (stopSignal.IsCancellationRequested)
                {
                    SendStopNow();
                    stopRequestedAt ??= Environment.TickCount64;
                }

                TimeSpan readTimeout;
                if (stopRequestedAt is long startedStopAt)
                {
                    var elapsed = TimeSpan.FromMilliseconds(Environment.TickCount64 - startedStopAt);
                    readTimeout = DevicePlugin.DefaultGracefulStopTimeout - elapsed;
                    if (readTimeout <= TimeSpan.Zero)
                    {
                        KillAndClear();
                        throw new IOException("驱动未在 20 秒内确认停止，已强制中止连接。如扫描仪仍在走纸，请按设备上的暂停/停止键，等待完全停纸后再继续扫描。");
                    }
                }
                else
                {
                    readTimeout = receivedAnyPage ? DevicePlugin.InterPageTimeout : DevicePlugin.FirstPageTimeout;
                }

                string? line;
                using var readCts = new CancellationTokenSource(readTimeout);
                using var wakeOnStop = stopRequestedAt is null
                    ? stopSignal.Register(() => { SendStopNow(); try { readCts.Cancel(); } catch { } })
                    : default;
                try
                {
                    line = await proc.StandardOutput.ReadLineAsync(readCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    if (stopSignal.IsCancellationRequested && stopRequestedAt is null)
                    {
                        // Just transitioned from scanning -> stopping: enter 20-second graceful stop confirmation window.
                        stopRequestedAt = Environment.TickCount64;
                        continue;
                    }
                    if (stopRequestedAt is not null)
                    {
                        KillAndClear();
                        throw new IOException("驱动未在 20 秒内确认停止，已强制中止连接。如扫描仪仍在走纸，请按设备上的暂停/停止键，等待完全停纸后再继续扫描。");
                    }
                    // Genuine scan page timeout -> send stop first and wait briefly before recycling host.
                    SendStopNow();
                    try
                    {
                        using var cleanupCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                        while (await proc.StandardOutput.ReadLineAsync(cleanupCts.Token).ConfigureAwait(false) is string tail)
                        {
                            using var td = JsonDocument.Parse(tail);
                            var tt = td.RootElement.GetProperty("type").GetString();
                            if (tt is "stopped" or "done" or "error") break;
                        }
                    }
                    catch
                    {
                        KillAndClear();
                    }
                    var detail = receivedAnyPage
                        ? "长时间未收到新扫描页，已结束本次采集并完整保留已落盘页面。请检查扫描仪是否停纸或卡纸，处理后继续扫描。"
                        : "等待扫描仪首张出图超时，已安全结束本次采集。请确认扫描仪已就绪并放好纸张（若使用 600 DPI 较慢可改用 300 DPI 灰度后重试）。";
                    throw new IOException(detail);
                }

                if (line is null)
                {
                    KillAndClear();
                    if (stopSignal.IsCancellationRequested)
                        throw new IOException("驱动进程在确认停止前意外退出。如扫描仪仍在走纸，请按设备上的暂停/停止键。");
                    throw new IOException("扫描设备宿主意外退出，已保留已落盘页面。请检查扫描仪连接后重试。");
                }

                using var doc = JsonDocument.Parse(line);
                var msg = doc.RootElement;
                var type = msg.GetProperty("type").GetString();
                if (type == "done") return true;
                if (type == "stopped") return false;
                if (type == "error")
                {
                    var errText = msg.TryGetProperty("message", out var detailEl) && detailEl.ValueKind == JsonValueKind.String
                        ? detailEl.GetString()
                        : null;
                    if (stopSignal.IsCancellationRequested)
                    {
                        KillAndClear();
                        throw new IOException($"停止采集时驱动报告错误：{errText ?? "未知错误"}。请检查扫描仪状态。");
                    }
                    throw new IOException(string.IsNullOrWhiteSpace(errText) ? "扫描设备报告错误。请检查设备状态后重试。" : errText);
                }
                if (type != "page") continue;

                var file = msg.GetProperty("file").GetString()!;
                if (Path.GetFileName(file) != file || file.Length == 0) throw new IOException("设备返回的文件名无效。");
                var fullPath = Path.Combine(spoolDirectory, file);
                if (stopSignal.IsCancellationRequested)
                {
                    // Discard trailing pages after stop was requested and acknowledge so driver finishes draining cleanly.
                    try { if (File.Exists(fullPath)) File.Delete(fullPath); } catch { }
                    try { await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "ack" }, CancellationToken.None).ConfigureAwait(false); } catch { }
                    continue;
                }

                receivedAnyPage = true;
                try
                {
                    await onPageFile(fullPath).ConfigureAwait(false);
                }
                catch
                {
                    // Downstream ingestion cancelled or failed: preserve fullPath and any in-flight files in spoolDirectory,
                    // halt the device host promptly, and drain until idle so the scanner does not stay busy.
                    SendStopNow();
                    try
                    {
                        using var drainCts = new CancellationTokenSource(DevicePlugin.DefaultGracefulStopTimeout);
                        try { await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "ack" }, drainCts.Token).ConfigureAwait(false); } catch { }
                        while (await proc.StandardOutput.ReadLineAsync(drainCts.Token).ConfigureAwait(false) is string tail)
                        {
                            using var td = JsonDocument.Parse(tail);
                            var tt = td.RootElement.GetProperty("type").GetString();
                            if (tt == "page")
                            {
                                try { await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "ack" }, drainCts.Token).ConfigureAwait(false); } catch { }
                                continue;
                            }
                            if (tt is "stopped" or "done" or "error") break;
                        }
                    }
                    catch
                    {
                        KillAndClear();
                    }
                    throw;
                }
                await SendAsync(proc, new { protocol = DevicePlugin.HostProtocol, command = "ack" }, CancellationToken.None).ConfigureAwait(false);
            }
        }
        finally
        {
            _operationGate.Release();
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        KillAndClear();
        _operationGate.Dispose();
        _stdinGate.Dispose();
    }
}
