using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Windows;
using Linchuan.Desktop.Core;
using Forms = System.Windows.Forms;

namespace Linchuan.Desktop;

public static class App
{
    [STAThread]
    public static int Main(string[] args)
    {
        try
        {
            var options = DesktopOptions.Parse(args);
            var startupPreferences = Preferences.Load(options.ClientDir);
            L.Set(startupPreferences.Language);
            if (options.VerifyOutput is null && options.ServerUri is null)
            {
                if (startupPreferences.Hosting == false && startupPreferences.Server.Length > 0) options.ServerUri = startupPreferences.Server;
                else if (startupPreferences.Hosting == true && startupPreferences.HostDataDir.Length > 0) { ManagedPaths.Check(startupPreferences.HostDataDir); options.DataDir = startupPreferences.HostDataDir; if (!options.PortSpecified && startupPreferences.HostPort is >= 1024 and <= 65535) options.Port = startupPreferences.HostPort; }
            }
            var identity = Path.GetFullPath(options.ClientDir).ToLowerInvariant() + "|" + options.Port;
            var name = "Linchuan.Desktop." + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)))[..24];
            using var mutex = new Mutex(false, "Local\\" + name);
            var owner = AcquireMutex(mutex, TimeSpan.Zero);
            if (!owner)
            {
                if (ActivationPipe.TryNotifyAsync(name, TimeSpan.FromSeconds(5)).GetAwaiter().GetResult()) return 0;
                owner = AcquireMutex(mutex, TimeSpan.FromSeconds(1));
                if (!owner)
                {
                    TraceStartup(options.ClientDir, "activation.unavailable");
                    AppDialog.Show(L.T("已有邻传正在启动、退出或暂时无响应，请稍后重试。若持续无法打开，请从托盘退出邻传后再启动。"), L.T("邻传"));
                    return 2;
                }
            }
            void ReleaseOwnership() { if (!owner) return; mutex.ReleaseMutex(); owner = false; }
            try
            {
                TraceStartup(options.ClientDir, "startup.owned");
                var application = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
                var host = new BackendHost(); MainWindow? window = null; Forms.NotifyIcon? tray = null; TrayMenu? trayMenu = null;
                using var life = new CancellationTokenSource(); var stopping = false; var activationPending = false; Timer? shutdownGuard = null;
                using var activation = new ActivationPipe(name, () =>
                {
                    if (application.Dispatcher.HasShutdownStarted || application.Dispatcher.HasShutdownFinished) return;
                    _ = application.Dispatcher.BeginInvoke(() => { if (stopping) return; if (window is null) activationPending = true; else Activate(window); });
                });
                _ = activation.Completion.ContinueWith(task => TraceStartup(options.ClientDir, "activation.listener-fault", task.Exception!.GetBaseException()), CancellationToken.None, TaskContinuationOptions.OnlyOnFaulted, TaskScheduler.Default);
                TraceStartup(options.ClientDir, "activation.listening");
                async Task StopAsync()
                {
                    if (stopping) return; stopping = true; life.Cancel();
                    TraceStartup(options.ClientDir, "shutdown.cleaning");
                    try { if (window is not null) await window.ShutdownAsync(closeWindow: false); }
                    catch (Exception ex) { Environment.ExitCode = 1; TraceStartup(options.ClientDir, "shutdown.client-fault", ex); }
                    try { await host.DisposeAsync(); }
                    catch (Exception ex) { Environment.ExitCode = 1; TraceStartup(options.ClientDir, "shutdown.backend-fault", ex); }
                    try { await activation.DisposeAsync(); } catch (Exception ex) { TraceStartup(options.ClientDir, "activation.stop-fault", ex); }
                    // All application I/O and owned services have stopped. WPF native teardown
                    // can block in WISP on some laptops, so it must not retain instance ownership.
                    ReleaseOwnership(); TraceStartup(options.ClientDir, "shutdown.resources-stopped");
                    shutdownGuard = new Timer(_ => { TraceStartup(options.ClientDir, "shutdown.native-timeout"); Environment.Exit(Environment.ExitCode); }, null, TimeSpan.FromSeconds(5), Timeout.InfiniteTimeSpan);
                    if (options.VerifyNativeShutdownHang) { TraceStartup(options.ClientDir, "verification.native-shutdown-blocked"); using var blocked = new ManualResetEvent(false); blocked.WaitOne(); }
                    trayMenu?.Dispose(); tray?.Dispose(); window?.Close(); application.Shutdown();
                }
                application.Startup += async (_, _) =>
                {
                    try
                    {
                        var saved = Preferences.Load(options.ClientDir); L.Set(saved.Language);
                        if (options.ServerUri is null)
                        {
                            var pending = await HostHandoff.LoadPendingAsync(options.ClientDir, life.Token);
                            var stored = saved.Hosting == true && saved.Server.Length > 0 && saved.DeviceId.Length > 0 ? await new SettingsStore(Path.Combine(options.ClientDir, "sessions.json")).LoadAsync(saved.Server, saved.DeviceId, life.Token) : null;
                            if (pending is not null && stored?.Network is null) throw new InvalidDataException("设备组身份不一致。");
                            if (pending is not null && !pending.Outgoing && pending.Offer.TargetDeviceId != saved.DeviceId) throw new InvalidDataException("设备组身份不一致。");
                            if (pending is not null && !pending.Outgoing && !string.Equals(Path.GetFullPath(options.DataDir), Path.GetFullPath(pending.DataDir), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("主机移交状态无效。");
                            if (pending is not null) HostHandoff.ValidatePendingForStartup(pending, stored!.Network!, options.StorageRoot.Length > 0 ? options.StorageRoot : options.DataDir);
                            await host.StartAsync(options.AppDir, options.DataDir, options.Port, options.LocalOnly, life.Token, stored?.Network, pending);
                        }
                        window = new MainWindow(options, host); application.MainWindow = window; window.ExitRequested += async () => await StopAsync(); window.Show();
                        if (activationPending) { activationPending = false; Activate(window); }
                        TraceStartup(options.ClientDir, "startup.window-shown");
                        if (options.VerifyOutput is not null) { await NativeVerification.RunAsync(window, options); await StopAsync(); return; }
                        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("assets.app.ico");
                        tray = new Forms.NotifyIcon { Icon = stream is null ? System.Drawing.SystemIcons.Application : new System.Drawing.Icon(stream), Text = "Linchuan", Visible = true };
                        trayMenu = new TrayMenu(() => Activate(window), async () => await StopAsync(), () => window.CheckForUpdatesAsync());
                        tray.MouseUp += (_, e) => { if (e.Button == Forms.MouseButtons.Right) application.Dispatcher.Invoke(trayMenu.ShowForTray); };
                        tray.DoubleClick += (_, _) => application.Dispatcher.Invoke(() => Activate(window));
                    }
                    catch (Exception ex)
                    {
                        if (options.VerifyOutput is not null) { Directory.CreateDirectory(Path.GetDirectoryName(options.VerifyOutput)!); if (!File.Exists(options.VerifyOutput)) File.WriteAllText(options.VerifyOutput, System.Text.Json.JsonSerializer.Serialize(new { passed = false, error = ex.ToString(), packagedProcess = NativeWindowCapture.IsPackagedProcess })); }
                        else AppDialog.Show(L.T(ex.Message) + "\n" + Path.Combine(options.DataDir, "native-backend.stderr.log"), "邻传启动失败", window);
                        Environment.ExitCode = 1; await StopAsync();
                    }
                };
                try { application.Run(); return Environment.ExitCode; }
                finally { life.Cancel(); shutdownGuard?.Dispose(); try { activation.Dispose(); } catch (Exception ex) { TraceStartup(options.ClientDir, "activation.dispose-fault", ex); } }
            }
            finally { ReleaseOwnership(); }
        }
        catch (Exception ex) { AppDialog.Show(ex.Message, "Linchuan"); return 1; }
    }
    private static void Activate(Window window) { window.Show(); if (window.WindowState == WindowState.Minimized) window.WindowState = WindowState.Normal; window.Activate(); }
    private static bool AcquireMutex(Mutex mutex, TimeSpan timeout)
    {
        try { return mutex.WaitOne(timeout); }
        catch (AbandonedMutexException) { return true; }
    }
    private static void TraceStartup(string directory, string phase, Exception? error = null)
    {
        try
        {
            var path = Path.Combine(directory, "startup.log"); ManagedPaths.Check(path);
            var line = DateTime.UtcNow.ToString("O") + " pid=" + Environment.ProcessId + " v=" + AppVersion.Display + " " + phase + (error is null ? "" : " " + error.GetType().Name + " hr=" + error.HResult) + Environment.NewLine;
            if (File.Exists(path) && new FileInfo(path).Length > 64 * 1024) File.WriteAllText(path, line);
            else File.AppendAllText(path, line);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }
}
