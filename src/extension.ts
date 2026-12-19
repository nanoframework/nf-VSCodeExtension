/*---------------------------------------------------------------------------------------------
 * Copyright (c) .NET Foundation and Contributors.
 * Portions Copyright (c) Microsoft Corporation.  All rights reserved.
 * See LICENSE file in the project root for full license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { Dotnet } from "./dotnet";
import { Executor } from "./executor";
import { NfProject } from "./createProject";
import { getNuGetOutputChannel, NuGetManager, NuGetService, showNuGetPackagePicker, showInstalledPackagePicker, showUpdatePackagePicker, showProjectPicker, findProjectFiles } from "./nuget";

import { multiStepInput } from './multiStepInput';
import {
    getDocumentWorkspaceFolder, isSolutionFile, solvePath, chooseSerialPort, chooseSolutionWorkspace,
    chooseName, chooseProjectType, chooseProjectFlavor
} from './utils';
import { SerialPortCtrl } from './serialportctrl';
import * as semver from 'semver';
import { validatePrerequisites, showPrerequisiteStatus, getPlatformInfo } from './prerequisites';
import { SerialMonitor, chooseBaudRate } from './serialMonitor';
import { activateTestRunner, deactivateTestRunner } from './testRunner';

// Import debug adapter components
import { NanoDebugSession } from './debugger/nanoDebugSession';

/**
 * Debug Adapter Descriptor Factory for inline debugging
 * This runs the debug adapter in the same process as the extension
 */
class InlineDebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
    createDebugAdapterDescriptor(_session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
        return new vscode.DebugAdapterInlineImplementation(new NanoDebugSession());
    }
}

/**
 * Debug Configuration Provider for nanoFramework
 * Resolves and validates debug configurations before a debug session starts
 */
export class NanoDebugConfigurationProvider implements vscode.DebugConfigurationProvider {
    private _context: vscode.ExtensionContext | undefined;
    private _extensionPath: string = '';

    /**
     * Set the extension context for accessing state storage
     */
    setContext(context: vscode.ExtensionContext): void {
        this._context = context;
        this._extensionPath = context.extensionPath + '/dist/utils';
    }

    /**
     * Massage a debug configuration just before a debug session is being launched
     */
    async resolveDebugConfiguration(
        folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration,
        _token?: vscode.CancellationToken
    ): Promise<vscode.DebugConfiguration | undefined> {
        // If launch.json is missing or empty
        if (!config.type && !config.request && !config.name) {
            const editor = vscode.window.activeTextEditor;
            if (editor && editor.document.languageId === 'csharp') {
                config.type = 'nanoframework';
                config.name = 'nanoFramework: Launch';
                config.request = 'launch';
                config.program = '${workspaceFolder}/bin/Debug/${workspaceFolderBasename}.pe';
                config.stopOnEntry = true;
                config.verbosity = 'none';
            }
        }

        // Validate required fields
        if (config.request === 'launch' && !config.program) {
            vscode.window.showInformationMessage("Cannot find a program to debug");
            return undefined;
        }

        const internalConsoleOptions = config.internalConsoleOptions
            ?? vscode.workspace.getConfiguration('debug', folder?.uri).get<string>('internalConsoleOptions');
        if (config.type === 'nanoframework' && internalConsoleOptions !== 'neverOpen') {
            await vscode.commands.executeCommand('workbench.debug.action.focusRepl').then(undefined, error => {
                vscode.window.showErrorMessage(`Could not focus the nanoFramework Debug Console: ${error}`);
            });
        }

        // Handle device selection for attach or launch
        if (!config.device) {
            config.device = await this.resolveDevice();
            if (!config.device) {
                if (config.request === 'attach') {
                    vscode.window.showInformationMessage("No device selected. Please select a device to attach to.");
                    return undefined;
                }
                // For launch, we can continue without device for now (will use first available)
            }
        }

        return config;
    }

    async resolveDebugConfigurationWithSubstitutedVariables(
        folder: vscode.WorkspaceFolder | undefined,
        config: vscode.DebugConfiguration,
        _token?: vscode.CancellationToken
    ): Promise<vscode.DebugConfiguration | undefined> {
        if (!folder || !config.program || fs.existsSync(config.program)) {
            return config;
        }

        const configuredPath = config.program as string;
        const configuredDirectory = path.extname(configuredPath)
            ? path.dirname(configuredPath)
            : configuredPath;
        const configuration = path.basename(configuredDirectory);
        const binDirectory = path.dirname(configuredDirectory);
        const expectedProjectName = path.extname(configuredPath)
            ? path.basename(configuredPath, path.extname(configuredPath))
            : path.basename(path.dirname(binDirectory));
        const projectFiles = await vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, '**/*.nfproj'),
            '**/{bin,obj,packages}/**');
        const outputDirectories = projectFiles
            .map(projectFile => path.join(path.dirname(projectFile.fsPath), 'bin', configuration))
            .filter(outputDirectory => fs.existsSync(outputDirectory) &&
                fs.readdirSync(outputDirectory).some(file => file.endsWith('.pe')));

        if (outputDirectories.length === 0) {
            return config;
        }

        const matchingDirectory = outputDirectories.find(outputDirectory =>
            path.basename(path.dirname(path.dirname(outputDirectory))).toLowerCase() === expectedProjectName.toLowerCase());
        let selectedDirectory = matchingDirectory;

        if (!selectedDirectory && outputDirectories.length === 1) {
            selectedDirectory = outputDirectories[0];
        } else if (!selectedDirectory) {
            const selected = await vscode.window.showQuickPick(
                outputDirectories.map(outputDirectory => ({
                    label: path.basename(path.dirname(path.dirname(outputDirectory))),
                    description: path.relative(folder.uri.fsPath, outputDirectory),
                    outputDirectory
                })),
                { placeHolder: 'Select the nanoFramework project to debug' });
            selectedDirectory = selected?.outputDirectory;
        }

        if (!selectedDirectory) {
            return undefined;
        }

        config.program = selectedDirectory;
        return config;
    }

    /**
     * Resolve device - use stored device or prompt for selection
     */
    private async resolveDevice(): Promise<string | undefined> {
        if (!this._context) {
            return undefined;
        }

        // Check for stored device preference
        const storedDevice = this._context.workspaceState.get<string>('nanoframework.debugDevice');
        
        // Get available ports
        let ports: { port: string; desc: string }[] = [];
        try {
            ports = await SerialPortCtrl.list(this._extensionPath);
        } catch (_e) {
            // No ports available
        }

        // If stored device is available, use it
        if (storedDevice && ports.some(p => p.port === storedDevice)) {
            return storedDevice;
        }

        // If only one port, use it automatically
        if (ports.length === 1) {
            return ports[0].port;
        }

        // If multiple ports, show picker
        if (ports.length > 1) {
            const devicePaths = ports.map((p) => ({
                label: p.port,
                description: p.desc
            }));

            const selectedPort = await vscode.window.showQuickPick(devicePaths, {
                placeHolder: 'Select the device to debug',
                title: 'nanoFramework: Select Debug Device'
            });

            if (selectedPort) {
                // Store selection for future use
                await this._context.workspaceState.update('nanoframework.debugDevice', selectedPort.label);
                return selectedPort.label;
            }
        }

        return undefined;
    }

    /**
     * Provide initial debug configurations
     */
    provideDebugConfigurations(
        _folder: vscode.WorkspaceFolder | undefined,
        _token?: vscode.CancellationToken
    ): vscode.ProviderResult<vscode.DebugConfiguration[]> {
        return [
            {
                type: 'nanoframework',
                request: 'launch',
                name: 'nanoFramework: Launch and Debug',
                program: '${workspaceFolder}/bin/Debug/${workspaceFolderBasename}.pe',
                device: '',
                stopOnEntry: true,
                deployAssemblies: true,
                verbosity: 'none'
            },
            {
                type: 'nanoframework',
                request: 'attach',
                name: 'nanoFramework: Attach to Device',
                device: '',
                program: '${workspaceFolder}/bin/Debug',
                verbosity: 'none'
            }
        ];
    }
}

// this method is called when your extension is activated
// your extension is activated the very first time the command is executed
export async function activate(context: vscode.ExtensionContext) {
    const platformInfo = getPlatformInfo();
    console.log(`The "vscode-nanoframework" is now active on ${platformInfo.platform} (${platformInfo.arch})`);

    const workspaceFolder = getDocumentWorkspaceFolder() || '';
    const nanoFrameworkExtensionPath = path.join(context.extensionPath, 'dist', 'utils');

    // Register debug adapter
    const debugConfigProvider = new NanoDebugConfigurationProvider();
    debugConfigProvider.setContext(context);
    context.subscriptions.push(
        vscode.debug.registerDebugConfigurationProvider('nanoframework', debugConfigProvider)
    );

    // Register inline debug adapter factory
    const debugAdapterFactory = new InlineDebugAdapterFactory();
    context.subscriptions.push(
        vscode.debug.registerDebugAdapterDescriptorFactory('nanoframework', debugAdapterFactory)
    );

    // Register test runner (Test Explorer integration)
    activateTestRunner(context);

    // Register command to select debug device
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.selectDebugDevice", async () => {
        const serialPath = await chooseSerialPort();
        if (serialPath) {
            vscode.window.showInformationMessage(`Selected debug device: ${serialPath}`);
            // Store the selected device for the debug session
            context.workspaceState.update('nanoframework.debugDevice', serialPath);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfbuild", async (fileUri: vscode.Uri,) => {
        const filePath = await solvePath(fileUri, workspaceFolder);
        const configuration = await vscode.window.showQuickPick(['Debug', 'Release'], { placeHolder: 'Select build configuration', canPickMany: false }) || 'Debug';
        await Dotnet.build(filePath, nanoFrameworkExtensionPath, configuration);
    }));

    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfdeploy", async (fileUri: vscode.Uri,) => {
        const filePath = await solvePath(fileUri, workspaceFolder);
        const serialPath = await chooseSerialPort();
        if (serialPath) {
            const configuration = await vscode.window.showQuickPick(['Debug', 'Release'], { placeHolder: 'Select build configuration', canPickMany: false }) || 'Debug';
            try {
                await Dotnet.deploy(filePath, serialPath, nanoFrameworkExtensionPath, configuration);
            } catch (error) {
                vscode.window.showErrorMessage(`Failed to deploy nanoFramework project: ${error}`);
            }
        }
    }));

    // Note: alternative deploy method removed; use `vscode-nanoframework.nfdeploy` instead

    context.subscriptions.push(vscode.commands.registerCommand('vscode-nanoframework.nfflash', async () => {
        multiStepInput(context, nanoFrameworkExtensionPath);
    }));

    context.subscriptions.push(vscode.window.onDidCloseTerminal((closedTerminal: vscode.Terminal) => {
        Executor.onDidCloseTerminal(closedTerminal);
    }));

    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfcreate", async (fileUri: vscode.Uri,) => {
        const folderPath = await chooseSolutionWorkspace(fileUri, workspaceFolder);
        const solution = await chooseName();
        if (solution) {
            const solutionPath = path.join(folderPath, solution);
            NfProject.CreateSolution(solutionPath, nanoFrameworkExtensionPath);
        }
    }));

    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfadd", async (fileUri: vscode.Uri,) => {
        const filePath = await solvePath(fileUri, workspaceFolder);
        const projectName = await chooseName();
        if (!projectName) {
            return;
        }
        const projectType = await chooseProjectType();
        if (!projectType) {
            return;
        }
        const projectFlavor = await chooseProjectFlavor();
        if (!projectFlavor) {
            return;
        }
        await NfProject.AddProject(filePath, projectName, projectType, nanoFrameworkExtensionPath, projectFlavor);
    }));

    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfmigrateproject", async (fileUri: vscode.Uri) => {
        if (!fileUri?.fsPath.endsWith('.nfproj')) {
            return;
        }

        const projectPath = fileUri.fsPath;
        try {
            const currentVersion = NuGetManager.getProjectVersion(projectPath);
            const targetVersion = currentVersion === 1 ? 2 : 1;
            const targetLabel = targetVersion === 2 ? 'Preview (v2)' : 'Normal (v1)';
            const confirmation = await vscode.window.showWarningMessage(
                `Convert ${path.basename(projectPath)} to ${targetLabel}? All nanoFramework runtime packages will be changed to compatible versions.`,
                { modal: true },
                'Convert'
            );
            if (confirmation !== 'Convert') {
                return;
            }

            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Converting project to ${targetLabel}...`,
                    cancellable: false
                },
                () => NuGetManager.migrateProjectVersion(projectPath, targetVersion, nanoFrameworkExtensionPath)
            );
            vscode.window.showInformationMessage(`Converted ${path.basename(projectPath)} to ${targetLabel}. Restore packages and rebuild the project.`);
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to convert nanoFramework project: ${error}`);
        }
    }));

    // Register command to add NuGet packages
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfaddnuget", async (fileUri: vscode.Uri) => {
        const output = getNuGetOutputChannel();
        try {
            let projectPath: string | undefined;
            
            if (fileUri) {
                const filePath = fileUri.fsPath;
                
                if (filePath.endsWith('.nfproj')) {
                    // Direct project file
                    projectPath = filePath;
                } else if (isSolutionFile(filePath)) {
                    // Solution file - let user pick a project
                    projectPath = await showProjectPicker(filePath);
                }
            } else {
                // No file URI - try to find projects in workspace
                if (workspaceFolder) {
                    const projects = findProjectFiles(workspaceFolder);
                    if (projects.length === 1) {
                        projectPath = projects[0];
                    } else if (projects.length > 1) {
                        projectPath = await showProjectPicker(workspaceFolder);
                    } else {
                        vscode.window.showErrorMessage('No .nfproj files found in the workspace.');
                        return;
                    }
                } else {
                    vscode.window.showErrorMessage('No workspace folder is open.');
                    return;
                }
            }
            
            if (!projectPath) {
                return;
            }
            
            // Show the NuGet package picker
            const packageInfo = await showNuGetPackagePicker();
            
            if (!packageInfo) {
                return;
            }
            
            // Add the package
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Adding ${packageInfo.packageId}...`,
                    cancellable: false
                },
                async () => {
                    await NuGetManager.addPackage(projectPath!, packageInfo.packageId, packageInfo.version);
                }
            );
            
            vscode.window.showInformationMessage(
                `Successfully added ${packageInfo.packageId} v${packageInfo.version} to the project. Run 'nuget restore' or build to download the package.`
            );
            output.appendLine(`Added ${packageInfo.packageId} ${packageInfo.version} to ${projectPath}.`);
        } catch (error) {
            output.appendLine(`Add package failed: ${error}`);
            output.show(true);
            vscode.window.showErrorMessage(`Failed to add NuGet package: ${error}`, 'Show NuGet Output').then(selection => {
                if (selection === 'Show NuGet Output') {
                    output.show(true);
                }
            });
        }
    }));

    // Register command to remove NuGet packages
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfremovenuget", async (fileUri: vscode.Uri) => {
        try {
            let projectPath: string | undefined;
            
            if (fileUri) {
                const filePath = fileUri.fsPath;
                
                if (filePath.endsWith('.nfproj')) {
                    projectPath = filePath;
                } else if (isSolutionFile(filePath)) {
                    projectPath = await showProjectPicker(filePath);
                }
            } else {
                if (workspaceFolder) {
                    const projects = findProjectFiles(workspaceFolder);
                    if (projects.length === 1) {
                        projectPath = projects[0];
                    } else if (projects.length > 1) {
                        projectPath = await showProjectPicker(workspaceFolder);
                    } else {
                        vscode.window.showErrorMessage('No .nfproj files found in the workspace.');
                        return;
                    }
                } else {
                    vscode.window.showErrorMessage('No workspace folder is open.');
                    return;
                }
            }
            
            if (!projectPath) {
                return;
            }
            
            // Show installed packages picker
            const packageId = await showInstalledPackagePicker(projectPath);
            
            if (!packageId) {
                return;
            }
            
            // Confirm removal
            const confirmation = await vscode.window.showWarningMessage(
                `Remove ${packageId} from the project?`,
                { modal: true },
                'Remove'
            );
            
            if (confirmation !== 'Remove') {
                return;
            }
            
            // Remove the package
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Removing ${packageId}...`,
                    cancellable: false
                },
                async () => {
                    await NuGetManager.removePackage(projectPath!, packageId);
                }
            );
            
            vscode.window.showInformationMessage(`Successfully removed ${packageId} from the project.`);
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to remove NuGet package: ${error}`);
        }
    }));

    // Register command to update NuGet package version
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.nfupdatenuget", async (fileUri: vscode.Uri) => {
        try {
            let projectPath: string | undefined;

            if (fileUri) {
                const filePath = fileUri.fsPath;

                if (filePath.endsWith('.nfproj')) {
                    projectPath = filePath;
                } else if (isSolutionFile(filePath)) {
                    projectPath = await showProjectPicker(filePath);
                }
            } else {
                if (workspaceFolder) {
                    const projects = findProjectFiles(workspaceFolder);
                    if (projects.length === 1) {
                        projectPath = projects[0];
                    } else if (projects.length > 1) {
                        projectPath = await showProjectPicker(workspaceFolder);
                    } else {
                        vscode.window.showErrorMessage('No .nfproj files found in the workspace.');
                        return;
                    }
                } else {
                    vscode.window.showErrorMessage('No workspace folder is open.');
                    return;
                }
            }

            if (!projectPath) {
                return;
            }

            // Show update package picker (select package, then version)
            const updateInfo = await showUpdatePackagePicker(projectPath);

            if (!updateInfo) {
                return;
            }

            // Update the package version
            await vscode.window.withProgress(
                {
                    location: vscode.ProgressLocation.Notification,
                    title: `Updating ${updateInfo.packageId} to v${updateInfo.version}...`,
                    cancellable: false
                },
                async () => {
                    await NuGetManager.updatePackageVersion(projectPath!, updateInfo.packageId, updateInfo.version);
                }
            );

            vscode.window.showInformationMessage(
                `Successfully updated ${updateInfo.packageId} to v${updateInfo.version}. Run 'nuget restore' or build to download the package.`
            );
        } catch (error) {
            vscode.window.showErrorMessage(`Failed to update NuGet package: ${error}`);
        }
    }));

    // Register a command to check prerequisites manually
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.checkPrerequisites", async () => {
        const result = await validatePrerequisites();
        await showPrerequisiteStatus(result, false);
    }));

    // Register the Serial Monitor command
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.serialMonitor", async () => {
        console.log('Serial Monitor command triggered');
        
        const monitor = SerialMonitor.getInstance();
        console.log(`Monitor state: isActive=${monitor.isActive()}, currentPort=${monitor.getCurrentPort()}`);
        
        // Check if already running
        if (monitor.isActive()) {
            const choice = await vscode.window.showQuickPick(
                ['Stop current monitor', 'Start new monitor on different port', 'Cancel'],
                { placeHolder: `Serial Monitor is already running on ${monitor.getCurrentPort()}` }
            );
            
            if (choice === 'Stop current monitor') {
                await monitor.stop();
                vscode.window.showInformationMessage('Serial Monitor stopped.');
                return;
            } else if (choice === 'Cancel' || !choice) {
                return;
            }
            // Otherwise continue to start new monitor
        }

        // Choose serial port
        console.log('Prompting for serial port selection...');
        const serialPort = await chooseSerialPort();
        console.log(`Serial port selected: ${serialPort}`);
        if (!serialPort) {
            console.log('No serial port selected, aborting');
            return;
        }

        // Choose baud rate
        console.log('Prompting for baud rate selection...');
        const baudRate = await chooseBaudRate();
        console.log(`Baud rate selected: ${baudRate}`);
        if (!baudRate) {
            console.log('No baud rate selected, aborting');
            return;
        }

        // Start the monitor
        console.log(`Starting monitor on ${serialPort} at ${baudRate} baud`);
        await monitor.start(serialPort, baudRate);
    }));

    // Register the Stop Serial Monitor command
    context.subscriptions.push(vscode.commands.registerCommand("vscode-nanoframework.stopSerialMonitor", async () => {
        const monitor = SerialMonitor.getInstance();
        
        if (monitor.isActive()) {
            await monitor.stop();
            vscode.window.showInformationMessage('Serial Monitor stopped.');
        } else {
            vscode.window.showInformationMessage('Serial Monitor is not running.');
        }
    }));

    // Dispose serial monitor on deactivation
    context.subscriptions.push({
        dispose: async () => {
            await SerialMonitor.reset();
        }
    });

    // Log that all commands are registered
    console.log('All nanoFramework commands registered successfully');

    void initializeExtensionInBackground();
}

async function initializeExtensionInBackground(): Promise<void> {
    try {
        const prereqResult = await validatePrerequisites();
        if (!prereqResult.allPassed) {
            await showPrerequisiteStatus(prereqResult, false);
        } else if (prereqResult.warnings.length > 0) {
            await showPrerequisiteStatus(prereqResult, true);
        }
    } catch (error) {
        console.error('Error validating prerequisites:', error);
    }

    // Check for nanoff tool updates (only if installed)
    try {
        await checkDotNetToolInstalled('nanoff');
    } catch (error) {
        console.error('Error checking nanoff tool:', error);
    }

    const nanoffMajorVersion = await Dotnet.initializeNanoffVersion();
    if (nanoffMajorVersion === null) {
        console.error('Could not detect the installed nanoff version.');
    } else {
        console.log(`Detected nanoff major version ${nanoffMajorVersion}.`);
    }
}

/**
 * Gets the highest valid version for the installed major version.
 * Prereleases are included only when the installed tool itself is a prerelease.
 */
export function getLatestToolVersion(versions: string[], installedVersion: string): string | undefined {
    const parsedInstalledVersion = semver.valid(installedVersion);
    if (!parsedInstalledVersion) {
        return undefined;
    }

    const majorVersion = semver.major(parsedInstalledVersion);
    const includePrereleases = semver.prerelease(parsedInstalledVersion) !== null;
    let latestVersion: string | undefined;

    for (const version of versions) {
        const validVersion = semver.valid(version);
        if (validVersion) {
            const prerelease = semver.prerelease(validVersion);
            if (
                semver.major(validVersion) === majorVersion &&
                (prerelease === null || includePrereleases) &&
                (!latestVersion || semver.gt(validVersion, latestVersion))) {
                latestVersion = validVersion;
            }
        }
    }

    return latestVersion;
}

/**
 * Updates a .NET tool globally using `dotnet tool update -g`.
 * Uses execFile with separate arguments to avoid shell injection vulnerabilities.
 * @param toolName The name of the .NET tool to install.
 * @param version The exact NuGet package version to install.
 * @returns A promise that resolves when the installation is complete.
 */
async function installDotNetTool(toolName: string, version: string): Promise<void> {
    const result = await Executor.runExecFile(
        'dotnet',
        ['tool', 'update', '-g', toolName, '--version', version]
    );
    if (!result.success) {
        const error = result.stderr || `dotnet exited with code ${result.exitCode}`;
        console.error(`Error installing ${toolName}: ${error}`);
        vscode.window.showErrorMessage(`Error installing ${toolName}: ${error}`);
        throw new Error(error);
    }
    vscode.window.showInformationMessage(`${toolName} has been successfully installed/updated.`);
}

/**
 * Checks if a .NET tool is installed by running `<toolName> --help` and checking the result.
 * Uses execFile with separate arguments to avoid shell injection vulnerabilities.
 * @param toolName The name of the .NET tool to check.
 * @returns A promise that resolves when the tool and update checks are complete.
 */
async function checkDotNetToolInstalled(toolName: string): Promise<void> {
    try {
        const result = await Executor.runExecFile(toolName, ['--help']);
        if (!result.success) {
            // Tool not installed or not accessible - silently skip update check
            console.log(`${toolName} not found, skipping version check`);
            return;
        }

        // Use regex to extract the version number from the CLI output
        const versionOutput = `${result.stdout || ''}\n${result.stderr || ''}`;
        const regexResult = versionOutput.match(/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);

        if (regexResult && regexResult.length > 0) {
            const installedVersion = regexResult[0];

            try {
                const versions = await NuGetService.getPackageVersions('nanoff');
                const latestVersion = getLatestToolVersion(versions, installedVersion);

                // Compare installed version with the latest version
                if (latestVersion && semver.gt(latestVersion, installedVersion)) {
                    vscode.window.showInformationMessage('A new version of nanoff is available. Updating.');
                    await installDotNetTool('nanoff', latestVersion);
                }
            } catch (updateError) {
                console.log(`Could not check for or install ${toolName} updates: ${updateError}`);
            }
        }
    } catch (e) {
        // Unexpected error - log and continue
        console.log(`Error checking ${toolName} version:`, e);
    }
}

// this method is called when your extension is deactivated
export function deactivate() {
    deactivateTestRunner();
}
