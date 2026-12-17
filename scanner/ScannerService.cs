using System.IO;
using System.Threading.Channels;
using NAPS2.Images;
using NAPS2.Images.Gdi;
using NAPS2.Scan;

namespace OMP.Scanner;

internal sealed record ScannerImageFile(string Path);

public sealed class ScannerService : IDisposable
{
    private readonly ScanningContext _context;
    private readonly ScanController _controller;
    private readonly string _storageDir;

    public ScannerService()
    {
        _storageDir = Path.Combine(Path.GetTempPath(), "omp-naps2-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(_storageDir);
        _context = new ScanningContext(new GdiImageContext())
        {
            FileStorageManager = FileStorageManager.CreateFolder(_storageDir),
        };
        _context.SetUpWin32Worker();
        _controller = new ScanController(_context);
    }

    private static TwainOptions Twain32Options(string? transferMode = null) => new()
    {
        Dsm = TwainDsm.New,
        TransferMode = string.Equals(transferMode, "native", StringComparison.OrdinalIgnoreCase)
            ? TwainTransferMode.Native
            : TwainTransferMode.Memory,
        ShowProgress = false,
        IncludeWiaDevices = false,
    };

    internal static ScanOptions DiscoveryOptions(Driver driver) => new()
    {
        Driver = driver,
        TwainOptions = Twain32Options(),
    };

    public Task<List<ScanDevice>> Devices(Driver driver) => _controller.GetDeviceList(DiscoveryOptions(driver));

    internal async Task<bool> UseFeeder(ScanDevice device, bool duplex)
    {
        if (device.Driver != Driver.Wia) return true;
        var caps = (await _controller.GetCaps(device, CancellationToken.None))?.PaperSourceCaps;
        if (caps == null) return true;
        if (duplex && caps.SupportsFlatbed && !caps.SupportsDuplex)
            throw new InvalidOperationException("当前 WIA 设备无法自动双面，请选择单面或手动翻面。");
        return caps.SupportsFeeder || !caps.SupportsFlatbed;
    }

    internal static ScanOptions CaptureOptions(ScanDevice device, string paper, bool feeder, bool duplex, ScanCaptureSettings? settings = null)
    {
        var selected = (settings ?? new()).Validate();
        return new()
        {
            Device = device,
            Driver = device.Driver,
            Dpi = selected.Dpi,
            PageSize = paper == "A3" ? PageSize.A3 : PageSize.A4,
            PaperSource = duplex ? PaperSource.Duplex : feeder ? PaperSource.Feeder : PaperSource.Flatbed,
            BitDepth = selected.Color switch { "bw" => BitDepth.BlackAndWhite, "color" => BitDepth.Color, _ => BitDepth.Grayscale },
            UseNativeUI = false,
            TwainOptions = Twain32Options(selected.TransferMode),
            ExcludeBlankPages = false,
            AutoDeskew = false,
            MaxQuality = true,
        };
    }

    internal static void SaveImage(System.Drawing.Image image, Stream output)
    {
        if (image.Tag is ScannerImageFile source && image.RawFormat.Guid == System.Drawing.Imaging.ImageFormat.Png.Guid)
        {
            using var input = File.OpenRead(source.Path);
            input.CopyTo(output);
        }
        else image.Save(output, System.Drawing.Imaging.ImageFormat.Png);
    }

    /// <summary>
    /// Decoupled, order-preserving parallel file acquisition:
    /// - Pulls scanned pages from NAPS2 immediately so TWAIN never stalls on PNG encoding or downstream SQLite I/O.
    /// - Encodes up to 2 pages concurrently while preserving exact page emission order for duplex pairing.
    /// - When cancelled, immediately drains/disposes trailing frames so TWAIN reaches TransferReady(CancelAll=true) -> SourceDisabled cleanly.
    /// </summary>
    public async Task AcquireToDirectory(
        ScanDevice device,
        string paper,
        bool feeder,
        string outputDirectory,
        Func<string, Task> onPageSaved,
        CancellationToken cancel,
        bool duplex = false,
        ScanCaptureSettings? settings = null)
    {
        Directory.CreateDirectory(outputDirectory);
        var options = CaptureOptions(device, paper, feeder, duplex, settings);
        var encodeQueue = Channel.CreateBounded<Task<string>>(new BoundedChannelOptions(12)
        {
            SingleWriter = true,
            SingleReader = true,
            FullMode = BoundedChannelFullMode.Wait,
        });
        using var encodeLimit = new SemaphoreSlim(2, 2);
        using var encodeAbort = CancellationTokenSource.CreateLinkedTokenSource(cancel);
        var pageIndex = 0;

        var emitter = Task.Run(async () =>
        {
            try
            {
                await foreach (var saveTask in encodeQueue.Reader.ReadAllAsync(CancellationToken.None).ConfigureAwait(false))
                {
                    var fileName = await saveTask.ConfigureAwait(false);
                    if (!encodeAbort.IsCancellationRequested)
                    {
                        await onPageSaved(fileName).ConfigureAwait(false);
                    }
                    else if (cancel.IsCancellationRequested)
                    {
                        try { File.Delete(Path.Combine(outputDirectory, fileName)); }
                        catch { }
                    }
                }
            }
            catch
            {
                try { encodeAbort.Cancel(); } catch (ObjectDisposedException) { }
                throw;
            }
        });

        Exception? scanError = null;
        try
        {
            await foreach (var scanned in _controller.Scan(options, encodeAbort.Token).ConfigureAwait(false))
            {
                if (encodeAbort.IsCancellationRequested)
                {
                    scanned.Dispose();
                    continue;
                }
                var owned = scanned;
                var ordinal = Interlocked.Increment(ref pageIndex);
                var fileName = $"{ordinal:D6}_{Guid.NewGuid():N}.png";
                var finalPath = Path.Combine(outputDirectory, fileName);
                var partPath = finalPath + ".part";
                var saveTask = Task.Run(async () =>
                {
                    await encodeLimit.WaitAsync(CancellationToken.None).ConfigureAwait(false);
                    try
                    {
                        using (owned)
                        {
                            owned.Save(partPath, ImageFileFormat.Png);
                        }
                        File.Move(partPath, finalPath, overwrite: true);
                        return fileName;
                    }
                    catch
                    {
                        try { if (File.Exists(partPath)) File.Delete(partPath); } catch { }
                        throw;
                    }
                    finally
                    {
                        encodeLimit.Release();
                    }
                });
                try
                {
                    await encodeQueue.Writer.WriteAsync(saveTask, encodeAbort.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (encodeAbort.IsCancellationRequested)
                {
                    _ = saveTask.ContinueWith(t => { _ = t.Exception; }, TaskScheduler.Default);
                    break;
                }
            }
        }
        catch (OperationCanceledException) when (encodeAbort.IsCancellationRequested)
        {
            // Normal graceful stop or downstream encode/write abort after TWAIN finishes CancelAll.
        }
        catch (Exception ex)
        {
            scanError = ex;
        }
        finally
        {
            encodeQueue.Writer.TryComplete();
        }

        try
        {
            await emitter.ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        catch (Exception ex)
        {
            scanError ??= ex;
        }

        if (scanError is not null)
        {
            System.Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(scanError).Throw();
        }
    }

    public async Task Acquire(ScanDevice device, string paper, bool feeder, Func<System.Drawing.Image, Task> receive, CancellationToken cancel, bool duplex = false, ScanCaptureSettings? settings = null)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "omp-acq-" + Guid.NewGuid().ToString("N"));
        try
        {
            await AcquireToDirectory(device, paper, feeder, tempDir, async fileName =>
            {
                var path = Path.Combine(tempDir, fileName);
                try
                {
                    using var image = System.Drawing.Image.FromFile(path);
                    image.Tag = new ScannerImageFile(path);
                    await receive(image);
                }
                finally { if (File.Exists(path)) File.Delete(path); }
            }, cancel, duplex, settings);
        }
        finally
        {
            try { if (Directory.Exists(tempDir)) Directory.Delete(tempDir, recursive: true); }
            catch { }
        }
    }

    public void Dispose()
    {
        _context.Dispose();
        try { if (Directory.Exists(_storageDir)) Directory.Delete(_storageDir, recursive: true); }
        catch { }
    }
}
