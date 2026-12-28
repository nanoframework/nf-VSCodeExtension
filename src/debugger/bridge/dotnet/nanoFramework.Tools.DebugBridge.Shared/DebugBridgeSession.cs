// Licensed to the .NET Foundation under one or more agreements.
// The .NET Foundation licenses this file to you under the MIT license.

using nanoFramework.Tools.Debugger;
using nanoFramework.Tools.Debugger.WireProtocol;
using nanoFramework.Tools.DebugBridge.Protocol;
using nanoFramework.Tools.DebugBridge.Stepping;
using nanoFramework.Tools.DebugBridge.Symbols;
using WPCommands = nanoFramework.Tools.Debugger.WireProtocol.Commands;

namespace nanoFramework.Tools.DebugBridge;

/// <summary>
/// Result of a connect operation
/// </summary>
public record ConnectResult(bool Success, string? Error = null);

/// <summary>
/// Result of setting a breakpoint
/// </summary>
public record SetBreakpointResult(bool Success, int BreakpointId = 0, bool Verified = false, string? Error = null);

/// <summary>
/// Result of an evaluate operation
/// </summary>
public record EvaluateResult(bool Success, object? Value = null, string? Error = null);

/// <summary>
/// Data returned from successful evaluation
/// </summary>
public class EvaluateResultData
{
    public string Value { get; set; } = "";
    public string Type { get; set; } = "";
    public bool HasChildren { get; set; }
    public int VariablesReference { get; set; }
}

/// <summary>
/// Result of a deploy operation
/// </summary>
public record DeployResult(bool Success, string? Error = null);

/// <summary>
/// Result of a deployment compatibility check
/// </summary>
public record CompatibilityResult(bool Success, string? Error = null);

/// <summary>
/// Verbosity level for debug logging.
/// </summary>
public enum VerbosityLevel
{
    /// <summary>
    /// No logging output.
    /// </summary>
    None = 0,
    
    /// <summary>
    /// Informational messages only (connection status, major operations).
    /// </summary>
    Information = 1,
    
    /// <summary>
    /// Detailed debug messages including internal operations.
    /// </summary>
    Debug = 2
}

/// <summary>
/// Manages a debug session with a nanoFramework device.
/// This class wraps the nf-debugger library and provides a simplified interface
/// for the debug bridge protocol.
/// </summary>
public class DebugBridgeSession : IDisposable
{
    private PortBase? _portManager;
    private NanoDeviceBase? _device;
    private Engine? _engine;

    private bool _isConnected;
    private bool _disposed;
    private VerbosityLevel _verbosity = VerbosityLevel.None;
    
    // Remember the device path for reconnection after USB re-enumeration
    private string? _connectedDevicePath;
    private int _connectedBaudRate = 921600;
    
    // Symbol resolver for source mapping
    private readonly SymbolResolver _symbolResolver = new();
    
    // Assembly manager for tracking device/local assemblies
    private readonly AssemblyManager _assemblyManager = new();
    
    // Variable reference management
    private int _nextVariablesReference = 1;
    private readonly Dictionary<int, object> _variablesReferences = new();

    // Frame ID management  
    private int _nextFrameId = 1;
    private readonly Dictionary<int, (int ThreadId, int Depth, uint MethodToken, string? AssemblyName)> _frameIdMap = new();

    // Breakpoint management
    private int _nextBreakpointId = 1;
    private readonly Dictionary<int, BreakpointInfo> _breakpoints = new();
    private readonly List<WPCommands.Debugging_Execution_BreakpointDef> _activeBreakpointDefs = new();

    // The device only has one list of breakpoints: the one the debugger is waiting for (step, entry point, assemblies
    // loaded), if any, is installed along with the user ones
    private readonly object _breakpointLock = new();
    private WPCommands.Debugging_Execution_BreakpointDef? _internalBreakpointDef;
    private bool _internalBreakpointDirty;

    // Current execution state
    private uint[]? _lastThreadList;
    private uint _stoppedThreadId;
    private readonly object _executionMonitorLock = new();
    private CancellationTokenSource? _executionMonitorCts;
    private Task _executionMonitor = Task.CompletedTask;
    private Task _rebootRecovery = Task.CompletedTask;
    private Task<bool> _monitorResume = Task.FromResult(true);
    private SourceStepper? _monitorStepper;
    private bool _stopReported;

    /// <summary>
    /// Event raised when a debug event occurs (stopped, thread, output, etc.)
    /// </summary>
    public event EventHandler<BridgeEvent>? OnEvent;

    /// <summary>
    /// Set the verbosity level for logging.
    /// </summary>
    /// <param name="level">The verbosity level: None, Information, or Debug</param>
    public void SetVerbosity(VerbosityLevel level)
    {
        _verbosity = level;
        LogMessage(LogLevel.Info, $"Verbosity level set to: {level}");
    }

    /// <summary>
    /// Set verbosity from string value (for command-line parsing).
    /// </summary>
    /// <param name="level">Verbosity level as string: "none", "information", "debug"</param>
    public void SetVerbosity(string level)
    {
        _verbosity = level?.ToLowerInvariant() switch
        {
            "none" => VerbosityLevel.None,
            "information" or "info" => VerbosityLevel.Information,
            "debug" or "verbose" => VerbosityLevel.Debug,
            _ => VerbosityLevel.Information
        };
        LogMessage(LogLevel.Info, $"Verbosity level set to: {_verbosity}");
    }

    /// <summary>
    /// Enable or disable verbose logging (legacy method, sets to Debug if true).
    /// </summary>
    [Obsolete("Use SetVerbosity(VerbosityLevel) instead")]
    public void SetVerbose(bool verbose)
    {
        _verbosity = verbose ? VerbosityLevel.Debug : VerbosityLevel.None;
    }

    /// <summary>
    /// Connect to a nanoFramework device
    /// </summary>
    /// <param name="device">Device path (COM port, IP address, etc.)</param>
    /// <param name="baudRate">Baud rate for serial connections</param>
    /// <returns>Result indicating success or failure</returns>
    public async Task<ConnectResult> Connect(string device, int baudRate = 921600)
    {
        try
        {
            LogAlways($"Connecting to device: {device} at baud rate {baudRate}");

            // Remember device path for potential reconnection
            _connectedDevicePath = device;
            _connectedBaudRate = baudRate;

            // Determine if this is a serial or network connection
            bool isNetworkConnection = device.Contains(':') && !device.StartsWith("COM", StringComparison.OrdinalIgnoreCase);
            
            if (isNetworkConnection)
            {
                // TCP/IP connection
                _portManager = PortBase.CreateInstanceForNetwork(true);
            }
            else
            {
                // Serial connection
                _portManager = PortBase.CreateInstanceForSerial(
                    startDeviceWatchers: false, // We'll manually connect
                    portExclusionList: null,
                    bootTime: 1000);
            }

            // Wait for device enumeration
            var waitForEnumeration = Task.Run(async () =>
            {
                while (!_portManager.IsDevicesEnumerationComplete)
                {
                    await Task.Delay(100);
                }
            });

            // Start device scanning
            _portManager.StartDeviceWatchers();
            
            // Wait for enumeration with timeout
            if (await Task.WhenAny(waitForEnumeration, Task.Delay(5000)) != waitForEnumeration)
            {
                LogDebug("Device enumeration timed out, attempting direct connection...");
            }

            // Find the device
            _device = _portManager.NanoFrameworkDevices.FirstOrDefault(d => 
                d.ConnectionId?.Contains(device, StringComparison.OrdinalIgnoreCase) == true ||
                d.Description?.Contains(device, StringComparison.OrdinalIgnoreCase) == true);

            if (_device == null)
            {
                // Try direct connection if device not found in enumeration
                LogDebug($"Device not found in enumeration, checking available devices...");
                
                foreach (var dev in _portManager.NanoFrameworkDevices)
                {
                    LogDebug($"  Available: {dev.Description} ({dev.ConnectionId})");
                }

                // On macOS/Linux, the device watcher may not detect all serial ports
                // (e.g., tty.usbmodem* on macOS, ttyACM* on Linux)
                // Try to add the device directly using the provided path
                LogDebug($"Attempting to add device directly: {device}");
                _device = _portManager.AddDevice(device);

                if (_device == null)
                {
                    return new ConnectResult(false, $"Device '{device}' not found. Make sure it's connected and running nanoFramework.");
                }
            }

            LogAlways($"Found device: {_device.Description}");

            // Create debug engine
            _device.CreateDebugEngine();
            _engine = _device.DebugEngine;

            if (_engine == null)
            {
                return new ConnectResult(false, "Failed to create debug engine");
            }

            // Configure debug engine
            _engine.StopDebuggerOnConnect = true;
            _engine.Silent = false;

            // Subscribe to debug engine events
            _engine.OnMessage += OnEngineMessage;

            // Connect to the device with retries
            LogDebug("Connecting to debug engine...");
            bool connected = false;
            int maxRetries = 3;
            
            for (int attempt = 1; attempt <= maxRetries && !connected; attempt++)
            {
                if (attempt > 1)
                {
                    LogDebug($"Retry attempt {attempt}/{maxRetries}...");
                    await Task.Delay(1000); // Wait a bit before retry
                }
                
                try
                {
                    connected = _engine.Connect(5000, true, true);
                }
                catch (Exception ex)
                {
                    LogDebug($"Connect attempt {attempt} failed: {ex.Message}");
                }
            }

            if (!connected)
            {
                return new ConnectResult(false, "Failed to connect to device debug engine. Try resetting the device or unplugging and reconnecting it.");
            }

            // Update debug flags to enable source-level debugging
            LogDebug("Enabling source-level debugging...");
            bool debugFlagsUpdated = _engine.UpdateDebugFlags();
            LogDebug($"UpdateDebugFlags returned: {debugFlagsUpdated}");
            
            // Get current execution mode to verify
            var executionMode = _engine.GetExecutionMode();
            LogDebug($"Current execution mode: 0x{(uint)executionMode:X8}");
            
            // If device is already running and we haven't enabled source-level debugging, do it explicitly
            if (!debugFlagsUpdated)
            {
                LogDebug("Explicitly setting SourceLevelDebugging mode...");
                bool modeSet = _engine.SetExecutionMode(
                    nanoFramework.Tools.Debugger.WireProtocol.Commands.DebuggingExecutionChangeConditions.State.SourceLevelDebugging, 
                    0);
                LogDebug($"SetExecutionMode returned: {modeSet}");
            }

            _isConnected = true;
            
            // Send initialized event
            RaiseEvent("initialized", new { });
            
            LogAlways("Connected successfully!");
            return new ConnectResult(true);
        }
        catch (Exception ex)
        {
            LogError($"Connection error: {ex.Message}. Ensure the device is connected, running nanoFramework, and the COM port is correct.");
            return new ConnectResult(false, ex.Message);
        }
    }

    /// <summary>
    /// Disconnect from the device
    /// </summary>
    public async Task Disconnect()
    {
        try
        {
            await StopExecutionMonitor();
            
            if (_engine != null)
            {
                // Unsubscribe from events
                _engine.OnMessage -= OnEngineMessage;
                
                _engine.Stop();
                _engine.Dispose();
                _engine = null;
            }

            if (_device != null)
            {
                _device.Disconnect(true);
                _device = null;
            }

            if (_portManager != null)
            {
                _portManager.StopDeviceWatchers();
                _portManager = null;
            }
        }
        catch (Exception ex)
        {
            LogError($"Disconnect error: {ex.Message}");
        }
        
        await Task.CompletedTask;
        _isConnected = false;
        
        ClearState();
    }

    /// <summary>
    /// Set a breakpoint at the specified location
    /// </summary>
    public async Task<SetBreakpointResult> SetBreakpoint(string file, int line, int breakpointId, string? condition = null)
    {
        if (!_isConnected || _engine == null)
        {
            return new SetBreakpointResult(false, Error: "Not connected");
        }

        try
        {
            LogDebug($"SetBreakpoint: Requested breakpoint at {file}:{line}");
            _nextBreakpointId = Math.Max(_nextBreakpointId, breakpointId + 1);
            
            // Try to resolve the source location to an IL offset using loaded symbols
            var bpLocation = _symbolResolver.GetBreakpointLocation(file, line);
            
            if (bpLocation != null)
            {
                LogDebug($"SetBreakpoint: Resolved to line {bpLocation.Line}, IL offset {bpLocation.ILOffset}");
            }
            
            var bpDef = bpLocation != null ? CreateBreakpointDef(breakpointId, bpLocation) : null;
            var breakpoint = new BreakpointInfo
            {
                Id = breakpointId,
                Verified = bpDef != null,
                Line = bpLocation?.Line ?? line,
                Source = new SourceInfo { Path = bpLocation?.SourceFile ?? file, Name = Path.GetFileName(file) }
            };

            lock (_breakpointLock)
            {
                _breakpoints[breakpointId] = breakpoint;
                if (bpDef != null)
                {
                    _activeBreakpointDefs.Add(bpDef);
                }
            }

            if (bpDef != null)
            {
                LogDebug($"Setting breakpoint on device: id={breakpointId}, md=0x{bpDef.m_md:X8}, IP={bpDef.m_IP}");
                if (!InstallBreakpoints())
                {
                    LogDebug("Warning: Failed to set breakpoint on device");
                    breakpoint.Verified = false;
                    breakpoint.Message = "Failed to set breakpoint on device";
                }
            }
            else
            {
                breakpoint.Message = bpLocation == null
                    ? "Breakpoint pending - symbols not loaded"
                    : "Breakpoint pending - assembly not loaded on the device";
                LogDebug(breakpoint.Message);
            }
            
            await Task.CompletedTask;
            
            // Send breakpoint event
            RaiseEvent("breakpoint", new BreakpointEventBody
            {
                Reason = "changed",
                Breakpoint = breakpoint
            });
            
            return new SetBreakpointResult(true, breakpointId, breakpoint.Verified);
        }
        catch (Exception ex)
        {
            LogInfo($"SetBreakpoint error: {ex.Message}");
            return new SetBreakpointResult(false, Error: ex.Message);
        }
    }

    /// <summary>
    /// Remove a breakpoint
    /// </summary>
    public async Task<bool> RemoveBreakpoint(int breakpointId)
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            LogDebug($"Removing breakpoint {breakpointId}");
            
            bool removed;
            lock (_breakpointLock)
            {
                removed = _breakpoints.Remove(breakpointId);
                if (removed)
                {
                    _activeBreakpointDefs.RemoveAll(bp => bp.m_id == breakpointId);
                }
            }
            if (removed)
            {
                InstallBreakpoints();
                
                await Task.CompletedTask;
                return true;
            }
            
            return false;
        }
        catch (Exception ex)
        {
            LogInfo($"RemoveBreakpoint error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Create the device breakpoint for a source location.
    /// </summary>
    /// <returns>The breakpoint, or null if the assembly isn't (yet) known to be loaded on the device</returns>
    private WPCommands.Debugging_Execution_BreakpointDef? CreateBreakpointDef(int id, BreakpointLocation location)
    {
        var assemblyIndex = _assemblyManager.GetAssemblyIndex(location.AssemblyName);
        if (assemblyIndex == null)
        {
            return null;
        }

        location.AssemblyIdx = assemblyIndex.Value;
        return new WPCommands.Debugging_Execution_BreakpointDef
        {
            m_id = (short)id,
            m_flags = WPCommands.Debugging_Execution_BreakpointDef.c_HARD,
            m_md = location.DeviceMethodIndex,
            m_IP = location.ILOffset,
            m_pid = WPCommands.Debugging_Execution_BreakpointDef.c_PID_ANY,
            m_depth = 0
        };
    }

    /// <summary>
    /// Install the user breakpoints, and the one the debugger is waiting for if any, on the device.
    /// </summary>
    private bool InstallBreakpoints()
    {
        lock (_breakpointLock)
        {
            var definitions = _activeBreakpointDefs.ToList();
            if (_internalBreakpointDef != null)
            {
                definitions.Add(_internalBreakpointDef);
            }
            bool installed = _engine?.SetBreakpoints(definitions.ToArray()) ?? false;
            if (installed)
            {
                _internalBreakpointDirty = false;
            }
            return installed;
        }
    }

    private bool SetInternalBreakpoint(WPCommands.Debugging_Execution_BreakpointDef? definition)
    {
        lock (_breakpointLock)
        {
            if (definition == null && _internalBreakpointDef == null && !_internalBreakpointDirty)
            {
                return true;
            }
            _internalBreakpointDef = definition;
            _internalBreakpointDirty = true;
            return InstallBreakpoints();
        }
    }

    /// <summary>
    /// Check if the device is stopped. All the bits are set in Unknown, which is returned when the device doesn't reply.
    /// </summary>
    private static bool IsStopped(WPCommands.DebuggingExecutionChangeConditions.State state)
        => state != WPCommands.DebuggingExecutionChangeConditions.State.Unknown
            && (state & WPCommands.DebuggingExecutionChangeConditions.State.Stopped) != 0;

    /// <summary>
    /// Get all the breakpoints hit. The device queues them and several can be hit at the same place, any left in the
    /// queue would be reported as the reason of the next stop.
    /// </summary>
    private List<WPCommands.Debugging_Execution_BreakpointDef> DequeueBreakpointHits()
    {
        var hits = new List<WPCommands.Debugging_Execution_BreakpointDef>();

        // The queue of the device is smaller than this
        for (int i = 0; i < 16; i++)
        {
            var hit = _engine?.GetBreakpointStatus();
            if (hit == null || hit.m_flags == 0)
            {
                break;
            }

            LogDebug($"Breakpoint hit: id={hit.m_id}, flags=0x{hit.m_flags:X4}, pid={hit.m_pid}, md=0x{hit.m_md:X8}, IP=0x{hit.m_IP:X4}, depth={hit.m_depth}");
            hits.Add(hit);

            if ((hit.m_flags & WPCommands.Debugging_Execution_BreakpointDef.c_LAST_BREAKPOINT) != 0)
            {
                break;
            }
        }

        return hits;
    }

    /// <summary>
    /// Get the thread to report as stopped: the one that hit the breakpoint or, without one, preferably the last one
    /// the user was looking at.
    /// </summary>
    private uint GetStoppedThread(WPCommands.Debugging_Execution_BreakpointDef? hit)
    {
        if (hit != null)
        {
            return hit.m_pid;
        }

        _lastThreadList = _engine?.GetThreadList();
        var threads = _lastThreadList ?? [];
        return threads.Contains(_stoppedThreadId) ? _stoppedThreadId : threads.FirstOrDefault(1u);
    }

    private IReadOnlyList<StepFrame> GetFrames(uint pid)
        => _engine?.GetThreadStack(pid)?.m_data?.Select(call => new StepFrame(call.m_md, call.m_IP)).ToArray() ?? [];

    private void RaiseStopped(string reason, WPCommands.Debugging_Execution_BreakpointDef? userBreakpoint = null)
    {
        _stopReported = true;
        RaiseEvent("stopped", new StoppedEventBody
        {
            Reason = reason,
            ThreadId = (int)_stoppedThreadId,
            AllThreadsStopped = true,
            HitBreakpointIds = userBreakpoint != null ? new[] { (int)userBreakpoint.m_id } : null
        });
    }

    /// <summary>
    /// Continue execution
    /// </summary>
    public async Task<bool> Continue(int threadId)
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            LogDebug($"Continuing execution (thread {threadId})");
            await StopExecutionMonitor(finishRebootRecovery: true);
            if (!SetInternalBreakpoint(null))
            {
                LogError("Failed to clear the internal breakpoint on the device");
                return false;
            }

            bool resumed = await ResumeExecution();
            if (!resumed && IsStopped(_engine.GetExecutionMode()))
            {
                LogError("Failed to resume execution");
                return false;
            }
            if (!resumed)
            {
                LogError("Resume was not confirmed; continuing to monitor the device");
            }
            ResumeAndMonitor(resumeExecution: Task.FromResult(resumed));
            return true;
        }
        catch (Exception ex)
        {
            LogInfo($"Continue error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Pause execution
    /// </summary>
    public async Task<bool> Pause(int threadId)
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            LogDebug($"Pausing execution (thread {threadId})");
            await StopExecutionMonitor(finishRebootRecovery: true);

            if (_stopReported)
            {
                // It stopped by itself in the meantime
                return true;
            }

            if (!_engine.PauseExecution())
            {
                LogError("Failed to pause execution");
                ResumeAndMonitor(_monitorStepper, _monitorResume);
                return false;
            }

            // Abandon the step in progress, if any
            SetInternalBreakpoint(null);
            DequeueBreakpointHits();

            if (threadId > 0)
            {
                _stoppedThreadId = (uint)threadId;
            }
            _stoppedThreadId = GetStoppedThread(null);
            RaiseStopped("pause");
            return true;
        }
        catch (Exception ex)
        {
            LogInfo($"Pause error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Step to the next statement, running the methods called by the current one
    /// </summary>
    public Task<bool> StepOver(int threadId) => Step(threadId, StepKind.Over);

    /// <summary>
    /// Step to the next statement, entering the methods with source called by the current one
    /// </summary>
    public Task<bool> StepIn(int threadId) => Step(threadId, StepKind.In);

    /// <summary>
    /// Run until the current method returns
    /// </summary>
    public Task<bool> StepOut(int threadId) => Step(threadId, StepKind.Out);

    /// <summary>
    /// Start a step. It completes in the background, there is no limit to the time a statement can take, and is
    /// reported with a "stopped" event.
    /// </summary>
    private async Task<bool> Step(int threadId, StepKind kind)
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            await StopExecutionMonitor(finishRebootRecovery: true);

            uint pid = threadId > 0 ? (uint)threadId : _stoppedThreadId;
            var frames = GetFrames(pid);
            if (frames.Count == 0)
            {
                LogError($"Cannot step: thread {pid} has no stack frames");
                return false;
            }

            var stepper = new SourceStepper(pid, kind, frames, GetStatementForFrame);
            LogDebug($"Step {kind} (thread {pid}): depth={stepper.Definition.m_depth}, IL range=[0x{stepper.Definition.m_IPStart:X4}, 0x{stepper.Definition.m_IPEnd:X4})");

            if (!SetInternalBreakpoint(stepper.Definition))
            {
                SetInternalBreakpoint(null);
                LogError("Failed to start the step on the device");
                return false;
            }

            bool resumed = await ResumeExecution();
            if (!resumed && IsStopped(_engine.GetExecutionMode()))
            {
                SetInternalBreakpoint(null);
                LogError("Failed to start step execution");
                return false;
            }

            if (!resumed)
            {
                LogError("Step resume was not confirmed; continuing to monitor the device");
            }
            ResumeAndMonitor(stepper, Task.FromResult(resumed));
            return true;
        }
        catch (Exception ex)
        {
            LogError($"Step error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Resume the execution and wait in the background for the device to stop
    /// </summary>
    private void ResumeAndMonitor(SourceStepper? stepper = null, Task<bool>? resumeExecution = null)
    {
        lock (_executionMonitorLock)
        {
            _executionMonitorCts?.Cancel();
            _executionMonitorCts = new CancellationTokenSource();
            _stopReported = false;
            _monitorStepper = stepper;
            _monitorResume = resumeExecution ?? ResumeExecution();
            var token = _executionMonitorCts.Token;
            var resume = _monitorResume;
            _executionMonitor = Task.Run(() => MonitorExecution(stepper, token, resume));
        }
    }

    private Task<bool> ResumeExecution()
    {
        var engine = _engine;
        return Task.Run(() =>
        {
            try
            {
                return engine?.ResumeExecution() ?? false;
            }
            catch (Exception ex)
            {
                LogDebug($"ResumeExecution failed: {ex.Message}");
                return false;
            }
        });
    }

    private async Task StopExecutionMonitor(bool finishRebootRecovery = false)
    {
        while (true)
        {
            Task wait;
            lock (_executionMonitorLock)
            {
                if (_executionMonitorCts == null)
                {
                    return;
                }
                if (finishRebootRecovery && !_rebootRecovery.IsCompleted)
                {
                    wait = _rebootRecovery;
                }
                else
                {
                    _executionMonitorCts.Cancel();
                    _executionMonitorCts = null;
                    wait = _executionMonitor;
                }
            }
            await wait;
        }
    }

    /// <summary>
    /// Resume the execution, wait for the device to stop and complete the step in progress if any
    /// </summary>
    private async Task MonitorExecution(SourceStepper? stepper, CancellationToken cancellationToken, Task<bool> resume)
    {
        // Don't wait for it: the library sleeps for 500ms after the device replies, which adds up when stepping
        try
        {
            while (_isConnected && _engine != null)
            {
                await Task.Delay(50, cancellationToken);

                var state = _engine.GetExecutionMode();
                cancellationToken.ThrowIfCancellationRequested();

                if (state == WPCommands.DebuggingExecutionChangeConditions.State.Unknown)
                {
                    // No reply. A device that rebooted while stepping has lost the step and the breakpoints.
                    if (stepper != null && !_engine.IsConnectedTonanoCLR)
                    {
                        LogDebug("Lost the device while stepping");
                        var recovery = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                        lock (_executionMonitorLock)
                        {
                            cancellationToken.ThrowIfCancellationRequested();
                            _rebootRecovery = recovery.Task;
                        }
                        try
                        {
                            await HandleDeviceRebootDuringDebug(cancellationToken);
                        }
                        finally
                        {
                            recovery.TrySetResult();
                        }
                        return;
                    }
                    if (stepper == null && !_engine.IsConnectedTonanoCLR)
                    {
                        LogError("Lost the device while monitoring execution");
                        RaiseStopped("exception");
                        return;
                    }
                    continue;
                }

                if (!IsStopped(state))
                {
                    continue;
                }

                var hits = DequeueBreakpointHits();
                if (hits.Count == 0)
                {
                    if (!resume.IsCompleted)
                    {
                        // This can be the state before resuming
                        continue;
                    }
                    if (!await resume)
                    {
                        LogError("Failed to resume execution");
                        SetInternalBreakpoint(null);
                        _stoppedThreadId = GetStoppedThread(null);
                        RaiseStopped("pause");
                        return;
                    }
                }

                var userHit = hits.FirstOrDefault(hit => hit.m_id > 0);

                if (stepper == null)
                {
                    ReportMonitorStop(hits);
                    return;
                }

                var outcome = stepper.OnStopped(hits, GetFrames(stepper.Definition.m_pid));
                LogDebug($"Step stopped: {outcome}");

                switch (outcome)
                {
                    case StepOutcome.Continue:
                        if (!SetInternalBreakpoint(stepper.Definition))
                        {
                            LogError("Failed to install the next step breakpoint; execution remains stopped");
                            SetInternalBreakpoint(null);
                            _stoppedThreadId = GetStoppedThread(null);
                            RaiseStopped("pause");
                            return;
                        }
                        resume = ResumeExecution();
                        _monitorResume = resume;
                        break;

                    case StepOutcome.ThreadExited:
                        stepper = null;
                        _monitorStepper = null;
                        if (!SetInternalBreakpoint(null))
                        {
                            LogError("Failed to clear the step breakpoint after thread exit; execution remains stopped");
                            _stoppedThreadId = GetStoppedThread(null);
                            RaiseStopped("pause");
                            return;
                        }
                        resume = ResumeExecution();
                        _monitorResume = resume;
                        break;

                    default:
                        if (!SetInternalBreakpoint(null))
                        {
                            LogError("Failed to clear the completed step breakpoint; it will be retried before continuing");
                        }

                        _stoppedThreadId = GetStoppedThread(userHit ?? hits.FirstOrDefault());
                        RaiseStopped(userHit != null ? "breakpoint" : "step", userHit);
                        return;
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Expected when the user pauses, continues, steps or disconnects. Whatever comes next has to be sent after
            // the resume request.
            await resume;
        }
        catch (Exception ex)
        {
            LogError($"Error waiting for the device to stop: {ex.Message}");
        }
    }

    private void ReportMonitorStop(IReadOnlyList<WPCommands.Debugging_Execution_BreakpointDef> hits)
    {
        var userHit = hits.FirstOrDefault(hit => hit.m_id > 0);
        bool entryHit = userHit == null && hits.Any(hit => hit.m_id == -2);
        if (entryHit && !SetInternalBreakpoint(null))
        {
            LogError("Failed to clear the entry breakpoint; it will be retried before continuing");
        }
        _stoppedThreadId = GetStoppedThread(userHit ?? hits.FirstOrDefault());
        RaiseStopped(userHit != null ? "breakpoint" : entryHit ? "entry" : "pause", userHit);
    }

    /// <summary>
    /// Get list of threads
    /// </summary>
    public async Task<List<ThreadInfo>> GetThreads()
    {
        var threads = new List<ThreadInfo>();
        
        if (!_isConnected || _engine == null)
        {
            return threads;
        }

        try
        {
            LogDebug("Getting thread list...");
            
            // Get thread list from device
            _lastThreadList = _engine.GetThreadList();
            
            if (_lastThreadList != null)
            {
                foreach (var pid in _lastThreadList)
                {
                    // Get thread stack to determine thread status
                    var stack = _engine.GetThreadStack(pid);
                    
                    string threadName;
                    if (stack != null && stack.m_data != null && stack.m_data.Length > 0)
                    {
                        // The oldest frame is the entry point of the thread
                        var entryFrame = stack.m_data[0];
                        var methodName = _engine.GetMethodName(entryFrame.m_md, false);
                        threadName = !string.IsNullOrEmpty(methodName) 
                            ? $"Thread {pid} ({methodName})" 
                            : $"Thread {pid}";
                    }
                    else
                    {
                        threadName = $"Thread {pid}";
                    }
                    
                    threads.Add(new ThreadInfo { Id = (int)pid, Name = threadName });
                }
                
                LogDebug($"Found {threads.Count} threads");
            }
            else
            {
                LogDebug("No threads found, adding default main thread");
                threads.Add(new ThreadInfo { Id = 1, Name = "Main Thread" });
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetThreads error: {ex.Message}");
            // Return at least a main thread placeholder
            threads.Add(new ThreadInfo { Id = 1, Name = "Main Thread" });
        }

        await Task.CompletedTask;
        return threads;
    }

    /// <summary>
    /// Get stack trace for a thread, executing frame first
    /// </summary>
    /// <returns>The requested frames and the total number of frames in the thread</returns>
    public async Task<(List<StackFrameInfo> Frames, int TotalFrames)> GetStackTrace(int threadId, int startFrame, int levels)
    {
        var frames = new List<StackFrameInfo>();
        int totalFrames = 0;
        
        if (!_isConnected || _engine == null)
        {
            LogDebug("GetStackTrace: Not connected or engine is null");
            return (frames, totalFrames);
        }

        try
        {
            LogDebug($"Getting stack trace for thread {threadId} (startFrame={startFrame}, levels={levels})...");
            
            // Make sure we have a valid thread ID - use stored ID if 0 was passed
            uint pid = threadId > 0 ? (uint)threadId : _stoppedThreadId;
            LogDebug($"Using thread PID: {pid} (passed threadId={threadId}, _stoppedThreadId={_stoppedThreadId})");
            
            // Get thread stack from device
            var stack = _engine.GetThreadStack(pid);
            
            if (stack != null && stack.m_data != null)
            {
                totalFrames = stack.m_data.Length;
                int endFrame = levels > 0 
                    ? Math.Min(startFrame + levels, stack.m_data.Length) 
                    : stack.m_data.Length;
                
                LogDebug($"Stack has {stack.m_data.Length} frames, returning {startFrame} to {endFrame}");
                
                for (int i = startFrame; i < endFrame; i++)
                {
                    // The device lists the oldest frame first
                    int depth = stack.m_data.Length - 1 - i;
                    var frame = stack.m_data[depth];
                    var frameId = _nextFrameId++;
                    
                    // Get method name
                    var methodName = _engine.GetMethodName(frame.m_md, true) ?? $"Frame {i}";
                    
                    // Try to get source location from symbols
                    SourceInfo? sourceInfo = null;
                    int line = 0;
                    int column = 0;
                    string? assemblyName = null;
                    
                    // Look up source location using the symbol resolver
                    // The method token from the device is the nanoFramework token
                    // We need to match it against our loaded .pdbx files
                    var (sourceLocation, foundAssemblyName) = TryGetSourceLocationForFrame(frame.m_md, frame.m_IP);
                    
                    if (sourceLocation != null)
                    {
                        sourceInfo = new SourceInfo
                        {
                            Path = sourceLocation.SourceFile,
                            Name = Path.GetFileName(sourceLocation.SourceFile)
                        };
                        line = sourceLocation.Line;
                        column = sourceLocation.Column;
                        assemblyName = foundAssemblyName;
                        LogDebug($"Frame {i}: {methodName} at {sourceLocation.SourceFile}:{line}");
                    }
                    
                    // Store frame info including method token and assembly name for variable lookup
                    _frameIdMap[frameId] = ((int)pid, depth, frame.m_md, assemblyName);
                    
                    var stackFrame = new StackFrameInfo
                    {
                        Id = frameId,
                        Name = methodName,
                        Source = sourceInfo,
                        Line = line,
                        Column = column
                    };
                    
                    frames.Add(stackFrame);
                }
            }
            else
            {
                LogDebug($"Could not get stack trace from device for thread {pid} (stack={stack}, m_data={(stack?.m_data == null ? "null" : stack.m_data.Length.ToString() + " frames")})");
                
                // Try refreshing the thread list to see what's available
                var currentThreads = _engine.GetThreadList();
                if (currentThreads != null)
                {
                    LogDebug($"Current thread list: [{string.Join(", ", currentThreads)}]");
                }
                else
                {
                    LogDebug("Current thread list is NULL");
                }
                
                // Return placeholder frame
                var frameId = _nextFrameId++;
                _frameIdMap[frameId] = ((int)pid, 0, 0, null);
                
                frames.Add(new StackFrameInfo
                {
                    Id = frameId,
                    Name = "Main()",
                    Line = 1,
                    Column = 1
                });
                totalFrames = 1;
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetStackTrace error: {ex.Message}");
        }

        await Task.CompletedTask;
        return (frames, totalFrames);
    }

    /// <summary>
    /// Get scopes for a stack frame
    /// </summary>
    public async Task<List<ScopeInfo>> GetScopes(int frameId)
    {
        var scopes = new List<ScopeInfo>();
        
        if (!_isConnected || _engine == null || !_frameIdMap.ContainsKey(frameId))
        {
            return scopes;
        }

        try
        {
            var (threadId, depth, methodToken, assemblyName) = _frameIdMap[frameId];
            LogDebug($"Getting scopes for frame {frameId} (thread {threadId}, depth {depth}, method 0x{methodToken:X8}, assembly {assemblyName ?? "unknown"})");
            
            // Get stack frame info to determine number of locals and arguments
            var (numArgs, numLocals, evalStackDepth, success) = _engine.GetStackFrameInfo((uint)threadId, (uint)depth);
            
            if (success)
            {
                LogDebug($"Frame has {numArgs} arguments, {numLocals} locals, eval stack depth {evalStackDepth}");
                
                // Create Locals scope
                var localsRef = _nextVariablesReference++;
                _variablesReferences[localsRef] = new ScopeReference 
                { 
                    Type = ScopeType.Locals, 
                    ThreadId = threadId, 
                    Depth = depth,
                    Count = (int)numLocals,
                    MethodToken = methodToken,
                    AssemblyName = assemblyName
                };
                scopes.Add(new ScopeInfo 
                { 
                    Name = "Locals", 
                    VariablesReference = localsRef, 
                    NamedVariables = (int)numLocals,
                    Expensive = false 
                });
                
                // Create Arguments scope if there are any
                if (numArgs > 0)
                {
                    var argsRef = _nextVariablesReference++;
                    _variablesReferences[argsRef] = new ScopeReference 
                    { 
                        Type = ScopeType.Arguments, 
                        ThreadId = threadId, 
                        Depth = depth,
                        Count = (int)numArgs,
                        MethodToken = methodToken,
                        AssemblyName = assemblyName
                    };
                    scopes.Add(new ScopeInfo 
                    { 
                        Name = "Arguments", 
                        VariablesReference = argsRef,
                        NamedVariables = (int)numArgs,
                        Expensive = false 
                    });
                }
            }
            else
            {
                LogDebug("Could not get stack frame info, using placeholders");
                
                // Placeholder scopes
                var localsRef = _nextVariablesReference++;
                _variablesReferences[localsRef] = new ScopeReference 
                { 
                    Type = ScopeType.Locals, 
                    ThreadId = threadId, 
                    Depth = depth,
                    MethodToken = methodToken,
                    AssemblyName = assemblyName
                };
                scopes.Add(new ScopeInfo { Name = "Locals", VariablesReference = localsRef, Expensive = false });
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetScopes error: {ex.Message}");
        }

        await Task.CompletedTask;
        return scopes;
    }

    /// <summary>
    /// Get variables for a scope or parent variable
    /// </summary>
    public async Task<List<VariableInfo>> GetVariables(int variablesReference, int? start, int? count)
    {
        var variables = new List<VariableInfo>();
        
        if (!_isConnected || _engine == null || !_variablesReferences.ContainsKey(variablesReference))
        {
            return variables;
        }

        try
        {
            var reference = _variablesReferences[variablesReference];
            
            if (reference is ScopeReference scopeRef)
            {
                LogDebug($"Getting variables for {scopeRef.Type} scope (thread {scopeRef.ThreadId}, depth {scopeRef.Depth})");
                
                // Try to get local variable names from PDB
                string[]? variableNames = null;
                if (scopeRef.Type == ScopeType.Locals && scopeRef.AssemblyName != null && scopeRef.MethodToken != 0)
                {
                    variableNames = _symbolResolver.GetLocalVariableNames(scopeRef.AssemblyName, scopeRef.MethodToken);
                    if (variableNames != null)
                    {
                        LogDebug($"Found {variableNames.Length} local variable names from PDB: [{string.Join(", ", variableNames)}]");
                    }
                }
                
                int startIndex = start ?? 0;
                int maxCount = count ?? scopeRef.Count;
                
                for (int i = startIndex; i < Math.Min(startIndex + maxCount, scopeRef.Count); i++)
                {
                    Engine.StackValueKind kind = scopeRef.Type == ScopeType.Arguments 
                        ? Engine.StackValueKind.Argument 
                        : Engine.StackValueKind.Local;
                    
                    // Determine the variable name
                    string? varName = null;
                    bool isUserVariable = true;
                    
                    if (variableNames != null && i < variableNames.Length)
                    {
                        varName = variableNames[i];
                        // Check if this is a compiler-generated variable (name like "local0", "local1", etc.)
                        // These are internal compiler variables that shouldn't be shown to the user
                        if (System.Text.RegularExpressions.Regex.IsMatch(varName, @"^local\d+$"))
                        {
                            isUserVariable = false;
                        }
                    }
                    else
                    {
                        // No symbol info for this variable - it's likely a compiler-generated temporary
                        varName = scopeRef.Type == ScopeType.Arguments ? $"arg{i}" : $"local{i}";
                        // For locals without symbol names, hide them (compiler-generated)
                        // For arguments, we always show them
                        isUserVariable = scopeRef.Type == ScopeType.Arguments;
                    }
                    
                    // Skip compiler-generated variables (locals without proper names from PDB)
                    if (!isUserVariable)
                    {
                        LogDebug($"Skipping compiler-generated variable: {varName}");
                        continue;
                    }
                    
                    try
                    {
                        var runtimeValue = _engine.GetStackFrameValue(
                            (uint)scopeRef.ThreadId,
                            (uint)scopeRef.Depth, 
                            kind, 
                            (uint)i);
                        
                        if (runtimeValue != null)
                        {
                            var varInfo = CreateVariableInfo(runtimeValue, varName);
                            variables.Add(varInfo);
                        }
                        else
                        {
                            variables.Add(new VariableInfo
                            {
                                Name = varName,
                                Value = "<unavailable>",
                                Type = "unknown",
                                VariablesReference = 0
                            });
                        }
                    }
                    catch (Exception ex)
                    {
                        LogDebug($"Error getting variable {i}: {ex.Message}");
                        variables.Add(new VariableInfo
                        {
                            Name = varName,
                            Value = "<error>",
                            Type = "unknown",
                            VariablesReference = 0
                        });
                    }
                }
            }
            else if (reference is RuntimeValueReference rvRef)
            {
                // Expanding a complex object - lazy load fields/elements
                LogDebug("Expanding runtime value children");
                
                if (rvRef.Value == null || _engine == null)
                {
                    LogDebug("RuntimeValue or engine is null");
                }
                else if (rvRef.Value.IsArray || rvRef.Value.IsArrayReference)
                {
                    // Expand array elements
                    variables.AddRange(GetArrayElements(rvRef.Value));
                }
                else
                {
                    // Expand object fields
                    variables.AddRange(GetObjectFields(rvRef.Value));
                }
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetVariables error: {ex.Message}");
        }

        await Task.CompletedTask;
        return variables;
    }
    
    /// <summary>
    /// Get array elements for expansion
    /// </summary>
    private List<VariableInfo> GetArrayElements(RuntimeValue arrayValue)
    {
        var elements = new List<VariableInfo>();
        
        try
        {
            uint length = arrayValue.Length;
            LogDebug($"Getting array elements, length={length}");
            
            // Limit to first 100 elements for performance
            uint maxElements = Math.Min(length, 100);
            
            for (uint i = 0; i < maxElements; i++)
            {
                try
                {
                    var element = arrayValue.GetElement(i);
                    if (element != null)
                    {
                        var varInfo = CreateVariableInfo(element, $"[{i}]");
                        elements.Add(varInfo);
                    }
                    else
                    {
                        elements.Add(new VariableInfo
                        {
                            Name = $"[{i}]",
                            Value = "<null>",
                            Type = "object",
                            VariablesReference = 0
                        });
                    }
                }
                catch (Exception ex)
                {
                    LogDebug($"Error getting array element {i}: {ex.Message}");
                    elements.Add(new VariableInfo
                    {
                        Name = $"[{i}]",
                        Value = "<error>",
                        Type = "unknown",
                        VariablesReference = 0
                    });
                }
            }
            
            if (length > maxElements)
            {
                elements.Add(new VariableInfo
                {
                    Name = "...",
                    Value = $"({length - maxElements} more elements)",
                    Type = "",
                    VariablesReference = 0
                });
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetArrayElements error: {ex.Message}");
        }
        
        return elements;
    }
    
    /// <summary>
    /// Get object fields for expansion
    /// </summary>
    private List<VariableInfo> GetObjectFields(RuntimeValue objValue)
    {
        var fields = new List<VariableInfo>();
        
        try
        {
            uint numFields = objValue.NumOfFields;
            LogDebug($"Getting object fields, numFields={numFields}");
            
            if (numFields == 0)
            {
                LogDebug("Object has no fields");
                return fields;
            }
            
            // Get the type descriptor to resolve field information
            uint td = objValue.Type;
            LogDebug($"Object type descriptor: 0x{td:X8}");
            
            // Extract assembly index from type descriptor
            uint assemblyIdx = (td >> 16) & 0xFFFF;
            uint typeIdx = td & 0xFFFF;
            LogDebug($"Type descriptor breakdown: assembly={assemblyIdx}, typeIdx={typeIdx}");
            
            // Get type name for logging
            string? typeName = null;
            if (_engine != null)
            {
                try
                {
                    var typeInfo = _engine.ResolveType(td);
                    typeName = typeInfo?.m_name;
                    LogDebug($"Type name: {typeName ?? "unknown"}");
                }
                catch (Exception ex) 
                { 
                    LogDebug($"Failed to resolve type: {ex.Message}");
                }
            }
            
            for (uint offset = 0; offset < numFields; offset++)
            {
                try
                {
                    var fieldValue = objValue.GetField(offset, 0);
                    string fieldName = $"field{offset}";
                    
                    // Try to resolve field name from the engine
                    // We'll try different field descriptor values to find the right one
                    if (_engine != null)
                    {
                        fieldName = TryResolveFieldName(td, assemblyIdx, offset, numFields) ?? $"field{offset}";
                    }
                    
                    if (fieldValue != null)
                    {
                        var varInfo = CreateVariableInfo(fieldValue, fieldName);
                        fields.Add(varInfo);
                        LogDebug($"Field {offset}: {fieldName} = {varInfo.Value}");
                    }
                    else
                    {
                        fields.Add(new VariableInfo
                        {
                            Name = fieldName,
                            Value = "<null>",
                            Type = "object",
                            VariablesReference = 0
                        });
                    }
                }
                catch (Exception ex)
                {
                    LogDebug($"Error getting field at offset {offset}: {ex.Message}");
                    fields.Add(new VariableInfo
                    {
                        Name = $"field{offset}",
                        Value = "<error>",
                        Type = "unknown",
                        VariablesReference = 0
                    });
                }
            }
        }
        catch (Exception ex)
        {
            LogInfo($"GetObjectFields error: {ex.Message}");
        }
        
        return fields;
    }
    
    /// <summary>
    /// Try to resolve a field name by directly querying the engine for field descriptors.
    /// This is the most efficient approach - no assembly scanning needed.
    /// </summary>
    private string? TryResolveFieldName(uint td, uint assemblyIdx, uint fieldOffset, uint numFields)
    {
        if (_engine == null) return null;
        
        try
        {
            // Check cache first
            string cacheKey = $"{td}:{fieldOffset}";
            if (_fieldNameCache.TryGetValue(cacheKey, out string? cachedName))
            {
                return cachedName;
            }
            
            // Strategy: Build a field table for this type by querying fields from the type's assembly
            // The fd (field descriptor) format is: (assemblyIdx << 16) | fieldIdx
            // We query fields and match by m_td (declaring type) and m_offset
            
            // First, ensure we have the field table for this type's assembly
            if (!_typeFieldTablesBuilt.Contains(td))
            {
                BuildTypeFieldTable(td, assemblyIdx);
                _typeFieldTablesBuilt.Add(td);
            }
            
            // Try to find the field in our cached table
            if (_typeFieldTables.TryGetValue(td, out var fieldTable))
            {
                if (fieldTable.TryGetValue(fieldOffset, out string? fieldName))
                {
                    _fieldNameCache[cacheKey] = fieldName;
                    return fieldName;
                }
            }
            
            // Field not found for this type - might be an inherited field
            // Try looking it up directly by scanning a small range of field descriptors
            string? resolvedName = TryResolveFieldByScanning(td, assemblyIdx, fieldOffset);
            if (resolvedName != null)
            {
                _fieldNameCache[cacheKey] = resolvedName;
                return resolvedName;
            }
            
            LogDebug($"Field not found for td=0x{td:X8}, offset={fieldOffset}");
        }
        catch (Exception ex)
        {
            LogDebug($"Error resolving field name: {ex.Message}");
        }
        
        return null;
    }
    
    /// <summary>
    /// Build a field table for a specific type by querying field descriptors
    /// </summary>
    private void BuildTypeFieldTable(uint td, uint assemblyIdx)
    {
        if (_engine == null) return;
        
        LogDebug($"Building field table for type 0x{td:X8} in assembly {assemblyIdx}");
        
        var fieldTable = new Dictionary<uint, string>();
        
        // Query fields from this type's assembly
        // Field descriptors are sequential: (assemblyIdx << 16) | fieldIdx
        // We scan until we find all fields for this type
        
        int fieldsFound = 0;
        int maxFieldIdx = 500; // Reasonable limit per assembly type
        int consecutiveFailures = 0;
        
        for (uint fieldIdx = 0; fieldIdx < maxFieldIdx; fieldIdx++)
        {
            uint fd = (assemblyIdx << 16) | fieldIdx;
            
            try
            {
                var result = _engine.ResolveField(fd);
                
                if (result != null && !string.IsNullOrEmpty(result.m_name))
                {
                    consecutiveFailures = 0;
                    
                    // If this field belongs to our target type, add it to the table
                    if (result.m_td == td)
                    {
                        fieldTable[result.m_offset] = result.m_name;
                        fieldsFound++;
                        LogDebug($"Found field for type: fd=0x{fd:X8}, offset={result.m_offset}, name={result.m_name}");
                    }
                }
                else
                {
                    consecutiveFailures++;
                }
            }
            catch
            {
                consecutiveFailures++;
            }
            
            // Stop if we've had too many consecutive failures
            if (consecutiveFailures > 50)
            {
                break;
            }
        }
        
        _typeFieldTables[td] = fieldTable;
        LogDebug($"Field table for type 0x{td:X8}: {fieldsFound} fields found");
    }
    
    /// <summary>
    /// Try to resolve a field by scanning a range of field descriptors
    /// This handles inherited fields by checking multiple assemblies
    /// </summary>
    private string? TryResolveFieldByScanning(uint td, uint assemblyIdx, uint fieldOffset)
    {
        if (_engine == null) return null;
        
        // For inherited fields, we need to look in other assemblies
        // Common base type assemblies: 0 (mscorlib), 1-3 (nanoFramework.*)
        uint[] assembliesToCheck = { assemblyIdx, 0, 1, 2, 3 };
        
        foreach (uint asmIdx in assembliesToCheck)
        {
            // Scan a limited range of field descriptors
            for (uint fieldIdx = 0; fieldIdx < 200; fieldIdx++)
            {
                uint fd = (asmIdx << 16) | fieldIdx;
                
                try
                {
                    var result = _engine.ResolveField(fd);
                    
                    if (result != null && !string.IsNullOrEmpty(result.m_name))
                    {
                        // Check if this field matches our criteria:
                        // - Same offset as what we're looking for
                        // - Could be from this type or a base type
                        if (result.m_offset == fieldOffset)
                        {
                            // Store in type field table for future lookups
                            if (!_typeFieldTables.ContainsKey(result.m_td))
                            {
                                _typeFieldTables[result.m_td] = new Dictionary<uint, string>();
                            }
                            _typeFieldTables[result.m_td][result.m_offset] = result.m_name;
                            
                            // For the original type, cache this mapping too
                            string cacheKey = $"{td}:{fieldOffset}";
                            _fieldNameCache[cacheKey] = result.m_name;
                            
                            return result.m_name;
                        }
                    }
                }
                catch
                {
                    // Ignore errors, continue scanning
                }
            }
        }
        
        return null;
    }
    
    // Cache for field names: key = "{td}:{offset}", value = field name
    private readonly Dictionary<string, string> _fieldNameCache = new();
    
    // Field tables per type: key = td, value = dictionary of offset -> name
    private readonly Dictionary<uint, Dictionary<uint, string>> _typeFieldTables = new();
    
    // Track which types have had their field tables built
    private readonly HashSet<uint> _typeFieldTablesBuilt = new();

    /// <summary>
    /// Set the value of a variable
    /// </summary>
    /// <param name="variablesReference">The scope or parent variable reference</param>
    /// <param name="name">The name of the variable to set</param>
    /// <param name="value">The new value as a string</param>
    /// <returns>Result containing the new value if successful</returns>
    public async Task<(bool Success, SetVariableResult? Result, string? Error)> SetVariable(int variablesReference, string name, string value)
    {
        if (!_isConnected || _engine == null)
        {
            return (false, null, "Not connected");
        }

        if (!_variablesReferences.TryGetValue(variablesReference, out var reference))
        {
            return (false, null, "Invalid variables reference");
        }

        try
        {
            LogDebug($"SetVariable: variablesReference={variablesReference}, name='{name}', value='{value}'");

            RuntimeValue? targetValue = null;
            string? typeName = null;

            if (reference is ScopeReference scopeRef)
            {
                // Setting a local variable or argument
                LogDebug($"Setting variable in {scopeRef.Type} scope (thread {scopeRef.ThreadId}, depth {scopeRef.Depth})");

                // Get local variable names from PDB to find the index
                string[]? variableNames = null;
                if (scopeRef.AssemblyName != null && scopeRef.MethodToken != 0)
                {
                    variableNames = _symbolResolver.GetLocalVariableNames(scopeRef.AssemblyName, scopeRef.MethodToken);
                }

                // Find the variable index by name
                int varIndex = -1;
                if (scopeRef.Type == ScopeType.Arguments)
                {
                    // For arguments, parse "arg0", "arg1" etc if numeric, otherwise search by name
                    if (name.StartsWith("arg") && int.TryParse(name.Substring(3), out varIndex))
                    {
                        // Already have index from name
                    }
                    else
                    {
                        // TODO: Could get argument names from PDB in the future
                        return (false, null, $"Cannot find argument '{name}'");
                    }
                }
                else
                {
                    // For locals, search by name in variable names array
                    if (variableNames != null)
                    {
                        for (int i = 0; i < variableNames.Length; i++)
                        {
                            if (variableNames[i] == name)
                            {
                                varIndex = i;
                                break;
                            }
                        }
                    }

                    if (varIndex < 0)
                    {
                        // Try parsing "local0", "local1" format
                        if (name.StartsWith("local") && int.TryParse(name.Substring(5), out varIndex))
                        {
                            // Already have index from name
                        }
                        else
                        {
                            return (false, null, $"Cannot find local variable '{name}'");
                        }
                    }
                }

                // Get the current runtime value for this variable
                Engine.StackValueKind kind = scopeRef.Type == ScopeType.Arguments
                    ? Engine.StackValueKind.Argument
                    : Engine.StackValueKind.Local;

                targetValue = _engine.GetStackFrameValue(
                    (uint)scopeRef.ThreadId,
                    (uint)scopeRef.Depth,
                    kind,
                    (uint)varIndex);

                if (targetValue == null)
                {
                    return (false, null, $"Cannot get runtime value for '{name}'");
                }
            }
            else if (reference is RuntimeValueReference rvRef)
            {
                // Setting a field or array element within an object
                if (rvRef.Value == null)
                {
                    return (false, null, "Parent value is null");
                }

                if (rvRef.Value.IsArray || rvRef.Value.IsArrayReference)
                {
                    // Array element: name should be "[index]"
                    if (name.StartsWith("[") && name.EndsWith("]"))
                    {
                        string indexStr = name.Substring(1, name.Length - 2);
                        if (uint.TryParse(indexStr, out uint index))
                        {
                            targetValue = rvRef.Value.GetElement(index);
                        }
                        else
                        {
                            return (false, null, $"Invalid array index: {name}");
                        }
                    }
                    else
                    {
                        return (false, null, $"Expected array index format '[n]', got '{name}'");
                    }
                }
                else
                {
                    // Object field: find by name
                    uint numFields = rvRef.Value.NumOfFields;
                    uint td = rvRef.Value.Type;
                    uint assemblyIdx = (td >> 16) & 0xFFFF;

                    for (uint offset = 0; offset < numFields; offset++)
                    {
                        string? fieldName = TryResolveFieldName(td, assemblyIdx, offset, numFields);
                        if (fieldName == name)
                        {
                            targetValue = rvRef.Value.GetField(offset, 0);
                            break;
                        }
                    }

                    if (targetValue == null)
                    {
                        return (false, null, $"Cannot find field '{name}'");
                    }
                }
            }
            else
            {
                return (false, null, "Invalid reference type");
            }

            // Now set the value
            if (targetValue == null)
            {
                return (false, null, "Target value not found");
            }

            // Resolve type name
            if (_engine != null && targetValue.Type != 0)
            {
                try
                {
                    var typeInfo = _engine.ResolveType(targetValue.Type);
                    typeName = typeInfo?.m_name;
                }
                catch { }
            }

            // Parse and set the value based on the target type
            bool setSuccess = false;
            object? newValue = null;

            if (targetValue.IsPrimitive)
            {
                // Parse the string value based on the data type
                newValue = ParsePrimitiveValue(targetValue, value);
                if (newValue != null)
                {
                    targetValue.Value = newValue;
                    setSuccess = true;
                }
                else
                {
                    return (false, null, $"Cannot parse '{value}' as {typeName ?? "primitive"}");
                }
            }
            else if (value == "null")
            {
                // Setting to null (for reference types)
                // This requires using Assign with a null reference
                // For now, return error - full null assignment requires more complex handling
                return (false, null, "Setting to null is not currently supported");
            }
            else
            {
                // Non-primitive types can't be easily set from a string value
                return (false, null, $"Cannot set value for type {typeName ?? "object"} - only primitive types supported");
            }

            if (!setSuccess)
            {
                return (false, null, "Failed to set variable value");
            }

            // Return the new value info
            var result = new SetVariableResult
            {
                Value = newValue?.ToString() ?? "null",
                Type = typeName ?? "unknown",
                VariablesReference = 0 // Primitives don't have children
            };

            LogDebug($"Successfully set {name} = {result.Value}");

            await Task.CompletedTask;
            return (true, result, null);
        }
        catch (Exception ex)
        {
            LogInfo($"SetVariable error: {ex.Message}");
            return (false, null, ex.Message);
        }
    }

    /// <summary>
    /// Parse a string value into the appropriate primitive type
    /// </summary>
    private object? ParsePrimitiveValue(RuntimeValue targetValue, string value)
    {
        try
        {
            var dataType = targetValue.DataType;
            
            switch (dataType)
            {
                case nanoClrDataType.DATATYPE_BOOLEAN:
                    if (bool.TryParse(value, out bool boolVal))
                        return boolVal;
                    if (value == "1" || value.ToLower() == "true")
                        return true;
                    if (value == "0" || value.ToLower() == "false")
                        return false;
                    break;

                case nanoClrDataType.DATATYPE_I1:
                    if (sbyte.TryParse(value, out sbyte sbyteVal))
                        return sbyteVal;
                    break;

                case nanoClrDataType.DATATYPE_U1:
                    if (byte.TryParse(value, out byte byteVal))
                        return byteVal;
                    break;

                case nanoClrDataType.DATATYPE_CHAR:
                    if (value.Length == 1)
                        return value[0];
                    if (value.Length == 3 && value.StartsWith("'") && value.EndsWith("'"))
                        return value[1];
                    if (char.TryParse(value, out char charVal))
                        return charVal;
                    break;

                case nanoClrDataType.DATATYPE_I2:
                    if (short.TryParse(value, out short shortVal))
                        return shortVal;
                    break;

                case nanoClrDataType.DATATYPE_U2:
                    if (ushort.TryParse(value, out ushort ushortVal))
                        return ushortVal;
                    break;

                case nanoClrDataType.DATATYPE_I4:
                    if (int.TryParse(value, out int intVal))
                        return intVal;
                    break;

                case nanoClrDataType.DATATYPE_U4:
                    if (uint.TryParse(value, out uint uintVal))
                        return uintVal;
                    break;

                case nanoClrDataType.DATATYPE_I8:
                    if (long.TryParse(value, out long longVal))
                        return longVal;
                    break;

                case nanoClrDataType.DATATYPE_U8:
                    if (ulong.TryParse(value, out ulong ulongVal))
                        return ulongVal;
                    break;

                case nanoClrDataType.DATATYPE_R4:
                    if (float.TryParse(value, System.Globalization.NumberStyles.Float, 
                        System.Globalization.CultureInfo.InvariantCulture, out float floatVal))
                        return floatVal;
                    break;

                case nanoClrDataType.DATATYPE_R8:
                    if (double.TryParse(value, System.Globalization.NumberStyles.Float,
                        System.Globalization.CultureInfo.InvariantCulture, out double doubleVal))
                        return doubleVal;
                    break;
            }
        }
        catch (Exception ex)
        {
            LogDebug($"Error parsing primitive value: {ex.Message}");
        }

        return null;
    }

    /// <summary>
    /// Get the type name for a runtime value, with fallback to data type name
    /// </summary>
    private string GetTypeName(RuntimeValue runtimeValue)
    {
        // First, try to resolve from the type descriptor
        if (_engine != null && runtimeValue.Type != 0)
        {
            try
            {
                var typeInfo = _engine.ResolveType(runtimeValue.Type);
                if (typeInfo != null && !string.IsNullOrEmpty(typeInfo.m_name))
                {
                    LogDebug($"GetTypeName: Resolved type 0x{runtimeValue.Type:X8} to '{typeInfo.m_name}'");
                    return typeInfo.m_name;
                }
                else
                {
                    LogDebug($"GetTypeName: ResolveType returned null/empty for type 0x{runtimeValue.Type:X8}");
                }
            }
            catch (Exception ex)
            {
                LogDebug($"GetTypeName: Exception resolving type 0x{runtimeValue.Type:X8}: {ex.Message}");
            }
        }
        else
        {
            LogDebug($"GetTypeName: Type is 0 or engine is null, DataType={runtimeValue.DataType}");
        }

        // Fallback: use the DataType enum to provide a meaningful name
        var dataType = runtimeValue.DataType;
        var fallbackName = dataType switch
        {
            nanoClrDataType.DATATYPE_BOOLEAN => "Boolean",
            nanoClrDataType.DATATYPE_I1 => "SByte",
            nanoClrDataType.DATATYPE_U1 => "Byte",
            nanoClrDataType.DATATYPE_CHAR => "Char",
            nanoClrDataType.DATATYPE_I2 => "Int16",
            nanoClrDataType.DATATYPE_U2 => "UInt16",
            nanoClrDataType.DATATYPE_I4 => "Int32",
            nanoClrDataType.DATATYPE_U4 => "UInt32",
            nanoClrDataType.DATATYPE_I8 => "Int64",
            nanoClrDataType.DATATYPE_U8 => "UInt64",
            nanoClrDataType.DATATYPE_R4 => "Single",
            nanoClrDataType.DATATYPE_R8 => "Double",
            nanoClrDataType.DATATYPE_STRING => "String",
            nanoClrDataType.DATATYPE_DATETIME => "DateTime",
            nanoClrDataType.DATATYPE_TIMESPAN => "TimeSpan",
            nanoClrDataType.DATATYPE_SZARRAY => "Array",
            nanoClrDataType.DATATYPE_OBJECT => "Object",
            nanoClrDataType.DATATYPE_CLASS => "Class",
            nanoClrDataType.DATATYPE_VALUETYPE => "ValueType",
            nanoClrDataType.DATATYPE_BYREF => "ByRef",
            _ => $"Unknown({dataType})"
        };
        
        LogDebug($"GetTypeName: Using fallback name '{fallbackName}' for DataType={dataType}");
        return fallbackName;
    }

    private VariableInfo CreateVariableInfo(RuntimeValue runtimeValue, string defaultName)
    {
        string name = defaultName;
        string value;
        string typeName = GetTypeName(runtimeValue);
        int childRef = 0;
        
        // Format the value based on its type
        if (runtimeValue.IsNull)
        {
            value = "null";
        }
        else if (runtimeValue.IsPrimitive)
        {
            value = runtimeValue.Value?.ToString() ?? "null";
        }
        else if (runtimeValue.IsValueType)
        {
            value = TryGetInlineValueTypeDisplay(runtimeValue, typeName) ?? $"{{{typeName}}}";
            // If it has fields, allow expansion
            if (runtimeValue.NumOfFields > 0)
            {
                childRef = _nextVariablesReference++;
                _variablesReferences[childRef] = new RuntimeValueReference { Value = runtimeValue };
            }
        }
        else if (runtimeValue.IsArrayReference || runtimeValue.IsArray)
        {
            uint length = runtimeValue.Length;
            value = $"{typeName}[{length}]";
            if (length > 0)
            {
                childRef = _nextVariablesReference++;
                _variablesReferences[childRef] = new RuntimeValueReference { Value = runtimeValue };
            }
        }
        else if (runtimeValue.IsBoxed)
        {
            value = $"boxed {runtimeValue.Value}";
        }
        else if (runtimeValue.DataType == nanoClrDataType.DATATYPE_STRING)
        {
            // String type - show the actual string value in quotes
            var strValue = runtimeValue.Value?.ToString();
            if (strValue != null)
            {
                value = $"\"{strValue}\"";
            }
            else
            {
                value = "\"\"";
            }
        }
        else
        {
            // Reference type - show full type name
            value = $"{{{typeName}}}";
            if (runtimeValue.NumOfFields > 0)
            {
                childRef = _nextVariablesReference++;
                _variablesReferences[childRef] = new RuntimeValueReference { Value = runtimeValue };
            }
        }
        
        return new VariableInfo
        {
            Name = name,
            Value = value,
            Type = typeName,
            VariablesReference = childRef
        };
    }

    private string? TryGetInlineValueTypeDisplay(RuntimeValue runtimeValue, string typeName)
    {
        const uint maxFields = 4;
        uint numFields = runtimeValue.NumOfFields;
        if (_engine == null || numFields == 0 || numFields > maxFields)
        {
            return null;
        }

        uint typeDescriptor = runtimeValue.Type;
        uint assemblyIndex = (typeDescriptor >> 16) & 0xFFFF;
        var fields = new List<(string Name, string Type, string Value)>((int)numFields);

        try
        {
            for (uint offset = 0; offset < numFields; offset++)
            {
                var fieldValue = runtimeValue.GetField(offset, 0);
                if (fieldValue == null || (!fieldValue.IsPrimitive && fieldValue.DataType != nanoClrDataType.DATATYPE_STRING))
                {
                    return null;
                }

                string? fieldName = TryResolveFieldName(typeDescriptor, assemblyIndex, offset, numFields);
                if (fieldName == null)
                {
                    return null;
                }

                int qualifierIndex = fieldName.LastIndexOf("::", StringComparison.Ordinal);
                if (qualifierIndex >= 0)
                {
                    fieldName = fieldName[(qualifierIndex + 2)..];
                }

                if (string.IsNullOrEmpty(fieldName) || fieldName.Equals($"field{offset}", StringComparison.Ordinal))
                {
                    return null;
                }

                string fieldType = GetTypeName(fieldValue);
                string fieldDisplayValue;
                if (fieldValue.DataType == nanoClrDataType.DATATYPE_STRING)
                {
                    string stringValue = fieldValue.Value?.ToString() ?? string.Empty;
                    fieldDisplayValue = $"\"{stringValue.Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n")}\"";
                }
                else
                {
                    fieldDisplayValue = fieldValue.Value?.ToString() ?? "null";
                }

                fields.Add((fieldName, fieldType, fieldDisplayValue));
            }
        }
        catch (Exception ex)
        {
            LogDebug($"Could not create inline value type display for {typeName}: {ex.Message}");
            return null;
        }

        return FormatValueTypeSummary(typeName, fields);
    }

    internal static string? FormatValueTypeSummary(
        string typeName,
        IReadOnlyList<(string Name, string Type, string Value)> fields)
    {
        const int maxFields = 4;
        if (fields.Count == 0 || fields.Count > maxFields || fields.Any(field => !IsSimpleDisplayType(field.Type)))
        {
            return null;
        }

        return $"{typeName} {{ {string.Join(", ", fields.Select(field => $"{field.Name} = {field.Value}"))} }}";
    }

    private static bool IsSimpleDisplayType(string typeName)
    {
        string simpleName = typeName[(typeName.LastIndexOf('.') + 1)..];
        return simpleName is
            "Boolean" or "SByte" or "Byte" or "Char" or
            "Int16" or "UInt16" or "Int32" or "UInt32" or
            "Int64" or "UInt64" or "Single" or "Double" or "String";
    }

    /// <summary>
    /// Evaluate an expression
    /// </summary>
    public async Task<EvaluateResult> Evaluate(string expression, int? frameId, string? context)
    {
        if (!_isConnected || _engine == null)
        {
            return new EvaluateResult(false, Error: "Not connected");
        }

        try
        {
            LogDebug($"Evaluate: expression='{expression}', frameId={frameId}, context={context}");
            LogDebug($"Evaluate: _frameIdMap has {_frameIdMap.Count} entries: [{string.Join(", ", _frameIdMap.Keys)}]");
            
            // For simple variable lookups, try to find the variable in the current frame
            if (frameId.HasValue && _frameIdMap.TryGetValue(frameId.Value, out var frameInfo))
            {
                var (threadId, depth, methodToken, assemblyName) = frameInfo;
                
                // Get local variable names from PDB
                string[]? variableNames = null;
                if (assemblyName != null && methodToken != 0)
                {
                    variableNames = _symbolResolver.GetLocalVariableNames(assemblyName, methodToken);
                }
                
                // Get stack frame info using the tuple-returning method
                var (numArgs, numLocals, evalStackDepth, success) = _engine.GetStackFrameInfo((uint)threadId, (uint)depth);
                if (success)
                {
                    // Search in local variables
                    for (int i = 0; i < (int)numLocals; i++)
                    {
                        string varName;
                        if (variableNames != null && i < variableNames.Length)
                        {
                            varName = variableNames[i];
                        }
                        else
                        {
                            varName = $"local{i}";
                        }
                        
                        if (varName.Equals(expression, StringComparison.OrdinalIgnoreCase))
                        {
                            // Found matching variable
                            try
                            {
                                var runtimeValue = _engine.GetStackFrameValue(
                                    (uint)threadId, (uint)depth, 
                                    Engine.StackValueKind.Local, (uint)i);
                                
                                if (runtimeValue != null)
                                {
                                    var varInfo = CreateVariableInfo(runtimeValue, varName);
                                    LogDebug($"Evaluate result: {varName} = {varInfo.Value}");
                                    
                                    return new EvaluateResult(true, new EvaluateResultData
                                    {
                                        Value = varInfo.Value,
                                        Type = varInfo.Type,
                                        HasChildren = varInfo.VariablesReference > 0,
                                        VariablesReference = varInfo.VariablesReference
                                    });
                                }
                            }
                            catch (Exception ex)
                            {
                                LogDebug($"Error getting variable {varName}: {ex.Message}");
                            }
                        }
                    }
                    
                    // Search in arguments
                    for (int i = 0; i < (int)numArgs; i++)
                    {
                        string argName = $"arg{i}";
                        // TODO: Get argument names from PDB if available
                        
                        if (argName.Equals(expression, StringComparison.OrdinalIgnoreCase))
                        {
                            try
                            {
                                var runtimeValue = _engine.GetStackFrameValue(
                                    (uint)threadId, (uint)depth,
                                    Engine.StackValueKind.Argument, (uint)i);
                                
                                if (runtimeValue != null)
                                {
                                    var varInfo = CreateVariableInfo(runtimeValue, argName);
                                    LogDebug($"Evaluate result: {argName} = {varInfo.Value}");
                                    
                                    return new EvaluateResult(true, new EvaluateResultData
                                    {
                                        Value = varInfo.Value,
                                        Type = varInfo.Type,
                                        HasChildren = varInfo.VariablesReference > 0,
                                        VariablesReference = varInfo.VariablesReference
                                    });
                                }
                            }
                            catch (Exception ex)
                            {
                                LogDebug($"Error getting argument {argName}: {ex.Message}");
                            }
                        }
                    }
                    
                    // Try to find the variable as a static field by scanning all fields
                    // Note: pdbx files don't contain field names, only tokens
                    // So we need to query the device directly for field names
                    if (assemblyName != null)
                    {
                        LogDebug($"Evaluate: Looking for static field '{expression}' by scanning device fields");
                        
                        // Get assembly index
                        uint? assemblyIdx = _assemblyManager.GetAssemblyIndex(assemblyName);
                        if (!assemblyIdx.HasValue)
                        {
                            assemblyIdx = _assemblyManager.GetAssemblyIndex(assemblyName + ".exe");
                        }
                        if (!assemblyIdx.HasValue)
                        {
                            assemblyIdx = _assemblyManager.GetAssemblyIndex(assemblyName + ".dll");
                        }
                        
                        if (assemblyIdx.HasValue)
                        {
                            LogDebug($"Evaluate: Scanning fields in assembly index {assemblyIdx.Value} for '{expression}'");
                            
                            // Scan fields in this assembly to find one with the matching name
                            uint? foundFd = null;
                            int fieldsFound = 0;
                            int consecutiveFailures = 0;
                            
                            for (uint fieldIdx = 0; fieldIdx < 500 && consecutiveFailures < 50; fieldIdx++)
                            {
                                uint fd = (assemblyIdx.Value << 16) | fieldIdx;
                                
                                try
                                {
                                    var resolved = _engine.ResolveField(fd);
                                    if (resolved != null && !string.IsNullOrEmpty(resolved.m_name))
                                    {
                                        fieldsFound++;
                                        consecutiveFailures = 0;
                                        
                                        // Log first few fields to help debug
                                        if (fieldsFound <= 10)
                                        {
                                            LogDebug($"Evaluate: Found field at fd=0x{fd:X8}: '{resolved.m_name}' (type=0x{resolved.m_td:X8})");
                                        }
                                        
                                        // Field names from device are fully qualified: "Namespace.Class::FieldName"
                                        // Extract just the field name for comparison
                                        string fieldNameOnly = resolved.m_name;
                                        int separatorIdx = resolved.m_name.LastIndexOf("::", StringComparison.Ordinal);
                                        if (separatorIdx >= 0)
                                        {
                                            fieldNameOnly = resolved.m_name.Substring(separatorIdx + 2);
                                        }
                                        
                                        if (string.Equals(fieldNameOnly, expression, StringComparison.Ordinal))
                                        {
                                            LogDebug($"Evaluate: MATCH! Field '{expression}' found at fd=0x{fd:X8} (full name: '{resolved.m_name}')");
                                            foundFd = fd;
                                            break;
                                        }
                                    }
                                    else
                                    {
                                        consecutiveFailures++;
                                    }
                                }
                                catch
                                {
                                    consecutiveFailures++;
                                }
                            }
                            
                            LogDebug($"Evaluate: Scanned fields, found {fieldsFound} total fields in assembly");
                            
                            if (foundFd.HasValue)
                            {
                                try
                                {
                                    var runtimeValue = _engine.GetStaticFieldValue(foundFd.Value);
                                    if (runtimeValue != null)
                                    {
                                        var varInfo = CreateVariableInfo(runtimeValue, expression);
                                        LogDebug($"Evaluate result: static field {expression} = {varInfo.Value}");
                                        
                                        return new EvaluateResult(true, new EvaluateResultData
                                        {
                                            Value = varInfo.Value,
                                            Type = varInfo.Type,
                                            HasChildren = varInfo.VariablesReference > 0,
                                            VariablesReference = varInfo.VariablesReference
                                        });
                                    }
                                    else
                                    {
                                        LogDebug($"Evaluate: GetStaticFieldValue returned null for fd=0x{foundFd.Value:X8}");
                                    }
                                }
                                catch (Exception ex)
                                {
                                    LogDebug($"Error getting static field {expression}: {ex.Message}");
                                }
                            }
                            else
                            {
                                LogDebug($"Evaluate: Field '{expression}' not found in assembly {assemblyIdx.Value} (scanned {fieldsFound} fields)");
                            }
                        }
                        else
                        {
                            LogDebug($"Evaluate: Could not get assembly index for '{assemblyName}'");
                        }
                    }
                }
            }
            
            // Variable not found or no frame specified
            LogDebug($"Evaluate: variable '{expression}' not found");
            await Task.CompletedTask;
            return new EvaluateResult(false, Error: $"Cannot evaluate '{expression}'");
        }
        catch (Exception ex)
        {
            LogInfo($"Evaluate error: {ex.Message}");
            return new EvaluateResult(false, Error: ex.Message);
        }
    }

    /// <summary>
    /// Deploy assemblies to the device
    /// </summary>
    public async Task<DeployResult> Deploy(string assembliesPath, bool rebootAfterDeploy = false, bool startAfterDeploy = false)
    {
        if (!_isConnected || _engine == null)
        {
            return new DeployResult(false, "Not connected");
        }

        try
        {
            LogAlways($"Deploying assemblies from {assembliesPath}...");

            if (!Directory.Exists(assembliesPath))
            {
                var error = $"Assembly directory '{assembliesPath}' does not exist. Update the debug configuration 'program' path to the project's bin output directory.";
                LogError(error);
                return new DeployResult(false, error);
            }
            
            // Get all .pe files from the assemblies folder
            var peFiles = Directory.GetFiles(assembliesPath, "*.pe");
            
            if (peFiles.Length == 0)
            {
                LogDebug("No .pe files found in assembly path");
                return new DeployResult(false, "No .pe files found");
            }
            
            LogDebug($"Found {peFiles.Length} assembly file(s) to deploy");

            var compatibility = CheckDeploymentCompatibility(peFiles);
            if (!compatibility.Success)
            {
                LogError(compatibility.Error!);
                return new DeployResult(false, compatibility.Error);
            }
            
            // Load assemblies as byte arrays (word-aligned to 4 bytes)
            List<byte[]> assemblies = new List<byte[]>();
            
            foreach (var peFile in peFiles)
            {
                var fileName = Path.GetFileName(peFile);
                LogDebug($"Loading assembly: {fileName}");
                
                using var fs = File.Open(peFile, FileMode.Open, FileAccess.Read);
                // Word-align to 4 bytes (required by nanoFramework)
                long length = (fs.Length + 3) / 4 * 4;
                byte[] buffer = new byte[length];
                fs.Read(buffer, 0, (int)fs.Length);
                assemblies.Add(buffer);
                
                LogDebug($"  Loaded {fs.Length} bytes (padded to {length})");
            }
            
            // Progress reporting
            var progress = new Progress<MessageWithProgress>(msg =>
            {
                RaiseEvent("output", new OutputEventBody
                {
                    Category = "console",
                    Output = $"[Deploy] {msg.Message}\n"
                });
            });
            
            var log = new Progress<string>(msg =>
            {
                LogDebug($"[Deploy] {msg}");
            });
            
            // Deploy using nf-debugger Engine
            // Check reboot separately: DeploymentExecute ignores the result of its automatic reboot.
            // skipErase: false - erase before writing for clean deployment
            LogDebug("Starting deployment to device...");
            
            bool result = _engine.DeploymentExecute(
                assemblies,
                rebootAfterDeploy: false,
                skipErase: false,
                progress: progress,
                log: log);
            
            if (result)
            {
                if (rebootAfterDeploy)
                {
                    var rebootResult = await CompleteDeploymentReboot(
                        startAfterDeploy,
                        () => RebootWithRetry(waitForDebugger: true),
                        () => ResumeDeployedApplication().Success,
                        LogAlways);
                    if (!rebootResult.Success)
                    {
                        LogError(rebootResult.Error!);
                        return rebootResult;
                    }
                }

                LogAlways("Deployment completed successfully");
                
                RaiseEvent("output", new OutputEventBody
                {
                    Category = "console",
                    Output = $"Deployed {peFiles.Length} assembly file(s) successfully\n"
                });
            }
            else
            {
                LogError("Deployment failed. Erase the device and try again, or check the Debug Console for details.");
            }
            
            return new DeployResult(result, result ? null : "Deployment failed");
        }
        catch (Exception ex)
        {
            LogError($"Deploy error: {ex.Message}");
            return new DeployResult(false, ex.Message);
        }
    }

    public DeployResult ResumeDeployedApplication()
    {
        try
        {
            if (!_isConnected || _engine == null || !_engine.Connect(5000, true, true))
            {
                const string error = "Could not reconnect to start the deployed application.";
                LogError(error);
                return new DeployResult(false, error);
            }
            if (!_engine.ResumeExecution())
            {
                const string error = "Deployed application execution could not be resumed.";
                LogError(error);
                return new DeployResult(false, error);
            }
            LogAlways("Application execution resumed.");
            return new DeployResult(true);
        }
        catch (Exception ex)
        {
            LogError($"Could not start the deployed application: {ex.Message}");
            return new DeployResult(false, ex.Message);
        }
    }

    internal static async Task<DeployResult> CompleteDeploymentReboot(
        bool startApplication,
        Func<Task<bool>> reboot,
        Func<bool> resumeExecution,
        Action<string> log)
    {
        if (!await reboot())
        {
            return new DeployResult(false, "Assemblies were deployed, but the device reboot could not be confirmed. Check the connection or press the device RESET button manually.");
        }
        if (!startApplication)
        {
            log("Device reboot confirmed. Application startup disabled; wait-for-debugger requested.");
            return new DeployResult(true);
        }

        log("Starting application after reboot...");
        if (!resumeExecution())
        {
            return new DeployResult(false, "Assemblies were deployed and reboot confirmed, but application execution could not be resumed.");
        }
        log("Application execution resumed.");
        return new DeployResult(true);
    }

    private Task<bool> RebootWithRetry(bool waitForDebugger = false)
    {
        var engine = _engine;
        if (engine == null)
        {
            LogError("Cannot reboot: no device connection.");
            return Task.FromResult(false);
        }

        return RebootWithRetry(
            options => engine.RebootDevice(options),
            () => engine.Connect(5000, true, true),
            LogAlways,
            () => Task.Delay(1000),
            waitForDebugger);
    }

    internal static async Task<bool> RebootWithRetry(
        Func<RebootOptions, bool> reboot,
        Func<bool> reconnect,
        Action<string> log,
        Func<Task> waitBeforeRetry,
        bool waitForDebugger = false)
    {
        bool TryReboot(RebootOptions options, string description)
        {
            log($"Rebooting device: {description}...");
            try
            {
                if (reboot(waitForDebugger ? options | RebootOptions.WaitForDebugger : options))
                {
                    log($"Device reboot confirmed ({description}).");
                    return true;
                }
                log($"Device reboot not confirmed ({description}): no confirmation ping received.");
            }
            catch (Exception ex)
            {
                log($"Device reboot failed ({description}): {ex.Message}");
            }
            return false;
        }

        bool TryReconnect()
        {
            log("Reconnecting before retrying device reboot...");
            try
            {
                if (reconnect())
                {
                    return true;
                }
                log("Could not reconnect to the device.");
            }
            catch (Exception ex)
            {
                log($"Could not reconnect to the device: {ex.Message}");
            }
            return false;
        }

        for (int attempt = 1; attempt <= 3; attempt++)
        {
            if (TryReboot(RebootOptions.ClrOnly, $"CLR-only restart, attempt {attempt}/3"))
            {
                return true;
            }
            if (attempt < 3)
            {
                await waitBeforeRetry();
                TryReconnect();
            }
        }

        log("CLR-only restart was not confirmed. Trying a full CPU reset (NormalReboot).");
        if (TryReboot(RebootOptions.NormalReboot, "full CPU reset"))
        {
            return true;
        }

        if (TryReconnect() && TryReboot(RebootOptions.ClrOnly, "CLR-only restart after reconnect"))
        {
            return true;
        }

        log("Device reboot could not be confirmed after all attempts. Please press the device RESET button.");
        return false;
    }

    /// <summary>
    /// Check deployment images against native assemblies in the connected device firmware
    /// </summary>
    public CompatibilityResult CheckDeploymentCompatibility(IEnumerable<string> imagePaths)
    {
        if (!_isConnected || _engine == null)
        {
            return new CompatibilityResult(false, "Not connected");
        }

        try
        {
            return DeploymentCompatibilityService.Check(imagePaths, _engine);
        }
        catch (Exception ex)
        {
            return new CompatibilityResult(false, $"Could not verify deployment compatibility: {ex.Message}");
        }
    }

    /// <summary>
    /// Start execution on the device (for launch mode - after deployment)
    /// </summary>
    /// <param name="stopOnEntry">Whether to stop at the entry point</param>
    /// <returns>True if execution started successfully</returns>
    public async Task<bool> StartExecution(bool stopOnEntry)
    {
        if (!_isConnected || _engine == null)
        {
            LogError("StartExecution: Not connected or engine is null. Ensure the device is connected and a successful connection was established.");
            return false;
        }

        try
        {
            LogAlways($"Starting execution (stopOnEntry: {stopOnEntry})");
            
            // After deployment the wire-protocol link may be stale.
            // Give the device a moment to finish its internal flash housekeeping
            // and verify the engine connection before we try anything else.
            LogDebug("Post-deploy stabilisation: waiting for device...");
            await Task.Delay(1000);
            
            if (!_engine.IsConnectedTonanoCLR)
            {
                LogDebug("Engine lost connection after deploy, attempting reconnect...");
                bool preReconnect = false;
                for (int pre = 0; pre < 10 && !preReconnect; pre++)
                {
                    await Task.Delay(500);
                    try { preReconnect = _engine.Connect(3000, true, true); }
                    catch (Exception ex) { LogDebug($"Pre-reboot reconnect attempt {pre + 1} threw: {ex.Message}"); }
                }
                if (!preReconnect)
                {
                    // Lightweight reconnect failed — the serial port itself may have
                    // disappeared (common on ESP32-S3 native USB CDC after flash ops).
                    // Tear down everything and re-create the connection from scratch.
                    LogAlways("Lightweight reconnect failed, trying full reconnect (USB port may have re-enumerated)...");
                    preReconnect = await ReconnectFromScratch();
                }
                if (!preReconnect)
                {
                    LogError("Cannot communicate with device after deployment. Please reset the device and try again.");
                    return false;
                }
                LogDebug("Re-established connection after deploy");
            }
            
            if (!await RebootWithRetry(waitForDebugger: true))
            {
                LogError("Failed to reboot device after all attempts. Please manually reset the device and try again.");
                return false;
            }
            
            // Wait for the device to reboot and reconnect
            LogDebug("Waiting for device to restart...");
            await Task.Delay(2000);
            
            // Re-establish connection after reboot
            bool reconnected = false;
            for (int attempt = 0; attempt < 15; attempt++)
            {
                await Task.Delay(500);
                
                try
                {
                    if (_engine.IsConnectedTonanoCLR)
                    {
                        LogDebug("Device reconnected to nanoCLR");
                        reconnected = true;
                        break;
                    }
                }
                catch (Exception ex)
                {
                    LogDebug($"Reconnect check attempt {attempt + 1} threw: {ex.Message}");
                }
                
                LogDebug($"Waiting for reconnect (attempt {attempt + 1}/15)...");
            }
            
            if (!reconnected)
            {
                // Try explicit reconnect
                LogAlways("Passive reconnect failed, trying explicit Connect...");
                try
                {
                    reconnected = _engine.Connect(5000, true, true);
                    LogDebug($"Explicit Connect returned: {reconnected}");
                }
                catch (Exception ex)
                {
                    LogDebug($"Explicit Connect threw: {ex.Message}");
                }
            }

            if (!reconnected)
            {
                // The serial port itself may have disappeared (ESP32-S3 native USB CDC).
                // Try full teardown and reconnection from scratch.
                LogAlways("Explicit Connect failed, trying full reconnect (USB port may have re-enumerated)...");
                reconnected = await ReconnectFromScratch();
            }

            if (!reconnected)
            {
                LogError("Failed to reconnect to device after reboot. Check the device connection and try resetting it manually.");
                return false;
            }
            
            // Re-enable source-level debugging after reboot
            LogDebug("Re-enabling source-level debugging...");
            _engine.UpdateDebugFlags();
            
            await WaitForAssembliesLoaded();
            
            // Re-apply breakpoints now that assemblies are loaded with correct indices
            await ReapplyBreakpointsAfterReboot();
            
            if (stopOnEntry)
            {
                // For stopOnEntry, we need to set a breakpoint at the entry point and let it run
                // We can't just pause - there are no threads yet before Main() starts
                LogDebug("Setting up stop at entry point...");
                
                // Find the entry point method from symbols and set a temporary breakpoint
                var entryPointBp = SetEntryPointBreakpoint();
                
                if (entryPointBp != null)
                {
                    LogDebug($"Entry point breakpoint set at IL offset {entryPointBp.m_IP}");
                }
                else
                {
                    LogDebug("Could not set entry point breakpoint, will stop at first breakpoint");
                }
                
                // Resume execution so the program can start and hit the entry point
                LogDebug("Resuming execution to hit entry point...");
                _engine.ResumeExecution();
                
                // Wait for the entry point breakpoint to be hit
                await WaitForEntryPointHit();
            }
            else
            {
                // Resume execution and set up breakpoint polling
                LogDebug("Resuming execution...");
                ResumeAndMonitor();
            }

            return true;
        }
        catch (Exception ex)
        {
            LogError($"StartExecution error: {ex.Message}");
            LogError($"StartExecution stack trace: {ex.StackTrace}");
            return false;
        }
    }
    
    /// <summary>
    /// Set a temporary breakpoint at the program entry point (first line of Main)
    /// </summary>
    private WPCommands.Debugging_Execution_BreakpointDef? SetEntryPointBreakpoint()
    {
        if (_engine == null) return null;
        
        try
        {
            // Find the entry point from loaded symbols
            // The entry point is typically the first method in the user assembly (Blinky.exe)
            // We need to find the first executable line
            var entryPoint = _symbolResolver.GetEntryPointLocation();
            
            if (entryPoint == null)
            {
                LogDebug("Could not find entry point from symbols");
                return null;
            }
            
            LogDebug($"Entry point found: {Path.GetFileName(entryPoint.SourceFile ?? "unknown")}:{entryPoint.Line}, " +
                      $"assembly={entryPoint.AssemblyName}, method=0x{entryPoint.MethodToken:X8}, IL={entryPoint.ILOffset}");
            
            // Get device assembly index
            var assemblyInfo = _assemblyManager.GetDeviceAssembly(entryPoint.AssemblyName);
            if (assemblyInfo == null)
            {
                var nameNoExt = Path.GetFileNameWithoutExtension(entryPoint.AssemblyName);
                assemblyInfo = _assemblyManager.GetDeviceAssembly(nameNoExt);
            }
            
            if (assemblyInfo == null)
            {
                LogDebug($"Could not find device assembly for '{entryPoint.AssemblyName}'");
                return null;
            }
            
            entryPoint.AssemblyIdx = (uint)assemblyInfo.DeviceIndex;
            
            // Create entry point breakpoint with special ID (-2 to distinguish from user breakpoints)
            var entryBp = new WPCommands.Debugging_Execution_BreakpointDef
            {
                m_id = -2, // Special ID for entry point breakpoint
                m_flags = WPCommands.Debugging_Execution_BreakpointDef.c_HARD,
                m_md = entryPoint.DeviceMethodIndex,
                m_IP = entryPoint.ILOffset,
                m_pid = WPCommands.Debugging_Execution_BreakpointDef.c_PID_ANY,
                m_depth = 0
            };
            
            LogDebug($"Setting entry point breakpoint: md=0x{entryBp.m_md:X8}, IP={entryBp.m_IP}");
            bool success = SetInternalBreakpoint(entryBp);
            LogDebug($"SetBreakpoints (with entry point) returned: {success}");
            
            return success ? entryBp : null;
        }
        catch (Exception ex)
        {
            LogDebug($"Error setting entry point breakpoint: {ex.Message}");
            return null;
        }
    }
    
    /// <summary>
    /// Wait for the entry point breakpoint to be hit
    /// </summary>
    private async Task WaitForEntryPointHit()
    {
        if (_engine == null) return;
        
        LogDebug("Waiting for entry point hit...");
        
        // Poll for breakpoint hit (up to 15 seconds - must be less than TypeScript's 30s timeout)
        for (int i = 0; i < 150; i++)
        {
            await Task.Delay(100);
            
            // Log progress every second
            if (i > 0 && i % 10 == 0)
            {
                LogDebug($"Still waiting for entry point... ({i / 10}s)");
            }
            
            var state = _engine.GetExecutionMode();
            bool isStopped = IsStopped(state);
            
            if (isStopped)
            {
                LogDebug($"Device stopped (state: {state})");
                
                // A user breakpoint can be hit at the same place as the entry point one
                var hits = DequeueBreakpointHits();
                var bpStatus = hits.FirstOrDefault(hit => hit.m_id > 0) ?? hits.FirstOrDefault();
                _stoppedThreadId = GetStoppedThread(bpStatus);
                
                // Check if we hit the entry point breakpoint or a user breakpoint
                if (bpStatus != null)
                {
                    LogDebug($"Breakpoint status: id={bpStatus.m_id}, flags=0x{bpStatus.m_flags:X4}, IP={bpStatus.m_IP}");
                    
                    if (bpStatus.m_id == -2)
                    {
                        // Hit entry point breakpoint - remove it and notify
                        LogDebug("Hit entry point breakpoint");
                        
                        SetInternalBreakpoint(null);
                        
                        _stopReported = true;
                        RaiseEvent("stopped", new StoppedEventBody
                        {
                            Reason = "entry",
                            ThreadId = (int)_stoppedThreadId,
                            AllThreadsStopped = true,
                            Text = "Stopped at entry point"
                        });
                        return;
                    }
                    else if (bpStatus.m_id > 0)
                    {
                        // Hit a user breakpoint
                        LogDebug($"Hit user breakpoint {bpStatus.m_id}");
                        
                        SetInternalBreakpoint(null);
                        
                        _stopReported = true;
                        RaiseEvent("stopped", new StoppedEventBody
                        {
                            Reason = "breakpoint",
                            ThreadId = (int)_stoppedThreadId,
                            AllThreadsStopped = true,
                            HitBreakpointIds = new[] { (int)bpStatus.m_id }
                        });
                        return;
                    }
                }
                
                // Stopped for some other reason (step, pause, etc.)
                LogDebug("Stopped (no specific breakpoint)");
                
                SetInternalBreakpoint(null);
                
                _stopReported = true;
                RaiseEvent("stopped", new StoppedEventBody
                {
                    Reason = "entry",
                    ThreadId = (int)_stoppedThreadId,
                    AllThreadsStopped = true,
                    Text = "Stopped at entry point"
                });
                return;
            }
        }
        
        LogDebug("Timeout waiting for entry point hit");
        
        // Timed out - try to pause and report
        SetInternalBreakpoint(null);
        bool pauseAcknowledged = _engine.PauseExecution();
        await Task.Delay(200);
        if (!pauseAcknowledged || !IsStopped(_engine.GetExecutionMode()))
        {
            LogError("Could not confirm pause after entry point timeout; continuing to monitor the device");
            ResumeAndMonitor(resumeExecution: Task.FromResult(true));
            return;
        }
        
        _stoppedThreadId = GetStoppedThread(null);
        
        _stopReported = true;
        RaiseEvent("stopped", new StoppedEventBody
        {
            Reason = "pause",
            ThreadId = (int)_stoppedThreadId,
            AllThreadsStopped = true,
            Text = "Execution paused (entry point timeout)"
        });
    }
    
    /// <summary>
    /// Query device for loaded assemblies and register them
    /// </summary>
    /// <returns>The number of assemblies loaded</returns>
    private int QueryDeviceAssemblies()
    {
        if (_engine == null) return 0;
        
        try
        {
            LogDebug("Querying device assemblies...");
            
            // Get list of resolved assemblies from the device
            var assemblies = _engine.ResolveAllAssemblies();
            
            if (assemblies != null && assemblies.Count > 0)
            {
                LogDebug($"Device has {assemblies.Count} assemblies loaded:");
                
                // The indexes can change every time the CLR starts
                var stagedAssemblies = new List<(string name, Version version, uint checksum, int index)>();
                
                foreach (var assembly in assemblies)
                {
                    if (assembly.Result != null)
                    {
                        var name = assembly.Result.Name;
                        var version = new Version(
                            assembly.Result.Version.MajorVersion,
                            assembly.Result.Version.MinorVersion,
                            assembly.Result.Version.BuildNumber,
                            assembly.Result.Version.RevisionNumber);
                        // Idx from device is in format (assembly_index << 16), extract actual index
                        var rawIdx = assembly.Idx;
                        var idx = (int)(rawIdx >> 16);
                        
                        LogDebug($"  Assembly Idx=0x{rawIdx:X8} (index={idx}): {name} v{version}");
                        stagedAssemblies.Add((name, version, 0, idx));
                    }
                }
                _assemblyManager.ReplaceDeviceAssemblies(stagedAssemblies);
                
                return assemblies.Count;
            }
            else
            {
                LogDebug("No assemblies found on device");
            }
        }
        catch (Exception ex)
        {
            LogDebug($"Error querying assemblies: {ex.Message}");
        }
        
        return 0;
    }

    /// <summary>
    /// When told to wait for the debugger the CLR stops before loading the assemblies. Their indexes, required to set
    /// any breakpoint, are only known after it resumes: let it load them and stop it again before Main() runs.
    /// </summary>
    private async Task WaitForAssembliesLoaded()
    {
        if (_engine == null || QueryDeviceAssemblies() > 0)
        {
            return;
        }

        LogDebug("Waiting for the device to load the assemblies...");
        SetInternalBreakpoint(new WPCommands.Debugging_Execution_BreakpointDef
        {
            m_id = -3,
            m_flags = WPCommands.Debugging_Execution_BreakpointDef.c_ASSEMBLIES_LOADED,
            m_pid = WPCommands.Debugging_Execution_BreakpointDef.c_PID_ANY
        });
        _engine.ResumeExecution();

        bool stopped = false;
        for (int i = 0; i < 100 && !stopped; i++)
        {
            await Task.Delay(100);
            stopped = IsStopped(_engine.GetExecutionMode());
        }

        DequeueBreakpointHits();
        SetInternalBreakpoint(null);

        // Targets with application domains can report it before the last assembly is loaded
        int count = 0;
        for (int i = 0; i < 20; i++)
        {
            int previousCount = count;
            count = QueryDeviceAssemblies();
            if (count > 0 && count == previousCount)
            {
                break;
            }
            await Task.Delay(100);
        }

        if (!stopped || count == 0)
        {
            LogError("The device didn't report the loaded assemblies. Breakpoints may not be hit.");
        }
    }

    /// <summary>
    /// Tear down the current connection completely and re-establish it from scratch.
    /// This handles the case where the USB serial port disappears and re-enumerates
    /// (common on ESP32-S3 native USB CDC after flash erase/write or NormalReboot).
    /// </summary>
    private async Task<bool> ReconnectFromScratch()
    {
        if (string.IsNullOrEmpty(_connectedDevicePath))
        {
            LogDebug("ReconnectFromScratch: no device path stored, cannot reconnect");
            return false;
        }

        LogDebug($"ReconnectFromScratch: tearing down connection to {_connectedDevicePath}...");

        // Tear down existing connection
        try
        {
            if (_engine != null)
            {
                _engine.OnMessage -= OnEngineMessage;
                try { _engine.Stop(); } catch { }
                try { _engine.Dispose(); } catch { }
                _engine = null;
            }
            if (_device != null)
            {
                try { _device.Disconnect(true); } catch { }
                _device = null;
            }
            if (_portManager != null)
            {
                try { _portManager.StopDeviceWatchers(); } catch { }
                _portManager = null;
            }
        }
        catch (Exception ex)
        {
            LogDebug($"ReconnectFromScratch: teardown error (non-fatal): {ex.Message}");
        }

        // Wait for the device to re-appear on the bus
        LogDebug("ReconnectFromScratch: waiting for device to re-enumerate...");
        await Task.Delay(2000);

        // Re-create the full connection chain
        for (int attempt = 1; attempt <= 5; attempt++)
        {
            LogDebug($"ReconnectFromScratch: attempt {attempt}/5...");

            try
            {
                _portManager = PortBase.CreateInstanceForSerial(
                    startDeviceWatchers: false,
                    portExclusionList: null,
                    bootTime: 1000);

                _portManager.StartDeviceWatchers();

                // Wait for enumeration
                for (int wait = 0; wait < 30; wait++)
                {
                    if (_portManager.IsDevicesEnumerationComplete) break;
                    await Task.Delay(200);
                }

                // Find the device
                _device = _portManager.NanoFrameworkDevices.FirstOrDefault(d =>
                    d.ConnectionId?.Contains(_connectedDevicePath, StringComparison.OrdinalIgnoreCase) == true ||
                    d.Description?.Contains(_connectedDevicePath, StringComparison.OrdinalIgnoreCase) == true);

                if (_device == null)
                {
                    _device = _portManager.AddDevice(_connectedDevicePath);
                }

                if (_device == null)
                {
                    LogDebug($"ReconnectFromScratch: device not found on attempt {attempt}");
                    _portManager.StopDeviceWatchers();
                    _portManager = null;
                    await Task.Delay(1000);
                    continue;
                }

                LogDebug($"ReconnectFromScratch: found device: {_device.Description}");

                _device.CreateDebugEngine();
                _engine = _device.DebugEngine;

                if (_engine == null)
                {
                    LogDebug("ReconnectFromScratch: failed to create debug engine");
                    _device = null;
                    _portManager.StopDeviceWatchers();
                    _portManager = null;
                    await Task.Delay(1000);
                    continue;
                }

                _engine.StopDebuggerOnConnect = true;
                _engine.Silent = false;
                _engine.OnMessage += OnEngineMessage;

                bool connected = _engine.Connect(5000, true, true);
                if (!connected)
                {
                    LogDebug("ReconnectFromScratch: engine.Connect failed");
                    _engine.OnMessage -= OnEngineMessage;
                    _engine.Dispose();
                    _engine = null;
                    _device = null;
                    _portManager.StopDeviceWatchers();
                    _portManager = null;
                    await Task.Delay(1000);
                    continue;
                }

                // Re-enable source-level debugging
                _engine.UpdateDebugFlags();
                _isConnected = true;
                LogAlways("ReconnectFromScratch: successfully reconnected!");
                return true;
            }
            catch (Exception ex)
            {
                LogDebug($"ReconnectFromScratch: attempt {attempt} threw: {ex.Message}");
                // Clean up partial state
                try { _engine?.Dispose(); } catch { }
                _engine = null;
                _device = null;
                try { _portManager?.StopDeviceWatchers(); } catch { }
                _portManager = null;
                await Task.Delay(1000);
            }
        }

        LogDebug("ReconnectFromScratch: all attempts failed");
        return false;
    }

    /// <summary>
    /// Handle device reboot that occurred during a debug operation (like stepping).
    /// This can happen when stepping over native code that causes a device reset.
    /// </summary>
    private async Task HandleDeviceRebootDuringDebug(CancellationToken cancellationToken)
    {
        LogDebug("Handling device reboot during debug operation...");
        
        try
        {
            // Wait for device to come back up
            LogDebug("Waiting for device to restart...");
            await Task.Delay(500, cancellationToken);
            
            // Try to reconnect
            for (int attempt = 0; attempt < 20; attempt++)
            {
                await Task.Delay(500, cancellationToken);
                
                if (_engine.IsConnectedTonanoCLR)
                {
                    LogDebug("Device reconnected after reboot");
                    break;
                }
                
                LogDebug($"Waiting for reconnect (attempt {attempt + 1}/20)...");
            }
            
            if (!_engine.IsConnectedTonanoCLR)
            {
                LogDebug("Failed to reconnect after unexpected reboot");
                RaiseEvent("stopped", new StoppedEventBody
                {
                    Reason = "exception",
                    ThreadId = 1,
                    AllThreadsStopped = true,
                    Text = "Device rebooted unexpectedly during step operation"
                });
                return;
            }
            
            // Re-enable source-level debugging with proper error handling
            LogDebug("Re-enabling source-level debugging after unexpected reboot...");
            try
            {
                bool debugFlagsResult = _engine.UpdateDebugFlags();
                LogDebug($"UpdateDebugFlags returned: {debugFlagsResult}");
            }
            catch (Exception updateEx)
            {
                LogDebug($"Warning: UpdateDebugFlags failed: {updateEx.Message}");
            }
            
            // Query device assemblies again
            QueryDeviceAssemblies();
            
            // Re-apply breakpoints
            await ReapplyBreakpointsAfterReboot();
            
            // After reboot, the program restarts from the beginning
            // First, try to pause execution immediately
            LogDebug("Attempting to pause execution after reboot...");
            try
            {
                _engine.PauseExecution();
                await Task.Delay(200, cancellationToken);
            }
            catch (Exception pauseEx)
            {
                LogDebug($"Warning: PauseExecution failed: {pauseEx.Message}");
            }
            
            // Wait for a thread to appear
            for (int i = 0; i < 20; i++)
            {
                await Task.Delay(200, cancellationToken);
                
                // Check execution state
                var state = _engine.GetExecutionMode();
                bool isStopped = IsStopped(state);
                LogDebug($"Execution state check {i + 1}/20: stopped={isStopped}, state=0x{(uint)state:X8}");
                
                var threads = _engine.GetThreadList();
                if (threads != null && threads.Length > 0)
                {
                    LogDebug($"Thread appeared: pid={threads[0]}");
                    _stoppedThreadId = threads[0];
                    
                    // If not already stopped, pause execution
                    if (!isStopped)
                    {
                        LogDebug("Pausing execution to regain control...");
                        _engine.PauseExecution();
                        await Task.Delay(100, cancellationToken);
                    }
                    
                    // Verify we're now stopped
                    state = _engine.GetExecutionMode();
                    isStopped = IsStopped(state);
                    
                    if (isStopped)
                    {
                        // Send stopped event
                        cancellationToken.ThrowIfCancellationRequested();
                        _stopReported = true;
                        RaiseEvent("stopped", new StoppedEventBody
                        {
                            Reason = "step",
                            ThreadId = (int)_stoppedThreadId,
                            AllThreadsStopped = true,
                            Text = "Stopped after device reboot"
                        });
                        return;
                    }
                }
            }
            
            // No threads appeared or couldn't stop - try to resume and rely on breakpoints
            LogDebug("Could not pause after reboot, resuming execution with breakpoints...");
            
            // Start breakpoint polling
            ResumeAndMonitor();
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (Exception ex)
        {
            LogDebug($"Error handling device reboot: {ex.Message}");
            RaiseEvent("stopped", new StoppedEventBody
            {
                Reason = "exception",
                ThreadId = 1,
                AllThreadsStopped = true,
                Text = $"Error recovering from device reboot: {ex.Message}"
            });
        }
    }

    /// <summary>
    /// Re-apply all breakpoints after CLR reboot.
    /// This is necessary because after deployment and CLR reboot, the assembly indices change
    /// and breakpoints need to be re-created with the correct indices.
    /// </summary>
    private async Task ReapplyBreakpointsAfterReboot()
    {
        if (_engine == null)
        {
            return;
        }

        try
        {
            // Clear old device breakpoint definitions (they had wrong assembly indices)
            List<BreakpointInfo> breakpointsToReapply;
            lock (_breakpointLock)
            {
                breakpointsToReapply = _breakpoints.Values.ToList();
                _activeBreakpointDefs.Clear();
                _internalBreakpointDirty |= _internalBreakpointDef != null;
                _internalBreakpointDef = null;
            }

            LogDebug($"Re-applying {breakpointsToReapply.Count} breakpoint(s) after CLR reboot...");
            if (breakpointsToReapply.Count == 0)
            {
                return;
            }
            
            foreach (var bp in breakpointsToReapply)
            {
                if (bp.Source?.Path == null || bp.Line == null)
                {
                    LogDebug($"  Breakpoint {bp.Id}: Missing source info, skipping");
                    continue;
                }
                
                var file = bp.Source.Path;
                var line = bp.Line.Value;
                
                LogDebug($"  Re-applying breakpoint {bp.Id} at {Path.GetFileName(file)}:{line}");
                
                // Re-resolve the source location with updated assembly indices
                var bpLocation = _symbolResolver.GetBreakpointLocation(file, line);
                
                if (bpLocation != null)
                {
                    var bpDef = CreateBreakpointDef(bp.Id, bpLocation);
                    if (bpDef != null)
                    {
                        lock (_breakpointLock)
                        {
                            if (!_breakpoints.TryGetValue(bp.Id, out var current) || !ReferenceEquals(current, bp))
                            {
                                continue;
                            }
                            _activeBreakpointDefs.Add(bpDef);
                        }
                        
                        LogDebug($"    Created breakpoint def: id={bp.Id}, md=0x{bpDef.m_md:X8}, IP={bpDef.m_IP}");
                        
                        // Update breakpoint as verified
                        bp.Verified = true;
                        bp.Message = null;
                    }
                    else
                    {
                        LogDebug($"    WARNING: Could not find device assembly for '{bpLocation.AssemblyName}'");
                        bp.Verified = false;
                        bp.Message = "Assembly not found on device";
                    }
                }
                else
                {
                    LogDebug($"    Could not resolve breakpoint location");
                    bp.Verified = false;
                    bp.Message = "Could not resolve source location";
                }
            }
            
            // Set all breakpoints on the device at once
            int activeCount;
            lock (_breakpointLock)
            {
                activeCount = _activeBreakpointDefs.Count;
            }
            if (activeCount > 0)
            {
                LogDebug($"Setting {activeCount} breakpoint(s) on device...");
                bool success = InstallBreakpoints();
                LogDebug($"SetBreakpoints returned: {success}");
                
                if (!success)
                {
                    LogDebug("Warning: Failed to set breakpoints on device");
                    foreach (var bp in breakpointsToReapply)
                    {
                        bp.Verified = false;
                        bp.Message = "Failed to set breakpoint on device";
                    }
                }
                else
                {
                    LogDebug($"Successfully re-applied {activeCount} breakpoint(s)");
                    
                    // Send breakpoint verified events
                    foreach (var bp in breakpointsToReapply.Where(b => b.Verified))
                    {
                        RaiseEvent("breakpoint", new BreakpointEventBody
                        {
                            Reason = "changed",
                            Breakpoint = bp
                        });
                    }
                }
            }
        }
        catch (Exception ex)
        {
            LogDebug($"Error re-applying breakpoints: {ex.Message}");
        }
        
        await Task.CompletedTask;
    }

    /// <summary>
    /// Attach to a running program on the device
    /// </summary>
    /// <returns>True if attached successfully</returns>
    public async Task<bool> Attach()
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            LogDebug("Attaching to running CLR...");
            
            // Check device state
            LogDebug($"Device connected to nanoCLR: {_engine.IsConnectedTonanoCLR}");
            LogDebug($"Device connected to nanoBooter: {_engine.IsConnectedTonanoBooter}");
            
            // Get initial execution state
            var initialState = _engine.GetExecutionMode();
            LogDebug($"Initial execution state: {initialState}");

            // Pause execution to allow debugging
            LogDebug("Calling PauseExecution...");
            bool paused = _engine.PauseExecution();
            LogDebug($"PauseExecution returned: {paused}");
            
            if (!paused)
            {
                LogDebug("Failed to pause execution for attach");
                return false;
            }

            // Wait for the device to actually stop and verify state
            // The device needs time to process the stop command
            for (int i = 0; i < 10; i++)
            {
                await Task.Delay(200);  // Wait 200ms between checks
                
                var state = _engine.GetExecutionMode();
                LogDebug($"Execution state check {i+1}: {state}");
                
                // Check if the Stopped flag is set
                if (((uint)state & 0x80000000) != 0)  // State.Stopped = 0x80000000
                {
                    LogDebug("Device confirmed stopped");
                    break;
                }
                
                if (i == 9)
                {
                    LogDebug("WARNING: Device may not be fully stopped after 2 seconds");
                }
            }

            // Query and register device assemblies
            LogDebug("Querying device assemblies...");
            QueryDeviceAssemblies();

            // Get thread list
            LogDebug("Getting thread list...");
            _lastThreadList = _engine.GetThreadList();
            
            if (_lastThreadList != null)
            {
                LogDebug($"Thread list contains {_lastThreadList.Length} thread(s): [{string.Join(", ", _lastThreadList)}]");
            }
            else
            {
                LogDebug("Thread list is NULL - device may not have running threads or debugging may not be enabled");
            }
            
            _stoppedThreadId = _lastThreadList?.FirstOrDefault() ?? 1u;
            LogDebug($"Using stopped thread ID: {_stoppedThreadId}");
            
            // Try to get stack for the first thread to verify debugging is working
            if (_lastThreadList != null && _lastThreadList.Length > 0)
            {
                var testStack = _engine.GetThreadStack(_lastThreadList[0]);
                if (testStack != null && testStack.m_data != null)
                {
                    LogDebug($"Test stack has {testStack.m_data.Length} frames - debugging is working!");
                    foreach (var frame in testStack.m_data)
                    {
                        var methodName = _engine.GetMethodName(frame.m_md, true);
                        LogDebug($"  Frame: {methodName} (token=0x{frame.m_md:X8}, IP=0x{frame.m_IP:X4})");
                    }
                }
                else
                {
                    LogDebug("WARNING: Test GetThreadStack returned null or empty data - debugging may not be fully working");
                }
            }

            // Notify that we're stopped (attached)
            RaiseEvent("stopped", new StoppedEventBody
            {
                Reason = "pause",
                ThreadId = (int)_stoppedThreadId,
                AllThreadsStopped = true,
                Text = "Attached to device"
            });

            await Task.CompletedTask;
            LogDebug("Attached successfully");
            return true;
        }
        catch (Exception ex)
        {
            LogDebug($"Attach error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Set exception handling options
    /// </summary>
    public async Task SetExceptionHandling(bool breakOnAll, bool breakOnUncaught)
    {
        LogDebug($"Setting exception handling: breakOnAll={breakOnAll}, breakOnUncaught={breakOnUncaught}");
        
        // TODO: Configure the engine for exception handling
        // This would typically involve setting up breakpoints or flags 
        // for exception handling
        
        await Task.CompletedTask;
    }

    /// <summary>
    /// Terminate the debug session
    /// </summary>
    public async Task Terminate()
    {
        LogDebug("Terminating debug session");
        
        try
        {
            if (_engine != null)
            {
                // Stop execution
                _engine.Stop();
            }
            
            await Disconnect();
            
            // Notify that debug session has terminated
            RaiseEvent("terminated", new { });
        }
        catch (Exception ex)
        {
            LogDebug($"Terminate error: {ex.Message}");
        }
    }

    /// <summary>
    /// Reboot the device
    /// </summary>
    public async Task<bool> Reboot(bool clrOnly)
    {
        if (!_isConnected || _engine == null)
        {
            return false;
        }

        try
        {
            LogDebug($"Rebooting device (CLR only: {clrOnly})");
            
            var rebootOption = clrOnly 
                ? RebootOptions.ClrOnly 
                : RebootOptions.NormalReboot;
                
            _engine.RebootDevice(rebootOption);
            
            await Task.CompletedTask;
            return true;
        }
        catch (Exception ex)
        {
            LogError($"Reboot error: {ex.Message}");
            return false;
        }
    }

    /// <summary>
    /// Internal log level for categorizing messages.
    /// </summary>
    private enum LogLevel
    {
        /// <summary>Informational message (shown at Information verbosity and above)</summary>
        Info,
        /// <summary>Debug/diagnostic message (shown only at Debug verbosity)</summary>
        Debug,
        /// <summary>Always shown (even at None verbosity), displayed as normal console text</summary>
        Always,
        /// <summary>Error message (always shown, displayed in red/stderr)</summary>
        Error
    }

    private void LogMessage(LogLevel level, string message)
    {
        // Always and Error levels always log, regardless of verbosity
        if (level != LogLevel.Error && level != LogLevel.Always)
        {
            // Check if we should log based on verbosity level
            if (_verbosity == VerbosityLevel.None)
            {
                return;
            }

            if (_verbosity == VerbosityLevel.Information && level == LogLevel.Debug)
            {
                return;
            }
        }

        var prefix = level switch
        {
            LogLevel.Error => "[nF-Debug:ERR]",
            LogLevel.Debug => "[nF-Debug:DBG]",
            _ => "[nF-Debug]"
        };
        
        // Send log message as output event
        RaiseEvent("output", new OutputEventBody
        {
            Category = level == LogLevel.Error ? "stderr" : "console",
            Output = $"{prefix} {message}\n"
        });
        
        // Also write to stderr for debugging
        Console.Error.WriteLine($"[DebugBridge:{level}] {message}");
    }

    /// <summary>
    /// Log an informational message (shown at Information verbosity and above).
    /// </summary>
    private void LogInfo(string message) => LogMessage(LogLevel.Info, message);

    /// <summary>
    /// Log a debug message (shown only at Debug verbosity).
    /// </summary>
    private void LogDebug(string message) => LogMessage(LogLevel.Debug, message);

    /// <summary>
    /// Log a message that is always shown regardless of verbosity, displayed as normal text.
    /// </summary>
    private void LogAlways(string message) => LogMessage(LogLevel.Always, message);

    /// <summary>
    /// Log an error message (always shown, displayed in red/stderr).
    /// </summary>
    private void LogError(string message) => LogMessage(LogLevel.Error, message);

    private void ClearState()
    {
        _variablesReferences.Clear();
        _frameIdMap.Clear();
        lock (_breakpointLock)
        {
            _breakpoints.Clear();
        }
        _nextVariablesReference = 1;
        _nextFrameId = 1;
        _nextBreakpointId = 1;
    }

    private void RaiseEvent(string eventName, object? body)
    {
        OnEvent?.Invoke(this, new BridgeEvent
        {
            Event = eventName,
            Body = body
        });
    }

    /// <summary>
    /// Handle debug output from the nanoFramework device engine
    /// This captures Debug.WriteLine, Console.WriteLine, and other debug output
    /// </summary>
    private void OnEngineMessage(IncomingMessage message, string text)
    {
        if (!string.IsNullOrEmpty(text))
        {
            // Send output to debug console
            RaiseEvent("output", new OutputEventBody
            {
                Category = "stdout",
                Output = text + "\n"
            });
        }
    }

    #region Symbol Resolution

    /// <summary>
    /// Load symbols from a .pdbx file
    /// </summary>
    /// <param name="pdbxPath">Path to the .pdbx file</param>
    /// <returns>True if symbols were loaded successfully</returns>
    public bool LoadSymbols(string pdbxPath)
    {
        LogDebug($"Loading symbols from {pdbxPath}");
        bool result = _symbolResolver.LoadSymbols(pdbxPath);
        if (result)
        {
            LogDebug($"Symbols loaded successfully");
            // After loading symbols, try to verify any pending breakpoints
            RebindPendingBreakpoints();
        }
        else
        {
            LogDebug($"Failed to load symbols from {pdbxPath}");
        }
        return result;
    }

    /// <summary>
    /// Load symbols from all .pdbx files in a directory
    /// </summary>
    /// <param name="directory">Directory containing .pdbx files</param>
    /// <param name="recursive">Whether to search recursively</param>
    /// <param name="mainAssembly">Optional: name of the main assembly for entry point resolution</param>
    /// <returns>Number of symbol files loaded</returns>
    public int LoadSymbolsFromDirectory(string directory, bool recursive = true, string? mainAssembly = null)
    {
        LogDebug($"Loading symbols from directory {directory} (recursive={recursive}, mainAssembly={mainAssembly ?? "auto"})");
        
        // Set the main assembly for entry point resolution
        if (!string.IsNullOrEmpty(mainAssembly))
        {
            _symbolResolver.SetMainAssembly(mainAssembly);
        }
        
        // Add this directory to assembly manager search paths and scan
        _assemblyManager.AddSearchPath(directory);
        _assemblyManager.ScanLocalAssemblies();
        LogDebug($"Found {_assemblyManager.GetLocalAssemblies().Count()} local assemblies");
        
        int count = _symbolResolver.LoadSymbolsFromDirectory(directory, recursive);
        LogDebug($"Loaded {count} symbol file(s)");
        
        if (count > 0)
        {
            // After loading symbols, try to verify any pending breakpoints
            RebindPendingBreakpoints();
        }
        
        return count;
    }

    /// <summary>
    /// Get information about device and local assemblies
    /// </summary>
    public AssemblyManager GetAssemblyManager()
    {
        return _assemblyManager;
    }

    /// <summary>
    /// Try to rebind any unverified breakpoints using newly loaded symbols
    /// </summary>
    private void RebindPendingBreakpoints() => RebindPendingBreakpoints(InstallBreakpoints);

    private void RebindPendingBreakpoints(Func<bool> installBreakpoints)
    {
        var rebound = new List<BreakpointInfo>();
        List<BreakpointInfo> breakpoints;
        lock (_breakpointLock)
        {
            breakpoints = _breakpoints.Values.ToList();
        }
        foreach (var bp in breakpoints)
        {
            if (!bp.Verified && bp.Source?.Path != null && bp.Line.HasValue)
            {
                // Try to resolve this breakpoint
                var location = _symbolResolver.GetBreakpointLocation(bp.Source.Path, bp.Line.Value);
                if (location != null)
                {
                    var bpDef = CreateBreakpointDef(bp.Id, location);
                    if (bpDef == null)
                    {
                        continue;
                    }

                    LogDebug($"Rebinding breakpoint {bp.Id} at {bp.Source.Path}:{bp.Line}");
                    
                    lock (_breakpointLock)
                    {
                        if (!_breakpoints.TryGetValue(bp.Id, out var current) || !ReferenceEquals(current, bp))
                        {
                            continue;
                        }
                        _activeBreakpointDefs.RemoveAll(definition => definition.m_id == bp.Id);
                        _activeBreakpointDefs.Add(bpDef);
                    }
                    bp.Line = location.Line;
                    rebound.Add(bp);
                }
            }
        }

        if (rebound.Count == 0)
        {
            return;
        }

        bool installed = installBreakpoints();
        foreach (var bp in rebound)
        {
            bp.Verified = installed;
            bp.Message = installed ? null : "Failed to set breakpoint on device";
            RaiseEvent("breakpoint", new BreakpointEventBody
            {
                Reason = "changed",
                Breakpoint = bp
            });
        }
    }

    /// <summary>
    /// Try to get source location for a stack frame
    /// </summary>
    private (SourceLocation? Location, string? AssemblyName) TryGetSourceLocationForFrame(uint methodToken, uint ilOffset)
    {
        var assemblyName = GetAssemblyNameForToken(methodToken);
        var location = assemblyName != null
            ? _symbolResolver.GetSourceLocation(assemblyName, methodToken, ilOffset)
            : null;

        // Don't look in other assemblies: every assembly has methods with the same row numbers
        return location != null ? (location, assemblyName) : (null, null);
    }

    /// <summary>
    /// Get the name of the assembly of a device method token: (assembly_index << 16) | method_row
    /// </summary>
    private string? GetAssemblyNameForToken(uint methodToken)
    {
        return _assemblyManager.GetAssemblyByDeviceIndex((int)(methodToken >> 16))?.Name;
    }

    private StatementRange? GetStatementForFrame(StepFrame frame)
    {
        var assemblyName = GetAssemblyNameForToken(frame.MethodToken);
        return assemblyName != null
            ? _symbolResolver.GetStatementRange(assemblyName, frame.MethodToken, frame.IP)
            : null;
    }

    #endregion

    public void Dispose()
    {
        if (!_disposed)
        {
            _symbolResolver.Dispose();
            _assemblyManager.Dispose();
            Disconnect().Wait();
            _disposed = true;
        }
    }
}

/// <summary>
/// Type of scope for variable retrieval
/// </summary>
internal enum ScopeType
{
    Locals,
    Arguments,
    EvalStack
}

/// <summary>
/// Reference to a scope for lazy variable loading
/// </summary>
internal class ScopeReference
{
    public ScopeType Type { get; set; }
    public int ThreadId { get; set; }
    public int Depth { get; set; }
    public int Count { get; set; }
    
    /// <summary>
    /// The method token (device format) for looking up local variable names
    /// </summary>
    public uint MethodToken { get; set; }
    
    /// <summary>
    /// The assembly name for looking up local variable names
    /// </summary>
    public string? AssemblyName { get; set; }
}

/// <summary>
/// Reference to a runtime value for expanding children
/// </summary>
internal class RuntimeValueReference
{
    public RuntimeValue? Value { get; set; }
}
