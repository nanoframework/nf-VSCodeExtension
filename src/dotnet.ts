/*---------------------------------------------------------------------------------------------
 * Copyright (c) .NET Foundation and Contributors.
 * Portions Copyright (c) Microsoft Corporation.  All rights reserved.
 * See LICENSE file in the project root for full license information.
 *--------------------------------------------------------------------------------------------*/

/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unused-vars, no-async-promise-executor */
// Note: This file uses callback-style cp.execFile APIs where unused parameters are required
// by the callback signature. The async promise executor is needed for sequential async operations.

import * as path from "path";
import * as os from 'os';
import * as fs from 'fs';
import * as https from 'https';
import { ExecutionResult, Executor, toWslPathArgument } from "./executor";
import * as cp from 'child_process';
import * as vscode from 'vscode';
import { isProjectFile, isSolutionFile } from './utils';
import { detectBridgeFamilyFromPaths, NanoBridge } from './debugger/bridge/nanoBridge';
import { NuGetService } from './nuget';

const mdpBuildProperties = ' -p:NFMDP_PE_Verbose=false -p:NFMDP_PE_VerboseMinimize=false -p:UseSharedCompilation=false';

// Deploy operation tracking - used to cancel previous deploys when a new one starts
let currentDeployId = 0;
let nanoffMajorVersionPromise: Promise<number | null> | undefined;

function isNativeWindowsBuild(): boolean {
    return os.platform() === 'win32' && !Executor.shouldUseWsl('build');
}

// Shared output channel for build logs
let buildOutputChannel: vscode.OutputChannel | null = null;
function getBuildOutputChannel(): vscode.OutputChannel {
    if (!buildOutputChannel) {
        buildOutputChannel = vscode.window.createOutputChannel('nanoFramework Build');
    }
    return buildOutputChannel;
}

async function checkDeploymentCompatibility(imagePaths: string[], serialPath: string): Promise<string | null> {
    const bridge = new NanoBridge('deployment', detectBridgeFamilyFromPaths(imagePaths));
    try {
        if (!await bridge.initialize(serialPath, false, 'information')) {
            return 'Could not start the nanoFramework debug bridge to verify device compatibility.';
        }
        if (!await bridge.connect()) {
            return `Could not connect to ${serialPath} to verify device compatibility.`;
        }

        const result = await bridge.checkDeploymentCompatibility(imagePaths);
        return result.success ? null : result.error || 'Device library compatibility check failed.';
    } finally {
        await bridge.terminate();
    }
}

function getAssembliesPath(buildTarget: string, configuration: string, deployProjectDir?: string): string {
    const projectDir = deployProjectDir || path.dirname(buildTarget);
    return path.join(projectDir, 'bin', configuration);
}

function hasPeAssemblies(assembliesPath: string): boolean {
    return fs.existsSync(assembliesPath)
        && fs.readdirSync(assembliesPath).some(file => file.toLowerCase().endsWith('.pe'));
}

type DeploymentOutput = Pick<vscode.OutputChannel, 'appendLine'>;

function showCapturedTerminalOutput(result: ExecutionResult, output?: DeploymentOutput): void {
    if (result.stdout || result.stderr) {
        const channel = output ?? getBuildOutputChannel();
        if (result.stdout) {
            channel.appendLine(result.stdout);
        }
        if (result.stderr) {
            channel.appendLine(result.stderr);
        }
        if (!output) {
            getBuildOutputChannel().show(true);
        }
    }
}

async function runPreviewTerminalCommand(command: string, kind: 'build' | 'deployment', isCurrent?: () => boolean): Promise<string | null> {
    const result = await Executor.runInTerminalAndWait(command, 'dotnet', kind, isCurrent);
    // Shell integration may be unavailable, in which case Executor captures the output.
    showCapturedTerminalOutput(result);
    return result.success ? null : result.stderr || `Preview ${kind} failed: ${result.status} (exit code ${result.exitCode ?? 'unknown'}).`;
}

function getPreviewBridgeCommand(args: string[]): string {
    const bridge = new NanoBridge('deployment', 2);
    const verbosity = vscode.workspace.getConfiguration('nanoFramework').get<string>('deployment.verbosity', 'none');
    return Executor.getShellCommand('dotnet', [bridge.getBridgePath(), ...args, verbosity], 'deployment');
}

function getPreviewDeployCommand(assembliesPath: string, serialPath: string, startAfterDeploy: boolean): string {
    const command = getPreviewBridgeCommand(['--deploy', assembliesPath, serialPath]);
    return `${command} '${startAfterDeploy}'`;
}

export async function deployPreviewAssemblies(
    assembliesPath: string,
    serialPath: string,
    output: DeploymentOutput,
    verbosity = vscode.workspace.getConfiguration('nanoFramework').get<string>('deployment.verbosity', 'none'),
    startAfterDeploy = vscode.workspace.getConfiguration('nanoFramework').get<boolean>('deployment.startAfterDeploy', true),
    isCurrentDeployment?: () => boolean
): Promise<string | null> {
    output.appendLine(`Deploying Preview assemblies from ${assembliesPath} to ${serialPath}`);
    return runPreviewBridgeOperation(serialPath, output, verbosity, async bridge => {
        if (isCurrentDeployment && !isCurrentDeployment()) {
            return { success: false, error: 'Deploy cancelled - a newer deploy was started.' };
        }
        output.appendLine('Deploying managed application...');
        const result = await bridge.deployWithResult(assembliesPath, true, startAfterDeploy);
        if (result.success) {
            output.appendLine('Preview assembly deployment succeeded. Device reboot confirmed.');
        }
        return result;
    });
}

async function runPreviewBridgeOperation(
    serialPath: string,
    output: DeploymentOutput,
    verbosity: string,
    operation: (bridge: NanoBridge) => Promise<{ success: boolean; error?: string }>
): Promise<string | null> {
    const bridge = new NanoBridge('deployment', 2);
    const onOutput = (text: string) => {
        if (text) {
            output.appendLine(text.trimEnd());
        }
    };
    const failure = (message: string): string => {
        output.appendLine(`Deployment failed: ${message}`);
        return message;
    };
    bridge.on('output', onOutput);
    try {
        output.appendLine('Starting nanoFramework deployment bridge...');
        if (!await bridge.initialize(serialPath, false, verbosity)) {
            return failure('Could not start the nanoFramework debug bridge for deployment.');
        }
        output.appendLine(`Connecting to ${serialPath}...`);
        if (!await bridge.connect()) {
            return failure(`Could not connect to ${serialPath} for deployment.`);
        }

        const result = await operation(bridge);
        if (!result.success) {
            return failure(result.error || 'Deployment failed.');
        }
        return null;
    } catch (error) {
        return failure(error instanceof Error ? error.message : String(error));
    } finally {
        try {
            await bridge.terminate();
        } finally {
            bridge.off('output', onOutput);
        }
    }
}

export async function deployPreviewProject(
    assembliesPath: string,
    serialPath: string,
    fileUri: string,
    configuration: string,
    deployProjectDir: string | undefined,
    visible: boolean,
    output: DeploymentOutput,
    isCurrentDeployment: () => boolean
): Promise<string | null> {
    const config = vscode.workspace.getConfiguration('nanoFramework');
    const startAfterDeploy = config.get<boolean>('deployment.startAfterDeploy', true);
    const verbosity = config.get<string>('deployment.verbosity', 'none');
    const contentFiles = findContentFilesForDeployment(fileUri, configuration, deployProjectDir);
    const hasContent = contentFiles.length > 0;
    const error = visible
        ? await runPreviewTerminalCommand(getPreviewDeployCommand(assembliesPath, serialPath, startAfterDeploy && !hasContent), 'deployment', isCurrentDeployment)
        : await deployPreviewAssemblies(assembliesPath, serialPath, output, verbosity, startAfterDeploy && !hasContent, isCurrentDeployment);
    if (error) {
        return error;
    }
    if (!isCurrentDeployment()) {
        return 'Deploy cancelled - a newer deploy was started.';
    }
    if (!hasContent) {
        return null;
    }

    const contentError = await deployContentFiles(fileUri, configuration, serialPath, deployProjectDir, visible,
        visible ? undefined : output, isCurrentDeployment, { contentFiles });
    if (contentError) {
        return contentError;
    }
    if (!isCurrentDeployment()) {
        return 'Deploy cancelled - a newer deploy was started.';
    }
    if (!startAfterDeploy) {
        return null;
    }

    output.appendLine('Content deployment succeeded. Starting application...');
    return visible
        ? runPreviewTerminalCommand(getPreviewBridgeCommand(['--resume', serialPath]), 'deployment', isCurrentDeployment)
        : runPreviewBridgeOperation(serialPath, output, verbosity, async bridge => isCurrentDeployment()
            ? bridge.resumeDeployment()
            : { success: false, error: 'Deploy cancelled - a newer deploy was started.' });
}

async function getNanoffMajorVersion(): Promise<number | null> {
    if (!nanoffMajorVersionPromise) {
        const detection = Executor.runHidden('nanoff --version', 'deployment').then(result => {
            const output = `${result.stdout || ''}\n${result.stderr || ''}`;
            const match = output.match(/\bv?(\d+)\.\d+/i);
            return result.success && match ? Number(match[1]) : null;
        });
        nanoffMajorVersionPromise = detection;
        void detection.then(
            version => {
                if (version === null && nanoffMajorVersionPromise === detection) {
                    nanoffMajorVersionPromise = undefined;
                }
            },
            () => {
                if (nanoffMajorVersionPromise === detection) {
                    nanoffMajorVersionPromise = undefined;
                }
            }
        );
    }

    return nanoffMajorVersionPromise;
}

function buildNanoffDeployCommands(
    imagePaths: string[],
    serialPath: string,
    nanoffMajorVersion: number,
    fileDeploymentPath?: string | null
): string[] {
    const commands = imagePaths.map(imagePath => nanoffMajorVersion >= 3
        ? `nanoff deploy --serialport "${serialPath}" --image "${imagePath}"`
        : `nanoff --nanodevice --deploy --serialport "${serialPath}" --image "${imagePath}"`);

    if (fileDeploymentPath) {
        commands.push(nanoffMajorVersion >= 3
            ? `nanoff deploy --serialport "${serialPath}" --file "${fileDeploymentPath}"`
            : `nanoff --serialport "${serialPath}" --filedeployment "${fileDeploymentPath}"`);
    }

    return commands;
}

export async function deployContentFiles(
    fileUri: string,
    configuration: string,
    serialPath: string,
    deployProjectDir: string | undefined,
    visible: boolean,
    output?: DeploymentOutput,
    isCurrentDeployment?: () => boolean,
    options?: { contentFiles?: FileDeploymentEntry[]; detectNanoffVersion?: () => Promise<number | null> }
): Promise<string | null> {
    let fileDeploymentJsonPath: string | null;
    try {
        fileDeploymentJsonPath = createFileDeploymentJson(fileUri, configuration, deployProjectDir, options?.contentFiles);
    } catch (error) {
        return error instanceof Error ? error.message : String(error);
    }
    if (!fileDeploymentJsonPath) {
        return null;
    }

    const nanoffMajorVersion = await (options?.detectNanoffVersion ?? getNanoffMajorVersion)();
    if (isCurrentDeployment && !isCurrentDeployment()) {
        return 'Deploy cancelled - a newer deploy was started.';
    }
    if (nanoffMajorVersion === null) {
        return 'Could not detect the installed nanoff version for content-file deployment.';
    }

    const args = nanoffMajorVersion >= 3
        ? ['deploy', '--serialport', serialPath, '--file', fileDeploymentJsonPath]
        : ['--serialport', serialPath, '--filedeployment', fileDeploymentJsonPath];
    const command = Executor.getShellCommand('nanoff', args, 'deployment');
    output?.appendLine(`Content deployment command: ${command}`);
    if (visible) {
        const result = await Executor.runInTerminalAndWait(command, 'dotnet', 'deployment', isCurrentDeployment);
        showCapturedTerminalOutput(result, output);
        return result.success ? null : result.stderr || `Content deployment failed with exit code ${result.exitCode ?? 'unknown'}.`;
    }

    const result = await Executor.runSpawn('nanoff', args, undefined, 'deployment');
    if (result.stdout) {
        output?.appendLine(result.stdout);
    }
    if (result.stderr) {
        output?.appendLine(result.stderr);
    }
    return result.success ? null : result.stderr || `Content deployment failed with exit code ${result.exitCode ?? 'unknown'}.`;
}

function buildNanoffFlashCommand(cliArguments: string, nanoffMajorVersion: number): string {
    if (nanoffMajorVersion >= 3) {
        return `nanoff flash ${cliArguments}`;
    }

    const backupFile = `nanoFramework-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.bin`;
    const legacyArguments = cliArguments.replace(
        /(^|\s)--backup(?=\s|$)/,
        `$1--backuppath "${os.tmpdir()}" --backupfile "${backupFile}"`
    );
    return `nanoff --update ${legacyArguments}`;
}

/**
 * Represents an EXE-type nanoFramework project found in the solution
 */
interface ExeProjectInfo {
    /** Display name (project file basename without extension) */
    name: string;
    /** Full path to the .nfproj file */
    projectPath: string;
    /** Directory containing the .nfproj file */
    projectDir: string;
}

/**
 * Scans the solution directory for .nfproj files whose OutputType is Exe (application projects).
 * @param solutionPath Path to the solution file
 * @returns Array of EXE project information
 */
function findExeProjects(solutionPath: string): ExeProjectInfo[] {
    const solutionDir = path.dirname(solutionPath);
    const exeProjects: ExeProjectInfo[] = [];

    try {
        const entries = fs.readdirSync(solutionDir, { withFileTypes: true });

        for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'packages' || entry.name === 'bin' || entry.name === 'obj') {
                continue;
            }

            const projectDir = path.join(solutionDir, entry.name);

            let projectFiles: string[];
            try {
                projectFiles = fs.readdirSync(projectDir).filter(f => f.endsWith('.nfproj'));
            } catch {
                continue;
            }

            for (const pf of projectFiles) {
                const projectPath = path.join(projectDir, pf);
                try {
                    const content = fs.readFileSync(projectPath, 'utf-8');
                    // Match <OutputType>Exe</OutputType> (case-insensitive)
                    if (/<OutputType>\s*Exe\s*<\/OutputType>/i.test(content)) {
                        exeProjects.push({
                            name: path.basename(pf, '.nfproj'),
                            projectPath,
                            projectDir
                        });
                    }
                } catch {
                    // skip unreadable project files
                }
            }
        }
    } catch (error) {
        console.error(`Error scanning for EXE projects: ${error}`);
    }

    return exeProjects;
}

/**
 * Prompts the user to choose which EXE project to deploy when multiple are found.
 * Returns the project directory to scope deployment to, or undefined to deploy all.
 * If only one EXE project exists it is returned automatically.
 * @param solutionPath Path to the solution file
 * @returns The selected project directory, or undefined (deploy all)
 */
async function chooseDeployProject(solutionPath: string): Promise<string | undefined> {
    const exeProjects = findExeProjects(solutionPath);

    if (exeProjects.length <= 1) {
        // 0 or 1 EXE project – no need to ask
        return exeProjects.length === 1 ? exeProjects[0].projectDir : undefined;
    }

    const items = exeProjects.map(p => ({
        label: p.name,
        description: path.relative(path.dirname(solutionPath), p.projectDir),
        projectDir: p.projectDir
    }));

    const selected = await vscode.window.showQuickPick(items, {
        placeHolder: 'Multiple EXE projects found – select the project to deploy'
    });

    if (!selected) {
        return undefined; // cancelled
    }

    return selected.projectDir;
}

/**
 * Represents a file to be deployed to device storage
 */
interface FileDeploymentEntry {
    DestinationFilePath: string;
    SourceFilePath: string;
}

/**
 * Represents the file deployment JSON structure for nanoff
 */
interface FileDeploymentConfig {
    files: FileDeploymentEntry[];
}

/**
 * Parses a .csproj or .nfproj file to find content files marked for deployment
 * @param projectPath Path to the project file (.csproj or .nfproj)
 * @param _configuration Build configuration (Debug/Release)
 * @returns Array of file deployment entries
 */
function parseProjectForContentFiles(projectPath: string, _configuration: string): FileDeploymentEntry[] {
    const entries: FileDeploymentEntry[] = [];
    const projectDir = path.dirname(projectPath);
    
    if (!fs.existsSync(projectPath)) {
        console.log(`Project file not found: ${projectPath}`);
        return entries;
    }
    
    const projectContent = fs.readFileSync(projectPath, 'utf-8');
    
    // Match Content or None items with CopyToOutputDirectory set to Always or PreserveNewest
    // Pattern matches:
    // <Content Include="path">
    //   <CopyToOutputDirectory>Always|PreserveNewest</CopyToOutputDirectory>
    //   <NF_StoragePath>optional custom path</NF_StoragePath>
    // </Content>
    // Also handles: <None Include="..."> with same structure
    
    // Regex to find Content or None items
    const itemPattern = /<(Content|None)\s+Include="([^"]+)"[^>]*(?:\/\s*>|>([\s\S]*?)<\/\1>)/gi;
    
    let match;
    while ((match = itemPattern.exec(projectContent)) !== null) {
        const includePath = match[2];
        const innerContent = match[3] || '';
        
        // Check if CopyToOutputDirectory is Always or PreserveNewest
        const copyMatch = innerContent.match(/<CopyToOutputDirectory>\s*(Always|PreserveNewest)\s*<\/CopyToOutputDirectory>/i);
        
        if (copyMatch) {
            // Get the source file path (relative to project directory)
            const sourceRelativePath = includePath.replace(/\\/g, path.sep);
            const sourceFullPath = path.join(projectDir, sourceRelativePath);
            
            // Check if source file exists
            if (!fs.existsSync(sourceFullPath)) {
                console.log(`Content file not found: ${sourceFullPath}`);
                continue;
            }
            
            // Check for custom NF_StoragePath
            const storagePathMatch = innerContent.match(/<NF_StoragePath>\s*([^<]+)\s*<\/NF_StoragePath>/i);
            
            let destinationPath: string;
            if (storagePathMatch) {
                // Use custom storage path
                destinationPath = storagePathMatch[1].trim();
                // Ensure it uses Windows-style paths for the device
                destinationPath = destinationPath.replace(/\//g, '\\');
            } else {
                // Use the relative path from the project, prefixed with I:
                // Convert to Windows-style path for device
                const relativePath = includePath.replace(/\//g, '\\');
                destinationPath = `I:\\${relativePath}`;
            }
            
            entries.push({
                DestinationFilePath: destinationPath,
                SourceFilePath: sourceFullPath
            });
            
            console.log(`Found content file for deployment: ${sourceFullPath} -> ${destinationPath}`);
        }
    }
    
    return entries;
}

/**
 * Finds all project files in a solution and collects content files for deployment.
 * When deployProjectDir is provided, only that project's content files are collected.
 * @param solutionPath Path to the solution file
 * @param configuration Build configuration (Debug/Release)
 * @param deployProjectDir Optional: restrict to this project directory
 * @returns Array of file deployment entries from all (or the selected) project(s)
 */
function findContentFilesForDeployment(solutionPath: string, configuration: string, deployProjectDir?: string): FileDeploymentEntry[] {
    const solutionDir = path.dirname(solutionPath);
    const allEntries: FileDeploymentEntry[] = [];
    
    // Find all .nfproj and .csproj files in the solution directory
    try {
        const entries = fs.readdirSync(solutionDir, { withFileTypes: true });
        
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const projectDir = path.join(solutionDir, entry.name);

                // If a specific project was selected, skip other directories
                if (deployProjectDir && path.resolve(projectDir) !== path.resolve(deployProjectDir)) {
                    continue;
                }

                const projectFiles = fs.readdirSync(projectDir).filter(f => 
                    f.endsWith('.nfproj') || f.endsWith('.csproj')
                );
                
                for (const projectFile of projectFiles) {
                    const projectPath = path.join(projectDir, projectFile);
                    const contentFiles = parseProjectForContentFiles(projectPath, configuration);
                    allEntries.push(...contentFiles);
                }
            }
        }
    } catch (error) {
        console.error(`Error finding content files: ${error}`);
    }
    
    return allEntries;
}

/**
 * Creates a file deployment JSON file for nanoff
 * @param solutionPath Path to the solution file
 * @param configuration Build configuration (Debug/Release)
 * @param deployProjectDir Optional: restrict to this project directory
 * @returns Path to the created JSON file, or null if no files to deploy
 */
function createFileDeploymentJson(solutionPath: string, configuration: string, deployProjectDir?: string, plannedFiles?: FileDeploymentEntry[]): string | null {
    const contentFiles = plannedFiles ?? findContentFilesForDeployment(solutionPath, configuration, deployProjectDir);
    
    if (contentFiles.length === 0) {
        console.log('No content files found for file deployment');
        return null;
    }
    for (const file of contentFiles) {
        if (!fs.existsSync(file.SourceFilePath)) {
            throw new Error(`Content file no longer available for deployment: ${file.SourceFilePath}`);
        }
    }
    
    const deploymentConfig: FileDeploymentConfig = {
        files: contentFiles
    };
    
    // Find the output directory (bin/Debug or bin/Release of first project)
    const solutionDir = path.dirname(solutionPath);
    let outputDir = solutionDir;
    
    try {
        const entries = fs.readdirSync(solutionDir, { withFileTypes: true });
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const binDir = path.join(solutionDir, entry.name, 'bin', configuration);
                if (fs.existsSync(binDir)) {
                    outputDir = binDir;
                    break;
                }
            }
        }
    } catch (error) {
        console.error(`Error finding output directory: ${error}`);
    }
    
    const jsonPath = path.join(outputDir, 'filedeployment.json');
    
    try {
        fs.writeFileSync(jsonPath, JSON.stringify(deploymentConfig, null, 2), 'utf-8');
        console.log(`Created file deployment JSON: ${jsonPath}`);
        return jsonPath;
    } catch (error) {
        throw new Error(`Error writing file deployment JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
}

/**
 * Finds the msbuild executable path on Unix systems (macOS/Linux)
 * @returns The path to msbuild or null if not found
 */
function findUnixMsBuild(): string | null {
    if (Executor.shouldUseWsl('build')) {
        return 'msbuild';
    }

    // Common locations for msbuild on Unix systems
    const locations = [
        '/usr/bin/msbuild',
        '/usr/local/bin/msbuild',
        '/Library/Frameworks/Mono.framework/Versions/Current/Commands/msbuild',
        '/Library/Frameworks/Mono.framework/Commands/msbuild',
        path.join(os.homedir(), '.dotnet/tools/msbuild')
    ];
    
    for (const loc of locations) {
        if (fs.existsSync(loc)) {
            return loc;
        }
    }
    
    // Try to find via 'which' command
    try {
        const result = cp.execSync('which msbuild', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
        const msbuildPath = result.trim();
        if (msbuildPath && fs.existsSync(msbuildPath)) {
            return msbuildPath;
        }
    } catch {
        // which command failed, msbuild not in PATH
    }
    
    return null;
}

/**
 * Finds the nuget executable path on Unix systems (macOS/Linux)
 * @returns The path to nuget or null if not found
 */
function findUnixNuget(): string | null {
    if (Executor.shouldUseWsl('build')) {
        return 'nuget';
    }

    // Common locations for nuget on Unix systems
    const locations = [
        '/usr/bin/nuget',
        '/usr/local/bin/nuget',
        '/Library/Frameworks/Mono.framework/Versions/Current/Commands/nuget',
        '/Library/Frameworks/Mono.framework/Commands/nuget'
    ];
    
    for (const loc of locations) {
        if (fs.existsSync(loc)) {
            return loc;
        }
    }
    
    // Try to find via 'which' command
    try {
        const result = cp.execSync('which nuget', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
        const nugetPath = result.trim();
        if (nugetPath && fs.existsSync(nugetPath)) {
            return nugetPath;
        }
    } catch {
        // which command failed, nuget not in PATH
    }
    
    return null;
}

/**
 * Finds or downloads nuget.exe on Windows
 * @param extensionPath The extension's installation path for storing nuget.exe
 * @returns The path to nuget.exe or null if not found and download failed
 */
async function findOrDownloadWindowsNuget(extensionPath: string): Promise<string | null> {
    // First check if nuget is in PATH
    try {
        const result = cp.execSync('where nuget', { encoding: 'utf-8', stdio: ['pipe', 'pipe', 'pipe'] });
        const nugetPath = result.trim().split('\n')[0];
        if (nugetPath && fs.existsSync(nugetPath)) {
            return nugetPath;
        }
    } catch {
        // nuget not in PATH
    }

    // Common Visual Studio locations for nuget.exe
    const vsLocations = [
        path.join(process.env['ProgramFiles(x86)'] || '', 'NuGet', 'nuget.exe'),
        path.join(process.env['ProgramFiles'] || '', 'NuGet', 'nuget.exe'),
        path.join(process.env['LOCALAPPDATA'] || '', 'NuGet', 'nuget.exe'),
    ];

    for (const loc of vsLocations) {
        if (fs.existsSync(loc)) {
            return loc;
        }
    }

    // Check if we already downloaded nuget.exe to the extension folder
    const cachedNugetPath = path.join(extensionPath, 'nuget.exe');
    if (fs.existsSync(cachedNugetPath)) {
        return cachedNugetPath;
    }

    // Download nuget.exe from nuget.org
    const downloadUrl = 'https://dist.nuget.org/win-x86-commandline/latest/nuget.exe';
    
    return new Promise((resolve) => {
        vscode.window.withProgress(
            {
                location: vscode.ProgressLocation.Notification,
                title: 'Downloading nuget.exe...',
                cancellable: false
            },
            async () => {
                try {
                    const file = fs.createWriteStream(cachedNugetPath);
                    https.get(downloadUrl, (response) => {
                        // Handle redirects
                        if (response.statusCode === 301 || response.statusCode === 302) {
                            const redirectUrl = response.headers.location;
                            if (redirectUrl) {
                                https.get(redirectUrl, (redirectResponse) => {
                                    redirectResponse.pipe(file);
                                    file.on('finish', () => {
                                        file.close();
                                        resolve(cachedNugetPath);
                                    });
                                }).on('error', (err) => {
                                    fs.unlink(cachedNugetPath, () => {});
                                    console.error('Error downloading nuget.exe:', err);
                                    resolve(null);
                                });
                            } else {
                                resolve(null);
                            }
                        } else {
                            response.pipe(file);
                            file.on('finish', () => {
                                file.close();
                                resolve(cachedNugetPath);
                            });
                        }
                    }).on('error', (err) => {
                        fs.unlink(cachedNugetPath, () => {});
                        console.error('Error downloading nuget.exe:', err);
                        resolve(null);
                    });
                } catch (err) {
                    console.error('Error downloading nuget.exe:', err);
                    resolve(null);
                }
            }
        );
    });
}

/**
 * Resolves the correct target and arguments for `nuget restore`.
 * - If the file is a .sln, it is returned as-is with no extra args.
 * - If the file is a .nfproj (or .csproj), we look for a packages.config in the
 *   project directory and, if present, use it with -SolutionDirectory pointing at
 *   the parent so packages land in the shared packages/ folder.
 *   If no packages.config exists we look for a .sln in the parent directory.
 * - Falls back to the original path.
 * @returns An object with `target` (the file to restore) and `extraArgs` (additional nuget CLI flags).
 */
function resolveNugetRestoreTarget(filePath: string): { target: string; extraArgs: string } {
    if (isSolutionFile(filePath)) {
        return { target: filePath, extraArgs: '' };
    }

    const projectDir = path.dirname(filePath);
    const parentDir = path.dirname(projectDir);

    // Prefer packages.config in the project directory
    const packagesConfig = path.join(projectDir, 'packages.config');
    if (fs.existsSync(packagesConfig)) {
        // -SolutionDirectory tells nuget where the packages/ folder lives
        return { target: packagesConfig, extraArgs: `-SolutionDirectory "${parentDir}"` };
    }

    // Try to find a .sln in the parent directory (common solution layout)
    try {
        const slnFiles = fs.readdirSync(parentDir).filter(f => isSolutionFile(f));
        if (slnFiles.length > 0) {
            return { target: path.join(parentDir, slnFiles[0]), extraArgs: '' };
        }
    } catch {
        // ignore read errors
    }

    // Fall back to the file itself
    return { target: filePath, extraArgs: '' };
}

function getPackagesConfigPaths(filePath: string): string[] {
    if (!isSolutionFile(filePath)) {
        const packagesConfig = path.join(path.dirname(filePath), 'packages.config');
        return fs.existsSync(packagesConfig) ? [packagesConfig] : [];
    }

    return getSolutionProjectPaths(filePath).flatMap(projectPath => {
        const packagesConfig = path.join(path.dirname(projectPath), 'packages.config');
        return fs.existsSync(packagesConfig) ? [packagesConfig] : [];
    });
}

function getSolutionProjectPaths(solutionPath: string): string[] {
    const solutionDir = path.dirname(solutionPath);
    const solution = fs.readFileSync(solutionPath, 'utf8');
    const projectPattern = solutionPath.toLowerCase().endsWith('.slnx')
        ? /<Project\b[^>]*\bPath\s*=\s*["']([^"']+\.(?:nfproj|csproj))["']/gi
        : /^Project\([^\r\n]+\)\s*=\s*[^,]+,\s*"([^"]+\.(?:nfproj|csproj))"/gmi;
    const projectPaths: string[] = [];
    let match: RegExpExecArray | null;
    while ((match = projectPattern.exec(solution)) !== null) {
        projectPaths.push(path.resolve(solutionDir, match[1].replace(/[\\/]/g, path.sep)));
    }
    return projectPaths;
}

export function validateNanoFrameworkBuildTarget(filePath: string): string | undefined {
    if (!filePath || !fs.existsSync(filePath)) {
        return `Build target does not exist: ${filePath || '(none)'}`;
    }

    let projectPaths: string[];
    if (isSolutionFile(filePath)) {
        try {
            projectPaths = getSolutionProjectPaths(filePath)
                .filter(projectPath => projectPath.toLowerCase().endsWith('.nfproj'));
        } catch {
            return `The solution is not valid or could not be read: ${filePath}`;
        }

        if (projectPaths.length === 0) {
            return `No nanoFramework project was found in the solution: ${filePath}`;
        }
    } else if (filePath.toLowerCase().endsWith('.nfproj')) {
        projectPaths = [filePath];
    } else {
        return `The selected build target is not a nanoFramework project or solution: ${filePath}`;
    }

    for (const projectPath of projectPaths) {
        try {
            const project = fs.readFileSync(projectPath, 'utf8');
            if (!/<Project(?:\s[^>]*)?>[\s\S]*<\/Project\s*>/i.test(project) ||
                !/NFProjectSystem\.CSharp\.targets/i.test(project)) {
                return `The nanoFramework project is not valid: ${projectPath}`;
            }
        } catch {
            return `The nanoFramework project is not valid or could not be read: ${projectPath}`;
        }
    }

    return undefined;
}

async function restoreWslBuildPackages(filePath: string): Promise<void> {
    const packagesConfigPaths = getPackagesConfigPaths(filePath);
    if (packagesConfigPaths.length === 0) {
        return;
    }
    const packagesDirectory = isSolutionFile(filePath)
        ? path.join(path.dirname(filePath), 'packages')
        : path.join(path.dirname(path.dirname(filePath)), 'packages');
    await NuGetService.restorePackagesConfigFiles(packagesConfigPaths, packagesDirectory, 'build');
}

/**
 * Builds the nanoFramework project system path using proper path separators
 * @param toolPath The base tool path
 * @returns Properly formatted path for the current platform (with trailing separator)
 */
export function getProjectFamily(fileUri: string): 1 | 2 {
    const packageConfigs = getPackagesConfigPaths(fileUri);

    const families = new Set(packageConfigs.flatMap(packagesConfig => {
        if (!fs.existsSync(packagesConfig)) {
            return [];
        }
        const match = fs.readFileSync(packagesConfig, 'utf8')
            .match(/<package\s+id="nanoFramework\.CoreLibrary"\s+version="([12])\./i);
        return match ? [Number(match[1]) as 1 | 2] : [];
    }));
    if (families.size > 1) {
        throw new Error('A solution cannot mix nanoFramework v1 and v2 projects in one build.');
    }
    return families.values().next().value ?? 1;
}

function buildNanoFrameworkProjectSystemPath(toolPath: string, fileUri: string): string {
    // Use forward slashes to avoid escaping issues with trailing backslash in quoted paths
    // MSBuild accepts forward slashes on Windows
    const nfPath = path.join(toolPath, 'nanoFramework', `v${getProjectFamily(fileUri)}.0`);
    return nfPath.replace(/\\/g, '/') + '/';
}

export function getPreviewMetadataTaskPath(fileUri: string, nfProjectSystemPath: string): string | undefined {
    if (isNativeWindowsBuild() || getProjectFamily(fileUri) !== 2) {
        return undefined;
    }
    return path.join(nfProjectSystemPath, 'mdp', 'net8.0').replace(/\\/g, '/');
}

export class Dotnet {
    static initializeNanoffVersion(): Promise<number | null> {
        return getNanoffMajorVersion();
    }

    /**
     * Builds the nanoFramework solution or project in a Terminal using MSBuild.exe (win32) or msbuild from mono (linux/macOS)
     * @param fileUri absolute path to *.sln or *.nfproj
     * @param toolPath absolute path to root of nanoFramework extension 
     */
    public static async build(fileUri: string, toolPath: string, configuration?: string) {
        if (!configuration) {
            configuration = await vscode.window.showQuickPick(['Debug', 'Release'], { placeHolder: 'Select build configuration', canPickMany: false }) || 'Debug';
        }
        if (fileUri) {
            const validationError = validateNanoFrameworkBuildTarget(fileUri);
            if (validationError) {
                vscode.window.showErrorMessage(validationError);
                return;
            }

            // Clean .bin files before building to avoid stale files
            cleanBinFiles(fileUri, configuration);

            const nfProjectSystemPath = buildNanoFrameworkProjectSystemPath(toolPath, fileUri);

            // Determine the restore target: for .nfproj files use the packages.config
            // in the project directory (or the parent .sln if one exists).
            // nuget restore works differently for project files vs solution files.
            const restoreTarget = resolveNugetRestoreTarget(fileUri);
            
            // Using dynamically-solved MSBuild.exe when run from win32
            if (isNativeWindowsBuild()) {
                const nugetPath = await findOrDownloadWindowsNuget(toolPath);
                
                if (!nugetPath) {
                    vscode.window.showErrorMessage(
                        'nuget.exe not found and could not be downloaded. Please download manually from https://www.nuget.org/downloads',
                        'Download NuGet'
                    ).then(selection => {
                        if (selection === 'Download NuGet') {
                            vscode.env.openExternal(vscode.Uri.parse('https://www.nuget.org/downloads'));
                        }
                    });
                    return;
                }
                
                Executor.runCommand(
                    '$path = & "${env:ProgramFiles(x86)}\\microsoft visual studio\\installer\\vswhere.exe" -products * -all -prerelease -requires Microsoft.Component.MSBuild -find MSBuild\\**\\Bin\\amd64\\MSBuild.exe | select-object -first 1; ' +
                    'if (-not $path) { $path = & "${env:ProgramFiles(x86)}\\microsoft visual studio\\installer\\vswhere.exe" -products * -all -prerelease -requires Microsoft.Component.MSBuild -find MSBuild\\**\\Bin\\MSBuild.exe | select-object -first 1 }; ' +
                    'if (-not $path) { Write-Error "MSBuild not found. Please install Visual Studio with the .NET desktop development workload."; exit 1 }; ' +
                    '& "' + nugetPath + '" restore "' + restoreTarget.target + '" ' + restoreTarget.extraArgs + ' -MSBuildPath (Split-Path $path); ' +
                    '& $path "' + fileUri + '" -p:platform="Any CPU" -p:Configuration="' + configuration + '" "-p:NanoFrameworkProjectSystemPath=' + nfProjectSystemPath + '" ' + mdpBuildProperties + ' -verbosity:minimal',
                    'dotnet', 'build');
            }
            // Using msbuild (comes with mono-complete) on Unix 
            else {
                const msbuildPath = findUnixMsBuild();
                const nugetPath = findUnixNuget();
                const metadataTaskPath = getPreviewMetadataTaskPath(fileUri, nfProjectSystemPath);
                
                if (!metadataTaskPath && !msbuildPath) {
                    vscode.window.showErrorMessage(
                        'msbuild not found. Please install mono-complete from the Mono Project (not from your distribution\'s package manager). ' +
                        'Visit: https://www.mono-project.com/download/stable/',
                        'View Installation Guide'
                    ).then(selection => {
                        if (selection === 'View Installation Guide') {
                            vscode.env.openExternal(vscode.Uri.parse('https://www.mono-project.com/download/stable/'));
                        }
                    });
                    return;
                }
                
                if (!nugetPath && !Executor.shouldUseWsl('build')) {
                    vscode.window.showErrorMessage(
                        'nuget not found. Please install nuget CLI. ' +
                        'On macOS: brew install nuget | On Linux: sudo apt install nuget',
                        'View NuGet Downloads'
                    ).then(selection => {
                        if (selection === 'View NuGet Downloads') {
                            vscode.env.openExternal(vscode.Uri.parse('https://www.nuget.org/downloads'));
                        }
                    });
                    return;
                }
                
                if (Executor.shouldUseWsl('build')) {
                    await restoreWslBuildPackages(fileUri);
                }
                const restoreCommand = Executor.shouldUseWsl('build')
                    ? ''
                    : `"${nugetPath}" restore "${restoreTarget.target}" ${restoreTarget.extraArgs} && `;
                const buildTool = metadataTaskPath ? 'dotnet msbuild' : `"${msbuildPath}"`;
                const hostProperties = metadataTaskPath
                    ? ` "-p:NF_MDP_MSBUILDTASK_PATH=${metadataTaskPath}"`
                    : Executor.shouldUseWsl('build') ? ' -p:LangVersion=latest' : '';
                const buildCommand = `${restoreCommand}${buildTool} "${fileUri}" -p:platform="Any CPU" -p:Configuration="${configuration}" "-p:NanoFrameworkProjectSystemPath=${nfProjectSystemPath}"${hostProperties} ${mdpBuildProperties} -verbosity:minimal`;
                Executor.runCommand(buildCommand, 'dotnet', 'build');
            }
        }
    }

    /**
     * First builds nanoFramework solution, then deploys this built solution to selected device
     * Uses the same build process as the build command, then finds .bin files in project output directories
     * @param fileUri absolute path to *.sln 
     * @param serialPath path to connected nanoFramework device (e.g. COM4 or /dev/tty.usbserial*)
     * @param toolPath absolute path to root of nanoFramework extension 
     */
    public static async deploy(fileUri: string, serialPath: string, toolPath: string, configuration?: string) {
        if (!configuration) {
            configuration = await vscode.window.showQuickPick(['Debug', 'Release'], { placeHolder: 'Select build configuration', canPickMany: false }) || 'Debug';
        }
        if (!fileUri) {
            vscode.window.showErrorMessage('No solution file selected. Please select a .sln or .slnx file.');
            return;
        }

        // Cancel any previous deploy operation by incrementing the deploy ID
        currentDeployId++;
        const thisDeployId = currentDeployId;
        console.log(`Deploy #${thisDeployId} starting - Solution: ${fileUri}, Port: ${serialPath}, ToolPath: ${toolPath}`);

        // If multiple EXE projects exist, let the user choose which one to deploy
        const deployProjectDir = await chooseDeployProject(fileUri);
        // chooseDeployProject returns undefined if the user cancels or there are no exe projects
        // When cancelled from the picker (multiple projects) we should abort
        const exeProjects = findExeProjects(fileUri);
        if (exeProjects.length > 1 && !deployProjectDir) {
            // User cancelled the picker
            return;
        }
        const deployProject = deployProjectDir
            ? exeProjects.find(project => path.resolve(project.projectDir) === path.resolve(deployProjectDir))
            : undefined;
        const buildTarget = deployProject?.projectPath ?? fileUri;

        // Clean only the deploy target project (not the whole solution)
        if (deployProject) {
            cleanBinFiles(deployProject.projectPath, configuration);
        } else {
            // Fallback: clean everything (no specific project selected)
            cleanBinFiles(fileUri, configuration);
        }

        const nfProjectSystemPath = buildNanoFrameworkProjectSystemPath(toolPath, buildTarget);
        
        // Verify the nanoFramework project system path exists (check without trailing slash)
        const nfPathToCheck = nfProjectSystemPath.endsWith('/') ? nfProjectSystemPath.slice(0, -1) : nfProjectSystemPath;
        if (!fs.existsSync(nfPathToCheck)) {
            vscode.window.showErrorMessage(
                `nanoFramework SDK not found at: ${nfProjectSystemPath}. ` +
                'Please run the build.ps1 script to set up the extension.'
            );
            return;
        }

        // Use the same build arguments as the regular build command (no custom OutDir)
        const metadataTaskPath = getPreviewMetadataTaskPath(buildTarget, nfProjectSystemPath);
        const metadataTaskArgument = metadataTaskPath ? ` "-p:NF_MDP_MSBUILDTASK_PATH=${metadataTaskPath}"` : '';
        const cliBuildArguments = `-p:platform="Any CPU" -p:Configuration="${configuration}" "-p:NanoFrameworkProjectSystemPath=${nfProjectSystemPath}"${metadataTaskArgument} ${mdpBuildProperties} -verbosity:minimal`;

        // Check if we should show terminal output
        const showTerminal = Executor.shouldShowTerminal();

        if (showTerminal) {
            const isPreview = getProjectFamily(buildTarget) === 2;
            const runBuild = async (command: string): Promise<boolean> => {
                if (!isPreview) {
                    Executor.runInTerminal(command, 'dotnet', 'build');
                    return true;
                }

                const error = await runPreviewTerminalCommand(command, 'build');
                if (error) {
                    vscode.window.showErrorMessage(`Build failed. Deployment aborted. ${error}`);
                }
                return error === null;
            };
            // Preview builds stream into the same terminal used for deployment.
            if (isNativeWindowsBuild()) {
                const nugetPath = await findOrDownloadWindowsNuget(toolPath);
                
                if (!nugetPath) {
                    vscode.window.showErrorMessage(
                        'nuget.exe not found and could not be downloaded.',
                        'Download NuGet'
                    ).then(selection => {
                        if (selection === 'Download NuGet') {
                            vscode.env.openExternal(vscode.Uri.parse('https://www.nuget.org/downloads'));
                        }
                    });
                    return;
                }
                
                // Build command for terminal - same as regular build
                const restoreTarget = resolveNugetRestoreTarget(buildTarget);
                const buildCommand = '$path = & "${env:ProgramFiles(x86)}\\microsoft visual studio\\installer\\vswhere.exe" -products * -all -prerelease -requires Microsoft.Component.MSBuild -find MSBuild\\**\\Bin\\amd64\\MSBuild.exe | select-object -first 1; ' +
                    'if (-not $path) { $path = & "${env:ProgramFiles(x86)}\\microsoft visual studio\\installer\\vswhere.exe" -products * -all -prerelease -requires Microsoft.Component.MSBuild -find MSBuild\\**\\Bin\\MSBuild.exe | select-object -first 1 }; ' +
                    'if (-not $path) { Write-Error "MSBuild not found. Please install Visual Studio with the .NET desktop development workload."; exit 1 }; ' +
                    '& "' + nugetPath + '" restore "' + restoreTarget.target + '" ' + restoreTarget.extraArgs + ' -MSBuildPath (Split-Path $path); ' +
                    '& $path "' + buildTarget + '" ' + cliBuildArguments;
                
                if (!await runBuild(buildCommand)) {
                    return;
                }
            } else {
                const msbuildPath = findUnixMsBuild();
                const nugetPath = findUnixNuget();
                
                if ((!metadataTaskPath && !msbuildPath) || (!nugetPath && !Executor.shouldUseWsl('build'))) {
                    vscode.window.showErrorMessage(
                        'msbuild or nuget not found. Please install mono-complete from the Mono Project and nuget CLI.',
                        'View Installation Guide'
                    ).then(selection => {
                        if (selection === 'View Installation Guide') {
                            vscode.env.openExternal(vscode.Uri.parse('https://www.mono-project.com/download/stable/'));
                        }
                    });
                    return;
                }
                
                const restoreTarget = resolveNugetRestoreTarget(buildTarget);
                const restoreArguments = restoreTarget.extraArgs ? ` ${restoreTarget.extraArgs}` : '';
                if (Executor.shouldUseWsl('build')) {
                    await restoreWslBuildPackages(buildTarget);
                }
                const restoreCommand = Executor.shouldUseWsl('build')
                    ? ''
                    : `"${nugetPath}" restore "${restoreTarget.target}"${restoreArguments} && `;
                const buildTool = metadataTaskPath ? 'dotnet msbuild' : `"${msbuildPath || 'msbuild'}"`;
                const languageVersion = Executor.shouldUseWsl('build') && !metadataTaskPath ? ' -p:LangVersion=latest' : '';
                const buildCommand = `${restoreCommand}${buildTool} "${buildTarget}" ${cliBuildArguments}${languageVersion}`;
                if (!await runBuild(buildCommand)) {
                    return;
                }
            }

            // Automatically wait for build to finish by polling for .bin files, then deploy
            // We wait for .bin files to appear and then wait a bit longer to ensure build is complete
            // The deployId parameter is used to check if this deploy has been cancelled
            const pollForBinFiles = async (solutionPath: string, deployId: number, timeoutMs = 120000, intervalMs = 2000, configurationParam: string = configuration): Promise<string[] | null> => {
                const end = Date.now() + timeoutMs;
                
                while (Date.now() < end) {
                    // Check if this deploy has been cancelled (a new deploy started)
                    if (currentDeployId !== deployId) {
                        console.log(`Deploy #${deployId} cancelled - a newer deploy #${currentDeployId} has started`);
                        return null; // Return null to indicate cancellation
                    }
                    
                    const files = await findDeployableBinFiles(solutionPath, configurationParam, deployProjectDir);
                    
                    if (files.length > 0) {
                        // Found .bin files - wait a bit more to ensure build is fully complete
                        console.log(`Deploy #${deployId}: Found ${files.length} .bin file(s), waiting for build to fully complete...`);
                        await new Promise(r => setTimeout(r, 3000));
                        
                        // Check again if cancelled during the wait
                        if (currentDeployId !== deployId) {
                            console.log(`Deploy #${deployId} cancelled during wait - a newer deploy #${currentDeployId} has started`);
                            return null;
                        }
                        
                        // Re-check to get final list
                        const finalFiles = await findDeployableBinFiles(solutionPath, configurationParam, deployProjectDir);
                        return finalFiles;
                    }
                    
                    await new Promise(r => setTimeout(r, intervalMs));
                }
                return [];
            };

            if (isPreview) {
                const assembliesPath = getAssembliesPath(buildTarget, configuration, deployProjectDir);
                if (currentDeployId !== thisDeployId) {
                    console.log('Deploy cancelled - a newer deploy was started.');
                    return;
                }
                if (!hasPeAssemblies(assembliesPath)) {
                    const error = 'No .pe assemblies found after the Preview build finished. Make sure the build completed successfully.';
                    vscode.window.showErrorMessage(error);
                    return;
                }

                const deploymentError = await deployPreviewProject(assembliesPath, serialPath, fileUri, configuration,
                    deployProjectDir, true, getBuildOutputChannel(), () => currentDeployId === thisDeployId);
                if (currentDeployId !== thisDeployId) {
                    console.log('Deploy cancelled - a newer deploy was started.');
                    return;
                }
                if (deploymentError) {
                    vscode.window.showErrorMessage(deploymentError);
                    return;
                }

                vscode.window.showInformationMessage(`Successfully deployed Preview assemblies to ${serialPath}`);
                return;
            }

            vscode.window.showInformationMessage('Build started in terminal. Waiting for build to finish...');
            const binFiles = await pollForBinFiles(fileUri, thisDeployId, 120000, 2000, configuration);

            // Check if deploy was cancelled
            if (binFiles === null) {
                console.log(`Deploy #${thisDeployId} was cancelled, stopping`);
                return;
            }

            if (binFiles.length === 0) {
                vscode.window.showErrorMessage('No .bin files found after build finished. Make sure the build completed successfully.');
                return;
            }

            // Final check if this deploy is still the current one before flashing
            if (currentDeployId !== thisDeployId) {
                console.log(`Deploy #${thisDeployId} cancelled before flash - a newer deploy #${currentDeployId} has started`);
                return;
            }

            // Build the deploy command with all BIN files (using full paths)
            // Deduplicate files (resolve to absolute paths to avoid duplicates)
            const uniqueBinFiles = Array.from(new Set(binFiles.map(f => path.resolve(f))));
            const compatibilityError = await checkDeploymentCompatibility(uniqueBinFiles, serialPath);
            if (currentDeployId !== thisDeployId) {
                console.log(`Deploy #${thisDeployId} cancelled during compatibility check`);
                return;
            }
            if (compatibilityError) {
                vscode.window.showErrorMessage(compatibilityError);
                return;
            }
            const nanoffMajorVersion = await getNanoffMajorVersion();
            if (currentDeployId !== thisDeployId) {
                console.log(`Deploy #${thisDeployId} cancelled during nanoff version detection`);
                return;
            }
            if (nanoffMajorVersion === null) {
                vscode.window.showErrorMessage('Could not detect the installed nanoff version. Run "nanoff --version" to verify the installation.');
                return;
            }
            // Check for content files to deploy
            let fileDeploymentJsonPath: string | null;
            try {
                fileDeploymentJsonPath = createFileDeploymentJson(fileUri, configuration, deployProjectDir);
            } catch (error) {
                vscode.window.showErrorMessage(`Deploy failed: ${error instanceof Error ? error.message : String(error)}`);
                return;
            }
            if (fileDeploymentJsonPath) {
                vscode.window.showInformationMessage(`File deployment enabled: deploying content files to device storage.`);
            }
            const deployCommands = buildNanoffDeployCommands(uniqueBinFiles, serialPath, nanoffMajorVersion, fileDeploymentJsonPath);

            console.log(`Deploy commands: ${deployCommands.join('\n')}`);
            
            // Wait a moment to ensure terminal is ready for the next command
            // This helps when the build just finished and the terminal needs to process
            await new Promise(resolve => setTimeout(resolve, 1000));

            for (const command of deployCommands) {
                if (currentDeployId !== thisDeployId) {
                    console.log(`Deploy #${thisDeployId} cancelled before command execution`);
                    return;
                }

                const deployResult = await Executor.runInTerminalAndWait(command, 'dotnet', 'deployment');
                if (currentDeployId !== thisDeployId) {
                    console.log(`Deploy #${thisDeployId} cancelled during command execution`);
                    return;
                }
                if (deployResult.status === 'indeterminate') {
                    vscode.window.showErrorMessage(`${deployResult.stderr} Deployment stopped because command success could not be verified.`);
                    return;
                }
                if (!deployResult.success) {
                    vscode.window.showErrorMessage(`Deploy failed with exit code ${deployResult.exitCode ?? 'unknown'}. See terminal output for details.`);
                    return;
                }
            }

            console.log('Deploy commands completed successfully');
            vscode.window.showInformationMessage(`Successfully deployed ${binFiles.length} BIN file(s) to ${serialPath}`);
        } else {
            // Run build hidden with progress notification
            try {
                await vscode.window.withProgress({
                    location: vscode.ProgressLocation.Notification,
                    title: "nanoFramework",
                    cancellable: false
                }, async (progress) => {
                    // Check if this deploy has been cancelled
                    if (currentDeployId !== thisDeployId) {
                        console.log(`Deploy #${thisDeployId} cancelled at start of hidden build`);
                        return;
                    }

                    progress.report({ message: "Building project..." });

                    // Get the output channel for logging
                    const outChannel = getBuildOutputChannel();
                    outChannel.clear();
                    outChannel.appendLine('=== nanoFramework Build & Deploy ===');
                    outChannel.appendLine(`Solution: ${fileUri}`);
                    outChannel.appendLine(`Configuration: ${configuration}`);
                    outChannel.appendLine('');

                    let buildSuccess: boolean;
                    let buildResult: { success: boolean; stdout?: string; stderr?: string; exitCode?: number | null } | null;

                    if (isNativeWindowsBuild()) {
                        const nugetPath = await findOrDownloadWindowsNuget(toolPath);
                        
                        if (!nugetPath) {
                            vscode.window.showErrorMessage(
                                'nuget.exe not found and could not be downloaded. Please download manually from https://www.nuget.org/downloads',
                                'Download NuGet'
                            ).then(selection => {
                                if (selection === 'Download NuGet') {
                                    vscode.env.openExternal(vscode.Uri.parse('https://www.nuget.org/downloads'));
                                }
                            });
                            return;
                        }
                        
                        // Build the project and wait for completion - same args as regular build
                        buildResult = await executeBuildWindows(buildTarget, cliBuildArguments, nugetPath);
                        buildSuccess = !!(buildResult && buildResult.success);
                    }
                    else {
                        const msbuildPath = findUnixMsBuild();
                        const nugetPath = findUnixNuget();
                        
                        if ((!metadataTaskPath && !msbuildPath) || (!nugetPath && !Executor.shouldUseWsl('build'))) {
                            vscode.window.showErrorMessage(
                                'msbuild or nuget not found. Please install mono-complete from the Mono Project and nuget CLI.',
                                'View Installation Guide'
                            ).then(selection => {
                                if (selection === 'View Installation Guide') {
                                    vscode.env.openExternal(vscode.Uri.parse('https://www.mono-project.com/download/stable/'));
                                }
                            });
                            return;
                        }
                        
                        // Build the project and wait for completion - same args as regular build
                        buildResult = await executeBuildUnix(
                            buildTarget,
                            cliBuildArguments,
                            msbuildPath || 'msbuild',
                            nugetPath || 'nuget',
                            metadataTaskPath
                        );
                        buildSuccess = !!(buildResult && buildResult.success);
                    }

                    // Write build output to channel
                    outChannel.appendLine('=== Build Output ===');
                    if (buildResult) {
                        if (buildResult.stdout) {
                            outChannel.appendLine(buildResult.stdout);
                        }
                        if (buildResult.stderr) {
                            outChannel.appendLine('--- stderr ---');
                            outChannel.appendLine(buildResult.stderr);
                        }
                    }
                    outChannel.appendLine('');

                    if (!buildSuccess) {
                        // Extract and display error lines
                        const errorLineRegex = /:\s*error\s.*?:/i;
                        const allOutput = (buildResult?.stdout || '') + '\n' + (buildResult?.stderr || '');
                        const errorLines = allOutput.split(/\r?\n/).filter(l => errorLineRegex.test(l));
                        
                        if (errorLines.length > 0) {
                            outChannel.appendLine('=== Build Errors ===');
                            errorLines.forEach(l => outChannel.appendLine('ERROR: ' + l.trim()));
                        }
                        
                        outChannel.appendLine('');
                        outChannel.appendLine('Build FAILED');
                        outChannel.show(true);
                        
                        vscode.window.showErrorMessage('Build failed. See Output panel for details.');
                        return;
                    }

                    outChannel.appendLine('Build succeeded.');
                    outChannel.appendLine('');

                    // Check if this deploy has been cancelled
                    if (currentDeployId !== thisDeployId) {
                        console.log(`Deploy #${thisDeployId} cancelled after build`);
                        outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                        return;
                    }

                    if (getProjectFamily(buildTarget) === 2) {
                        const assembliesPath = getAssembliesPath(buildTarget, configuration, deployProjectDir);
                        if (!hasPeAssemblies(assembliesPath)) {
                            const error = 'No .pe assemblies found after the Preview build finished.';
                            outChannel.appendLine(error);
                            outChannel.show(true);
                            vscode.window.showErrorMessage(error);
                            return;
                        }

                        progress.report({ message: 'Deploying Preview assemblies...' });
                        const deploymentError = await deployPreviewProject(assembliesPath, serialPath, fileUri, configuration,
                            deployProjectDir, false, outChannel, () => currentDeployId === thisDeployId);
                        if (currentDeployId !== thisDeployId) {
                            outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                            return;
                        }
                        if (deploymentError) {
                            outChannel.appendLine(`Deploy failed: ${deploymentError}`);
                            outChannel.show(true);
                            vscode.window.showErrorMessage(deploymentError);
                            return;
                        }

                        outChannel.appendLine(`Preview assembly deployment succeeded to ${serialPath}.`);
                        outChannel.show(true);
                        vscode.window.showInformationMessage(`Successfully deployed Preview assemblies to ${serialPath}`);
                        return;
                    }

                    progress.report({ message: "Finding BIN files to deploy..." });

                    // Find all BIN files in project output directories
                    const binFiles = await findDeployableBinFiles(fileUri, configuration, deployProjectDir);
                    
                    if (binFiles.length === 0) {
                        outChannel.appendLine('No .bin files found in project output directories.');
                        outChannel.show(true);
                        vscode.window.showErrorMessage(
                            'No .bin files found in project output directories. ' +
                            'Make sure the build completed successfully.'
                        );
                        return;
                    }

                    progress.report({ message: `Deploying ${binFiles.length} BIN file(s) to ${serialPath}...` });

                    // Check if this deploy has been cancelled before flashing
                    if (currentDeployId !== thisDeployId) {
                        console.log(`Deploy #${thisDeployId} cancelled before flash`);
                        outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                        return;
                    }

                    // Build the deploy command with all BIN files (using full paths)
                    // Deduplicate files (resolve to absolute paths to avoid duplicates)
                    const uniqueBinFiles = Array.from(new Set(binFiles.map(f => path.resolve(f))));
                    progress.report({ message: "Checking device library compatibility..." });
                    const compatibilityError = await checkDeploymentCompatibility(uniqueBinFiles, serialPath);
                    if (currentDeployId !== thisDeployId) {
                        console.log(`Deploy #${thisDeployId} cancelled during compatibility check`);
                        outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                        return;
                    }
                    if (compatibilityError) {
                        outChannel.appendLine('Deployment blocked:');
                        outChannel.appendLine(compatibilityError);
                        outChannel.show(true);
                        vscode.window.showErrorMessage(compatibilityError);
                        return;
                    }
                    const nanoffMajorVersion = await getNanoffMajorVersion();
                    if (currentDeployId !== thisDeployId) {
                        console.log(`Deploy #${thisDeployId} cancelled during nanoff version detection`);
                        outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                        return;
                    }
                    if (nanoffMajorVersion === null) {
                        const error = 'Could not detect the installed nanoff version. Run "nanoff --version" to verify the installation.';
                        outChannel.appendLine(error);
                        outChannel.show(true);
                        vscode.window.showErrorMessage(error);
                        return;
                    }
                    // Check for content files to deploy
                    const fileDeploymentJsonPath = createFileDeploymentJson(fileUri, configuration, deployProjectDir);
                    if (fileDeploymentJsonPath) {
                        outChannel.appendLine('=== File Deployment ===');
                        outChannel.appendLine(`File deployment JSON: ${fileDeploymentJsonPath}`);
                        try {
                            const jsonContent = fs.readFileSync(fileDeploymentJsonPath, 'utf-8');
                            outChannel.appendLine(jsonContent);
                        } catch (e) {
                            outChannel.appendLine('Could not read file deployment JSON');
                        }
                        outChannel.appendLine('');
                    }
                    const deployCommands = buildNanoffDeployCommands(uniqueBinFiles, serialPath, nanoffMajorVersion, fileDeploymentJsonPath);
                    
                    console.log(`Deploy commands: ${deployCommands.join('\n')}`);
                    outChannel.appendLine('=== Deploy ===');
                    deployCommands.forEach(command => outChannel.appendLine(`Command: ${command}`));
                    outChannel.appendLine('');
                    
                    let deploySucceeded = true;
                    for (const command of deployCommands) {
                        if (currentDeployId !== thisDeployId) {
                            console.log(`Deploy #${thisDeployId} cancelled before command execution`);
                            outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                            return;
                        }

                        const deployResult = await Executor.runHidden(command, 'deployment');

                        if (currentDeployId !== thisDeployId) {
                            console.log(`Deploy #${thisDeployId} cancelled during command execution`);
                            outChannel.appendLine('Deploy cancelled - a newer deploy was started.');
                            return;
                        }

                        if (deployResult.stdout) {
                            outChannel.appendLine('--- stdout ---');
                            outChannel.appendLine(deployResult.stdout);
                        }
                        if (deployResult.stderr) {
                            outChannel.appendLine('--- stderr ---');
                            outChannel.appendLine(deployResult.stderr);
                        }
                        outChannel.appendLine('');

                        if (!deployResult.success) {
                            deploySucceeded = false;
                            console.error(`Deploy failed. stdout: ${deployResult.stdout}, stderr: ${deployResult.stderr}`);
                            break;
                        }
                    }
                    
                    if (deploySucceeded) {
                        outChannel.appendLine(`Deploy succeeded. ${uniqueBinFiles.length} BIN file(s) deployed to ${serialPath}`);
                        outChannel.show(true);
                        vscode.window.showInformationMessage(`Successfully deployed ${uniqueBinFiles.length} BIN file(s) to ${serialPath}`);
                    } else {
                        outChannel.appendLine('Deploy FAILED');
                        outChannel.show(true);
                        vscode.window.showErrorMessage(`Deploy failed. See Output panel for details.`);
                    }
                });
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                vscode.window.showErrorMessage(`Deploy failed: ${errorMessage}`);
            }
        }
    }

    /**
     * Flashes the selected device to new firmware using nanoFirmwareFlasher
     * @param cliArguments CLI arguments passed to nanoff
     */
    public static async flash(cliArguments: string) {
        if (!cliArguments) {
            return;
        }

        const nanoffMajorVersion = await getNanoffMajorVersion();
        if (nanoffMajorVersion === null) {
            vscode.window.showErrorMessage('Could not detect the installed nanoff version. Run "nanoff --version" to verify the installation.');
            return;
        }

        const cmd = buildNanoffFlashCommand(cliArguments, nanoffMajorVersion);

        if (Executor.shouldShowTerminal()) {
            // Running in visible terminal — parsing not possible here
            Executor.runInTerminal(cmd, 'dotnet', 'deployment');
            vscode.window.showInformationMessage('Flash started in terminal. Output parsing is disabled when showing terminal output.');
            return;
        }

        // Run hidden and parse output for error codes
        const result = await Executor.runHidden(cmd, 'deployment');

        const combinedOutput = `${result.stdout || ''}\n${result.stderr || ''}`;

        // Mapping of exit codes to human-readable descriptions (from ExitCodes.cs)
        const exitCodeDescriptions: { [code: string]: string } = {
            '0': 'OK',
            'E1000': "No DFU device found. Make sure it's connected and has booted in DFU mode",
            '1000': "No DFU device found. Make sure it's connected and has booted in DFU mode",
            'E1002': "Couldn't find DFU file. Check the path.",
            '1002': "Couldn't find DFU file. Check the path.",
            'E1003': 'Error flashing DFU device.',
            '1003': 'Error flashing DFU device.',
            'E1004': "Firmware package doesn't have a DFU package.",
            '1004': "Firmware package doesn't have a DFU package.",
            'E1005': "Can't connect to specified DFU device. Make sure it's connected and that the ID is correct.",
            '1005': "Can't connect to specified DFU device. Make sure it's connected and that the ID is correct.",
            'E1006': 'Failed to start execution on the connected device.',
            '1006': 'Failed to start execution on the connected device.',
            'E2000': 'Error connecting to nano device.',
            '2000': 'Error connecting to nano device.',
            'E2001': 'Error occurred with listing nano devices.',
            '2001': 'Error occurred with listing nano devices.',
            'E2002': 'Error executing operation with nano device.',
            '2002': 'Error executing operation with nano device.',
            'E2003': 'Error executing file deployment on nano device.',
            '2003': 'Error executing file deployment on nano device.',
            'E4000': 'Error executing esptool command.',
            '4000': 'Error executing esptool command.',
            'E4001': 'Unsupported flash size for ESP32 target.',
            '4001': 'Unsupported flash size for ESP32 target.',
            'E4002': 'Failed to erase ESP32 flash.',
            '4002': 'Failed to erase ESP32 flash.',
            'E4003': 'Failed to write new firmware to ESP32.',
            '4003': 'Failed to write new firmware to ESP32.',
            'E4004': 'Failed to read from ESP32 flash.',
            '4004': 'Failed to read from ESP32 flash.',
            'E4005': 'Failed to open specified COM port.',
            '4005': 'Failed to open specified COM port.',
            'E5000': 'Error executing STM32 Programmer CLI command.',
            '5000': 'Error executing STM32 Programmer CLI command.',
            'E5001': 'No JTAG device found. Make sure it\'s connected',
            '5001': 'No JTAG device found. Make sure it\'s connected',
            'E5002': "Can't connect to specified JTAG device. Make sure it's connected and that the ID is correct.",
            '5002': "Can't connect to specified JTAG device. Make sure it's connected and that the ID is correct.",
            'E5003': "Couldn't find HEX file. Check the path.",
            '5003': "Couldn't find HEX file. Check the path.",
            'E5004': "Couldn't find BIN file. Check the path.",
            '5004': "Couldn't find BIN file. Check the path.",
            'E5005': 'Failed to perform mass erase on device.',
            '5005': 'Failed to perform mass erase on device.',
            'E5006': 'Failed to write new firmware to device.',
            '5006': 'Failed to write new firmware to device.',
            'E5007': "Can't program BIN file without specifying an address.",
            '5007': "Can't program BIN file without specifying an address.",
            'E5008': 'Invalid address specified. Hexadecimal (0x0000F000) format required.',
            '5008': 'Invalid address specified. Hexadecimal (0x0000F000) format required.',
            'E5009': 'Address count doesn\'t match BIN files count. An address needs to be specified for each BIN file.',
            '5009': 'Address count doesn\'t match BIN files count. An address needs to be specified for each BIN file.',
            'E5010': 'Failed to reset MCU on connected device.',
            '5010': 'Failed to reset MCU on connected device.',
            'E6000': "Couldn't open serial device. Make sure the COM port exists, that the device is connected and that it's not being used by another application.",
            '6000': "Couldn't open serial device. Make sure the COM port exists, that the device is connected and that it's not being used by another application.",
            'E6001': 'Need to specify a COM port.',
            '6001': 'Need to specify a COM port.',
            'E6002': "Couldn't access serial device. Another (nanoFramework) application has exclusive access to the device.",
            '6002': "Couldn't access serial device. Another (nanoFramework) application has exclusive access to the device.",
            'E7000': 'Unsupported device.',
            '7000': 'Unsupported device.',
            'E8000': 'Error executing J-Link CLI command.',
            '8000': 'Error executing J-Link CLI command.',
            'E8001': 'No J-Link device found. Make sure it\'s connected.',
            '8001': 'No J-Link device found. Make sure it\'s connected.',
            'E8002': 'Error executing silink CLI command.',
            '8002': 'Error executing silink CLI command.',
            'E8003': 'Path of BIN file contains spaces or diacritic characters.',
            '8003': 'Path of BIN file contains spaces or diacritic characters.',
            'E9000': 'Invalid or missing arguments.',
            '9000': 'Invalid or missing arguments.',
            'E9002': "Can't access or create backup directory.",
            '9002': "Can't access or create backup directory.",
            'E9003': "Can't delete existing backup file.",
            '9003': "Can't delete existing backup file.",
            'E9004': 'Backup file specified without backup path. Specify backup path with --backuppath.',
            '9004': 'Backup file specified without backup path. Specify backup path with --backuppath.',
            'E9005': "Can't find the target in Cloudsmith repository.",
            '9005': "Can't find the target in Cloudsmith repository.",
            'E9006': "Can't create temporary directory to download firmware.",
            '9006': "Can't create temporary directory to download firmware.",
            'E9007': 'Error downloading firmware file.',
            '9007': 'Error downloading firmware file.',
            'E9008': "Couldn't find application file. Check the path.",
            '9008': "Couldn't find application file. Check the path.",
            'E9009': "Can't program deployment BIN file without specifying a valid deployment address.",
            '9009': "Can't program deployment BIN file without specifying a valid deployment address.",
            'E9010': "Couldn't find any device connected.",
            '9010': "Couldn't find any device connected.",
            'E9011': "Couldn't find CLR image file. Check the path.",
            '9011': "Couldn't find CLR image file. Check the path.",
            'E9012': "CLR image file has wrong format. It has to be a binary file.",
            '9012': "CLR image file has wrong format. It has to be a binary file.",
            'E9013': 'Unsupported platform. Valid options are: esp32, stm32, cc13x2',
            '9013': 'Unsupported platform. Valid options are: esp32, stm32, cc13x2',
            'E9014': 'Error occurred when clearing the firmware cache location.',
            '9014': 'Error occurred when clearing the firmware cache location.',
            'E9015': "Can't find the target in the firmware archive.",
            '9015': "Can't find the target in the firmware archive."
        };

        // Search for error codes like E1000 or numeric exit codes (e.g., 5004)
        const detected = new Set<string>();

        const eMatches = combinedOutput.match(/E\d{4}/g);
        if (eMatches) {
            eMatches.forEach(m => detected.add(m));
        }

        const nMatches = combinedOutput.match(/\b(\d{4})\b/g);
        if (nMatches) {
            nMatches.forEach(m => detected.add(m));
        }

        if (typeof result.exitCode === 'number' && result.exitCode !== 0) {
            detected.add(String(result.exitCode));
        }

        // Write flash output to the OutputChannel
        const outChannel = getBuildOutputChannel();
        outChannel.clear();
        outChannel.appendLine(`Flash command: ${cmd}`);
        outChannel.appendLine('');
        if (result.stdout) {
            outChannel.appendLine('--- stdout ---');
            outChannel.appendLine(result.stdout);
        }
        if (result.stderr) {
            outChannel.appendLine('--- stderr ---');
            outChannel.appendLine(result.stderr);
        }

        if (detected.size > 0) {
            const details = Array.from(detected).map(code => {
                const desc = exitCodeDescriptions[code] || exitCodeDescriptions['E' + code] || exitCodeDescriptions[String(Number(code))] || 'Unknown error';
                return `${code}: ${desc}`;
            }).join('; ');

            outChannel.appendLine('');
            outChannel.appendLine('--- Errors ---');
            Array.from(detected).forEach(code => {
                const desc = exitCodeDescriptions[code] || exitCodeDescriptions['E' + code] || exitCodeDescriptions[String(Number(code))] || 'Unknown error';
                outChannel.appendLine(`ERROR ${code}: ${desc}`);
            });
            outChannel.show(true);

            vscode.window.showErrorMessage(`Flash finished with error code(s): ${details}`);
        } else {
            if (result.success) {
                outChannel.appendLine('');
                outChannel.appendLine('Flash completed successfully.');
                outChannel.show(true);
                vscode.window.showInformationMessage('Flash completed successfully.');
            } else {
                outChannel.appendLine('');
                outChannel.appendLine('Flash failed. See output above for details.');
                outChannel.show(true);
                vscode.window.showErrorMessage(`Flash failed. See output for details.`);
            }
        }
    }
}

/**
 * Function to run the build again and grab the binary file name.
 * Uses execFile with separate arguments to avoid shell injection vulnerabilities.
 * @param fileUri absolute path to *.sln or *.nfproj
 * @param cliBuildArguments CLI arguments passed to msbuild
 * @param unixMsBuildPath optional path to msbuild on Unix systems
 * @returns binary file name
 * @throws Error if the binary file name is not found in the build output
 * @throws Error if the MSBuild path is not found
 * @throws Error if the MSBuild command fails
 * @throws Error if the executable name is not found in the build output
 */
function executeMSBuildAndFindBinaryFile(fileUri: string, cliBuildArguments: string, unixMsBuildPath?: string): Promise<string> {
    return new Promise(async (resolve, reject) => {

        if (isNativeWindowsBuild()) {
            // Path to vswhere.exe
            const vswhereExe = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
                'microsoft visual studio', 'installer', 'vswhere.exe');

            // Use execFile with separate arguments array to avoid shell injection
            const vswhereArgs = [
                '-products', '*',
                '-all',
                '-prerelease',
                '-requires', 'Microsoft.Component.MSBuild',
                '-find', 'MSBuild\\**\\Bin\\amd64\\MSBuild.exe'
            ];

            // First execution to find MSBuild path using execFile (safe)
            cp.execFile(vswhereExe, vswhereArgs, (error, stdout, stderr) => {
                if (error) {
                    vscode.window.showErrorMessage(`Error finding MSBuild: ${error}`);
                    reject(error);
                    return;
                }

                // Split the output by new lines to get an array of paths
                const paths = stdout.split(/\r?\n/);

                // Select the first non-empty path as the MSBuild path
                const msBuildPath = paths.find(p => p.trim() !== '');

                if (!msBuildPath) {
                    // Fallback: try non-amd64 path
                    const fallbackArgs = [
                        '-products', '*',
                        '-all',
                        '-prerelease',
                        '-requires', 'Microsoft.Component.MSBuild',
                        '-find', 'MSBuild\\**\\Bin\\MSBuild.exe'
                    ];
                    cp.execFile(vswhereExe, fallbackArgs, (err2, stdout2) => {
                        if (err2 || !stdout2.trim()) {
                            vscode.window.showErrorMessage('MSBuild path not found. Please install Visual Studio with the .NET desktop development workload.');
                            reject(new Error('MSBuild path not found.'));
                            return;
                        }
                        const fallbackPath = stdout2.split(/\r?\n/).find(p => p.trim() !== '');
                        if (!fallbackPath) {
                            vscode.window.showErrorMessage('MSBuild path not found.');
                            reject(new Error('MSBuild path not found.'));
                            return;
                        }
                        proceedWithMsBuild(fallbackPath.trim());
                    });
                    return;
                }

                proceedWithMsBuild(msBuildPath.trim());
            });

            function proceedWithMsBuild(msBuildPathTrimmed: string) {

                // Parse the build arguments into an array and run MSBuild using execFile (safe)
                const buildArgs = [fileUri, ...parseBuildArguments(cliBuildArguments)];

                // Second execution to run MSBuild using execFile (safe)
                cp.execFile(msBuildPathTrimmed, buildArgs, (error, stdout, stderr) => {
                    if (error) {
                        vscode.window.showErrorMessage(`Error rebuilding: ${error}`);
                        reject(error);
                        return;
                    }
                    // Parse stdout to find the binary file name
                    const binName = extractBinaryFileName(stdout);
                    if (binName) {
                        resolve(binName);
                    } else {
                        vscode.window.showErrorMessage('Executable name not found in build output.');
                        reject(new Error('Executable name not found in build output.'));
                    }
                });
            }
        } else {
            // For non-Windows platforms, use the provided msbuild path or try to find it
            const msbuildPath = unixMsBuildPath || findUnixMsBuild();
            
            if (!msbuildPath) {
                vscode.window.showErrorMessage('msbuild not found. Please install mono-complete from the Mono Project.');
                reject(new Error('msbuild not found.'));
                return;
            }
            
            // Parse the build arguments into an array and run msbuild using execFile (safe)
            const buildArgs = [
                fileUri,
                ...parseBuildArguments(cliBuildArguments),
                ...(Executor.shouldUseWsl('build') ? ['-p:LangVersion=latest'] : [])
            ];

            Executor.runExecFile(msbuildPath, buildArgs, undefined, 'build').then(result => {
                if (!result.success) {
                    const error = result.stderr || `msbuild exited with code ${result.exitCode}`;
                    vscode.window.showErrorMessage(`Error rebuilding: ${error}`);
                    reject(new Error(error));
                    return;
                }
                // Parse stdout to find the binary file name
                const binName = extractBinaryFileName(result.stdout || '');
                if (binName) {
                    resolve(binName);
                } else {
                    vscode.window.showErrorMessage('Executable name not found in build output.');
                    reject(new Error('Executable name not found in build output.'));
                }
            });
        }
    });
}

/**
 * Extracts the binary file name from MSBuild output
 * @param stdout The stdout from MSBuild
 * @returns The binary file name (.bin) or null if not found
 */
function extractBinaryFileName(stdout: string): string | null {
    const lines = stdout.split('\n');
    const exeLine = lines.find(line => line.trim().endsWith('.exe'));
    if (exeLine) {
        const exeName = path.basename(exeLine.trim());
        // Rename the executable from .exe to .bin
        return exeName.replace('.exe', '.bin');
    }
    return null;
}

/**
 * Parses MSBuild-style build arguments string into an array of arguments.
 * Handles quoted strings and properties correctly.
 * For execFile usage, quotes are stripped since execFile passes arguments directly
 * without shell interpretation.
 * @param argsString The build arguments as a single string
 * @returns Array of individual arguments
 */
function parseBuildArguments(argsString: string): string[] {
    const args: string[] = [];
    let current = '';
    let inQuotes = false;
    let quoteChar = '';
    
    for (let i = 0; i < argsString.length; i++) {
        const char = argsString[i];
        
        if ((char === '"' || char === "'") && !inQuotes) {
            inQuotes = true;
            quoteChar = char;
            // Don't add quote character - we'll strip quotes for execFile
        } else if (char === quoteChar && inQuotes) {
            inQuotes = false;
            quoteChar = '';
            // Don't add quote character - we'll strip quotes for execFile
        } else if (char === ' ' && !inQuotes) {
            if (current.trim()) {
                args.push(current.trim());
            }
            current = '';
        } else {
            current += char;
        }
    }
    
    // Add the last argument
    if (current.trim()) {
        args.push(current.trim());
    }
    
    return args;
}

/**
 * Executes the build on Windows and waits for completion.
 * Uses execFile with separate arguments to avoid shell injection vulnerabilities.
 * @param fileUri absolute path to *.sln
 * @param cliBuildArguments CLI arguments passed to msbuild
 * @param nugetPath path to nuget.exe
 * @returns object with success, stdout and stderr
 */
function executeBuildWindows(fileUri: string, cliBuildArguments: string, nugetPath: string): Promise<{ success: boolean; stdout?: string; stderr?: string; exitCode?: number | null }> {
    return new Promise((resolve) => {
        // Command to find MSBuild using vswhere
        const vswhereExe = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 
            'microsoft visual studio', 'installer', 'vswhere.exe');
        
        if (!fs.existsSync(vswhereExe)) {
            console.error(`vswhere.exe not found at: ${vswhereExe}`);
            vscode.window.showErrorMessage('Visual Studio installation not found. Please install Visual Studio with MSBuild.');
            resolve({ success: false, stdout: '', stderr: `vswhere.exe not found at: ${vswhereExe}`, exitCode: null });
            return;
        }

        // Use execFile with separate arguments array to avoid shell injection
        const vswhereArgs = [
            '-products', '*',
            '-all',
            '-prerelease',
            '-requires', 'Microsoft.Component.MSBuild',
            '-find', 'MSBuild\\**\\Bin\\amd64\\MSBuild.exe'
        ];

        console.log(`Finding MSBuild using: ${vswhereExe} ${vswhereArgs.join(' ')}`);

        // First execution to find MSBuild path using execFile (safe)
        cp.execFile(vswhereExe, vswhereArgs, (error, stdout, stderr) => {
            if (error) {
                console.error(`Error finding MSBuild: ${error.message}`);
                console.error(`stderr: ${stderr}`);
                vscode.window.showErrorMessage(`Error finding MSBuild: ${error.message}`);
                resolve({ success: false, stdout: stdout, stderr: stderr || error.message, exitCode: (error as any).code || null });
                return;
            }

            // Split the output by new lines to get an array of paths
            const paths = stdout.split(/\r?\n/);

            // Select the first non-empty path as the MSBuild path
            const msBuildPath = paths.find(p => p.trim() !== '');

            if (!msBuildPath) {
                // Fallback: try non-amd64 path
                const fallbackArgs = [
                    '-products', '*',
                    '-all',
                    '-prerelease',
                    '-requires', 'Microsoft.Component.MSBuild',
                    '-find', 'MSBuild\\**\\Bin\\MSBuild.exe'
                ];
                cp.execFile(vswhereExe, fallbackArgs, (err2, stdout2) => {
                    if (err2 || !stdout2.trim()) {
                        console.error('MSBuild path not found in vswhere output.');
                        vscode.window.showErrorMessage('MSBuild not found. Please install Visual Studio with .NET desktop development workload.');
                        resolve({ success: false, stdout: '', stderr: 'MSBuild path not found in vswhere output.', exitCode: null });
                        return;
                    }
                    const fallbackPath = stdout2.split(/\r?\n/).find(p => p.trim() !== '');
                    if (!fallbackPath) {
                        console.error('MSBuild path not found in vswhere output.');
                        vscode.window.showErrorMessage('MSBuild not found. Please install Visual Studio with .NET desktop development workload.');
                        resolve({ success: false, stdout: '', stderr: 'MSBuild path not found in vswhere output.', exitCode: null });
                        return;
                    }
                    proceedWithBuild(fallbackPath.trim());
                });
                return;
            }

            proceedWithBuild(msBuildPath.trim());
        });

        function proceedWithBuild(msBuildPathTrimmed: string) {
            console.log(`Found MSBuild at: ${msBuildPathTrimmed}`);

            // Run nuget restore using execFile (safe)
            const restoreTarget = resolveNugetRestoreTarget(fileUri);
            const nugetRestoreArgs = [
                'restore',
                restoreTarget.target,
                ...parseBuildArguments(restoreTarget.extraArgs),
                '-MSBuildPath',
                path.dirname(msBuildPathTrimmed)
            ];
            console.log(`Running nuget restore: ${nugetPath} ${nugetRestoreArgs.join(' ')}`);
            
            cp.execFile(nugetPath, nugetRestoreArgs, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
                if (error) {
                    console.error(`Error restoring packages: ${error.message}`);
                    // Continue anyway, packages might already be restored
                }

                // Parse the build arguments into an array
                const buildArgs = [fileUri, ...parseBuildArguments(cliBuildArguments)];
                const buildCmdDisplay = `${msBuildPathTrimmed} ${buildArgs.join(' ')}`;
                console.log(`Running MSBuild: ${buildCmdDisplay}`);

                // Execute MSBuild using execFile (safe)
                cp.execFile(msBuildPathTrimmed, buildArgs, { maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
                    const exitCode = (error && (error as any).code && typeof (error as any).code === 'number') ? (error as any).code : (error ? null : 0);

                    if (error) {
                        console.error(`Build error: ${error.message}`);
                        console.error(`Build stdout: ${stdout}`);
                        console.error(`Build stderr: ${stderr}`);
                        // don't return yet; we'll inspect output for failure
                    }

                    // Detect build failures by looking for MSBuild error lines (e.g. ": error CS1003:")
                    const msbuildErrorRegex = /:\s*error\s+[A-Z0-9]+:/i;
                    const genericErrorRegex = /:\s*error\s/i;
                    const buildFailed = error || (stdout && (msbuildErrorRegex.test(stdout) || genericErrorRegex.test(stdout))) || (stderr && (msbuildErrorRegex.test(stderr) || genericErrorRegex.test(stderr)));

                    if (buildFailed) {
                        console.error('Build explicitly failed.');

                        // Write detailed output and detected error lines to the OutputChannel
                        try {
                            const outChannel = getBuildOutputChannel();
                            outChannel.clear();
                            outChannel.appendLine(`MSBuild command: ${buildCmdDisplay}`);
                            if (stdout) {
                                outChannel.appendLine('--- stdout ---');
                                outChannel.appendLine(stdout);
                            }
                            if (stderr) {
                                outChannel.appendLine('--- stderr ---');
                                outChannel.appendLine(stderr);
                            }

                            const errorLineRegex = /:\s*error\s.*?:/i;
                            const errorLines: string[] = [];
                            if (stdout) {
                                stdout.split(/\r?\n/).forEach(l => { if (errorLineRegex.test(l)) {errorLines.push(l);} });
                            }
                            if (stderr) {
                                stderr.split(/\r?\n/).forEach(l => { if (errorLineRegex.test(l)) {errorLines.push(l);} });
                            }

                            if (errorLines.length > 0) {
                                outChannel.appendLine('--- Errors ---');
                                errorLines.forEach(l => outChannel.appendLine('ERROR: ' + l.trim()));
                            }

                            outChannel.show(true);
                        } catch (e) {
                            console.error('Failed writing to OutputChannel', e);
                        }

                        resolve({ success: false, stdout: stdout, stderr: stderr, exitCode: exitCode });
                        return;
                    }

                    // If we got here without explicit failure, consider it a success
                    console.log('Build completed.');
                    resolve({ success: true, stdout: stdout, stderr: stderr, exitCode: exitCode });
                });
            });
        }
    });
}

/**
 * Executes the build on Unix (macOS/Linux) and waits for completion.
 * Uses execFile with separate arguments to avoid shell injection vulnerabilities.
 * @param fileUri absolute path to *.sln or *.nfproj
 * @param cliBuildArguments CLI arguments passed to msbuild
 * @param msbuildPath path to msbuild
 * @param nugetPath path to nuget
 * @returns true if build succeeded, false otherwise
 */
async function executeBuildUnix(fileUri: string, cliBuildArguments: string, msbuildPath: string, nugetPath: string, metadataTaskPath?: string): Promise<{ success: boolean; stdout?: string; stderr?: string; exitCode?: number | null }> {
    if (Executor.shouldUseWsl('build')) {
        await restoreWslBuildPackages(fileUri);
    } else {
        const restoreTarget = resolveNugetRestoreTarget(fileUri);
        const nugetRestoreArgs = [
            'restore',
            restoreTarget.target,
            ...parseBuildArguments(restoreTarget.extraArgs)
        ];
        console.log(`Running nuget restore: ${nugetPath} ${nugetRestoreArgs.join(' ')}`);

        const restoreResult = await Executor.runExecFile(nugetPath, nugetRestoreArgs, undefined, 'build');
        if (!restoreResult.success) {
            console.error(`Error restoring packages: ${restoreResult.stderr}`);
        }
    }

    const buildArgs = [
        ...(metadataTaskPath ? ['msbuild'] : []),
        fileUri,
        ...parseBuildArguments(cliBuildArguments),
        ...(Executor.shouldUseWsl('build') && !metadataTaskPath ? ['-p:LangVersion=latest'] : [])
    ];
    const buildExecutable = metadataTaskPath ? 'dotnet' : msbuildPath;
    const buildCmdDisplay = `${buildExecutable} ${buildArgs.join(' ')}`;
    console.log(`Running msbuild: ${buildCmdDisplay}`);

    const buildResult = await Executor.runExecFile(buildExecutable, buildArgs, undefined, 'build');
    const stdout = buildResult.stdout;
    const stderr = buildResult.stderr;
    const exitCode = buildResult.exitCode;

    if (!buildResult.success) {
        console.error(`Build error: ${stderr}`);
    }

                // Detect build failures by looking for MSBuild error lines (e.g. ": error CS1003:")
                const msbuildErrorRegex = /:\s*error\s+[A-Z0-9]+:/i;
                const genericErrorRegex = /:\s*error\s/i;
    const buildFailed = !buildResult.success || (stdout && (msbuildErrorRegex.test(stdout) || genericErrorRegex.test(stdout))) || (stderr && (msbuildErrorRegex.test(stderr) || genericErrorRegex.test(stderr)));

    if (buildFailed) {
                    console.error('Build failed.');

                    // Write detailed output and detected error lines to the OutputChannel
                    try {
                        const outChannel = getBuildOutputChannel();
                        outChannel.clear();
                        outChannel.appendLine(`MSBuild command: ${buildCmdDisplay}`);
                        if (stdout) {
                            outChannel.appendLine('--- stdout ---');
                            outChannel.appendLine(stdout);
                        }
                        if (stderr) {
                            outChannel.appendLine('--- stderr ---');
                            outChannel.appendLine(stderr);
                        }

                        const errorLineRegex = /:\s*error\s.*?:/i;
                        const errorLines: string[] = [];
                        if (stdout) {
                            stdout.split(/\r?\n/).forEach(l => { if (errorLineRegex.test(l)) {errorLines.push(l);} });
                        }
                        if (stderr) {
                            stderr.split(/\r?\n/).forEach(l => { if (errorLineRegex.test(l)) {errorLines.push(l);} });
                        }

                        if (errorLines.length > 0) {
                            outChannel.appendLine('--- Errors ---');
                            errorLines.forEach(l => outChannel.appendLine('ERROR: ' + l.trim()));
                        }

                        outChannel.show(true);
                    } catch (e) {
                        console.error('Failed writing to OutputChannel', e);
                    }

        return { success: false, stdout: stdout, stderr: stderr, exitCode: exitCode };
    }

    return { success: true, stdout: stdout, stderr: stderr, exitCode: exitCode };
}

/**
 * Finds all deployable .bin files in the solution's project directories
 * Searches in bin/<configuration> folders of each project
 * @param solutionPath The path to the solution file
 * @param configuration The build configuration to search for (Debug|Release)
 * @param deployProjectDir Optional: restrict search to this single project directory
 * @returns Array of full paths to .bin files found
 */
async function findDeployableBinFiles(solutionPath: string, configuration: string = 'Debug', deployProjectDir?: string): Promise<string[]> {
    const solutionDir = path.dirname(solutionPath);
    const binFiles: string[] = [];
    
    console.log(`Searching for .bin files in solution directory: ${solutionDir}${deployProjectDir ? ` (scoped to ${deployProjectDir})` : ''}`);
    
    try {
        // Get all subdirectories (project folders)
        const entries = fs.readdirSync(solutionDir, { withFileTypes: true });
        
        for (const entry of entries) {
            if (entry.isDirectory()) {
                const projectDir = path.join(solutionDir, entry.name);

                // If a specific project was selected, skip other directories
                if (deployProjectDir && path.resolve(projectDir) !== path.resolve(deployProjectDir)) {
                    continue;
                }

                // Check bin/<configuration> folder
                const configDir = path.join(projectDir, 'bin', configuration);

                if (fs.existsSync(configDir)) {
                    const files = fs.readdirSync(configDir);
                    for (const file of files) {
                        const lower = file.toLowerCase();
                        const fullPath = path.join(configDir, file);

                        // If it's already a .bin, just add it
                        if (lower.endsWith('.bin')) {
                            binFiles.push(fullPath);
                            console.log(`Found .bin file: ${fullPath}`);
                        }                        
                    }
                }
            }
        }
        
        if (binFiles.length === 0) {
            console.log('No .bin files found in any project bin folders');
        } else {
            console.log(`Found ${binFiles.length} .bin file(s) total`);
        }
        
        return binFiles;
    } catch (error) {
        console.error(`Error searching for .bin files: ${error}`);
        return [];
    }
}

/**
 * Cleans build output and intermediate files for a specific configuration.
 * When given a .sln file, cleans across all project subdirectories.
 * When given a .nfproj file, cleans only that project's output and intermediates.
 * @param filePath The path to the solution or project file
 * @param configuration The build configuration to clean (Debug|Release)
 */
export function cleanBinFiles(filePath: string, configuration: string = 'Debug'): void {
    const projectDirs: string[] = [];

    if (isProjectFile(filePath)) {
        // Single project: clean its own bin and obj folders
        projectDirs.push(path.dirname(filePath));
    } else {
        // Solution file: walk subdirectories for project folders
        const solutionDir = path.dirname(filePath);
        try {
            const entries = fs.readdirSync(solutionDir, { withFileTypes: true });
            for (const entry of entries) {
                if (entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== 'packages' && entry.name !== 'node_modules') {
                    projectDirs.push(path.join(solutionDir, entry.name));
                }
            }
        } catch (error) {
            console.error(`Error reading solution directory: ${error}`);
        }
    }

    console.log(`Cleaning build output for configuration: ${configuration} (${projectDirs.length} project folder(s))`);

    for (const projectDir of projectDirs) {
        // Builds pass Platform="Any CPU", so MSBuild can include it in the intermediate path.
        const configDirs = [
            path.join(projectDir, 'bin', configuration),
            path.join(projectDir, 'obj', configuration),
            path.join(projectDir, 'obj', 'Any CPU', configuration)
        ];
        for (const configDir of configDirs) {
            if (fs.existsSync(configDir)) {
                try {
                    fs.rmSync(configDir, { recursive: true, force: true });
                    console.log(`Deleted folder: ${configDir}`);
                } catch (error) {
                    console.error(`Failed to delete ${configDir}: ${error}`);
                }
            }
        }
    }
    
    console.log(`Finished cleaning build output for configuration: ${configuration}`);
}
