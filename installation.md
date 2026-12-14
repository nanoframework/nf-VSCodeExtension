# Developing .NET **nanoFramework** VS Code extension

This document provides details on how to setup your local environment to develop and code for the extension. Along with some general guidelines about it.

## Prerequisites

The following packages/tools/frameworks are required on all platforms:

- [Node.js](https://nodejs.org/en/) (v18 or later - LTS recommended)
- [npm](https://www.npmjs.com/)
- [.NET 8.0](https://dotnet.microsoft.com/en-us/download/dotnet/8.0)
- [nbgv](https://github.com/dotnet/nerdbank.gitversioning)

### Platform-Specific Requirements

#### Windows

- .NET Framework 4.8 (included in Windows 10/11, or install via Visual Studio Build Tools)
- PowerShell 5.1+ (included) or [PowerShell 7+](https://aka.ms/install-powershell) (recommended)

#### macOS

- **PowerShell 7+** (required) - macOS 13 (Ventura) or later required
  
  Install via Homebrew (recommended):

  ```bash
  brew install --cask powershell
  ```

  Or via .NET Global Tool (if .NET SDK is installed):

  ```bash
  dotnet tool install --global PowerShell
  ```
  
  Or download directly from [PowerShell Releases](https://aka.ms/powershell-release?tag=stable)

- Xcode Command Line Tools (recommended):

  ```bash
  xcode-select --install
  ```

#### Linux

- **PowerShell 7+** (required)

  **Ubuntu/Debian:**

  ```bash
  # Install prerequisites
  sudo apt-get update
  sudo apt-get install -y wget apt-transport-https software-properties-common
  
  # Download and register Microsoft repository
  wget -q "https://packages.microsoft.com/config/ubuntu/$(lsb_release -rs)/packages-microsoft-prod.deb"
  sudo dpkg -i packages-microsoft-prod.deb
  rm packages-microsoft-prod.deb
  
  # Install PowerShell
  sudo apt-get update
  sudo apt-get install -y powershell
  ```

  **RHEL/Fedora:**

  ```bash
  # Register Microsoft repository
  curl https://packages.microsoft.com/config/rhel/8/prod.repo | sudo tee /etc/yum.repos.d/microsoft.repo
  
  # Install PowerShell
  sudo dnf install -y powershell
  ```

  **Snap (Universal):**

  ```bash
  sudo snap install powershell --classic
  ```

- [mono-complete](https://www.mono-project.com/docs/getting-started/install/) with msbuild

> **Note:** Do not use the `mono-complete` package provided by your Linux distribution  
> as it may not include `msbuild` which is required for this extension to work.  
>
> Instead install the `mono-complete` package provided by the Mono Project.  
> The [preview](https://www.mono-project.com/download/preview/) version is recommended
> as the [stable](https://www.mono-project.com/download/stable/) version is outdated.

> **Note:** The `.slnx` solution format requires a recent Mono/MSBuild version.  
> If your Mono installation does not support `.slnx`, use the classic `.sln` format.

> **Note:** If you're running into a `langversion:9` error, try installing the latest mono-nightly.

### Preview v2 project builds

On macOS, Linux, and WSL, projects using `nanoFramework.CoreLibrary` 2.x use
`dotnet msbuild` instead of Mono MSBuild. Install a .NET SDK supporting C# 13
(.NET 9 or newer) and the NuGet CLI for native macOS/Linux package restore.
The extension selects its bundled `v2.0/mdp/net8.0` metadata task for both
Build and Deploy, including terminal and background builds. Native Windows
builds continue to use Visual Studio MSBuild; v1 builds on Unix still use Mono.

For resource generation, the bundled v2 targets select `v2.0/buildTasks/net8.0`
when hosted by modern .NET MSBuild, unless `NF_MSBUILDTASK_PATH` is explicitly
set. These tasks support Windows-style linked file paths in `.resx` files on
macOS and Linux without modifying the project. The dependency build compiles
a checksum-pinned nanoFramework.NET.Sdk source snapshot because the published
BuildTasks package currently contains no assemblies. Its runtime dependencies
and license are shipped alongside the task assembly.

The dependency build replaces the upstream ImageSharp dependency with
[StbImageSharp](https://www.nuget.org/packages/StbImageSharp), available under
the Unlicense or MIT license. Its managed decoder requires no native libraries
or license key, locally or in CI. BMP resources retain the upstream RGB565
conversion; JPEG and GIF resources retain their encoded bytes and bitmap
headers. Other formats remain binary resources.
BMP inputs must contain all pixel rows, including four-byte row padding;
truncated pixel data fails the build rather than generating a damaged bitmap.

The preview metadata task pinned in [build.ps1](scripts/build.ps1) must support
the outputs used by the preview SDK targets, including `NativeContractHash`.
Do not downgrade it to `4.0.0-preview.101`, which lacks that output.

After building dependencies, run `pwsh scripts/test-build-resources.ps1` to
check resource generation, linked-file incremental rebuilds, and missing-file
errors against the bundled v2 targets.

### Verify PowerShell Installation

Before proceeding, verify PowerShell is installed correctly:

```bash
pwsh --version
# Should output: PowerShell 7.x.x
```

## Install steps

1. Clone repository and `cd` into it
2. Run `npm install`
3. Run the build script:
   - **Windows (PowerShell 5.1+):** `.\scripts\build.ps1`
   - **Windows (PowerShell 7+):** `pwsh .\scripts\build.ps1`
   - **macOS/Linux:** `pwsh scripts/build.ps1` or `./scripts/build.sh`
4. Open in Visual Studio Code (`code .`)

## Debugging extension

- Press <kbd>F5</kbd> to debug
- Set breakpoints at will
- Move to the new VS Code instance window
- Load a directory with a project or go to Command Palette and choose one of the nanoFramework commands

## Dependencies

The extension uses the following key npm packages:

- **serialport** - Cross-platform serial port enumeration (native bindings auto-installed)
- **axios** - HTTP client for firmware downloads
- **globby** - File pattern matching

Native bindings for `serialport` are automatically downloaded during `npm install` for your platform.

## Updating the dependencies

The extension depends on .NET **nanoFramework** msbuild components provided by the [VS extension](https://github.com/nanoframework/vs-extension).
Both SDK families use versioned VSIX downloads and SHA-256 checksums pinned in
the `$vsExtensions` array in [build.ps1](scripts/build.ps1). The v2 preview
download does not use the Gallery's mutable latest-version metadata. However,
the Gallery can replace the download even at a versioned URL; checksum and
manifest validation deliberately fail if that happens.
To update either family, update its `Version`, `Url`, and `Sha256` together.
The v2 VSIX manifest must also match its configured `GalleryId` and version.
Make sure to commit these update changes in an individual commit to the upstream repository.
