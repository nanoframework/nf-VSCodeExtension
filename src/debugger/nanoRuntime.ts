/*---------------------------------------------------------------------------------------------
 *  Copyright (c) .NET Foundation and Contributors. All rights reserved.
 *  Licensed under the MIT License. See LICENSE in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { EventEmitter } from 'events';
import { BridgeFamily, detectBridgeFamily, NanoBridge } from './bridge/nanoBridge';
import { DebugProtocol } from '@vscode/debugprotocol';
import * as os from 'os';
import * as nodePath from 'path';

/**
 * Breakpoint interface for nanoFramework
 */
export interface INanoBreakpoint {
    id: number;
    line: number;
    verified: boolean;
    source: string;
}

/**
 * Thread information
 */
export interface INanoThread {
    id: number;
    name: string;
}

/**
 * Stack frame information
 */
export interface INanoStackFrame {
    id: number;
    name: string;
    file: string | undefined;
    line: number;
    column?: number;
    source?: { path?: string; name?: string } | null;
}

/**
 * Stack trace result
 */
export interface INanoStackTrace {
    frames: INanoStackFrame[];
    totalFrames: number;
}

/**
 * Variable information
 */
export interface INanoVariable {
    name: string;
    value: string;
    type: string;
    hasChildren: boolean;
    reference: string;
    variablesReference?: number;
    namedVariables?: number;
    indexedVariables?: number;
}

/**
 * Scope information
 */
export interface INanoScope {
    name: string;
    variablesReference: number;
    namedVariables?: number;
    indexedVariables?: number;
    expensive?: boolean;
}

/**
 * Evaluation result
 */
export interface INanoEvalResult {
    value: string;
    type: string;
    hasChildren: boolean;
    variablesReference: number;
}

/**
 * Module (assembly) information
 */
export interface INanoModule {
    id: number;
    name: string;
    path?: string;
    version?: string;
}

/**
 * Exception information
 */
export interface INanoExceptionInfo {
    exceptionId: string;
    description: string;
    breakMode: DebugProtocol.ExceptionBreakMode;
    details?: DebugProtocol.ExceptionDetails;
}

/**
 * Stopped reason
 */
export type StoppedReason = 'entry' | 'step' | 'breakpoint' | 'exception' | 'pause' | 'data breakpoint';

/**
 * Function breakpoint interface
 */
export interface INanoFunctionBreakpoint {
    id: number;
    name: string;
    condition?: string;
    verified: boolean;
}

/**
 * nanoFramework Runtime
 * 
 * This class manages communication with a nanoFramework device via the .NET bridge.
 * It translates high-level debugging operations into Wire Protocol commands.
 */
export class NanoRuntime extends EventEmitter {

    // The .NET bridge for Wire Protocol communication
    private _bridge: NanoBridge;

    // Current breakpoints
    private _breakpoints = new Map<string, INanoBreakpoint[]>();
    private _functionBreakpoints: INanoFunctionBreakpoint[] = [];
    private _breakpointId = 1;

    // Exception handling settings
    private _breakOnAllExceptions = false;
    private _breakOnUncaughtExceptions = true;

    // Debug state
    private _isRunning = false;
    private _isPaused = false;
    private _sessionGeneration = 0;
    private _verbose = false;
    private _verbosity = 'none';

    /**
     * Normalize a file path for use as a breakpoint map key.
     * On Windows, paths are case-insensitive and may use mixed separators.
     */
    private normalizePathKey(filePath: string): string {
        let normalized = nodePath.normalize(filePath);
        if (os.platform() === 'win32') {
            normalized = normalized.toLowerCase();
        }
        return normalized;
    }

    private updateStoredBreakpoint(bp: INanoBreakpoint): INanoBreakpoint {
        for (const bps of this._breakpoints.values()) {
            const stored = bps.find(candidate => candidate.id === bp.id);
            if (stored) {
                stored.verified = bp.verified;
                if (bp.line && bp.line > 0) {
                    stored.line = bp.line;
                }
                return stored;
            }
        }

        return bp;
    }

    constructor() {
        super();
        this._bridge = new NanoBridge();
        this.setupBridgeEvents();
    }

    /**
     * Setup event handlers for the bridge
     */
    private setupBridgeEvents(): void {
        this._bridge.on('stopped', (reason: StoppedReason, threadId: number, exception?: string) => {
            this._isPaused = true;
            this.log(`Stopped event received: reason=${reason}, threadId=${threadId}`);
            this.emit('stopped', reason, threadId, exception);
        });

        this._bridge.on('breakpointValidated', (bp: INanoBreakpoint) => {
            const stored = this.updateStoredBreakpoint(bp);
            this.emit('breakpointValidated', stored);
        });

        this._bridge.on('output', (text: string, category: string) => {
            this.emit('output', text, category);
        });

        this._bridge.on('terminated', () => {
            this._isRunning = false;
            this._sessionGeneration++;
            this.emit('end');
        });
    }

    /**
     * Start debugging - deploy and run
     */
    public async start(
        program: string,
        device?: string,
        stopOnEntry?: boolean,
        verbose?: boolean,
        verbosity?: string,
        runtimeVersion?: BridgeFamily
    ): Promise<boolean> {
        this._sessionGeneration++;
        this._verbose = verbose || false;
        this._verbosity = verbosity || (verbose ? 'debug' : 'none');
        
        this.log(`Starting debug session for ${program}`);
        
        try {
            this._bridge.setFamily(runtimeVersion ?? detectBridgeFamily(program));

            // Initialize the bridge
            if (!await this._bridge.initialize(device, verbose, verbosity)) {
                this.log('Failed to initialize bridge');
                return false;
            }

            // Connect to device
            if (!await this._bridge.connect()) {
                this.log('Failed to connect to device');
                return false;
            }

            // Determine the assemblies directory (the program path might be the bin/Debug folder)
            let assembliesPath = program;
            
            // If program is a file path, get the directory
            if (program.endsWith('.pe') || program.endsWith('.exe')) {
                assembliesPath = nodePath.dirname(program);
            }
            
            this.log(`Assemblies path for deployment: ${assembliesPath}`);
            
            // Load symbols first (from the same directory)
            await this.loadSymbolsFromProgram(assembliesPath);

            // Deploy the application
            this.log(`Deploying assemblies from: ${assembliesPath}`);
            if (!await this._bridge.deploy(assembliesPath)) {
                this.log('Failed to deploy application');
                return false;
            }

            // Set initial breakpoints
            await this.sendBreakpointsToDevice();

            // Configure exception handling
            await this._bridge.setExceptionHandling(this._breakOnAllExceptions, this._breakOnUncaughtExceptions);

            // Start execution (retry once after a delay if it fails — device may need more time after deploy)
            let executionStarted = await this._bridge.startExecution(stopOnEntry);
            if (executionStarted === false) {
                this.log('First startExecution attempt failed, retrying after delay...');
                await new Promise(resolve => setTimeout(resolve, 3000));
                executionStarted = await this._bridge.startExecution(stopOnEntry);
            }
            if (!executionStarted) {
                this.log(executionStarted === undefined
                    ? 'Start execution failed because the bridge was unavailable or exited without a response.'
                    : 'Failed to start execution after retry');
                return false;
            }

            this._isRunning = true;
            return true;
        } catch (error) {
            this.log(`Start failed: ${error}`);
            return false;
        }
    }

    /**
     * Attach to a running device
     */
    public async attach(
        device: string,
        program?: string,
        verbose?: boolean,
        verbosity?: string,
        runtimeVersion?: BridgeFamily
    ): Promise<boolean> {
        this._sessionGeneration++;
        this._verbose = verbose || false;
        this._verbosity = verbosity || (verbose ? 'debug' : 'none');
        
        this.log(`Attaching to device: ${device}`);
        
        try {
            this._bridge.setFamily(runtimeVersion ?? detectBridgeFamily(program));

            // Initialize the bridge
            if (!await this._bridge.initialize(device, verbose, verbosity)) {
                this.log('Failed to initialize bridge');
                return false;
            }

            // Connect to device
            if (!await this._bridge.connect()) {
                this.log('Failed to connect to device');
                return false;
            }

            // Load symbols from program path if provided
            this.log(`Program path for symbols: ${program || '(not provided)'}`);
            if (program) {
                await this.loadSymbolsFromProgram(program);
            } else {
                this.log('No program path provided, symbols will not be loaded');
            }

            // Attach to running CLR
            if (!await this._bridge.attach()) {
                this.log('Failed to attach to CLR');
                return false;
            }

            // Set breakpoints
            await this.sendBreakpointsToDevice();

            // Configure exception handling
            await this._bridge.setExceptionHandling(this._breakOnAllExceptions, this._breakOnUncaughtExceptions);

            this._isRunning = true;
            return true;
        } catch (error) {
            this.log(`Attach failed: ${error}`);
            return false;
        }
    }

    /**
     * Load symbols from the program path
     */
    private async loadSymbolsFromProgram(program: string): Promise<void> {
        try {
            // Determine the symbol directory from the program path
            let symbolPath: string;
            let mainAssembly: string | undefined;
            
            if (program.endsWith('.pe')) {
                // If it's a .pe file, use its directory and set it as the main assembly
                symbolPath = nodePath.dirname(program);
                mainAssembly = nodePath.basename(program);
                this.log(`Main assembly: ${mainAssembly}`);
            } else {
                // Otherwise assume it's a directory
                symbolPath = program;
                // Try to infer the main assembly from directory name
                const dirName = nodePath.basename(program);
                // Check for common patterns like bin/Debug - use parent folder name
                if (dirName.toLowerCase() === 'debug' || dirName.toLowerCase() === 'release') {
                    const parentDir = nodePath.basename(nodePath.dirname(program));
                    if (parentDir.toLowerCase() === 'bin') {
                        mainAssembly = nodePath.basename(nodePath.dirname(nodePath.dirname(program))) + '.pe';
                        this.log(`Inferred main assembly from path: ${mainAssembly}`);
                    }
                }
            }
            
            this.log(`Loading symbols from: ${symbolPath}`);
            const count = await this._bridge.loadSymbols(symbolPath, true, mainAssembly);
            this.log(`Loaded ${count} symbol file(s)`);
        } catch (error) {
            this.log(`Failed to load symbols: ${error}`);
        }
    }

    /**
     * Set a breakpoint
     */
    public async setBreakpoint(path: string, line: number): Promise<INanoBreakpoint> {
        const bp: INanoBreakpoint = {
            id: this._breakpointId++,
            line: line,
            verified: false,
            source: path
        };

        const key = this.normalizePathKey(path);
        let bps = this._breakpoints.get(key);
        if (!bps) {
            bps = [];
            this._breakpoints.set(key, bps);
        }
        bps.push(bp);

        // If connected, send to device immediately
        if (this._isRunning) {
            const verified = await this._bridge.setBreakpoint(path, line, bp.id);
            bp.verified = verified;
            if (verified) {
                this.emit('breakpointValidated', bp);
            }
        }

        return bp;
    }

    /**
     * Clear breakpoints for a file
     */
    public async clearBreakpoints(path: string): Promise<void> {
        const key = this.normalizePathKey(path);
        const bps = this._breakpoints.get(key);
        if (bps) {
            if (this._isRunning) {
                for (const bp of bps) {
                    await this._bridge.clearBreakpoint(bp.id);
                }
            }
            this._breakpoints.delete(key);
        }
    }

    /**
     * Send all breakpoints to the device
     */
    private async sendBreakpointsToDevice(): Promise<void> {
        for (const [path, bps] of this._breakpoints) {
            for (const bp of bps) {
                const verified = await this._bridge.setBreakpoint(path, bp.line, bp.id);
                bp.verified = verified;
                if (verified) {
                    this.emit('breakpointValidated', bp);
                }
            }
        }
        
        // Also send function breakpoints
        for (const bp of this._functionBreakpoints) {
            const verified = await this._bridge.setFunctionBreakpoint(bp.name, bp.id, bp.condition);
            bp.verified = verified;
            if (verified) {
                this.emit('breakpointValidated', { id: bp.id, verified: bp.verified, line: 0, source: bp.name });
            }
        }
    }

    /**
     * Set exception breakpoint options
     */
    public setExceptionBreakpoints(breakOnAll: boolean, breakOnUncaught: boolean): void {
        this._breakOnAllExceptions = breakOnAll;
        this._breakOnUncaughtExceptions = breakOnUncaught;

        if (this._isRunning) {
            this._bridge.setExceptionHandling(breakOnAll, breakOnUncaught);
        }
    }

    /**
     * Set a function breakpoint
     */
    public async setFunctionBreakpoint(functionName: string, condition?: string): Promise<INanoBreakpoint> {
        const bp: INanoFunctionBreakpoint = {
            id: this._breakpointId++,
            name: functionName,
            condition: condition,
            verified: false
        };

        this._functionBreakpoints.push(bp);

        // If connected, send to device immediately
        if (this._isRunning) {
            const verified = await this._bridge.setFunctionBreakpoint(functionName, bp.id, condition);
            bp.verified = verified;
        }

        return {
            id: bp.id,
            line: 0,
            verified: bp.verified,
            source: functionName
        };
    }

    /**
     * Clear all function breakpoints
     */
    public async clearFunctionBreakpoints(): Promise<void> {
        if (this._isRunning) {
            for (const bp of this._functionBreakpoints) {
                await this._bridge.clearBreakpoint(bp.id);
            }
        }
        this._functionBreakpoints = [];
    }

    /**
     * Continue execution
     */
    public async continue(threadId: number): Promise<void> {
        await this.resume('continue', threadId, () => this._bridge.continue(threadId));
    }

    /**
     * Step over
     */
    public async stepOver(threadId: number): Promise<void> {
        await this.resume('step over', threadId, () => this._bridge.stepOver(threadId));
    }

    /**
     * Step into
     */
    public async stepIn(threadId: number): Promise<void> {
        await this.resume('step into', threadId, () => this._bridge.stepIn(threadId));
    }

    /**
     * Step out
     */
    public async stepOut(threadId: number): Promise<void> {
        await this.resume('step out', threadId, () => this._bridge.stepOut(threadId));
    }

    /**
     * Run a command that resumes the device. VS Code considers the device as running as soon as it's requested, so it
     * has to be told when it didn't.
     */
    private async resume(name: string, threadId: number, command: () => Promise<boolean | undefined>): Promise<void> {
        this._isPaused = false;
        const generation = this._sessionGeneration;
        const result = await command();
        if (result !== true) {
            if (!this._isRunning || generation !== this._sessionGeneration) {
                return;
            }
            if (result === undefined) {
                this.emit('output', `Timed out waiting to ${name}; the device state is unknown.`, 'stderr');
                return;
            }
            this._isPaused = true;
            this.emit('output', `Failed to ${name}. Check the device connection.`, 'stderr');
            this.emit('stopped', 'pause', threadId);
        }
    }

    /**
     * Pause execution
     */
    public async pause(threadId: number): Promise<void> {
        if (!await this._bridge.pause(threadId)) {
            this.emit('output', 'Failed to pause. Check the device connection.', 'stderr');
        }
    }

    /**
     * Get threads
     */
    public async getThreads(): Promise<INanoThread[]> {
        return await this._bridge.getThreads();
    }

    /**
     * Get stack trace for a thread
     */
    public async getStackTrace(threadId: number, startFrame: number, maxLevels: number): Promise<INanoStackTrace> {
        return await this._bridge.getStackTrace(threadId, startFrame, maxLevels);
    }

    /**
     * Get scopes for a frame
     */
    public async getScopes(frameId: number): Promise<INanoScope[]> {
        return await this._bridge.getScopes(frameId);
    }

    /**
     * Get variables for a scope/reference
     */
    public async getVariables(variablesReference: number): Promise<INanoVariable[]> {
        return await this._bridge.getVariables(variablesReference);
    }

    /**
     * Evaluate an expression
     */
    public async evaluate(expression: string, frameId?: number): Promise<INanoEvalResult | null> {
        return await this._bridge.evaluate(expression, frameId);
    }

    /**
     * Set a variable value
     */
    public async setVariable(variablesReference: number, name: string, value: string): Promise<INanoEvalResult> {
        return await this._bridge.setVariable(variablesReference, name, value);
    }

    /**
     * Get exception info
     */
    public async getExceptionInfo(threadId: number): Promise<INanoExceptionInfo> {
        return await this._bridge.getExceptionInfo(threadId);
    }

    /**
     * Get loaded modules (assemblies)
     */
    public async getModules(): Promise<INanoModule[]> {
        return await this._bridge.getModules();
    }

    /**
     * Terminate the debug session
     */
    public async terminate(): Promise<void> {
        this.log('Terminating debug session');
        this._sessionGeneration++;
        await this._bridge.terminate();
        this._isRunning = false;
    }

    /**
     * Disconnect from the device
     */
    public async disconnect(terminateDebuggee: boolean): Promise<void> {
        this.log(`Disconnecting (terminate: ${terminateDebuggee})`);
        this._sessionGeneration++;
        await this._bridge.disconnect(terminateDebuggee);
        this._isRunning = false;
    }

    /**
     * Log a message based on verbosity level
     */
    private log(message: string): void {
        // Log if verbosity is 'information' or 'debug' (not 'none')
        if (this._verbosity !== 'none') {
            this.emit('output', `[NanoRuntime] ${message}`, 'console');
        }
    }
}
