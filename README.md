[![Visual Studio Marketplace](https://img.shields.io/vscode-marketplace/v/nanoframework.vscode-nanoframework.svg)](https://marketplace.visualstudio.com/items?itemName=nanoframework.vscode-nanoframework) [![Build Status](https://dev.azure.com/nanoframework/VSCodeExtension/_apis/build/status/nanoframework.nf-VSCodeExtension?branchName=develop)](https://dev.azure.com/nanoframework/VSCodeExtension/_build/latest?definitionId=86&branchName=develop) [![Discord](https://img.shields.io/discord/478725473862549535.svg?logo=discord&logoColor=white&label=Discord&color=7289DA)](https://discord.gg/gCyBu8T)

![nanoFramework logo](https://raw.githubusercontent.com/nanoframework/Home/main/resources/logo/nanoFramework-repo-logo.png)

-----

# .NET nanoFramework VS Code Extension

This extension allows you to use VS Code to flash, build and deploy your C# code for .NET nanoFramework on your device regardless of the platform you're using. This has been tested on Mac, Linux (64 bits) and Windows (64 bits).

Requires VS Code 1.150.0 or later.

![vs code gif](docs/nano-vs-code.gif)

## Features

This .NET nanoFramework VS Code extension allow you to flash, build and deploy your C# .NET nanoFramework application on an ESP32 or STM32 MCU.

### GitHub Copilot agent

The extension includes a **.NET nanoFramework Agent** for GitHub Copilot Chat. After installing the extension, select the agent from the agents dropdown in Chat to get nanoFramework-specific guidance for API compatibility, embedded coding constraints, builds, and testing. No workspace-specific agent file is required.

### Flashing the device

Select `nanoFramework: Flash device` and follow the steps.

![nanoFramework: Flash device](docs/step-by-step6.png)

Based on the target you will select, the menus will automatically adjust to help you finding the correct version, DFU or Serial Port.

![select options](docs/step-by-step8.png)

Once all options has been selected, you'll see the flashing happening:

![flash happening](docs/step-by-step12.png)

### Building your code

Select `nanoFramework: Build Project` and follow the steps.

![select options](docs/step-by-step2.png)

If you have multiple solutions in the open folder, you'll be able to select the one to build:

![select options](docs/step-by-step3.png)

Build result will be display in the Terminal:

![select options](docs/step-by-step5.png)

### Deploy to your device

Select `nanoFramework: Deploy Project` and follow the steps.

![select options](docs/step-by-step14.png)

Similar as building the project, you'll have to select the project to deploy. The code will be built and the deployment will start:

Deploy builds the selected project automatically; running Build first is not required. Build and Deploy clean the selected configuration's output and intermediate files, including `obj/Any CPU/<configuration>`, so incremental build state cannot suppress regeneration of the v1 deployment image. Preview (v2) deployment uses `.pe` assemblies instead of a `.bin` image.

![select options](docs/step-by-step17.png)

You'll get as well the status of the deployment happening in the Terminal.

Preview (v2) builds and deployments reuse the standard interactive **dotnet** terminal, with build output followed by essential deployment progress and errors. The shell prompt remains available after deployment, and later deployments reuse the terminal. Separate terminals are used when build and deployment run in different native/WSL contexts. Standalone Deploy reboots the device to start the application; debug launches retain control of when execution starts. Internal bridge diagnostics are hidden by default; set `nanoFramework.deployment.verbosity` to `"information"` or `"debug"` for troubleshooting. When `nanoFramework.showTerminalOutput` is disabled, or terminal shell integration is unavailable, deployment messages appear in the **nanoFramework Build** Output channel instead. V1 deployments continue to show `nanoff` output.

The extension's command terminals use PowerShell on native Windows and Bash on macOS/Linux, independently of your default terminal profile. WSL commands retain their separate WSL terminals. Starting a newer deployment prevents a superseded deployment from dispatching its pending content-file command.

Preview deployment checks reboot confirmation from the device. It retries CLR-only restart up to three times, reconnecting between retries, then tries a full CPU reset (`NormalReboot`) and one final CLR restart after reconnecting. Each attempt reports whether confirmation was received. If all attempts remain unconfirmed, deployment reports that the assemblies were written but reboot could not be confirmed, and asks you to press RESET manually. A full CPU reset is requested through the firmware protocol; the extension does not toggle board-specific USB DTR/RTS reset lines. Reboot confirmation does not verify that application startup completed successfully.

`nanoFramework.deployment.startAfterDeploy` defaults to `true`: standalone Preview deployment reconnects after the confirmed reboot and explicitly resumes application execution, reporting a failure if it cannot do so. Disable it to request a reboot into wait-for-debugger mode without resuming the application. This requires firmware support for the reboot flags; manually pressing RESET can start the application regardless of this setting. Debug launches retain control of startup and stop-on-entry; v1 deployment behavior is unchanged.

If the project declares content files, Preview deployment keeps the new application waiting until those files have uploaded successfully, then resumes it only when `startAfterDeploy` is enabled. It retains the initial content plan; a planned source file disappearing, failure to write the content-deployment manifest, content-upload failures, or a superseding deployment prevent that startup step. Deployment rechecks for supersession immediately before dispatching terminal commands or bridge operations, including after terminal initialization or bridge connection. Projects without content files still start directly after assembly deployment when enabled.

### Create solutions and projects

To create a solution, you can select any folder on your workspace, right click and select the create solution option.

![create solution](docs/create-solution-step1.png)

You then need to place a valid name and your solution is created.

On the solution, right click and select `Add project to existing Solution`

![Add project to existing solution](docs/create-solution-step2.png)

 Place a valid name like in this example `MyApplication`.

![project name](docs/create-solution-step3.png)

Then select the type of project you want to add.

![type of project](docs/create-solution-step4.png)

Finally, choose whether this is a normal stable project or a Preview (v2) project. Stable and Preview projects are created from separate Visual Studio extension templates. The build preparation script downloads pinned stable and Preview VSIX artifacts, verifies their SHA-256 hashes, and extracts each artifact's templates and project-system SDK into a separate family resource directory.

The Preview VSIX is pinned to 2022.14.4.4 rather than the gallery's moving latest version. Updating this pin requires updating its download URL, SHA-256 hash, and template package expectations together.

The selected template is authoritative for the complete project family, including CoreLibrary, TestFramework, package references, runsettings, and build tooling. Preview projects must be used with preview v2 device firmware and compatible Preview libraries. Stable and Preview libraries cannot be mixed in the same project or solution build.

To convert an existing project, right-click its `.nfproj` file and select `nanoFramework: Switch Project Between v1 and Preview v2`. The extension detects the CoreLibrary family and offers the opposite family. It applies the target template's exact framework packages, including TestFramework, resolves compatible versions for additional packages, and updates `.nfproj` references and `packages.config` together. Existing project content and customized runsettings are preserved, and changed files are restored if migration cannot be completed.

## Command Execution

On Windows, command execution can be moved to the selected WSL distribution independently by operation. All options are disabled by default.

| Setting | Commands |
| ------- | -------- |
| `nanoFramework.wsl.build` | Project and deployment build/restore commands |
| `nanoFramework.wsl.deployment` | Device deployment and firmware flashing |
| `nanoFramework.wsl.test` | Test builds, nanoCLR, and hardware test execution |
| `nanoFramework.wsl.debug` | Debug bridge sessions |
| `nanoFramework.wsl.tooling` | Project creation, prerequisite checks, tool installation, and NuGet metadata requests |

For example, enabling `wsl.build` and `wsl.test` while leaving `wsl.deployment` disabled builds and tests in WSL but deploys from the Windows host. Each enabled environment must provide its required tools, such as .NET, Mono MSBuild, NuGet, nanoff, or nanoCLR. Package operations use only the enabled sources reported by `dotnet nuget list source` in the environment where the operation runs. NuGet.org is used only when no enabled source can be discovered. WSL tooling also requires `curl` for NuGet API requests. Windows workspace paths are translated automatically. Hardware operations running in WSL require a WSL-visible device path such as `/dev/ttyS*`; native Windows operations continue to use `COM*` ports.

## Unit Testing

The extension integrates with the VS Code **Test Explorer** to discover, run, and report results for [nanoFramework.TestFramework](https://github.com/nanoframework/nanoFramework.TestFramework) tests.

### Test Runner Features

| Feature | Description |
| ------- | ----------- |
| **Automatic Discovery** | Detects `[TestClass]`, `[TestMethod]`, `[Setup]`, `[Cleanup]`, and `[DataRow]` attributes in `.nfproj` projects |
| **Emulator Execution** | Runs tests on the **nanoCLR** emulator — no hardware required |
| **Device Execution** | Deploys and runs tests on a physical nanoFramework device via serial/network |
| **DataRow Support** | Parameterised tests with `[DataRow(...)]` shown as individual items per data row |
| **CodeLens** | Inline "Run Test" / "Run Class" links above test methods and classes |
| **Watch Mode** | Automatically re-runs tests when source files are saved |
| **Tag Filtering** | Filter by test type: `@testMethod`, `@dataRow`, `@setup`, `@cleanup` |
| **runsettings** | Optional `nano.runsettings` for timeout and environment configuration |

### Running Tests

1. Open a workspace containing a `.nfproj` test project that references `nanoFramework.TestFramework`.
2. Open the **Testing** side bar (click the flask icon in the Activity Bar, or run `Testing: Focus on Test Explorer View` from the Command Palette).
3. Tests are discovered automatically. Click the **Run** button to execute on the nanoCLR emulator.
4. To run on a physical device, click the dropdown arrow next to Run and select **"Run on Device"**, then choose a serial port.

### Test Settings

Configure under `nanoFramework.test.*` in VS Code settings:

| Setting | Default | Description |
| ------- | ------- | ----------- |
| `sessionTimeout` | `120000` | Max time (ms) to wait for test output |
| `logging` | `None` | Logging level: `None`, `Normal`, `Verbose` |
| `nanoclrVersion` | `""` | Specific nanoCLR version (empty = latest stable) |
| `usePreviewClr` | `false` | Use preview nanoCLR builds |
| `pathToLocalCLRInstance` | `""` | Path to a local nanoCLR binary |
| `hardwarePort` | `""` | Pre-configured device port (e.g. `COM3`) |
| `hardwareRetries` | `3` | Connection retry count for hardware runs |
| `runSettingsPath` | `""` | Path to `nano.runsettings` file |
| `watchMode` | `false` | Auto-run tests on file save |

> **Note:** The nanoCLR emulator always runs _all_ tests in the assembly. When you select a single test, only that test's result is reported, but the full suite executes internally.

For detailed information, see the [Testing Guide](docs/testing.md).

## Debugging

The extension provides full debugging support for .NET nanoFramework applications running on connected devices.

### Quick Start

1. **Connect your device** - Ensure your nanoFramework device is connected via USB/Serial
2. **Build your project** - Use `nanoFramework: Build Project` command
3. **Start debugging** - Press `F5` or use `Run > Start Debugging`

### Debug Features

| Feature | Description |
| ------- | ----------- |
| **Breakpoints** | Set breakpoints by clicking in the gutter or pressing `F9` |
| **Step Through Code** | Step Over (`F10`) currently like Continue, Step Into (`F11`), Step Out (`Shift+F11`) |
| **Variable Inspection** | View local variables, arguments, and object properties |
| **Watch Expressions** | Add expressions to the Watch panel |
| **Call Stack** | View the current call stack with source locations |
| **Debug Console** | See `Debug.WriteLine` output and evaluate expressions |
| **Exception Handling** | Break on exceptions (configurable) |

The **Debug Console** is focused automatically when a nanoFramework launch or attach is requested (for example, by pressing F5), before device selection and startup, so preliminary messages are visible. This respects the `debug.internalConsoleOptions` VS Code setting; `internalConsoleOptions` in your debug configuration overrides that setting. Set either to `"neverOpen"` to disable automatic focus, unless overridden by the debug configuration.

### launch.json Configuration

Create a `.vscode/launch.json` file in your workspace with the following configurations:

```json
{
    "version": "0.2.0",
    "configurations": [
        {
            "name": "nanoFramework: Launch and Debug",
            "type": "nanoframework",
            "request": "launch",
            "program": "${workspaceFolder}/${workspaceFolderBasename}/bin/Debug",
            "device": "",
            "stopOnEntry": true,
            "deployAssemblies": true,
            "verbosity": "none"
        },
        {
            "name": "nanoFramework: Attach to Device",
            "type": "nanoframework",
            "request": "attach",
            "device": "",
            "program": "${workspaceFolder}/${workspaceFolderBasename}/bin/Debug"
        }
    ]
}
```

#### Configuration Options

| Option | Type | Description |
| ------ | ---- | ----------- |
| `type` | string | Must be `"nanoframework"` |
| `request` | string | `"launch"` to deploy and debug, `"attach"` to debug running code |
| `program` | string | Path to the `.pe` file or directory containing assemblies |
| `device` | string | COM port (e.g., `"COM3"`) or IP address. Leave empty for auto-detect |
| `stopOnEntry` | boolean | Pause at program entry point (default: `true`) |
| `deployAssemblies` | boolean | Deploy assemblies before debugging (launch only) |
| `verbosity` | string | Logging verbosity: `"none"` (default), `"information"`, or `"debug"` |

### Device Selection

- If `device` is empty, the extension will:
  - Use the last selected device if available
  - Auto-select if only one device is connected
  - Show a device picker if multiple devices are found

- Use the `nanoFramework: Select Debug Device` command to manually choose a device

### Troubleshooting

**Device not detected:**

- Ensure the device is properly connected and running nanoFramework firmware
- Check that the correct drivers are installed for your device
- Try unplugging and reconnecting the device

**Breakpoints not hitting:**

- Ensure you have build the project first!
- Ensure the deployed code matches your source files
- Adjust the path for `"program": "${workspaceFolder}/${workspaceFolderBasename}/bin/Debug"` if needed
- Rebuild the project before debugging
- Check that symbol files (.pdbx, .pdb) are present in the output directory

**Debug session won't start:**

- Verify .NET 10.0 runtime is installed
- Check the Debug Console for error messages
- Ensure no other application is using the COM port
- Change the log level to see more errors

## Requirements

You will need to make sure you'll have the following elements installed:

- [.NET 10.0](https://dotnet.microsoft.com/download/dotnet/10.0) or later
- [nanoff](https://github.com/nanoframework/nanoFirmwareFlasher) - Install via: `dotnet tool install -g nanoff`
- **Windows only:** [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022) with ".NET desktop build tools" workload
- **Linux/macOS only:** [mono-complete](https://www.mono-project.com/docs/getting-started/install/) with msbuild, and [nuget CLI](https://www.nuget.org/downloads)

After checking for `nanoff` updates at startup, the extension detects and caches the installed major version for the lifetime of that extension session. It supports both the v2 option-based CLI and the v3-or-newer verb-based CLI. Restart VS Code after changing the installed `nanoff` version so the extension detects the new version.

> **Note:** The `.slnx` solution format is fully supported on Windows. On Linux/macOS,  
> `.slnx` requires a recent Mono installation with an updated MSBuild. If your Mono  
> version does not support `.slnx`, use the classic `.sln` format instead.

### Linux-specific Requirements

On Linux, you may need to add your user to the `dialout` group to access serial ports:

```bash
sudo usermod -aG dialout $USER
```

Log out and back in for this to take effect.

> **Note:** Do not use the `mono-complete` package provided by your Linux distribution  
> as it may not include `msbuild` which is required for this extension to work.  
>
> Instead install the `mono-complete` package provided by the Mono Project.  
> The [preview](https://www.mono-project.com/download/preview/) version is recommended.

**Debugging is now supported!** See the [Debugging](#debugging) section below.

This extension works on:

- **Windows**: x64 and ARM64
- **macOS**: x64 (Intel) and ARM64 (Apple Silicon M1/M2/M3)
- **Linux**: x64 and ARM64

32-bit operating systems are not supported.

## Known Issues

Step over in debug mode is like continue so far. We're activey working on improving this. You can setup as many break points as you want, so, if you need an equivalent of setp over, you can do this!

The new `.slnx` solution format is supported on Windows (Visual Studio Build Tools with MSBuild 17.12+). On Linux and macOS, `.slnx` support requires a recent Mono installation that includes an updated MSBuild. If your Mono version does not support `.slnx`, use the classic `.sln` format instead.

## Developing for the VS Code extension

Documentation about development for the extension can be found [here](installation.md).

## Feedback and documentation

For documentation, providing feedback, issues and finding out how to contribute please refer to the [Home repo](https://github.com/nanoframework/Home).

Join our Discord community [here](https://discord.gg/gCyBu8T).

## Credits

The list of contributors to this project can be found at [CONTRIBUTORS](https://github.com/nanoframework/Home/blob/main/CONTRIBUTORS.md).

## License

The **nanoFramework** Class Libraries are licensed under the [MIT license](LICENSE.md).

## Code of Conduct

This project has adopted the code of conduct defined by the Contributor Covenant to clarify expected behaviour in our community.
For more information see the [.NET Foundation Code of Conduct](https://dotnetfoundation.org/code-of-conduct).

### .NET Foundation

This project is supported by the [.NET Foundation](https://dotnetfoundation.org).
