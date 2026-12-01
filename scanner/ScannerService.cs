using NAPS2.Images;
using NAPS2.Images.Gdi;
using NAPS2.Scan;

namespace OMP.Scanner;

internal sealed record ScannerImageFile(string Path);

public sealed class ScannerService : IDisposable
{
    private readonly ScanningContext _context;
    private readonly ScanController _controller;
    public ScannerService()
    {
        _context = new ScanningContext(new GdiImageContext());
        _context.SetUpWin32Worker();
        _controller = new ScanController(_context);
    }

    private static TwainOptions Twain32Options()=>new()
    {
        Dsm=TwainDsm.New,
        TransferMode=TwainTransferMode.Native,
        ShowProgress=false,
        IncludeWiaDevices=false,
    };

    internal static ScanOptions DiscoveryOptions(Driver driver)=>new()
    {
        Driver=driver,
        TwainOptions=Twain32Options(),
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

    internal static ScanOptions CaptureOptions(ScanDevice device,string paper,bool feeder,bool duplex,ScanCaptureSettings? settings=null)
    {
        var selected=(settings??new()).Validate();
        return new()
        {
        Device=device,
        Driver=device.Driver,
        Dpi=selected.Dpi,
        PageSize=paper=="A3"?PageSize.A3:PageSize.A4,
        PaperSource=duplex?PaperSource.Duplex:feeder?PaperSource.Feeder:PaperSource.Flatbed,
        BitDepth=selected.Color switch {"bw"=>BitDepth.BlackAndWhite,"color"=>BitDepth.Color,_=>BitDepth.Grayscale},
        UseNativeUI=false,
        TwainOptions=Twain32Options(),
        ExcludeBlankPages=false,
        AutoDeskew=false,
        MaxQuality=true,
        };
    }

    internal static void SaveImage(System.Drawing.Image image,System.IO.Stream output)
    {
        if(image.Tag is ScannerImageFile source && image.RawFormat.Guid==System.Drawing.Imaging.ImageFormat.Png.Guid)
        {
            using var input=System.IO.File.OpenRead(source.Path);input.CopyTo(output);
        }
        else image.Save(output,System.Drawing.Imaging.ImageFormat.Png);
    }

    public async Task Acquire(ScanDevice device, string paper, bool feeder, Func<System.Drawing.Image, Task> receive, CancellationToken cancel, bool duplex = false, ScanCaptureSettings? settings=null)
    {
        var options = CaptureOptions(device,paper,feeder,duplex,settings);
        await foreach (var scanned in _controller.Scan(options, cancel))
        {
            using (scanned)
            {
                if (cancel.IsCancellationRequested) continue;
                var path = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "omp-" + Guid.NewGuid().ToString("N") + ".png");
                try
                {
                    scanned.Save(path);
                    using var image = System.Drawing.Image.FromFile(path);
                    image.Tag=new ScannerImageFile(path);
                    await receive(image);
                }
                finally { if (System.IO.File.Exists(path)) System.IO.File.Delete(path); }
            }
        }
    }
    public void Dispose() => _context.Dispose();
}
