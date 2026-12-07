using System.Collections.Concurrent;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Windows.Forms;
using System.Windows.Threading;

namespace OMP.Scanner;

/// <summary>
/// Loopback HTTP + WebSocket bridge host with a Windows system tray icon so any modern
/// browser can drive the local scanner hardware, recognition worker pool, and ROS direct upload.
/// </summary>
public static class BrowserBridgeHost
{
    public const int DefaultPort = 18731;
    private static readonly JsonSerializerOptions JsonOptions = new(JsonSerializerDefaults.Web);

    public static int Run(string[] args)
    {
        var port = ResolvePort(args);
        ClientUpdate.IsBridgeMode = true;
        Console.InputEncoding = new UTF8Encoding(false);
        Console.OutputEncoding = new UTF8Encoding(false);

        var dispatcher = Dispatcher.CurrentDispatcher;
        using var instance = new DesktopInstance();
        if (!instance.Primary)
        {
            MessageBox.Show("扫描客户端或本地插件已在运行中，请先关闭现有窗口。", "OMP 扫描插件", MessageBoxButtons.OK, MessageBoxIcon.Information);
            return 0;
        }

        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);

        using var controller = new DesktopController();
        var sockets = new ConcurrentDictionary<Guid, WebSocket>();
        using var listener = new HttpListener();
        listener.Prefixes.Add($"http://127.0.0.1:{port}/");
        listener.Start();

        using var lifetime = new CancellationTokenSource();
        var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(8) };
        timer.Tick += async (_, _) =>
        {
            try { await controller.Tick(); }
            catch (Exception ex) { Console.Error.WriteLine(ex.Message); }
        };
        timer.Start();

        void Broadcast(string eventName)
        {
            var payload = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(new
            {
                @event = eventName,
                protocol = DesktopController.Protocol,
            }));
            foreach (var (id, ws) in sockets.ToArray())
            {
                if (ws.State != WebSocketState.Open)
                {
                    sockets.TryRemove(id, out _);
                    continue;
                }
                _ = Task.Run(async () =>
                {
                    try
                    {
                        await ws.SendAsync(payload, WebSocketMessageType.Text, true, lifetime.Token);
                    }
                    catch
                    {
                        sockets.TryRemove(id, out _);
                    }
                });
            }
        }

        controller.Changed = () => Broadcast("changed");

        Icon? trayIcon = null;
        try
        {
            var exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            trayIcon = exeIcon ?? SystemIcons.Application;
        }
        catch
        {
            trayIcon = SystemIcons.Application;
        }

        using var menu = new ContextMenuStrip();
        var openItem = new ToolStripMenuItem("打开浏览器扫描台");
        var statusItem = new ToolStripMenuItem($"本地插件运行中 (127.0.0.1:{port})") { Enabled = false };
        var exitItem = new ToolStripMenuItem("退出扫描插件");
        menu.Items.Add(openItem);
        menu.Items.Add(statusItem);
        menu.Items.Add(new ToolStripSeparator());
        menu.Items.Add(exitItem);

        using var notify = new NotifyIcon
        {
            Icon = trayIcon,
            Text = $"OMP 本地扫描插件 (:{port})",
            ContextMenuStrip = menu,
            Visible = true,
        };

        void OpenBrowserDesk()
        {
            var baseUrl = controller.Server.Length > 0 ? controller.Server : "https://omp.suda288.com";
            var uri = new Uri(new Uri(baseUrl.TrimEnd('/') + "/"), $"scanner.html?bridgePort={port}");
            try
            {
                Process.Start(new ProcessStartInfo(uri.ToString()) { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                notify.ShowBalloonTip(3000, "无法打开浏览器", ex.Message, ToolTipIcon.Warning);
            }
        }

        openItem.Click += (_, _) => OpenBrowserDesk();
        notify.DoubleClick += (_, _) => OpenBrowserDesk();

        var closing = false;
        exitItem.Click += (_, _) =>
        {
            if (closing) return;
            closing = true;
            _ = dispatcher.InvokeAsync(async () =>
            {
                timer.Stop();
                var pending = await controller.TryClose(keepPending: false);
                if (pending is not null)
                {
                    var ans = MessageBox.Show(pending.Message + "\n\n是否强制退出？（未上传数据仍保留在本地队列中）",
                        pending.Title, MessageBoxButtons.YesNo, MessageBoxIcon.Warning);
                    if (ans != DialogResult.Yes)
                    {
                        closing = false;
                        timer.Start();
                        return;
                    }
                    await controller.TryClose(keepPending: true);
                }
                notify.Visible = false;
                lifetime.Cancel();
                try { listener.Stop(); } catch { }
                dispatcher.BeginInvokeShutdown(DispatcherPriority.Background);
            });
        };

        _ = Task.Run(() => AcceptLoopAsync(listener, controller, dispatcher, sockets, port, lifetime.Token));
        Dispatcher.Run();
        notify.Visible = false;
        return 0;
    }

    private static int ResolvePort(string[] args)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--port" && int.TryParse(args[i + 1], out var port) && port is >= 1024 and <= 65535)
                return port;
        }
        return DefaultPort;
    }

    private static bool IsAllowedOrigin(string? origin, string configuredServer)
    {
        if (string.IsNullOrWhiteSpace(origin)) return true;
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var uri)) return false;
        if (uri.Scheme is not ("http" or "https")) return false;
        if (uri.Host is "localhost" or "127.0.0.1" or "::1") return true;
        if (uri.Host.Equals("omp.suda288.com", StringComparison.OrdinalIgnoreCase)
            || uri.Host.EndsWith(".suda288.com", StringComparison.OrdinalIgnoreCase))
            return true;
        if (!string.IsNullOrWhiteSpace(configuredServer) && Uri.TryCreate(configuredServer, UriKind.Absolute, out var srv))
        {
            return string.Equals(uri.Host, srv.Host, StringComparison.OrdinalIgnoreCase)
                && uri.Port == srv.Port && uri.Scheme == srv.Scheme;
        }
        return false;
    }

    private static void ApplyCors(HttpListenerResponse response, string? origin)
    {
        if (!string.IsNullOrWhiteSpace(origin))
        {
            response.Headers["Access-Control-Allow-Origin"] = origin;
            response.Headers["Vary"] = "Origin";
        }
        else
        {
            response.Headers["Access-Control-Allow-Origin"] = "*";
        }
        response.Headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
        response.Headers["Access-Control-Allow-Headers"] = "Content-Type";
        response.Headers["Access-Control-Allow-Private-Network"] = "true";
    }

    private static async Task AcceptLoopAsync(
        HttpListener listener,
        DesktopController controller,
        Dispatcher dispatcher,
        ConcurrentDictionary<Guid, WebSocket> sockets,
        int port,
        CancellationToken cancel)
    {
        while (!cancel.IsCancellationRequested && listener.IsListening)
        {
            HttpListenerContext ctx;
            try
            {
                ctx = await listener.GetContextAsync();
            }
            catch when (cancel.IsCancellationRequested || !listener.IsListening)
            {
                break;
            }
            catch
            {
                continue;
            }

            _ = Task.Run(() => HandleContextAsync(ctx, controller, dispatcher, sockets, port, cancel), cancel);
        }
    }

    private static async Task HandleContextAsync(
        HttpListenerContext ctx,
        DesktopController controller,
        Dispatcher dispatcher,
        ConcurrentDictionary<Guid, WebSocket> sockets,
        int port,
        CancellationToken cancel)
    {
        var req = ctx.Request;
        var res = ctx.Response;
        var origin = req.Headers["Origin"];
        if (!IsAllowedOrigin(origin, controller.Server))
        {
            res.StatusCode = 403;
            res.Close();
            return;
        }

        if (req.HttpMethod == "OPTIONS")
        {
            ApplyCors(res, origin);
            res.StatusCode = 204;
            res.Close();
            return;
        }

        var path = req.Url?.AbsolutePath ?? "/";
        if (path == "/events" && req.IsWebSocketRequest)
        {
            try
            {
                var wsCtx = await ctx.AcceptWebSocketAsync(null);
                var ws = wsCtx.WebSocket;
                var id = Guid.NewGuid();
                sockets[id] = ws;
                var buf = new byte[1024];
                while (ws.State == WebSocketState.Open && !cancel.IsCancellationRequested)
                {
                    var result = await ws.ReceiveAsync(buf, cancel);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None);
                        break;
                    }
                }
                sockets.TryRemove(id, out _);
                ws.Dispose();
            }
            catch
            {
                // Client disconnected
            }
            return;
        }

        ApplyCors(res, origin);
        res.ContentType = "application/json; charset=utf-8";

        if (req.HttpMethod == "GET" && path == "/health")
        {
            await WriteJsonAsync(res, 200, new
            {
                ok = true,
                protocol = DesktopController.Protocol,
                variant = ClientUpdate.InstalledVariant,
                version = ClientUpdate.InstalledVersion,
                port,
                server = controller.Server,
            });
            return;
        }

        if (req.HttpMethod == "POST" && path == "/rpc")
        {
            string bodyText;
            using (var reader = new StreamReader(req.InputStream, req.ContentEncoding ?? Encoding.UTF8))
            {
                bodyText = await reader.ReadToEndAsync(cancel);
            }
            if (bodyText.Length > 2 * 1024 * 1024)
            {
                await WriteJsonAsync(res, 413, new { ok = false, error = "请求体过大。" });
                return;
            }

            string? id = null;
            try
            {
                using var doc = JsonDocument.Parse(bodyText);
                var root = doc.RootElement.Clone();
                id = root.TryGetProperty("id", out var idEl) ? idEl.GetString() : null;
                var protocol = root.TryGetProperty("protocol", out var protoEl) ? protoEl.GetString() : null;
                var method = root.TryGetProperty("method", out var methodEl) ? methodEl.GetString() ?? "" : "";
                var argsEl = root.TryGetProperty("args", out var rawArgs) && rawArgs.ValueKind == JsonValueKind.Object
                    ? rawArgs
                    : JsonDocument.Parse("{}").RootElement.Clone();
                if (protocol != DesktopController.Protocol || string.IsNullOrWhiteSpace(method))
                    throw new InvalidDataException("无效的插件协议或调用方法。");

                var result = await dispatcher.InvokeAsync(() => controller.Invoke(method, argsEl)).Task.Unwrap();
                await WriteJsonAsync(res, 200, new { id, ok = true, result });
            }
            catch (Exception ex) when (ex is not OutOfMemoryException)
            {
                await WriteJsonAsync(res, 200, new { id, ok = false, error = ex.Message });
            }
            return;
        }

        await WriteJsonAsync(res, 404, new { ok = false, error = "Not Found" });
    }

    private static async Task WriteJsonAsync(HttpListenerResponse res, int statusCode, object payload)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(payload, JsonOptions);
        res.StatusCode = statusCode;
        res.ContentLength64 = bytes.Length;
        await res.OutputStream.WriteAsync(bytes);
        res.Close();
    }
}
