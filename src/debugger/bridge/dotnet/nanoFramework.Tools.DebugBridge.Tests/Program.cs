using System.Text;
using System.Text.Json;
using System.Reflection;
using nanoFramework.Tools.Debugger;
using nanoFramework.Tools.Debugger.Compatibility;
using nanoFramework.Tools.DebugBridge;
using nanoFramework.Tools.DebugBridge.Protocol;
using nanoFramework.Tools.DebugBridge.Stepping;
using nanoFramework.Tools.DebugBridge.Symbols;
using nanoFramework.Tools.DebugBridge.Commands;
using BreakpointDef = nanoFramework.Tools.Debugger.WireProtocol.Commands.Debugging_Execution_BreakpointDef;

var tests = new (string Name, Action Run)[]
{
    ("compatible native assembly", CompatibleNativeAssembly),
    ("missing native assembly", MissingNativeAssembly),
    ("mismatched native contract hash", MismatchedNativeContractHash),
    ("managed-only assembly", ManagedOnlyAssembly),
    ("inline display for simple value types", InlineValueTypeDisplay),
    ("concatenated deployment image", ConcatenatedDeploymentImage),
    ("v2 assembly", V2Assembly),
    ("preview v2 JSON symbols", PreviewV2JsonSymbols),
    ("standalone deploy reboot option", StandaloneDeployRebootOption),
    ("standalone commands reject unspecified devices", StandaloneCommandsRejectUnspecifiedDevices),
    ("optional application startup after confirmed reboot", OptionalApplicationStartup),
    ("deferred startup without a connection fails explicitly", DeferredStartupWithoutConnection),
    ("wait for debugger across reboot retries", WaitForDebuggerRetries),
    ("confirmed reboot retry and reset fallback", ConfirmedRebootRetryAndFallback),
    ("unconfirmed reboot never reports success", UnconfirmedReboot),
    ("reboot communication failures are reported and retried", RebootCommunicationFailures),
    ("statements come from the PDB, mapped to nanoFramework IL", StatementMapping),
    ("sources built across the Windows/WSL boundary are found", SourcePathsAcrossWsl),
    ("step over stops at the start of the next statement", StepOverStopsAtStatements),
    ("step in skips calls without source", StepInSkipsLibraryCalls),
    ("step out stops in the first caller with source", StepOutStopsInCallerWithSource),
    ("steps use the executing user frame", StepsUseExecutingUserFrame),
    ("breakpoints and thread exit end a step", BreakpointAndThreadExitEndStep),
    ("failed internal breakpoint removal is retried", FailedInternalBreakpointRemovalIsRetried),
    ("failed pending breakpoint installation stays unverified", FailedPendingBreakpointInstallationStaysUnverified),
    ("monitor waits for recovery before cancelling its replacement", MonitorWaitsForRecovery),
    ("stale entry breakpoints report entry stops", StaleEntryBreakpointReportsEntry),
    ("device assemblies are published only after staging", DeviceAssemblyReplacementIsAtomic)
};

foreach (var test in tests)
{
    test.Run();
    Console.WriteLine($"PASS: {test.Name}");
}

static void DeviceAssemblyReplacementIsAtomic()
{
    using var manager = new AssemblyManager();
    manager.RegisterDeviceAssembly("Old", new Version(1, 0), 0, 1);
    var mismatches = new List<string>();
    manager.AssemblyMismatchDetected += (_, e) =>
    {
        Assert(manager.GetAssemblyIndex("Old") == 1, "The old map must remain available during staging.");
        Assert(manager.GetAssemblyIndex(e.DeviceAssembly.Name) == null, "A staged assembly must not be visible yet.");
        mismatches.Add(e.DeviceAssembly.Name);
    };

    manager.ReplaceDeviceAssemblies([
        ("New1", new Version(1, 0), 0, 2),
        ("New2", new Version(1, 0), 0, 3)
    ]);

    Assert(mismatches.SequenceEqual(["New1", "New2"]), "Each staged assembly must still be matched.");
    Assert(manager.GetAssemblyIndex("Old") == null && manager.GetAssemblyIndex("New1") == 2 &&
        manager.GetAssemblyIndex("New2") == 3, "The complete new map must replace the old map.");
}

if (args.Length > 0)
{
    var resolver = new SymbolResolver();
    Assert(resolver.LoadSymbols(args[0]), $"Could not load symbols from {args[0]}.");
    var sourcePath = args.Length > 1 ? args[1] : "Program.cs";
    Assert(resolver.GetBreakpointLocation(sourcePath, 84) != null, $"No sequence point found for {sourcePath}.");
    Console.WriteLine("PASS: supplied symbol file");
}

static void CompatibleNativeAssembly()
{
    using var image = CreateV2Image(("System.Device.Gpio", new Version(1, 2, 3, 4), 0x12345678));
    var result = DeploymentCompatibility.Check(
        [image.Name],
        [new CLRCapabilities.NativeAssemblyProperties("System.Device.Gpio", 0x12345678, null)],
        PeFormat.V2);

    Assert(result.IsCompatible, result.FormatMessage());
}

static void MonitorWaitsForRecovery()
{
    using var session = new DebugBridgeSession();
    var fields = BindingFlags.Instance | BindingFlags.NonPublic;
    var recovery = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    var replacement = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
    using var cts = new CancellationTokenSource();
    using var registration = cts.Token.Register(() => replacement.TrySetResult());
    typeof(DebugBridgeSession).GetField("_rebootRecovery", fields)!.SetValue(session, recovery.Task);
    typeof(DebugBridgeSession).GetField("_executionMonitor", fields)!.SetValue(session, replacement.Task);
    typeof(DebugBridgeSession).GetField("_executionMonitorCts", fields)!.SetValue(session, cts);

    var stop = (Task)typeof(DebugBridgeSession).GetMethod("StopExecutionMonitor", fields)!.Invoke(session, [true])!;
    Assert(!stop.IsCompleted && !cts.IsCancellationRequested, "Recovery must finish before the replacement is cancelled.");
    recovery.SetResult();
    Assert(stop.Wait(TimeSpan.FromSeconds(5)) && cts.IsCancellationRequested,
        "The replacement monitor must be cancelled after recovery completes.");
}

static void StaleEntryBreakpointReportsEntry()
{
    using var session = new DebugBridgeSession();
    var fields = BindingFlags.Instance | BindingFlags.NonPublic;
    typeof(DebugBridgeSession).GetField("_internalBreakpointDef", fields)!.SetValue(session, new BreakpointDef { m_id = -2 });
    var dirty = typeof(DebugBridgeSession).GetField("_internalBreakpointDirty", fields)!;
    var stops = new List<StoppedEventBody>();
    session.OnEvent += (_, evt) =>
    {
        if (evt.Body is StoppedEventBody body) stops.Add(body);
    };
    var report = typeof(DebugBridgeSession).GetMethod("ReportMonitorStop", fields)!;
    report.Invoke(session, [new List<BreakpointDef> { new() { m_id = -2, m_pid = 7 } }]);
    Assert(stops.Count == 1 && stops[0].Reason == "entry" && stops[0].ThreadId == 7,
        "A stale entry breakpoint must report an entry stop.");
    Assert((bool)dirty.GetValue(session)!, "Failed entry breakpoint removal must remain pending.");

    report.Invoke(session, [new List<BreakpointDef> { new() { m_id = -2 }, new() { m_id = 4, m_pid = 8 } }]);
    Assert(stops.Count == 2 && stops[1].Reason == "breakpoint" && stops[1].HitBreakpointIds!.SequenceEqual([4]),
        "A user breakpoint must take priority over an entry breakpoint.");
}

static void FailedInternalBreakpointRemovalIsRetried()
{
    using var session = new DebugBridgeSession();
    var fields = BindingFlags.Instance | BindingFlags.NonPublic;
    var method = typeof(DebugBridgeSession).GetMethod("SetInternalBreakpoint", fields)!;
    var definitionField = typeof(DebugBridgeSession).GetField("_internalBreakpointDef", fields)!;
    var dirtyField = typeof(DebugBridgeSession).GetField("_internalBreakpointDirty", fields)!;

    bool Set(BreakpointDef? definition) => (bool)method.Invoke(session, [definition])!;
    void AssertPendingRemoval() => Assert(definitionField.GetValue(session) == null && (bool)dirtyField.GetValue(session)!,
        "A failed removal must clear the definition and leave it dirty.");
    Assert(Set(null), "Clearing an already-empty breakpoint list should succeed.");
    Assert(!Set(new BreakpointDef()), "Installation without a device must fail.");
    Assert(!Set(null), "The failed installation must be cleared on the device.");
    AssertPendingRemoval();
    Assert(!Set(null), "A failed removal must be retried, not treated as successful.");
    AssertPendingRemoval();
}

static void FailedPendingBreakpointInstallationStaysUnverified()
{
    var method = typeof(SymbolSample).GetMethod(nameof(SymbolSample.Run))!;
    var assemblyPath = typeof(SymbolSample).Assembly.Location;
    var directory = Directory.CreateTempSubdirectory().FullName;
    try
    {
        File.Copy(Path.ChangeExtension(assemblyPath, ".pdb"), Path.Combine(directory, "Sample.pdb"));
        using var pdb = new PortablePdbReader();
        Assert(pdb.Load(Path.Combine(directory, "Sample.pdb")), "Could not load the sample PDB.");
        var point = pdb.GetSequencePoints(method.MetadataToken)!.First();
        var pdbxPath = Path.Combine(directory, "Sample.pdbx");
        File.WriteAllText(pdbxPath, $$$"""
            {"Assembly":{"FileName":"Sample.exe","Version":"1.0.0.0","Classes":[{"Name":"SymbolSample","Methods":[
            {"Name":"Run","Token":{"CLR":"{{{method.MetadataToken:X8}}}","NanoCLR":"06000005"},"ILMap":[]}]}]}}
            """);

        using var session = new DebugBridgeSession();
        session.GetAssemblyManager().RegisterDeviceAssembly("Sample", new Version(1, 0), 0, 1);
        var breakpoint = new BreakpointInfo
        {
            Id = 7,
            Line = point.StartLine,
            Source = new SourceInfo { Path = point.DocumentPath }
        };
        var fields = BindingFlags.Instance | BindingFlags.NonPublic;
        var breakpoints = (Dictionary<int, BreakpointInfo>)typeof(DebugBridgeSession).GetField("_breakpoints", fields)!.GetValue(session)!;
        breakpoints.Add(breakpoint.Id, breakpoint);
        breakpoints.Add(8, new BreakpointInfo
        {
            Id = 8,
            Line = point.StartLine,
            Source = new SourceInfo { Path = point.DocumentPath }
        });
        var events = new List<(int Id, bool Verified, string? Message)>();
        session.OnEvent += (_, evt) =>
        {
            if (evt.Body is BreakpointEventBody { Breakpoint: { } bp })
            {
                events.Add((bp.Id, bp.Verified, bp.Message));
            }
        };

        Assert(session.LoadSymbols(pdbxPath), "Could not load the sample symbols.");
        var rebind = typeof(DebugBridgeSession).GetMethod("RebindPendingBreakpoints", fields, [typeof(Func<bool>)])!;
        int installations = 0;
        rebind.Invoke(session, [new Func<bool>(() => { installations++; return false; })]);

        Assert(events.Count == 4 && events.All(evt => !evt.Verified && evt.Message == "Failed to set breakpoint on device")
            && events.Count(evt => evt.Id == 7) == 2 && events.Count(evt => evt.Id == 8) == 2,
            "Each failed batch installation must report both breakpoints as unverified.");
        var definitions = (List<BreakpointDef>)typeof(DebugBridgeSession).GetField("_activeBreakpointDefs", fields)!.GetValue(session)!;
        Assert(definitions.Count == 2, "Retrying pending breakpoints must not duplicate their device definitions.");

        rebind.Invoke(session, [new Func<bool>(() => { installations++; return true; })]);
        Assert(installations == 2, "Each rebind must install all pending definitions once.");
        Assert(events.Count == 6 && events.Skip(4).All(evt => evt.Verified && evt.Message == null)
            && events.Skip(4).Select(evt => evt.Id).Order().SequenceEqual([7, 8]),
            "A successful retry must report both installed breakpoints as verified.");
    }
    finally
    {
        Directory.Delete(directory, true);
    }
}

static void StandaloneDeployRebootOption()
{
    var debug = JsonSerializer.Deserialize<DeployArgs>("""{"assembliesPath":"app"}""")!;
    var standalone = JsonSerializer.Deserialize<DeployArgs>("""{"assembliesPath":"app","rebootAfterDeploy":true}""")!;
    Assert(!debug.RebootAfterDeploy, "Debug deployments must not reboot before StartExecution.");
    Assert(standalone.RebootAfterDeploy, "Standalone deployments must request a reboot.");
}

static void StandaloneCommandsRejectUnspecifiedDevices()
{
    var entryPoint = typeof(DebugBridgeSession).Assembly.EntryPoint!;
    var originalError = Console.Error;
    var originalOutput = Console.Out;
    try
    {
        foreach (var device in new[] { "", " \t " })
        {
            foreach (var command in new[]
            {
                new[] { "--deploy", Path.GetTempPath(), device, "none" },
                new[] { "--resume", device, "none" }
            })
            {
                using var error = new StringWriter();
                using var output = new StringWriter();
                Console.SetError(error);
                Console.SetOut(output);
                var result = entryPoint.Invoke(null, new object[] { command });
                var exitCode = result is Task<int> task ? task.GetAwaiter().GetResult() : (int)result!;
                Assert(exitCode == 1, "An unspecified device must be rejected.");
                Assert(error.ToString().Contains("non-empty device identifier"), "Expected a device validation diagnostic.");
                Assert(!output.ToString().Contains("Connecting"), "Invalid devices must fail before connecting.");
            }
        }
    }
    finally
    {
        Console.SetError(originalError);
        Console.SetOut(originalOutput);
    }
}

static void StatementMapping()
{
    const uint nanoToken = 0x06000005;
    var method = typeof(SymbolSample).GetMethod(nameof(SymbolSample.Run))!;
    var assemblyPath = typeof(SymbolSample).Assembly.Location;
    var directory = Directory.CreateTempSubdirectory().FullName;
    try
    {
        File.Copy(Path.ChangeExtension(assemblyPath, ".pdb"), Path.Combine(directory, "Sample.pdb"));
        using var pdb = new PortablePdbReader();
        Assert(pdb.Load(Path.Combine(directory, "Sample.pdb")), "Could not load the PDB of the tests.");
        var points = pdb.GetSequencePoints(method.MetadataToken)!;
        Assert(points.Count >= 4, $"Expected several statements, found {points.Count}.");

        // The nanoFramework IL gets 2 bytes shorter in the middle of the second statement
        uint divergence = (uint)points[1].ILOffset + 1;
        foreach (var ilMap in new[] { "", $$$"""{"Token":{"CLR":"{{{divergence:X8}}}","NanoCLR":"{{{divergence - 2:X8}}}"}}""" })
        {
            File.WriteAllText(Path.Combine(directory, "Sample.pdbx"), $$$"""
                {"Assembly":{"FileName":"Sample.exe","Version":"1.0.0.0","Classes":[{"Name":"SymbolSample","Methods":[
                {"Name":"Run","Token":{"CLR":"{{{method.MetadataToken:X8}}}","NanoCLR":"{{{nanoToken:X8}}}"},"ILMap":[{{{ilMap}}}]}]}]}}
                """);
            using var resolver = new SymbolResolver();
            Assert(resolver.LoadSymbols(Path.Combine(directory, "Sample.pdbx")), "Could not load the sample symbols.");

            for (int i = 0; i < points.Count; i++)
            {
                uint expected = (uint)points[i].ILOffset - (i > 1 && ilMap.Length > 0 ? 2u : 0);
                var location = resolver.GetBreakpointLocation(points[i].DocumentPath!, points[i].StartLine);
                Assert(location?.ILOffset == expected && location.MethodToken == nanoToken,
                    $"Line {points[i].StartLine}: expected IL offset {expected}, found {location?.ILOffset}.");
                Assert(resolver.GetStatementRange("Sample", 0x00020005, expected)?.Start == expected,
                    $"Line {points[i].StartLine}: wrong statement range.");
            }

            // The CLR and nanoFramework rows of a method are different
            Assert(resolver.GetLocalVariableNames("Sample", 0x00020005)?.Contains("doubled") == true, "Wrong local names.");
        }
    }
    finally
    {
        Directory.Delete(directory, true);
    }
}

static void SourcePathsAcrossWsl()
{
    foreach (var (path, isWindows, expected) in new[]
    {
        ("/mnt/c/App/Program.cs", true, "c:/App/Program.cs"),
        (@"C:\App\Program.cs", true, @"C:\App\Program.cs"),
        (@"C:\App\Program.cs", false, "/mnt/c/App/Program.cs"),
        ("/mnt/c/App/Program.cs", false, "/mnt/c/App/Program.cs"),
        ("/home/me/App/Program.cs", true, "/home/me/App/Program.cs")
    })
    {
        var result = SymbolResolver.ToLocalPath(path, isWindows);
        Assert(result == expected, $"{path}: expected {expected}, found {result}.");
    }
}

// Method 1 is user code with statements at 0, 10, 20 and 30, method 2 is library code and method 3 is user code
// with hidden code before its first statement.
static StatementRange? GetTestStatement(StepFrame frame) => frame.MethodToken switch
{
    1 => new StatementRange(Math.Min(frame.IP / 10, 3) * 10, frame.IP < 30 ? (frame.IP / 10 + 1) * 10 : uint.MaxValue, true),
    3 => frame.IP < 5 ? new StatementRange(0, 5, false) : new StatementRange(5, uint.MaxValue, true),
    _ => null
};

static BreakpointDef StepHit(ushort flags = BreakpointDef.c_STEP_OVER)
    => new() { m_id = SourceStepper.StepBreakpointId, m_flags = flags, m_pid = 7 };

static void AssertDefinition(SourceStepper stepper, int flags, uint depth, uint start, uint end)
{
    var definition = stepper.Definition;
    Assert(definition.m_flags == (flags | BreakpointDef.c_STEP_OUT | BreakpointDef.c_THREAD_TERMINATED), $"Unexpected flags 0x{definition.m_flags:X}.");
    Assert(definition.m_pid == 7 && definition.m_depth == depth, $"Unexpected thread {definition.m_pid} or depth {definition.m_depth}.");
    Assert(definition.m_IPStart == start && definition.m_IPEnd == end, $"Unexpected range [{definition.m_IPStart}, {definition.m_IPEnd}).");
}

static void StepOverStopsAtStatements()
{
    var stepper = new SourceStepper(7, StepKind.Over, [new(1, 10)], GetTestStatement);
    AssertDefinition(stepper, BreakpointDef.c_STEP_OVER, 0, 10, 20);

    // A jump to the middle of a statement isn't the start of a line
    Assert(stepper.OnStopped([StepHit()], [new(1, 24)]) == StepOutcome.Continue, "Stopped in the middle of a statement.");
    AssertDefinition(stepper, BreakpointDef.c_STEP_OVER, 0, 20, 30);

    // Loops go backwards
    Assert(stepper.OnStopped([StepHit()], [new(1, 0)]) == StepOutcome.Completed, "Didn't stop at the start of a statement.");

    // Returning to the middle of the calling statement is where the user expects to land
    stepper = new SourceStepper(7, StepKind.Over, [new(1, 14), new(1, 30)], GetTestStatement);
    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_OUT)], [new(1, 15)]) == StepOutcome.Completed, "Didn't stop in the caller.");
}

static void StepInSkipsLibraryCalls()
{
    var stepper = new SourceStepper(7, StepKind.In, [new(1, 10)], GetTestStatement);
    const int stepIn = BreakpointDef.c_STEP_IN | BreakpointDef.c_STEP_OVER;
    AssertDefinition(stepper, stepIn, 0, 10, 20);

    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_IN)], [new(1, 12), new(2, 0)]) == StepOutcome.Continue, "Stopped without source.");
    AssertDefinition(stepper, 0, 1, 0, 0);

    // The rest of the statement can still call user code
    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_OUT)], [new(1, 15)]) == StepOutcome.Continue, "Stopped after a library call.");
    AssertDefinition(stepper, stepIn, 0, 10, 20);

    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_IN)], [new(1, 16), new(3, 0)]) == StepOutcome.Continue, "Stopped in hidden code.");
    AssertDefinition(stepper, BreakpointDef.c_STEP_OVER, 1, 0, 5);
    Assert(stepper.OnStopped([StepHit()], [new(1, 16), new(3, 5)]) == StepOutcome.Completed, "Didn't stop at the first statement.");
}

static void StepOutStopsInCallerWithSource()
{
    var stepper = new SourceStepper(7, StepKind.Out, [new(1, 14), new(2, 8), new(3, 5)], GetTestStatement);
    AssertDefinition(stepper, 0, 2, 0, 0);
    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_OUT)], [new(1, 14), new(2, 9)]) == StepOutcome.Continue, "Stopped without source.");
    AssertDefinition(stepper, 0, 1, 0, 0);
    Assert(stepper.OnStopped([StepHit(BreakpointDef.c_STEP_OUT)], [new(1, 15)]) == StepOutcome.Completed, "Didn't stop in the caller.");
}

static void StepsUseExecutingUserFrame()
{
    // The oldest frame is the first one, and the thread is paused inside a library call
    var stepper = new SourceStepper(7, StepKind.Over, [new(1, 14), new(1, 24), new(2, 3)], GetTestStatement);
    AssertDefinition(stepper, BreakpointDef.c_STEP_OVER, 1, 20, 30);
}

static void BreakpointAndThreadExitEndStep()
{
    SourceStepper Create() => new(7, StepKind.Over, [new(1, 10)], GetTestStatement);
    var userHit = new BreakpointDef { m_id = 4, m_flags = BreakpointDef.c_HARD, m_pid = 7 };
    Assert(Create().OnStopped([StepHit(), userHit], [new(1, 24)]) == StepOutcome.Breakpoint, "Missed a user breakpoint.");
    Assert(Create().OnStopped([StepHit(BreakpointDef.c_THREAD_TERMINATED)], []) == StepOutcome.ThreadExited, "Missed the thread exit.");
}

static void ConfirmedRebootRetryAndFallback()
{
    var scenarios = new (bool[] Replies, RebootOptions[] Requests)[]
    {
        ([true], [RebootOptions.ClrOnly]),
        ([false, true], [RebootOptions.ClrOnly, RebootOptions.ClrOnly]),
        ([false, false, false, true], [RebootOptions.ClrOnly, RebootOptions.ClrOnly, RebootOptions.ClrOnly, RebootOptions.NormalReboot]),
        ([false, false, false, false, true], [RebootOptions.ClrOnly, RebootOptions.ClrOnly, RebootOptions.ClrOnly, RebootOptions.NormalReboot, RebootOptions.ClrOnly])
    };
    foreach (var scenario in scenarios)
    {
        var replies = new Queue<bool>(scenario.Replies);
        var requests = new List<RebootOptions>();
        var messages = new List<string>();
        var result = DebugBridgeSession.RebootWithRetry(
            options =>
            {
                requests.Add(options);
                return replies.Dequeue();
            },
            () => true,
            messages.Add,
            () => Task.CompletedTask).GetAwaiter().GetResult();

        Assert(result, string.Join("\n", messages));
        Assert(requests.SequenceEqual(scenario.Requests), $"Unexpected reboot attempts: {string.Join(", ", requests)}");
        Assert(messages.Last().StartsWith("Device reboot confirmed", StringComparison.Ordinal), string.Join("\n", messages));
    }
}

static void OptionalApplicationStartup()
{
    foreach (var scenario in new[]
    {
        (Start: false, Reboot: true, Resume: true, Success: true, Calls: 0),
        (Start: true, Reboot: true, Resume: true, Success: true, Calls: 1),
        (Start: true, Reboot: false, Resume: true, Success: false, Calls: 0),
        (Start: true, Reboot: true, Resume: false, Success: false, Calls: 1)
    })
    {
        int calls = 0;
        var messages = new List<string>();
        var result = DebugBridgeSession.CompleteDeploymentReboot(
            scenario.Start,
            () => Task.FromResult(scenario.Reboot),
            () => { calls++; return scenario.Resume; },
            messages.Add).GetAwaiter().GetResult();
        Assert(result.Success == scenario.Success, $"Unexpected result: {result.Error}");
        Assert(calls == scenario.Calls, "Application resumed without startup enabled and a confirmed reboot.");
        Assert(messages.Contains("Application execution resumed.") == (scenario.Start && scenario.Success),
            "Application startup success was incorrectly reported.");
        Assert(result.Success || !string.IsNullOrEmpty(result.Error), "Failure must include a diagnostic.");
    }
}

static void WaitForDebuggerRetries()
{
    var requests = new List<RebootOptions>();
    var result = DebugBridgeSession.RebootWithRetry(
        options => { requests.Add(options); return false; },
        () => true,
        _ => { },
        () => Task.CompletedTask,
        waitForDebugger: true).GetAwaiter().GetResult();
    Assert(!result && requests.Count == 5, "Expected bounded reboot retries.");
    Assert(requests.All(options => (options & RebootOptions.WaitForDebugger) != 0),
        "Every reboot attempt must preserve the wait-for-debugger request.");
    Assert(requests[3] == (RebootOptions.NormalReboot | RebootOptions.WaitForDebugger),
        "CPU reset fallback must also wait for the debugger.");
}

static void DeferredStartupWithoutConnection()
{
    using var session = new DebugBridgeSession();
    var result = session.ResumeDeployedApplication();
    Assert(!result.Success, "Deferred startup must not succeed without a device connection.");
    Assert(result.Error?.Contains("reconnect", StringComparison.Ordinal) == true,
        "Deferred startup failure must identify the connection problem.");
}

static void UnconfirmedReboot()
{
    foreach (var canReconnect in new[] { true, false })
    {
        var requests = new List<RebootOptions>();
        var messages = new List<string>();
        var result = DebugBridgeSession.RebootWithRetry(
            options =>
            {
                requests.Add(options);
                return false;
            },
            () => canReconnect,
            messages.Add,
            () => Task.CompletedTask).GetAwaiter().GetResult();

        Assert(!result, "An unconfirmed reboot was reported as successful.");
        Assert(requests.Count == (canReconnect ? 5 : 4), "Reboot retries were not bounded.");
        Assert(requests.Contains(RebootOptions.NormalReboot), "Full CPU reset was not attempted.");
        Assert(!messages.Any(message => message.StartsWith("Device reboot confirmed", StringComparison.Ordinal)), string.Join("\n", messages));
        Assert(messages.Last().Contains("RESET button", StringComparison.Ordinal), string.Join("\n", messages));
    }
}

static void RebootCommunicationFailures()
{
    var attempts = 0;
    var messages = new List<string>();
    var result = DebugBridgeSession.RebootWithRetry(
        _ => ++attempts == 1 ? throw new IOException("USB connection lost") : true,
        () => throw new IOException("Device not ready"),
        messages.Add,
        () => Task.CompletedTask).GetAwaiter().GetResult();

    Assert(result && attempts == 2, "A transient communication failure was not retried.");
    Assert(messages.Any(message => message.Contains("USB connection lost", StringComparison.Ordinal)), "Reboot error was not reported.");
    Assert(messages.Any(message => message.Contains("Device not ready", StringComparison.Ordinal)), "Reconnect error was not reported.");
}

static void MissingNativeAssembly()
{
    using var image = CreateV2Image(("System.Device.Gpio", new Version(1, 2, 3, 4), 0x12345678));
    var result = DeploymentCompatibility.Check(
        [image.Name],
        Array.Empty<CLRCapabilities.NativeAssemblyProperties>(),
        PeFormat.V2);

    Assert(result.FormatMessage().Contains("does not have support", StringComparison.Ordinal), result.FormatMessage());
}

static void MismatchedNativeContractHash()
{
    using var image = CreateV2Image(("System.Device.Gpio", new Version(1, 2, 3, 4), 0x12345678));
    var result = DeploymentCompatibility.Check(
        [image.Name],
        [new CLRCapabilities.NativeAssemblyProperties("System.Device.Gpio", 0x87654321, null)],
        PeFormat.V2);
    var message = result.FormatMessage();

    Assert(message.Contains("0x12345678", StringComparison.Ordinal), message);
    Assert(message.Contains("0x87654321", StringComparison.Ordinal), message);
}

static void ManagedOnlyAssembly()
{
    using var image = CreateV2Image(("MyApplication", new Version(1, 0, 0, 0), 0));
    var result = DeploymentCompatibility.Check(
        [image.Name],
        Array.Empty<CLRCapabilities.NativeAssemblyProperties>(),
        PeFormat.V2);

    Assert(result.IsCompatible, result.FormatMessage());
}

static void InlineValueTypeDisplay()
{
    var display = DebugBridgeSession.FormatValueTypeSummary("Point",
    [
        ("X", "System.Int32", "10"),
        ("Y", "Int32", "20")
    ]);

    Assert(display == "Point { X = 10, Y = 20 }", $"Unexpected value type display: {display}");
    Assert(DebugBridgeSession.FormatValueTypeSummary("Wrapped", [("Value", "SomeClass", "{SomeClass}")]) == null,
        "Complex fields must keep the standard expandable display.");
    Assert(DebugBridgeSession.FormatValueTypeSummary("TooMany", Enumerable.Range(0, 5)
        .Select(index => ($"Value{index}", "Int32", index.ToString())).ToArray()) == null,
        "Large value types must not be eagerly summarized.");
}

static void ConcatenatedDeploymentImage()
{
    using var image = CreateV2Image(
        ("MyApplication", new Version(1, 0, 0, 0), 0),
        ("System.Device.Gpio", new Version(1, 2, 3, 4), 0x12345678));
    var assemblies = PeFileReader.ReadFile(image.Name);

    Assert(assemblies.Count == 2, $"Expected 2 assemblies, found {assemblies.Count}.");
    Assert(assemblies[1].Name == "System.Device.Gpio", assemblies[1].Name);
}

static void V2Assembly()
{
    using var image = CreateV2Image(("System.Device.Gpio", new Version(2, 0, 0, 0), 0x12345678));
    var assembly = PeFileReader.ReadFile(image.Name).Single();

    Assert(assembly.Name == "System.Device.Gpio", assembly.Name);
    Assert(assembly.Version == new Version(2, 0, 0, 0), assembly.Version.ToString());
    Assert(assembly.NativeHash == 0x12345678, $"0x{assembly.NativeHash:X8}");
    Assert(assembly.Format == PeFormat.V2, assembly.Format.ToString());
}

static void PreviewV2JsonSymbols()
{
        const string json = """
                {
                    "Assembly": {
                        "Token": { "CLR": "20000001", "NanoCLR": "00000000" },
                        "FileName": "Blinky.exe",
                        "Version": "1.0.0.0",
                        "Classes": [{
                            "Token": { "CLR": "02000004", "NanoCLR": "04000000" },
                            "Name": "Blinky.Program",
                            "Methods": [{
                                "Token": { "CLR": "06000003", "NanoCLR": "06000001" },
                                "Name": "Main",
                                "HasByteCode": true,
                                "ILMap": [{ "Token": { "CLR": "00000006", "NanoCLR": "00000004" } }]
                            }]
                        }]
                    }
                }
                """;

        var symbols = SymbolResolver.DeserializePdbx(json);
        var method = symbols?.Assembly?.Classes?.Single().Methods?.Single();
        Assert(symbols?.Assembly?.FileName == "Blinky.exe", symbols?.Assembly?.FileName);
        Assert(method?.Token?.CLR == 0x06000003, $"0x{method?.Token?.CLR:X8}");
        Assert(method?.Token?.NanoCLR == 0x06000001, $"0x{method?.Token?.NanoCLR:X8}");
        Assert(method?.ILMap?.Single().CLR == 6, method?.ILMap?.Single().CLR.ToString());
        Assert(method?.ILMap?.Single().NanoCLR == 4, method?.ILMap?.Single().NanoCLR.ToString());
        Assert(
            SymbolResolver.NormalizeSourcePath(@"C:\Repos\App\Program.cs") ==
            SymbolResolver.NormalizeSourcePath("/mnt/c/Repos/App/Program.cs"),
            "Windows and WSL source paths should match.");
}

static TemporaryImage CreateV2Image(params (string Name, Version Version, uint Checksum)[] assemblies)
    => CreateImageFile("NFMRK2", 24, 32, 36, 18, 108, 128, 13, 17, assemblies);

static TemporaryImage CreateImageFile(
    string marker,
    int versionOffset,
    int assemblyNameOffset,
    int tablesOffset,
    int tableCount,
    int tablePaddingOffset,
    int headerSize,
    int stringsTableIndex,
    int endOfAssemblyTableIndex,
    params (string Name, Version Version, uint Checksum)[] assemblies)
{
    var path = Path.Combine(Path.GetTempPath(), $"nf-deployment-{Guid.NewGuid():N}.bin");
    using var output = File.Create(path);

    foreach (var assembly in assemblies)
    {
        var name = Encoding.UTF8.GetBytes(assembly.Name);
        var assemblySize = headerSize + name.Length + 1;
        var data = new byte[assemblySize];
        Encoding.ASCII.GetBytes(marker).CopyTo(data, 0);
        BitConverter.GetBytes(assembly.Checksum).CopyTo(data, 20);
        BitConverter.GetBytes((ushort)assembly.Version.Major).CopyTo(data, versionOffset);
        BitConverter.GetBytes((ushort)assembly.Version.Minor).CopyTo(data, versionOffset + 2);
        BitConverter.GetBytes((ushort)assembly.Version.Build).CopyTo(data, versionOffset + 4);
        BitConverter.GetBytes((ushort)assembly.Version.Revision).CopyTo(data, versionOffset + 6);
        BitConverter.GetBytes((ushort)0).CopyTo(data, assemblyNameOffset);
        for (var tableIndex = 0; tableIndex < tableCount; tableIndex++)
        {
            var tableStart = tableIndex <= stringsTableIndex ? headerSize : assemblySize;
            BitConverter.GetBytes((uint)tableStart).CopyTo(data, tablesOffset + tableIndex * sizeof(uint));
        }
        BitConverter.GetBytes((uint)assemblySize).CopyTo(
            data,
            tablesOffset + endOfAssemblyTableIndex * sizeof(uint));
        data[tablePaddingOffset + stringsTableIndex] = 0;
        name.CopyTo(data, headerSize);
        output.Write(data);
        while (output.Position % sizeof(uint) != 0)
        {
            output.WriteByte(0);
        }
    }

    return new TemporaryImage(path);
}

static void Assert(bool condition, string? message)
{
    if (!condition)
    {
        throw new InvalidOperationException(message ?? "Assertion failed.");
    }
}

sealed class TemporaryImage(string name) : IDisposable
{
    public string Name { get; } = name;

    public void Dispose() => File.Delete(Name);
}

internal static class SymbolSample
{
    public static int Run(int value)
    {
        int doubled = value * 2;
        int result = doubled + Environment.ProcessorCount;
        Console.WriteLine(result);
        return result;
    }
}
