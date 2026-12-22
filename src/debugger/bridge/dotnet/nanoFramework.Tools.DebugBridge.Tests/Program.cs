using System.Text;
using System.Text.Json;
using nanoFramework.Tools.Debugger;
using nanoFramework.Tools.Debugger.Compatibility;
using nanoFramework.Tools.DebugBridge;
using nanoFramework.Tools.DebugBridge.Symbols;
using nanoFramework.Tools.DebugBridge.Commands;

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
    ("reboot communication failures are reported and retried", RebootCommunicationFailures)
};

foreach (var test in tests)
{
    test.Run();
    Console.WriteLine($"PASS: {test.Name}");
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