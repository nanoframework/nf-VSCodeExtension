/*---------------------------------------------------------------------------------------------
 *  Copyright (c) .NET Foundation and Contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { EventEmitter } from 'events';
import { ChildProcess } from 'child_process';
import * as path from 'path';
import * as fs from 'fs';
import { ExecutionKind, Executor } from '../../executor';
import { fromWslPathArgument, toWslPathArgument } from '../../wsl';
import {
    INanoThread,
    INanoStackTrace,
    INanoVariable,
    INanoEvalResult,
    INanoModule,
    INanoExceptionInfo,
    INanoScope
} from '../nanoRuntime';
import { DebugProtocol } from '@vscode/debugprotocol';

export type BridgeFamily = 1 | 2;

function readBridgeFamily(inputPath: string | undefined): BridgeFamily | undefined {
    if (!inputPath || !fs.existsSync(inputPath)) {
        return undefined;
    }

    const candidates = fs.statSync(inputPath).isDirectory()
        ? fs.readdirSync(inputPath)
            .filter(file => file.toLowerCase().endsWith('.pe'))
            .map(file => path.join(inputPath, file))
        : [inputPath];

    const families = new Set<BridgeFamily>();
    for (const candidate of candidates) {
        if (!fs.statSync(candidate).isFile()) {
            continue;
        }
        const descriptor = fs.openSync(candidate, 'r');
        try {
            const marker = Buffer.alloc(6);
            if (fs.readSync(descriptor, marker, 0, marker.length, 0) === marker.length) {
                if (marker.equals(Buffer.from('NFMRK2'))) {
                    families.add(2);
                }
                if (marker.equals(Buffer.from('NFMRK1'))) {
                    families.add(1);
                }
            }
        } finally {
            fs.closeSync(descriptor);
        }
    }

    if (families.size > 1) {
        throw new Error('Cannot use a mixture of nanoFramework v1 and v2 assemblies.');
    }
    return families.values().next().value;
}

export function detectBridgeFamily(inputPath: string | undefined, fallback: BridgeFamily = 1): BridgeFamily {
    return readBridgeFamily(inputPath) ?? fallback;
}

export function detectBridgeFamilyFromPaths(paths: string[], fallback: BridgeFamily = 1): BridgeFamily {
    const families = new Set(paths
        .map(readBridgeFamily)
        .filter((family): family is BridgeFamily => family !== undefined));
    if (families.size > 1) {
        throw new Error('Cannot use a mixture of nanoFramework v1 and v2 assemblies.');
    }
    return families.values().next().value ?? fallback;
}

/**
 * Message types for bridge communication
 */
interface BridgeMessage {
    command: string;
    id?: number;
    args?: unknown;
}

interface BridgeResponse {
    id: number;
    success: boolean;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data?: any;
    error?: string;
}

export function toBridgePath(value: string, useWsl: boolean): string {
    return useWsl ? toWslPathArgument(value) : value;
}

export function fromBridgePath(value: string, hostPlatform: NodeJS.Platform = process.platform): string {
    return hostPlatform === 'win32' ? fromWslPathArgument(value) : value;
}

/**
 * NanoBridge
 * 
 * This class manages communication with the nf-debugger .NET bridge process.
 * It sends commands and receives responses/events via JSON-RPC over stdin/stdout.
 */
export class NanoBridge extends EventEmitter {

    private _process: ChildProcess | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private _pendingRequests = new Map<number, { resolve: (value: any) => void; reject: (error: any) => void }>();
    private _requestId = 1;
    private _verbose = false;
    private _verbosity = 'none';
    private _buffer = '';
    private _device?: string;
    private readonly _executionKind: ExecutionKind;
    private _family: BridgeFamily;

    constructor(executionKind: ExecutionKind = 'debug', family: BridgeFamily = 1) {
        super();
        this._executionKind = executionKind;
        this._family = family;
    }

    public setFamily(family: BridgeFamily): void {
        if (this._process) {
            throw new Error('Cannot change debug bridge family after the process has started.');
        }
        this._family = family;
    }

    /**
     * Initialize the bridge
     * @param device The device to connect to
     * @param verbose Legacy verbose flag (deprecated, use verbosity instead)
     * @param verbosity Verbosity level: 'none', 'information', or 'debug'
     */
    public async initialize(device?: string, verbose?: boolean, verbosity?: string): Promise<boolean> {
        this._verbose = verbose || false;
        this._verbosity = verbosity || (verbose ? 'debug' : 'none');
        this._device = device;

        try {
            const bridgePath = this.getBridgePath();
            
            this.log(`Starting bridge process: dotnet ${bridgePath}`);
            
            if (!fs.existsSync(bridgePath)) {
                this.logError(`Bridge assembly not found at: ${bridgePath}`);
                this.logError(`Please ensure the extension is properly built. Run 'npx gulp build-debug-bridge' to build the debug bridge.`);
                return false;
            }

            const runtimeResult = await Executor.runExecFile(
                'dotnet',
                ['--list-runtimes'],
                { timeout: 30_000 },
                this._executionKind
            );
            if (!runtimeResult.success || !/^Microsoft\.NETCore\.App 10\./m.test(runtimeResult.stdout || '')) {
                this.logError(`.NET 10 runtime is not installed in the ${Executor.shouldUseWsl(this._executionKind) ? 'WSL' : 'native'} debug context.`);
                return false;
            }

            this._process = Executor.spawnProcess('dotnet', [bridgePath], {
                stdio: ['pipe', 'pipe', 'pipe']
            }, this._executionKind);
            
            // Handle spawn error (e.g., permission denied)
            this._process.on('error', (err) => {
                this.logError(`Failed to start bridge process: ${err.message}`);
                this.failPendingRequests();
                this._process = null;
                this.emit('terminated');
            });

            if (!this._process || !this._process.stdout || !this._process.stdin) {
                this.log('Failed to start bridge process');
                return false;
            }

            // Handle stdout (responses and events)
            this._process.stdout.on('data', (data: Buffer) => {
                this.handleData(data.toString());
            });

            // Handle stderr (logging)
            this._process.stderr?.on('data', (data: Buffer) => {
                this.log(`Bridge stderr: ${data.toString()}`);
            });

            // Handle process exit
            this._process.on('exit', (code) => {
                this.log(`Bridge process exited with code ${code}`);
                this.failPendingRequests();
                this._process = null;
                this.emit('terminated');
            });

            // Wait for initialization confirmation
            const response = await this.sendCommand('initialize', { device, verbose, verbosity: this._verbosity });
            return response?.success || false;

        } catch (error) {
            this.log(`Initialize failed: ${error}`);
            return false;
        }
    }

    /**
     * Connect to device
     */
    public async connect(): Promise<boolean> {
        const response = await this.sendCommand('connect', { device: this._device });
        return response?.success || false;
    }

    /**
     * Deploy application
     */
    public async deploy(assembliesPath: string): Promise<boolean> {
        return (await this.deployWithResult(assembliesPath)).success;
    }

    public async deployWithResult(assembliesPath: string, rebootAfterDeploy = false, startAfterDeploy = false): Promise<{ success: boolean; error?: string }> {
        const response = await this.sendCommand('deploy', { assembliesPath: this.toBridgePath(assembliesPath), rebootAfterDeploy, startAfterDeploy }, rebootAfterDeploy ? 300000 : 30000);
        return { success: response?.success || false, error: response?.error };
    }

    public async resumeDeployment(): Promise<{ success: boolean; error?: string }> {
        const response = await this.sendCommand('resumeDeployment', {});
        return { success: response?.success || false, error: response?.error };
    }

    /**
     * Check deployment images against native libraries installed on the device
     */
    public async checkDeploymentCompatibility(imagePaths: string[]): Promise<{ success: boolean; error?: string }> {
        const response = await this.sendCommand('checkDeploymentCompatibility', {
            imagePaths: imagePaths.map(imagePath => this.toBridgePath(imagePath))
        });
        return { success: response?.success || false, error: response?.error };
    }

    /**
     * Start execution
     */
    public async startExecution(stopOnEntry?: boolean): Promise<boolean | undefined> {
        this.log(`startExecution called with stopOnEntry=${stopOnEntry}`);
        // A timed-out launch may still resume the device, so wait for the bridge response or exit.
        const response = await this.sendCommand('startExecution', { stopOnEntry }, null);
        this.log(`startExecution response: ${JSON.stringify(response)}`);
        if (!response) {
            this.logError('startExecution: No response received (bridge unavailable or exited)');
            return undefined;
        }
        if (!response.success) {
            this.logError(`startExecution failed: ${response.error || 'unknown error'}`);
        }
        return response?.success || false;
    }

    /**
     * Attach to running CLR
     */
    public async attach(): Promise<boolean> {
        const response = await this.sendCommand('attach', {});
        return response?.success || false;
    }

    /**
     * Set a breakpoint
     */
    public async setBreakpoint(path: string, line: number, id: number): Promise<boolean> {
        const response = await this.sendCommand('setBreakpoint', { file: this.toBridgePath(path), line, id });
        return response?.data?.verified || false;
    }

    /**
     * Set a function breakpoint
     */
    public async setFunctionBreakpoint(functionName: string, id: number, condition?: string): Promise<boolean> {
        const response = await this.sendCommand('setFunctionBreakpoint', { functionName, id, condition });
        return response?.data?.verified || false;
    }

    /**
     * Clear a breakpoint
     */
    public async clearBreakpoint(id: number): Promise<void> {
        await this.sendCommand('removeBreakpoint', { breakpointId: id });
    }

    /**
     * Set exception handling options
     */
    public async setExceptionHandling(breakOnAll: boolean, breakOnUncaught: boolean): Promise<void> {
        await this.sendCommand('setExceptionHandling', { breakOnAll, breakOnUncaught });
    }

    /**
     * Continue execution
     */
    public async continue(threadId: number): Promise<boolean | undefined> {
        const response = await this.sendCommand('continue', { threadId });
        return response?.success;
    }

    /**
     * Step over
     */
    public async stepOver(threadId: number): Promise<boolean | undefined> {
        const response = await this.sendCommand('stepOver', { threadId });
        return response?.success;
    }

    /**
     * Step into
     */
    public async stepIn(threadId: number): Promise<boolean | undefined> {
        const response = await this.sendCommand('stepIn', { threadId });
        return response?.success;
    }

    /**
     * Step out
     */
    public async stepOut(threadId: number): Promise<boolean | undefined> {
        const response = await this.sendCommand('stepOut', { threadId });
        return response?.success;
    }

    /**
     * Pause execution
     */
    public async pause(threadId: number): Promise<boolean> {
        const response = await this.sendCommand('pause', { threadId });
        return response?.success || false;
    }

    /**
     * Get threads
     */
    public async getThreads(): Promise<INanoThread[]> {
        const response = await this.sendCommand('getThreads', {});
        return response?.data?.threads || response?.data || [];
    }

    /**
     * Get stack trace
     */
    public async getStackTrace(threadId: number, startFrame: number, maxLevels: number): Promise<INanoStackTrace> {
        const response = await this.sendCommand('getStackTrace', { threadId, startFrame, levels: maxLevels });
        const stackTrace = response?.data || { frames: [], totalFrames: 0 };
        for (const frame of stackTrace.frames || []) {
            if (frame.file) {
                frame.file = this.fromBridgePath(frame.file);
            }
            if (frame.source?.path) {
                frame.source.path = this.fromBridgePath(frame.source.path);
            }
        }
        return stackTrace;
    }

    /**
     * Get scopes for a frame
     */
    public async getScopes(frameId: number): Promise<INanoScope[]> {
        const response = await this.sendCommand('getScopes', { frameId });
        return response?.data || [];
    }

    /**
     * Get variables
     */
    public async getVariables(variablesReference: number): Promise<INanoVariable[]> {
        const response = await this.sendCommand('getVariables', { variablesReference });
        return response?.data?.variables || response?.data || [];
    }

    /**
     * Evaluate expression
     */
    public async evaluate(expression: string, frameId?: number): Promise<INanoEvalResult | null> {
        const response = await this.sendCommand('evaluate', { expression, frameId });
        return response?.data || null;
    }

    /**
     * Set variable value
     */
    public async setVariable(variablesReference: number, name: string, value: string): Promise<INanoEvalResult> {
        const response = await this.sendCommand('setVariable', { variablesReference, name, value });
        return response?.data || { value: value, type: 'unknown', hasChildren: false, variablesReference: 0 };
    }

    /**
     * Get exception info
     */
    public async getExceptionInfo(threadId: number): Promise<INanoExceptionInfo> {
        const response = await this.sendCommand('getExceptionInfo', { threadId });
        return response?.data || {
            exceptionId: 'unknown',
            description: 'Unknown exception',
            breakMode: 'unhandled' as DebugProtocol.ExceptionBreakMode
        };
    }

    /**
     * Get loaded modules
     */
    public async getModules(): Promise<INanoModule[]> {
        const response = await this.sendCommand('getModules', {});
        const modules = response?.data?.modules || [];
        for (const module of modules) {
            if (module.path) {
                module.path = this.fromBridgePath(module.path);
            }
        }
        return modules;
    }

    /**
     * Load symbols from a path (directory or .pdbx file)
     * @param symbolPath Path to the symbol directory or .pdbx file
     * @param recursive Whether to search recursively for .pdbx files
     * @param mainAssembly Optional: name of the main assembly (e.g., "Meteostanice.pe") for entry point resolution
     */
    public async loadSymbols(symbolPath: string, recursive: boolean = true, mainAssembly?: string): Promise<number> {
        const response = await this.sendCommand('loadSymbols', {
            path: this.toBridgePath(symbolPath),
            recursive,
            mainAssembly
        });
        return response?.data?.symbolsLoaded || 0;
    }

    private toBridgePath(value: string): string {
        return toBridgePath(value, Executor.shouldUseWsl(this._executionKind));
    }

    private fromBridgePath(value: string): string {
        return fromBridgePath(value);
    }

    /**
     * Terminate debugging
     */
    public async terminate(): Promise<void> {
        await this.sendCommand('terminate', {});
        this.shutdown();
    }

    /**
     * Disconnect from device
     */
    public async disconnect(terminateDebuggee: boolean): Promise<void> {
        await this.sendCommand('disconnect', { terminateDebuggee });
        this.shutdown();
    }

    /**
     * Shutdown the bridge process
     */
    private shutdown(): void {
        if (this._process) {
            this._process.kill();
            this._process = null;
        }
    }

    private failPendingRequests(): void {
        for (const pending of this._pendingRequests.values()) {
            pending.resolve(null);
        }
        this._pendingRequests.clear();
    }

    /**
     * Get the path to the bridge assembly
     */
    public getBridgePath(): string {
        return path.join(
            __dirname,
            '..',
            '..',
            '..',
            'bin',
            'nanoDebugBridge',
            `v${this._family}`,
            'nanoFramework.Tools.DebugBridge.dll');
    }

    /**
     * Send a command to the bridge
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private async sendCommand(command: string, args: any, timeoutMs: number | null = 30000): Promise<BridgeResponse | null> {
        return new Promise((resolve, reject) => {
            if (!this._process || !this._process.stdin) {
                resolve(null);
                return;
            }

            const id = this._requestId++;
            const message: BridgeMessage = {
                command: command,
                id: id,
                args: args
            };

            this._pendingRequests.set(id, { resolve, reject });

            const json = JSON.stringify(message) + '\n';
            this.log(`Sending: ${json.trim()}`);
            this._process.stdin.write(json);

            // Deployment can include flash writes and several reboot-confirmation waits.
            if (timeoutMs !== null) {
                setTimeout(() => {
                    if (this._pendingRequests.has(id)) {
                        this._pendingRequests.delete(id);
                        resolve(null);
                    }
                }, timeoutMs);
            }
        });
    }

    /**
     * Handle data from the bridge
     */
    private handleData(data: string): void {
        this._buffer += data;

        // Process complete lines
        let newlineIndex: number;
        while ((newlineIndex = this._buffer.indexOf('\n')) !== -1) {
            const line = this._buffer.substring(0, newlineIndex).trim();
            this._buffer = this._buffer.substring(newlineIndex + 1);

            if (line) {
                this.processMessage(line);
            }
        }
    }

    /**
     * Process a message from the bridge
     */
    private processMessage(json: string): void {
        try {
            this.log(`Received: ${json}`);
            const message = JSON.parse(json);

            // Check if this is a response to a pending request
            if (message.id !== undefined && this._pendingRequests.has(message.id)) {
                const pending = this._pendingRequests.get(message.id)!;
                this._pendingRequests.delete(message.id);
                pending.resolve(message);
                return;
            }

            // Handle events (bridge sends "event" and "body" properties)
            const eventType = message.event || message.type;
            const eventBody = message.body || message.payload;
            
            if (eventType) {
                switch (eventType) {
                    case 'stopped':
                        this.emit('stopped', eventBody?.reason, eventBody?.threadId, eventBody?.text);
                        break;
                    case 'breakpointValidated':
                    case 'breakpoint':
                        this.emit('breakpointValidated', eventBody?.breakpoint ?? eventBody);
                        break;
                    case 'output':
                        this.emit('output', eventBody?.output || eventBody?.text, eventBody?.category || 'console');
                        break;
                    case 'terminated':
                        this.emit('terminated');
                        break;
                    case 'initialized':
                        this.emit('initialized');
                        break;
                    default:
                        this.log(`Unknown event type: ${eventType}`);
                }
            }
        } catch (_error) {
            this.log(`Failed to parse message: ${json}`);
        }
    }

    /**
     * Log a message - emits output event based on verbosity
     */
    private log(message: string): void {
        // Log if verbosity is 'information' or 'debug' (not 'none')
        if (this._verbosity !== 'none') {
            // Emit as output event so it shows in Debug Console
            this.emit('output', `[NanoBridge] ${message}`, 'console');
        }
        // Always log to stderr for debugging (visible in extension host logs)
        console.error(`[NanoBridge] ${message}`);
    }
    
    /**
     * Log an error message - always emits regardless of verbosity
     */
    private logError(message: string): void {
        // Always emit errors to Debug Console
        this.emit('output', `[NanoBridge ERROR] ${message}`, 'stderr');
        console.error(`[NanoBridge ERROR] ${message}`);
    }
}
