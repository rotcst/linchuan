using System.IO.Pipes;
using System.Text;

namespace Linchuan.Desktop.Core;

/// <summary>Single-instance activation pipe. The owner keeps the mutex elsewhere.</summary>
public sealed class ActivationPipe : IAsyncDisposable, IDisposable
{
    private static readonly byte[] Frame = Encoding.ASCII.GetBytes("activate\n");
    private readonly string _name;
    private readonly Action _onActivate;
    private readonly CancellationTokenSource _stop = new();
    private readonly object _gate = new();
    private NamedPipeServerStream? _server;
    private readonly Task _completion;
    private Task? _disposeTask;

    public ActivationPipe(string name, Action onActivate)
    {
        if (string.IsNullOrWhiteSpace(name)) throw new ArgumentException("Pipe name is required.", nameof(name));
        _name = name;
        _onActivate = onActivate ?? throw new ArgumentNullException(nameof(onActivate));

        // Create this synchronously so a pipe-name/ACL failure is reported to App immediately.
        _server = CreateServer();
        _completion = ListenAsync(_server);
    }

    public Task Completion => _completion;

    private NamedPipeServerStream CreateServer() => new(
        _name,
        PipeDirection.In,
        1,
        PipeTransmissionMode.Byte,
        PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

    private async Task ListenAsync(NamedPipeServerStream first)
    {
        var server = first;
        try
        {
            while (!_stop.IsCancellationRequested)
            {
                lock (_gate) _server = server;
                try
                {
                    await server.WaitForConnectionAsync(_stop.Token).ConfigureAwait(false);
                    var request = new byte[Frame.Length];
                    using var requestTimeout = CancellationTokenSource.CreateLinkedTokenSource(_stop.Token);
                    requestTimeout.CancelAfter(TimeSpan.FromSeconds(2));
                    await server.ReadExactlyAsync(request, requestTimeout.Token).ConfigureAwait(false);
                    if (request.AsSpan().SequenceEqual(Frame)) _onActivate();
                }
                catch (OperationCanceledException) when (_stop.IsCancellationRequested) { break; }
                catch (OperationCanceledException) { /* incomplete request: drop and continue */ }
                catch (IOException) { /* bad client or disconnect: drop and continue */ }
                catch (ObjectDisposedException) when (_stop.IsCancellationRequested) { break; }
                finally
                {
                    server.Dispose();
                }

                if (_stop.IsCancellationRequested) break;
                server = CreateServer();
            }
        }
        catch (OperationCanceledException) when (_stop.IsCancellationRequested) { }
        finally
        {
            server.Dispose();
            lock (_gate) _server = null;
        }
    }

    public ValueTask DisposeAsync()
    {
        lock (_gate)
        {
            _disposeTask ??= DisposeCoreAsync();
            return new ValueTask(_disposeTask);
        }
    }

    private async Task DisposeCoreAsync()
    {
        try
        {
            _stop.Cancel();
            lock (_gate) _server?.Dispose();
            await _completion.ConfigureAwait(false);
        }
        finally { _stop.Dispose(); }
    }

    public void Dispose() => DisposeAsync().AsTask().GetAwaiter().GetResult();

    public static async Task<bool> TryNotifyAsync(string name, TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(name)) throw new ArgumentException("Pipe name is required.", nameof(name));
        if (timeout <= TimeSpan.Zero) throw new ArgumentOutOfRangeException(nameof(timeout));
        using var connectTimeout = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        connectTimeout.CancelAfter(timeout);
        try
        {
            using var client = new NamedPipeClientStream(".", name, PipeDirection.Out, PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
            await client.ConnectAsync(connectTimeout.Token).ConfigureAwait(false);
            await client.WriteAsync(Frame, connectTimeout.Token).ConfigureAwait(false);
            await client.FlushAsync(connectTimeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested) { return false; }
        catch (TimeoutException) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
    }
}
