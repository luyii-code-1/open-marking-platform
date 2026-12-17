using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace OMP.Scanner;

public partial class DesktopWindow : Window
{
    private bool _pageReady;
    private string _pendingActivation="";
    public async void ReceiveActivation(string value)
    {
        if(_closing)return;
        if(value.Length==0){Activate();return;}
        if(!_pageReady){_pendingActivation=value;return;}
        try
        {
            var pairing=PairingActivation.Parse(value);Activate();
            if(System.Windows.MessageBox.Show(this,"将本机连接到：\n"+pairing.Server+"\n并使用网页生成的配对请求绑定设备。","连接扫描服务器",MessageBoxButton.OKCancel,MessageBoxImage.Question)!=MessageBoxResult.OK)return;
            if(_closing)return;
            var args=JsonSerializer.SerializeToElement(new{server_url=pairing.Server,pairing_code=pairing.Code});
            var result=await _controller.Invoke("connect",args);
            if(result is not null){var data=JsonSerializer.SerializeToElement(result);Browser.CoreWebView2.Navigate(data.GetProperty("page_url").GetString());}
        }
        catch(Exception error){System.Windows.MessageBox.Show(this,error.Message,"扫描客户端连接");}
    }
    private const string LocalPage="https://omp-scanner.local/scanner.html";
    private readonly DesktopController _controller=new();
    private readonly DispatcherTimer _timer=new(){Interval=TimeSpan.FromSeconds(8)};
    private bool _closing,_ready;
    public DesktopWindow(){InitializeComponent();MinWidth=Math.Min(MinWidth,SystemParameters.WorkArea.Width);MinHeight=Math.Min(MinHeight,SystemParameters.WorkArea.Height);Width=Math.Min(Width,SystemParameters.WorkArea.Width);Height=Math.Min(Height,SystemParameters.WorkArea.Height);WindowStartupLocation=WindowStartupLocation.CenterScreen;}
    private bool Allowed(string source)
    {
        if(!Uri.TryCreate(source,UriKind.Absolute,out var value))return false;
        if(value.GetLeftPart(UriPartial.Path)==LocalPage)return true;
        if(_controller.Server.Length==0)return false;
        return value.GetLeftPart(UriPartial.Path)==_controller.PageUrl();
    }
    private async void LoadedWindow(object sender,RoutedEventArgs args)
    {
        try
        {
            var directory=Path.Combine(AppContext.BaseDirectory,"ui");
            if(!File.Exists(Path.Combine(directory,"scanner.html")))throw new InvalidOperationException("缺少离线扫描页面，请完整解压扫描端安装包。");
            var profile=Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"OpenMarkingPlatform","Scanner","webview");
            var environment=await CoreWebView2Environment.CreateAsync(userDataFolder:profile);await Browser.EnsureCoreWebView2Async(environment);
            Browser.CoreWebView2.SetVirtualHostNameToFolderMapping("omp-scanner.local",directory,CoreWebView2HostResourceAccessKind.DenyCors);
            Browser.CoreWebView2.Settings.AreHostObjectsAllowed=false;
            Browser.CoreWebView2.Settings.IsPasswordAutosaveEnabled=false;
            Browser.CoreWebView2.Settings.IsGeneralAutofillEnabled=false;
            Browser.CoreWebView2.NewWindowRequested+=(_,e)=>e.Handled=true;
            Browser.CoreWebView2.NavigationStarting+=(_,e)=>{
                if(!Allowed(e.Uri))e.Cancel=true;
            };
            Browser.CoreWebView2.NavigationCompleted+=(_,e)=>
            {
                if((!e.IsSuccess||e.HttpStatusCode>=400)&&Browser.Source?.GetLeftPart(UriPartial.Path)!=LocalPage){Browser.CoreWebView2.Navigate(LocalPage);return;}
                if(e.IsSuccess && Browser.Source?.GetLeftPart(UriPartial.Path)!=LocalPage)
                {
                    _controller.MarkWebBuildLoaded();
                }
                LoadingText.Visibility=Visibility.Collapsed;
            };
            Browser.CoreWebView2.WebMessageReceived+=Message;
            _controller.Changed=()=>Dispatcher.BeginInvoke(()=>
            {
                if(!_closing&&Allowed(Browser.Source?.AbsoluteUri??""))Browser.CoreWebView2.PostWebMessageAsJson("{\"event\":\"changed\",\"protocol\":\"omp-scanner-4\"}");
            });
            _timer.Tick+=async(_,_)=>await _controller.Tick();_timer.Start();
            Browser.CoreWebView2.Navigate(LocalPage);

        }
        catch(Exception error){if(!_closing){LoadingText.Text=error.Message;LoadingText.Visibility=Visibility.Visible;}return;}
        _pageReady=true;
        var activation=_pendingActivation.Length>0?_pendingActivation:PairingActivation.InitialUri;
        PairingActivation.InitialUri="";_pendingActivation="";
        if(activation.Length>0)ReceiveActivation(activation);
    }
    private async void Message(object? sender,CoreWebView2WebMessageReceivedEventArgs args)
    {
        if(!Allowed(args.Source)||!Allowed(Browser.Source?.AbsoluteUri??""))return;
        string? requestId=null;
        try
        {
            var text=args.WebMessageAsJson;if(text.Length>2*1024*1024)throw new InvalidOperationException("客户端消息过大。");
            using var document=JsonDocument.Parse(text);var request=document.RootElement;
            requestId=request.GetProperty("id").GetString();if(requestId is null||requestId.Length>100)throw new InvalidOperationException("客户端消息编号无效。");
            if(request.GetProperty("protocol").GetString()!=DesktopController.Protocol)
            {
                if(Browser.Source?.GetLeftPart(UriPartial.Path)!=LocalPage){Browser.CoreWebView2.Navigate(LocalPage);return;}
                throw new InvalidOperationException("扫描页面与客户端协议不兼容，请完整更新客户端。");
            }
            var method=request.GetProperty("method").GetString()??"";var body=request.GetProperty("args");
            if(body.ValueKind!=JsonValueKind.Object)throw new InvalidOperationException("客户端参数无效。");
            if(_closing&&method!="state")throw new InvalidOperationException("正在确认退出，请稍后操作。");
            if(method=="confirmExit")
            {
                var keepPending = body.TryGetProperty("keep_pending", out var kp) && kp.ValueKind == JsonValueKind.True;
                Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{id=requestId,ok=true,result=new{closing=true}}));
                _ = PerformGracefulExitAsync(keepPending);
                return;
            }
            if(method=="connect"&&body.TryGetProperty("server_url",out var server))
            {
                using var validate=new ApiClient(server.GetString()??"");
                var confirmed = body.TryGetProperty("confirmed", out var confEl) && confEl.ValueKind == JsonValueKind.True;
                if(!confirmed && !string.IsNullOrEmpty(_controller.Server) && validate.ServerUrl!=_controller.Server)
                {
                    Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{id=requestId,ok=true,result=new{needs_confirm=true,server_url=validate.ServerUrl}}));
                    return;
                }
                if(_closing)throw new InvalidOperationException("正在确认退出，请稍后操作。");
            }
            if(method=="offlinePage")
            {
                Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{id=requestId,ok=true,result=new{}}));Browser.CoreWebView2.Navigate(LocalPage);return;
            }
            var result=await _controller.Invoke(method,body);
            if((method is not ("connect" or "exitOffline" or "factoryReset") && !Allowed(args.Source))||Browser.Source?.GetLeftPart(UriPartial.Path)!=new Uri(args.Source).GetLeftPart(UriPartial.Path))return;
            var responsePayload = method == "connect" ? new { connected = true } : result;
            Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{id=requestId,ok=true,result=responsePayload}));
            if(result is not null)
            {
                var payload = JsonSerializer.SerializeToElement(result);
                if (method == "openDownloadPage" && payload.TryGetProperty("external_url", out var extEl))
                {
                    var extUrl = extEl.GetString() ?? "";
                    if (extUrl.Length > 0 && extUrl == _controller.DownloadPageUrl())
                    {
                        Process.Start(new ProcessStartInfo(extUrl) { UseShellExecute = true });
                    }
                }
                if (payload.TryGetProperty("clear_browser_cache", out var clearEl) && clearEl.ValueKind == JsonValueKind.True)
                {
                    var kinds = method == "factoryReset"
                        ? CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.CacheStorage | CoreWebView2BrowsingDataKinds.LocalStorage | CoreWebView2BrowsingDataKinds.IndexedDb
                        : CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.CacheStorage;
                    _ = ClearBrowserDataAndReloadAsync(kinds, navigateToLocal: method == "factoryReset");
                }
                else if ((method is "connect" or "onlinePage" or "exitOffline") && payload.TryGetProperty("page_url", out var address) && Allowed(address.GetString() ?? ""))
                {
                    var nextUrl = address.GetString()!;
                    _ = NavigateFreshOnlineAsync(nextUrl);
                }
            }
        }
        catch(Exception error)when(error is not OutOfMemoryException)
        {
            if(requestId is not null&&Allowed(Browser.Source?.AbsoluteUri??""))Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(new{id=requestId,ok=false,error=error.Message}));
        }
    }
    private async Task ClearBrowserDataAndReloadAsync(CoreWebView2BrowsingDataKinds kinds, bool navigateToLocal)
    {
        try
        {
            if (!_closing && Browser.CoreWebView2?.Profile is { } profile)
                await profile.ClearBrowsingDataAsync(kinds);
        }
        catch { }
        if (!_closing && navigateToLocal)
            _ = Dispatcher.BeginInvoke(() => Browser.CoreWebView2?.Navigate(LocalPage));
    }

    private async Task NavigateFreshOnlineAsync(string url)
    {
        try
        {
            if (!_closing && Browser.CoreWebView2?.Profile is { } profile)
                await profile.ClearBrowsingDataAsync(CoreWebView2BrowsingDataKinds.DiskCache | CoreWebView2BrowsingDataKinds.CacheStorage);
        }
        catch { }
        if (!_closing && Allowed(url))
            _ = Dispatcher.BeginInvoke(() => Browser.CoreWebView2?.Navigate(url));
    }

    private void PostInAppEvent(object payload)
    {
        if (Browser.CoreWebView2 is null || !Allowed(Browser.Source?.AbsoluteUri ?? "")) return;
        Browser.CoreWebView2.PostWebMessageAsJson(JsonSerializer.Serialize(payload));
    }

    private async Task PerformGracefulExitAsync(bool keepPending)
    {
        if (_ready || _closing) return;
        _closing = true;
        var timerWasRunning = _timer.IsEnabled;
        try
        {
            _timer.Stop();
            if (await _controller.TryClose(keepPending: keepPending) is { } changed)
            {
                PostInAppEvent(new
                {
                    @event = "exitCheck",
                    protocol = DesktopController.Protocol,
                    kind = "busy",
                    title = changed.Title,
                    message = changed.Message,
                });
                return;
            }
            _ready = true;
            Browser.Dispose();
            _ = Dispatcher.BeginInvoke(DispatcherPriority.Normal, new Action(Close));
        }
        catch (Exception error) when (error is not OutOfMemoryException)
        {
            PostInAppEvent(new
            {
                @event = "exitCheck",
                protocol = DesktopController.Protocol,
                kind = "error",
                title = "扫描台退出检查",
                message = "暂时无法完成退出。请稍后重试。\n" + error.Message,
            });
        }
        finally
        {
            if (!_ready)
            {
                _closing = false;
                if (timerWasRunning) _timer.Start();
            }
        }
    }

    private async void ClosingWindow(object? sender,CancelEventArgs args)
    {
        if (_ready) return;
        args.Cancel = true;
        if (_closing) return;
        var status = _controller.GetExitStatus();
        var canShowInApp = _pageReady && Browser.CoreWebView2 is not null && Allowed(Browser.Source?.AbsoluteUri ?? "");
        if (status.IsBusy)
        {
            if (canShowInApp)
            {
                PostInAppEvent(new
                {
                    @event = "exitCheck",
                    protocol = DesktopController.Protocol,
                    kind = "busy",
                    title = status.Title,
                    message = status.Message,
                });
            }
            return;
        }
        if (status.HasPending)
        {
            if (canShowInApp)
            {
                PostInAppEvent(new
                {
                    @event = "exitCheck",
                    protocol = DesktopController.Protocol,
                    kind = "pending",
                    title = status.Title,
                    message = status.Message,
                });
                return;
            }
        }
        await PerformGracefulExitAsync(keepPending: status.HasPending);
    }
}
