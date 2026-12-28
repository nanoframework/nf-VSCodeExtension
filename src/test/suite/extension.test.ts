/**
 * These tests serve as a placeholder for future tests that will need to be added
 */

import * as assert from 'assert';
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';

// You can import and use all API from the 'vscode' module
// as well as import your extension to test it
import * as vscode from 'vscode';
import { NfProject } from '../../createProject';
import {
	detectBridgeFamily,
	detectBridgeFamilyFromPaths,
	fromBridgePath,
	NanoBridge,
	toBridgePath
} from '../../debugger/bridge/nanoBridge';
import { NanoDebugSession } from '../../debugger/nanoDebugSession';
import { NanoRuntime } from '../../debugger/nanoRuntime';
import { cleanBinFiles, deployContentFiles, deployPreviewAssemblies, deployPreviewProject, Dotnet, getPreviewMetadataTaskPath, getProjectFamily, validateNanoFrameworkBuildTarget } from '../../dotnet';
import { ExecutionKind, Executor } from '../../executor';
import { getLatestToolVersion, NanoDebugConfigurationProvider } from '../../extension';
import { NuGetManager, NuGetService, selectNugetSources } from '../../nuget';
import { validatePrerequisites } from '../../prerequisites';
import { getTemplatePackages } from '../../projectTemplates';
import { isProjectFile, isSolutionFile } from '../../utils';
import { convertWindowsPathsInCommand, fromWslPathArgument, toWslPathArgument } from '../../wsl';
// import * as myExtension from '../../extension';

suite('Extension Test Suite', () => {
	vscode.window.showInformationMessage('Start all tests.');
	const templateRoot = path.join(__dirname, '..', '..', '..', 'dist', 'utils');

	test('Sample test', () => {
		assert.strictEqual(-1, [1, 2, 3].indexOf(5));
		assert.strictEqual(-1, [1, 2, 3].indexOf(0));
	});

	test('Gets the highest stable package version without prereleases', () => {
		assert.strictEqual(
			getLatestToolVersion(['3.0.0-preview.15', '2.5.175', '2.5.174'], '2.5.174'),
			'2.5.175'
		);
	});

	test('Ignores prerelease and malformed package versions', () => {
		assert.strictEqual(
			getLatestToolVersion(['4.0.0-preview.1', 'not-a-version', '2.0.0'], '2.0.0'),
			'2.0.0'
		);
		assert.strictEqual(
			getLatestToolVersion(['4.0.0-preview.1', 'not-a-version'], '4.0.0-preview.1'),
			'4.0.0-preview.1'
		);
	});

	test('Selects updates only within the installed major version', () => {
		const versions = [
			'3.1.0',
			'3.0.0-preview.15',
			'2.5.175',
			'2.5.174'
		];

		assert.strictEqual(getLatestToolVersion(versions, '2.5.174'), '2.5.175');
		assert.strictEqual(getLatestToolVersion(versions, '3.0.0-preview.14'), '3.1.0');
	});

	test('Updates within the v3 preview line', () => {
		const versions = [
			'3.0.0-preview.15',
			'3.0.0-preview.14',
			'2.5.175'
		];

		assert.strictEqual(
			getLatestToolVersion(versions, '3.0.0-preview.14'),
			'3.0.0-preview.15'
		);
	});

	for (const request of ['launch', 'attach']) {
		test(`Focuses the Debug Console before ${request} device resolution using the effective console setting`, async () => {
			const settings = vscode.workspace.getConfiguration('debug');
			const originalSetting = settings.inspect<string>('internalConsoleOptions')?.globalValue;
			const originalExecuteCommand = vscode.commands.executeCommand;
			let focused = false;
			vscode.commands.executeCommand = async <T>(command: string): Promise<T> => {
				assert.strictEqual(command, 'workbench.debug.action.focusRepl');
				focused = true;
				return undefined as T;
			};

			try {
				for (const scenario of [
					{ global: 'neverOpen', override: undefined, expected: false },
					{ global: 'openOnSessionStart', override: undefined, expected: true },
					{ global: 'neverOpen', override: 'openOnSessionStart', expected: true },
					{ global: 'openOnSessionStart', override: 'neverOpen', expected: false }
				]) {
					await settings.update('internalConsoleOptions', scenario.global, vscode.ConfigurationTarget.Global);
					focused = false;
					const provider = new NanoDebugConfigurationProvider();
					Reflect.set(provider, 'resolveDevice', async () => {
						assert.strictEqual(focused, scenario.expected);
						return 'COM3';
					});
					const config: vscode.DebugConfiguration = {
						type: 'nanoframework',
						name: 'Test',
						request,
						program: 'app.pe',
						internalConsoleOptions: scenario.override
					};
					assert.strictEqual(await provider.resolveDebugConfiguration(undefined, config), config);
					assert.strictEqual(config.device, 'COM3');
					assert.strictEqual(focused, scenario.expected);
				}
			} finally {
				vscode.commands.executeCommand = originalExecuteCommand;
				await settings.update('internalConsoleOptions', originalSetting, vscode.ConfigurationTarget.Global);
			}
		}).timeout(10000);
	}

	test('Classifies solution and project extensions case-insensitively', () => {
		assert.strictEqual(isSolutionFile('App.SLN'), true);
		assert.strictEqual(isSolutionFile('App.SLNX'), true);
		assert.strictEqual(isProjectFile('App.NFPROJ'), true);
		assert.strictEqual(isProjectFile('App.CSPROJ'), true);
	});

	test('Defines independent opt-in WSL execution settings', () => {
		const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'));
		const properties = manifest.contributes.configuration.properties;

		for (const kind of ['build', 'deployment', 'test', 'debug', 'tooling']) {
			const setting = properties[`nanoFramework.wsl.${kind}`];
			assert.strictEqual(setting.type, 'boolean');
			assert.strictEqual(setting.default, false);
		}
		assert.strictEqual(properties['nanoFramework.runCommandsInWsl'], undefined);
	});

	test('Checks WSL build prerequisites independently from native tooling', async () => {
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalRunExecFile = Executor.runExecFile;
		const calls: Array<{ command: string; tool: string; kind: ExecutionKind }> = [];
		Executor.shouldUseWsl = kind => kind === 'build';
		Executor.runExecFile = async (command, args, _options, kind = 'tooling') => {
			calls.push({ command, tool: args[0], kind });
			return { success: !(kind === 'build' && args[0] === 'msbuild'), exitCode: 0 };
		};

		try {
			const result = await validatePrerequisites();
			assert.ok(result.issues.some(issue => issue.includes('WSL build context')));
			assert.ok(calls.some(call => call.command === 'which' && call.tool === 'msbuild' && call.kind === 'build'));
			assert.ok(calls.some(call => call.tool === 'dotnet' && call.kind === 'tooling'));
		} finally {
			Executor.shouldUseWsl = originalShouldUseWsl;
			Executor.runExecFile = originalRunExecFile;
		}
	});

	test('Converts Windows paths without corrupting URLs', () => {
		const url = 'https://api.nuget.org/v3/index.json';
		assert.strictEqual(toWslPathArgument(url), url);
		assert.strictEqual(toWslPathArgument('C:\\Repos\\nanoFramework\\App.nfproj'), '/mnt/c/Repos/nanoFramework/App.nfproj');
		assert.strictEqual(fromWslPathArgument('/mnt/c/Repos/nanoFramework/App.nfproj'), 'C:\\Repos\\nanoFramework\\App.nfproj');
		assert.strictEqual(fromWslPathArgument(url), url);
		assert.strictEqual(convertWindowsPathsInCommand(`curl '${url}'`), `curl '${url}'`);
		assert.strictEqual(
			convertWindowsPathsInCommand('msbuild "C:\\Repos\\nanoFramework\\App.nfproj" output=C:\\Temp\\build'),
			'msbuild "/mnt/c/Repos/nanoFramework/App.nfproj" output=/mnt/c/Temp/build'
		);
	});

	test('Converts paths across the WSL debug bridge boundary', () => {
		const windowsPath = 'C:\\Repos\\nanoFramework\\Blinky\\Program.cs';
		const wslPath = '/mnt/c/Repos/nanoFramework/Blinky/Program.cs';
		assert.strictEqual(toBridgePath(windowsPath, true), wslPath);
		assert.strictEqual(toBridgePath(windowsPath, false), windowsPath);
		assert.strictEqual(fromBridgePath(wslPath, 'win32'), windowsPath);
		assert.strictEqual(fromBridgePath(windowsPath, 'win32'), windowsPath);
		assert.strictEqual(fromBridgePath(wslPath, 'linux'), wslPath);
	});

	test('Selects the debug bridge from assembly format', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-bridge-family-'));
		const v1Assembly = path.join(directory, 'v1.pe');
		const v2Assembly = path.join(directory, 'v2.pe');
		fs.writeFileSync(v1Assembly, Buffer.from('NFMRK1'));
		fs.writeFileSync(v2Assembly, Buffer.from('NFMRK2'));

		try {
			assert.strictEqual(detectBridgeFamily(v1Assembly), 1);
			assert.strictEqual(detectBridgeFamily(v2Assembly), 2);
			assert.throws(
				() => detectBridgeFamily(directory),
				/cannot use a mixture of nanoFramework v1 and v2/i);
			fs.rmSync(v2Assembly);
			assert.strictEqual(detectBridgeFamily(directory, 2), 1);
			fs.writeFileSync(v2Assembly, Buffer.from('NFMRK2'));
			assert.throws(
				() => detectBridgeFamilyFromPaths([v1Assembly, v2Assembly]),
				/cannot use a mixture of nanoFramework v1 and v2/i);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Uses the same breakpoint ID when setting and removing a breakpoint', async () => {
		const bridge = new NanoBridge();
		const commands: Array<{ command: string; args: unknown }> = [];
		Reflect.set(bridge, 'sendCommand', async (command: string, args: unknown) => {
			commands.push({ command, args });
			return { id: commands.length, success: true, data: { verified: true } };
		});

		assert.strictEqual(await bridge.setBreakpoint('Program.cs', 86, 7), true);
		await bridge.clearBreakpoint(7);

		assert.deepStrictEqual(commands, [
			{ command: 'setBreakpoint', args: { file: 'Program.cs', line: 86, id: 7 } },
			{ command: 'removeBreakpoint', args: { breakpointId: 7 } }
		]);
	});

	test('Reports the device thread that stopped and identifies pending breakpoints', async () => {
		const session = new NanoDebugSession();
		const messages: { body: Record<string, unknown> }[] = [];
		const record = (message: { body?: unknown }) => { messages.push(message as typeof messages[0]); };
		session.sendEvent = record;
		session.sendResponse = record;
		const { _runtime: runtime, setBreakPointsRequest } = session as unknown as {
			_runtime: { _bridge: NanoBridge },
			setBreakPointsRequest: (response: object, args: object) => Promise<void>
		};

		await setBreakPointsRequest.call(session, {}, { source: { path: '/app/Program.cs' }, lines: [12] });
		const [breakpoint] = messages.pop()?.body.breakpoints as { id: number, verified: boolean }[];
		assert.strictEqual(breakpoint.verified, false);

		runtime._bridge.emit('breakpointValidated', { id: breakpoint.id, verified: true, line: 13 });
		assert.deepStrictEqual(messages.pop()?.body.breakpoint, { id: breakpoint.id, verified: true, line: 13 });

		runtime._bridge.emit('stopped', 'step', 7);
		assert.deepStrictEqual(messages.pop()?.body, { reason: 'step', threadId: 7, allThreadsStopped: true });
	});

	test('Stops again when the device rejects a step', async () => {
		const runtime = new NanoRuntime();
		const requests: number[] = [];
		Reflect.set(runtime, '_isRunning', true);
		(runtime as unknown as { _bridge: NanoBridge })._bridge.stepOver = async threadId => { requests.push(threadId); return false; };
		const stops: unknown[][] = [];
		runtime.on('stopped', (...args) => stops.push(args));

		await runtime.stepOver(7);

		assert.deepStrictEqual(requests, [7]);
		assert.deepStrictEqual(stops, [['pause', 7]]);
	});

	test('Does not report a rejected step after the session terminates', async () => {
		const runtime = new NanoRuntime();
		const bridge = (runtime as unknown as { _bridge: NanoBridge })._bridge;
		Reflect.set(runtime, '_isRunning', true);
		let rejectStep: (result: boolean) => void = () => { throw new Error('Step was not started'); };
		bridge.stepOver = () => new Promise(resolve => { rejectStep = resolve; });
		const stops: unknown[][] = [];
		runtime.on('stopped', (...args) => stops.push(args));

		const step = runtime.stepOver(7);
		bridge.emit('terminated');
		rejectStep(false);
		await step;

		assert.deepStrictEqual(stops, []);
	});

	test('Does not report a stop when a step times out', async () => {
		const runtime = new NanoRuntime();
		const bridge = (runtime as unknown as { _bridge: NanoBridge })._bridge;
		Reflect.set(runtime, '_isRunning', true);
		bridge.stepOver = async () => undefined;
		const stops: unknown[][] = [];
		const output: unknown[][] = [];
		runtime.on('stopped', (...args) => stops.push(args));
		runtime.on('output', (...args) => output.push(args));

		await runtime.stepOver(7);

		assert.deepStrictEqual(stops, []);
		assert.match(String(output[0]?.[0]), /timed out.*state is unknown/i);
	});

	test('Does not retry a launch when the bridge gives no response', async () => {
		const runtime = new NanoRuntime();
		const bridge = (runtime as unknown as { _bridge: NanoBridge })._bridge;
		bridge.initialize = async () => true;
		bridge.connect = async () => true;
		bridge.loadSymbols = async () => 0;
		bridge.deploy = async () => true;
		bridge.setExceptionHandling = async () => {};
		let starts = 0;
		bridge.startExecution = async () => { starts++; return undefined; };

		assert.strictEqual(await runtime.start('/app'), false);
		assert.strictEqual(starts, 1);
	});

	test('Waits for the bridge launch response without a deadline', async () => {
		const bridge = new NanoBridge();
		let timeout: number | null | undefined;
		Reflect.set(bridge, 'sendCommand', async (_command: string, _args: unknown, timeoutMs: number | null) => {
			timeout = timeoutMs;
			return { success: true };
		});

		assert.strictEqual(await bridge.startExecution(true), true);
		assert.strictEqual(timeout, null);
	});

	test('Completes pending launch requests when the bridge exits', async () => {
		const bridge = new NanoBridge();
		const stdin = new PassThrough();
		Reflect.set(bridge, '_process', { stdin });
		const start = bridge.startExecution(true);
		Reflect.get(bridge, 'failPendingRequests').call(bridge);
		assert.strictEqual(await start, undefined);
		stdin.destroy();
	});

	for (const event of ['error', 'exit'] as const) {
		test(`Clears the bridge process before reporting ${event}`, async () => {
			const originalRunExecFile = Executor.runExecFile;
			const originalSpawnProcess = Executor.spawnProcess;
			const child = new ChildProcess();
			const stdin = new PassThrough();
			const stdout = new PassThrough();
			Object.defineProperties(child, { stdin: { value: stdin }, stdout: { value: stdout } });
			Executor.runExecFile = async () => ({ success: true, exitCode: 0, stdout: 'Microsoft.NETCore.App 10.0.0' });
			Executor.spawnProcess = () => child;
			const bridge = new NanoBridge();
			bridge.getBridgePath = () => __filename;
			try {
				const initialized = bridge.initialize();
				await new Promise<void>(resolve => setImmediate(resolve));
				stdout.write('{"id":1,"success":true}\n');
				assert.strictEqual(await initialized, true);
				const pending = bridge.startExecution(true);
				let late: Promise<boolean | undefined> | undefined;
				bridge.on('terminated', () => { late = bridge.startExecution(true); });
				if (event === 'error') {
					child.emit('error', new Error('spawn failed'));
				} else {
					child.emit('exit', 1, null);
				}
				assert.strictEqual(await pending, undefined);
				assert.ok(late);
				assert.strictEqual(await late, undefined);
			} finally {
				Executor.runExecFile = originalRunExecFile;
				Executor.spawnProcess = originalSpawnProcess;
				stdin.destroy();
				stdout.destroy();
			}
		});
	}

	test('Requests reboot only for standalone deployment, not debug deployment', async () => {
		const bridge = new NanoBridge('deployment', 2);
		const requests: unknown[] = [];
		Reflect.set(bridge, 'sendCommand', async (_command: string, args: unknown) => {
			requests.push(args);
			return { success: true };
		});
		await bridge.deploy('app');
		await bridge.deployWithResult('app', true);
		await bridge.deployWithResult('app', true, true);
		assert.deepStrictEqual(requests, [
			{ assembliesPath: 'app', rebootAfterDeploy: false, startAfterDeploy: false },
			{ assembliesPath: 'app', rebootAfterDeploy: true, startAfterDeploy: false },
			{ assembliesPath: 'app', rebootAfterDeploy: true, startAfterDeploy: true }
		]);
	});

	test('Respects the application startup setting for hidden Preview deployment', async () => {
		const settings = vscode.workspace.getConfiguration('nanoFramework');
		const originalSetting = settings.inspect<boolean>('deployment.startAfterDeploy')?.globalValue;
		const originalInitialize = NanoBridge.prototype.initialize;
		const originalConnect = NanoBridge.prototype.connect;
		const originalDeploy = NanoBridge.prototype.deployWithResult;
		const originalTerminate = NanoBridge.prototype.terminate;
		const starts: Array<boolean | undefined> = [];
		NanoBridge.prototype.initialize = async () => true;
		NanoBridge.prototype.connect = async () => true;
		NanoBridge.prototype.deployWithResult = async (_path, reboot, start) => {
			assert.strictEqual(reboot, true);
			starts.push(start);
			return { success: true };
		};
		NanoBridge.prototype.terminate = async () => {};
		try {
			for (const enabled of [true, false]) {
				await settings.update('deployment.startAfterDeploy', enabled, vscode.ConfigurationTarget.Global);
				assert.strictEqual(await deployPreviewAssemblies('app', 'COM3', { appendLine: () => {} }), null);
			}
			assert.deepStrictEqual(starts, [true, false]);
		} finally {
			await settings.update('deployment.startAfterDeploy', originalSetting, vscode.ConfigurationTarget.Global);
			NanoBridge.prototype.initialize = originalInitialize;
			NanoBridge.prototype.connect = originalConnect;
			NanoBridge.prototype.deployWithResult = originalDeploy;
			NanoBridge.prototype.terminate = originalTerminate;
		}
	});

		test('Streams Preview deployment progress and diagnostics through bridge shutdown', async () => {
			const originalInitialize = NanoBridge.prototype.initialize;
			const originalConnect = NanoBridge.prototype.connect;
			const originalDeploy = NanoBridge.prototype.deployWithResult;
			const originalTerminate = NanoBridge.prototype.terminate;
			const lines: string[] = [];
			const bridges: NanoBridge[] = [];
			NanoBridge.prototype.initialize = async function (_device, _verbose, verbosity) {
				assert.strictEqual(verbosity, 'none');
				bridges.push(this);
				this.emit('output', 'Device details\n');
				return true;
			};
			NanoBridge.prototype.connect = async () => true;
			NanoBridge.prototype.deployWithResult = async function (_assembliesPath, rebootAfterDeploy, startAfterDeploy) {
				assert.strictEqual(rebootAfterDeploy, true);
				assert.strictEqual(startAfterDeploy, true);
				this.emit('output', '[Deploy] Erasing deployment area\n');
				this.emit('output', '[Deploy] Writing assemblies\n');
				return { success: true };
			};
			NanoBridge.prototype.terminate = async function () {
				this.emit('output', 'Bridge shutdown\n');
			};

			try {
				assert.strictEqual(await deployPreviewAssemblies('/app/bin/Debug', '/dev/board', {
					appendLine: line => lines.push(line)
				}), null);
				assert.deepStrictEqual(lines, [
					'Deploying Preview assemblies from /app/bin/Debug to /dev/board',
					'Starting nanoFramework deployment bridge...',
					'Device details',
					'Connecting to /dev/board...',
					'Deploying managed application...',
					'[Deploy] Erasing deployment area',
					'[Deploy] Writing assemblies',
					'Preview assembly deployment succeeded. Device reboot confirmed.',
					'Bridge shutdown'
				]);
				assert.strictEqual(bridges[0].listenerCount('output'), 0);
			} finally {
				NanoBridge.prototype.initialize = originalInitialize;
				NanoBridge.prototype.connect = originalConnect;
				NanoBridge.prototype.deployWithResult = originalDeploy;
				NanoBridge.prototype.terminate = originalTerminate;
			}
		});

		test('Keeps Preview deployment failures in the transcript and terminates the bridge', async () => {
			const originalInitialize = NanoBridge.prototype.initialize;
			const originalConnect = NanoBridge.prototype.connect;
			const originalDeploy = NanoBridge.prototype.deployWithResult;
			const originalTerminate = NanoBridge.prototype.terminate;

			try {
				for (const stage of ['initialize', 'connect', 'deploy', 'reboot', 'exception']) {
					const lines: string[] = [];
					let terminated = false;
					let deployed = false;
					NanoBridge.prototype.initialize = async function () {
						this.emit('output', 'Runtime diagnostic', 'stderr');
						return stage !== 'initialize';
					};
					NanoBridge.prototype.connect = async () => stage !== 'connect';
					NanoBridge.prototype.deployWithResult = async () => {
						deployed = true;
						if (stage === 'exception') {
							throw new Error('Device disconnected');
						}
						if (stage === 'reboot') {
							return { success: false, error: 'Assemblies were deployed, but the device reboot could not be confirmed. Press RESET.' };
						}
						return { success: false, error: 'Native library mismatch' };
					};
					NanoBridge.prototype.terminate = async () => { terminated = true; };

					const error = await deployPreviewAssemblies('/app/bin/Debug', '/dev/board', {
						appendLine: line => lines.push(line)
					});
					assert.ok(error);
					assert.ok(lines.includes('Runtime diagnostic'));
					assert.ok(lines.includes(`Deployment failed: ${error}`));
					assert.strictEqual(lines.some(line => line.startsWith('Preview assembly deployment succeeded.')), false);
					assert.strictEqual(terminated, true);
					assert.strictEqual(deployed, stage === 'deploy' || stage === 'reboot' || stage === 'exception');
					if (stage === 'deploy') {
						assert.strictEqual(error, 'Native library mismatch');
					}
					if (stage === 'exception') {
						assert.strictEqual(error, 'Device disconnected');
					}
					if (stage === 'reboot') {
						assert.match(error || '', /reboot could not be confirmed.*RESET/);
					}
				}
			} finally {
				NanoBridge.prototype.initialize = originalInitialize;
				NanoBridge.prototype.connect = originalConnect;
				NanoBridge.prototype.deployWithResult = originalDeploy;
				NanoBridge.prototype.terminate = originalTerminate;
			}
		});

	test('Enables internal deployment diagnostics only when explicitly requested', async () => {
		const originalInitialize = NanoBridge.prototype.initialize;
		const originalConnect = NanoBridge.prototype.connect;
		const originalDeploy = NanoBridge.prototype.deployWithResult;
		const originalTerminate = NanoBridge.prototype.terminate;
		NanoBridge.prototype.initialize = async function (_device, _verbose, verbosity) {
			Reflect.set(this, '_verbosity', verbosity);
			Reflect.get(this, 'log').call(this, 'Sending: internal IPC message');
			return true;
		};
		NanoBridge.prototype.connect = async () => true;
		NanoBridge.prototype.deployWithResult = async function () {
			this.emit('output', '[Deploy] Writing assemblies\n');
			this.emit('output', '[nF-Debug:ERR] Device diagnostic\n', 'stderr');
			return { success: true };
		};
		NanoBridge.prototype.terminate = async () => {};
		try {
			for (const verbosity of ['none', 'debug']) {
				const lines: string[] = [];
				await deployPreviewAssemblies('app', 'COM3', { appendLine: line => lines.push(line) }, verbosity);
				assert.strictEqual(lines.some(line => line.includes('internal IPC')), verbosity === 'debug');
				assert.ok(lines.includes('[Deploy] Writing assemblies'));
				assert.ok(lines.includes('[nF-Debug:ERR] Device diagnostic'));
			}
		} finally {
			NanoBridge.prototype.initialize = originalInitialize;
			NanoBridge.prototype.connect = originalConnect;
			NanoBridge.prototype.deployWithResult = originalDeploy;
			NanoBridge.prototype.terminate = originalTerminate;
		}
	});

	test('Preserves split UTF-8 characters in captured and streamed build output', async () => {
		const originalSpawnProcess = Executor.spawnProcess;
		const child = new ChildProcess();
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		Object.defineProperties(child, {
			stdout: { value: stdout },
			stderr: { value: stderr }
		});
		Executor.spawnProcess = () => child;
		const chunks: string[] = [];

		try {
			const execution = Executor.runSpawn('build', [], undefined, 'build', {
				append: text => { chunks.push(text); }
			});
			stdout.write(Buffer.from('Building '));
			stdout.write(Buffer.from([0xe2, 0x82]));
			stdout.write(Buffer.from([0xac, 0x0a]));
			stderr.write(Buffer.from('Warning '));
			stderr.write(Buffer.from([0xf0, 0x9f]));
			stderr.write(Buffer.from([0x8c]));
			stderr.write(Buffer.from([0x8d, 0x0a]));
			child.emit('close', 0);

			const result = await execution;
			assert.strictEqual(result.success, true);
			assert.strictEqual(result.stdout, 'Building \u20ac\n');
			assert.strictEqual(result.stderr, 'Warning \ud83c\udf0d\n');
			assert.strictEqual(chunks.join(''), 'Building \u20ac\nWarning \ud83c\udf0d\n');
		} finally {
			Executor.spawnProcess = originalSpawnProcess;
			stdout.destroy();
			stderr.destroy();
		}
	});

	test('Streams build stdout and stderr while preserving a failed exit status', async () => {
		const originalShouldUseWsl = Executor.shouldUseWsl;
		Executor.shouldUseWsl = () => false;
		const chunks: string[] = [];
		try {
			const result = await Executor.runSpawn(process.execPath, [
				'-e',
				'process.stdout.write("Building\\n"); setTimeout(() => { process.stderr.write("Build error\\n"); process.exit(1); }, 50);'
			], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }, 'build', {
				append: text => { chunks.push(text); }
			});
			assert.strictEqual(result.success, false);
			assert.strictEqual(result.exitCode, 1);
			assert.strictEqual(result.stdout, 'Building\n');
			assert.strictEqual(result.stderr, 'Build error\n');
			assert.strictEqual(chunks.join(''), 'Building\nBuild error\n');
		} finally {
			Executor.shouldUseWsl = originalShouldUseWsl;
		}
	});

	test('Preserves shell command chaining and native failure statuses without terminal shell integration', async () => {
		const originalCreateTerminal = vscode.window.createTerminal;
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalPlatform = os.platform;
		const originalRunSpawn = Executor.runSpawn;
		const terminal = originalCreateTerminal('nanoFramework fallback test');
		const proxy = new Proxy(terminal, {
			get: (target, property) => property === 'shellIntegration'
				? { executeCommand: () => { throw new Error('Shell integration unavailable'); } }
				: Reflect.get(target, property)
		});
		Reflect.set(vscode.window, 'createTerminal', () => proxy);
		Executor.shouldUseWsl = () => false;
		os.platform = () => 'darwin';
		try {
			const result = await Executor.runInTerminalAndWait(
				"printf 'Build output\\n' && printf 'Deployment error\\n' >&2 && false",
				'nf-fallback-test',
				'build');
			assert.strictEqual(result.success, false);
			assert.strictEqual(result.status, 'failure');
			assert.strictEqual(result.exitCode, 1);
			assert.strictEqual(result.stdout, 'Build output\n');
			assert.strictEqual(result.stderr, 'Deployment error\n');

			os.platform = () => 'win32';
			Executor.runSpawn = (command, args, options, kind, output) => {
				assert.strictEqual(command, 'powershell.exe');
				return originalRunSpawn.call(Executor, process.platform === 'win32' ? command : 'pwsh', args, {
					...options,
					env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
				}, kind, output);
			};
			const node = `& '${process.execPath.replace(/'/g, "''")}' -e`;
			for (const scenario of [
				{ command: 'nf_missing_deploy_tool', exitCode: 1 },
				{ command: `${node} 'process.exit(0)'; nf_missing_deploy_tool`, exitCode: 1 },
				{ command: `${node} 'process.exit(7)'`, exitCode: 7 },
				{ command: `${node} 'process.exit(0)'`, exitCode: 0 }
			]) {
				const result = await Executor.runInTerminalAndWait(scenario.command, 'nf-fallback-test', 'deployment');
				assert.strictEqual(result.exitCode, scenario.exitCode, result.stderr || scenario.command);
				assert.strictEqual(result.success, scenario.exitCode === 0);
				if (scenario.command.includes('nf_missing_deploy_tool')) {
					assert.ok(result.stderr?.includes('nf_missing_deploy_tool'));
				}
			}
		} finally {
			vscode.window.createTerminal = originalCreateTerminal;
			Executor.shouldUseWsl = originalShouldUseWsl;
			os.platform = originalPlatform;
			Executor.runSpawn = originalRunSpawn;
			Executor.onDidCloseTerminal(proxy);
			terminal.dispose();
		}
	});

	test('Preserves apostrophes in WSL fallback path arguments and shell chaining', async () => {
		const originalCreateTerminal = vscode.window.createTerminal;
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalSpawnProcess = Executor.spawnProcess;
		const terminal = originalCreateTerminal('nanoFramework WSL fallback test');
		const proxy = new Proxy(terminal, {
			get: (target, property) => property === 'shellIntegration'
				? { executeCommand: () => { throw new Error('Shell integration unavailable'); } }
				: Reflect.get(target, property)
		});
		Reflect.set(vscode.window, 'createTerminal', () => proxy);
		Executor.shouldUseWsl = () => true;
		Executor.spawnProcess = (command, args, options, kind) => {
			const invocation = Reflect.get(Executor, 'getInvocation').call(Executor, command, args, '/', kind);
			assert.strictEqual(invocation.command, 'wsl.exe');
			assert.deepStrictEqual(invocation.args.slice(0, 3), ['--', 'bash', '-lc']);
			Executor.shouldUseWsl = () => false;
			try {
				return originalSpawnProcess.call(Executor, 'bash', invocation.args.slice(2), options, kind);
			} finally {
				Executor.shouldUseWsl = () => true;
			}
		};
		try {
			const result = await Executor.runInTerminalAndWait(
				`printf '%s\\n' "C:\\Repos\\O'Brien App\\bin\\Debug\\filedeployment.json" && printf 'content diagnostic\\n' >&2 && false`,
				'nf-wsl-fallback-test', 'deployment');
			assert.strictEqual(result.stdout, "/mnt/c/Repos/O'Brien App/bin/Debug/filedeployment.json\n");
			assert.strictEqual(result.stderr, 'content diagnostic\n');
			assert.strictEqual(result.exitCode, 1);
		} finally {
			vscode.window.createTerminal = originalCreateTerminal;
			Executor.shouldUseWsl = originalShouldUseWsl;
			Executor.spawnProcess = originalSpawnProcess;
			Executor.onDidCloseTerminal(proxy);
			terminal.dispose();
		}
	});

	test('Cancels superseded terminal commands after shell integration waits and before fallback dispatch', async () => {
		const originalCreateTerminal = vscode.window.createTerminal;
		const originalChange = vscode.window.onDidChangeTerminalShellIntegration;
		const originalRunSpawn = Executor.runSpawn;
		const terminal = originalCreateTerminal('nanoFramework dispatch cancellation test');
		const changed = new vscode.EventEmitter<vscode.TerminalShellIntegrationChangeEvent>();
		let current = true;
		let executions = 0;
		let fallback = false;
		const integration: vscode.TerminalShellIntegration = {
			cwd: undefined,
			executeCommand: () => {
				executions++;
				current = false;
				throw new Error('Shell integration unavailable');
			}
		};
		const proxy = new Proxy(terminal, {
			get: (target, property) => property === 'shellIntegration'
				? (fallback ? integration : undefined)
				: Reflect.get(target, property)
		});
		Reflect.set(vscode.window, 'createTerminal', () => proxy);
		Reflect.set(vscode.window, 'onDidChangeTerminalShellIntegration', changed.event);
		Executor.runSpawn = async () => { throw new Error('Superseded command must not spawn.'); };
		try {
			for (fallback of [false, true]) {
				current = true;
				const command = Executor.runInTerminalAndWait('nanoff deploy', 'nf-dispatch-cancel-test', 'deployment', () => current);
				if (!fallback) {
					current = false;
					changed.fire({ terminal: proxy, shellIntegration: integration });
				}
				const result = await command;
				assert.strictEqual(result.success, false);
				assert.strictEqual(result.stderr, 'Deploy cancelled - a newer deploy was started.');
			}
			assert.strictEqual(executions, 1, 'Only the current command may attempt shell execution.');
		} finally {
			vscode.window.createTerminal = originalCreateTerminal;
			Reflect.set(vscode.window, 'onDidChangeTerminalShellIntegration', originalChange);
			Executor.runSpawn = originalRunSpawn;
			Executor.onDidCloseTerminal(proxy);
			changed.dispose();
			terminal.dispose();
		}
	});

	test('Preserves literal content manifest arguments in Bash and hidden execution', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), "nf-Lab$Data-O'Brien-"));
		const project = createFamilyProject(directory, 'App', '2.0.0-preview.125');
		const projectDir = path.dirname(project);
		fs.writeFileSync(project, '<Project><Content Include="data.txt"><CopyToOutputDirectory>Always</CopyToOutputDirectory></Content></Project>');
		fs.writeFileSync(path.join(projectDir, 'data.txt'), 'content');
		const originalPlatform = os.platform;
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalRunSpawn = Executor.runSpawn;
		const originalTerminal = Executor.runInTerminalAndWait;
		let expectedPath = '';
		os.platform = () => 'darwin';
		Executor.shouldUseWsl = () => false;
		Executor.runInTerminalAndWait = async command => {
			const shouldUseWsl = Executor.shouldUseWsl;
			Executor.shouldUseWsl = () => false;
			try {
				const result = await originalRunSpawn.call(Executor, 'bash', ['-lc', command.replace(/^nanoff /, "printf '%s\\n' ")]);
				assert.strictEqual(result.stdout?.trim().split('\n').pop(), expectedPath);
				return { ...result, status: result.success ? 'success' : 'failure' };
			} finally {
				Executor.shouldUseWsl = shouldUseWsl;
			}
		};
		try {
			for (const version of [2, 3]) {
				for (const wsl of [false, true]) {
					Executor.shouldUseWsl = () => wsl;
					expectedPath = wsl ? toWslPathArgument(path.join(directory, 'filedeployment.json')) : path.join(directory, 'filedeployment.json');
					const error = await deployContentFiles(path.join(directory, 'App.sln'), 'Debug', 'COM3', projectDir, true, undefined, undefined, {
						detectNanoffVersion: async () => version
					});
					assert.strictEqual(error, null);
				}
				Executor.runSpawn = async (command, args) => {
					assert.strictEqual(command, 'nanoff');
					assert.strictEqual(args[args.length - 1], path.join(directory, 'filedeployment.json'));
					return { success: true };
				};
				assert.strictEqual(await deployContentFiles(path.join(directory, 'App.sln'), 'Debug', 'COM3', projectDir, false, undefined, undefined, {
					detectNanoffVersion: async () => version
				}), null);
			}
		} finally {
			os.platform = originalPlatform;
			Executor.shouldUseWsl = originalShouldUseWsl;
			Executor.runSpawn = originalRunSpawn;
			Executor.runInTerminalAndWait = originalTerminal;
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Uses compatible shells with shell integration and reuses terminals created by either execution path', async () => {
		const originalCreateTerminal = vscode.window.createTerminal;
		const originalEndExecution = vscode.window.onDidEndTerminalShellExecution;
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalPlatform = os.platform;
		const originalRunSpawn = Executor.runSpawn;
		const terminal = originalCreateTerminal('nanoFramework compatible shell test');
		const ended = new vscode.EventEmitter<vscode.TerminalShellExecutionEndEvent>();
		const created: Array<vscode.TerminalOptions | string> = [];
		const executed: string[] = [];
		const integration: vscode.TerminalShellIntegration = {
			cwd: undefined,
			executeCommand: (command: string) => {
				executed.push(command);
				const execution: vscode.TerminalShellExecution = {
					commandLine: {
						value: command,
						confidence: vscode.TerminalShellExecutionCommandLineConfidence.High,
						isTrusted: true
					},
					cwd: undefined,
					read: async function* () { yield command; }
				};
				setTimeout(() => ended.fire({ terminal: proxy, shellIntegration: integration, execution, exitCode: 0 }), 0);
				return execution;
			}
		};
		const proxy = new Proxy(terminal, {
			get: (target, property) => property === 'shellIntegration'
				? integration
				: property === 'sendText'
					? (command: string) => { executed.push(command); }
					: Reflect.get(target, property)
		});
		Reflect.set(vscode.window, 'createTerminal', (options: vscode.TerminalOptions | string) => {
			created.push(options);
			return proxy;
		});
		Reflect.set(vscode.window, 'onDidEndTerminalShellExecution', ended.event);
		Executor.runSpawn = async () => { throw new Error('Shell integration should not fall back to a captured process.'); };
		try {
			for (const awaitedFirst of [false, true]) {
				for (const scenario of [
					{ platform: 'win32' as const, wsl: false, shell: 'powershell.exe' },
					{ platform: 'darwin' as const, wsl: false, shell: 'bash' },
					{ platform: 'win32' as const, wsl: true, shell: 'wsl.exe' }
				]) {
					os.platform = () => scenario.platform;
					Executor.shouldUseWsl = () => scenario.wsl;
					created.length = 0;
					executed.length = 0;
					const command = scenario.shell === 'powershell.exe'
						? "$path = 'Preview build'; Write-Output $path"
						: 'printf Preview';
					if (!awaitedFirst) {
						Executor.runInTerminal(command, 'nf-compatible-shell-test', 'build');
					}
					for (let attempt = 0; attempt < 2; attempt++) {
						const result = await Executor.runInTerminalAndWait(command, 'nf-compatible-shell-test', 'build');
						assert.strictEqual(result.status, 'success');
					}
					assert.deepStrictEqual(created, [{
						name: scenario.wsl ? 'nf-compatible-shell-test build (WSL)' : 'nf-compatible-shell-test',
						shellPath: scenario.shell
					}]);
					assert.strictEqual(executed.length, awaitedFirst ? 2 : 3);
					assert.ok(executed.every(value => value.includes(command)));
					Executor.onDidCloseTerminal(proxy);
				}
			}
		} finally {
			vscode.window.createTerminal = originalCreateTerminal;
			Reflect.set(vscode.window, 'onDidEndTerminalShellExecution', originalEndExecution);
			Executor.shouldUseWsl = originalShouldUseWsl;
			os.platform = originalPlatform;
			Executor.runSpawn = originalRunSpawn;
			Executor.onDidCloseTerminal(proxy);
			ended.dispose();
			terminal.dispose();
		}
	});

	test('Stops superseded content deployments after asynchronous nanoff version detection', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-content-deploy-cancel-'));
		const project = createFamilyProject(directory, 'App', '2.0.0-preview.125');
		const projectDir = path.dirname(project);
		fs.writeFileSync(project, '<Project><Content Include="data.txt"><CopyToOutputDirectory>Always</CopyToOutputDirectory></Content></Project>');
		fs.writeFileSync(path.join(projectDir, 'data.txt'), 'content');
		const originalRunSpawn = Executor.runSpawn;
		const originalRunInTerminalAndWait = Executor.runInTerminalAndWait;
		const hiddenCommands: string[] = [];
		const visibleCommands: string[] = [];
		Executor.runSpawn = async command => {
			hiddenCommands.push(command);
			return { success: true, exitCode: 0 };
		};
		Executor.runInTerminalAndWait = async command => {
			visibleCommands.push(command);
			return { success: true, status: 'success', exitCode: 0 };
		};
		try {
			for (const visible of [true, false]) {
				let isCurrent = true;
				let releaseDetection!: (version: number) => void;
				let detectionStarted!: () => void;
				const started = new Promise<void>(resolve => { detectionStarted = resolve; });
				const detection = new Promise<number>(resolve => { releaseDetection = resolve; });
				const deployment = deployContentFiles(path.join(directory, 'App.sln'), 'Debug', 'COM3', projectDir, visible, undefined, () => isCurrent, {
					detectNanoffVersion: () => { detectionStarted(); return detection; }
				});
				await started;
				isCurrent = false;
				releaseDetection(3);
				assert.match(await deployment || '', /cancelled.*newer deploy/);
			}
			assert.deepStrictEqual(hiddenCommands, []);
			assert.deepStrictEqual(visibleCommands, []);
			assert.strictEqual(await deployContentFiles(path.join(directory, 'App.sln'), 'Debug', 'COM3', projectDir, true, undefined, () => true, {
				detectNanoffVersion: async () => 3
			}), null);
			assert.strictEqual(visibleCommands.length, 1);
		} finally {
			Executor.runSpawn = originalRunSpawn;
			Executor.runInTerminalAndWait = originalRunInTerminalAndWait;
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Retains captured content deployment output on success and failure without shell integration', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-content-deploy-output-'));
		const project = createFamilyProject(directory, 'App', '2.0.0-preview.125');
		const projectDir = path.dirname(project);
		fs.writeFileSync(project, '<Project><Content Include="data.txt"><CopyToOutputDirectory>Always</CopyToOutputDirectory></Content></Project>');
		fs.writeFileSync(path.join(projectDir, 'data.txt'), 'content');
		const originalRunHidden = Executor.runHidden;
		const originalRunInTerminalAndWait = Executor.runInTerminalAndWait;
		Executor.runHidden = async () => ({ success: true, stdout: 'nanoff 3.0.0', exitCode: 0 });
		try {
			for (const scenario of [
				{ success: true, stdout: 'Content deployed', stderr: '' },
				{ success: false, stdout: 'Content deployment diagnostic', stderr: '' },
				{ success: false, stdout: '', stderr: 'Device rejected content' }
			]) {
				const lines: string[] = [];
				Executor.runInTerminalAndWait = async () => ({
					...scenario,
					status: scenario.success ? 'success' : 'failure',
					exitCode: scenario.success ? 0 : 1
				});
				const error = await deployContentFiles(path.join(directory, 'App.sln'), 'Debug', 'COM3', projectDir, true, {
					appendLine: line => lines.push(line)
				});
				assert.strictEqual(error === null, scenario.success);
				if (scenario.stdout) {
					assert.ok(lines.includes(scenario.stdout));
				}
				if (scenario.stderr) {
					assert.ok(lines.includes(scenario.stderr));
					assert.strictEqual(error, scenario.stderr);
				}
			}
		} finally {
			Executor.runHidden = originalRunHidden;
			Executor.runInTerminalAndWait = originalRunInTerminalAndWait;
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Reuses the interactive terminal for Preview builds and deployments and stops on failure', async () => {
		const settings = vscode.workspace.getConfiguration('nanoFramework');
		const originalStartupSetting = settings.inspect<boolean>('deployment.startAfterDeploy')?.globalValue;
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-build-deploy-output-'));
		const project = createFamilyProject(directory, 'PreviewApp', '2.0.0-preview.30');
		const assemblies = path.join(path.dirname(project), 'bin', 'Debug');
		fs.mkdirSync(path.join(directory, 'nanoFramework', 'v2.0'), { recursive: true });
		const originalShowTerminal = Executor.shouldShowTerminal;
		const originalShouldUseWsl = Executor.shouldUseWsl;
		const originalPlatform = os.platform;
		const originalRunInTerminalAndWait = Executor.runInTerminalAndWait;
		const originalCreateTerminal = vscode.window.createTerminal;
		const terminals: vscode.Terminal[] = [];
		const commands: Array<{ command: string; kind: ExecutionKind }> = [];
		let buildSucceeded = true;
		let deploySucceeded = true;
		Executor.shouldShowTerminal = () => true;
		Executor.shouldUseWsl = () => false;
		os.platform = () => 'darwin';
		Reflect.set(vscode.window, 'createTerminal', (options: vscode.TerminalOptions | string) => {
			assert.ok(typeof options === 'string' || !('pty' in options));
			const terminal = typeof options === 'string'
				? originalCreateTerminal(options)
				: originalCreateTerminal(options);
			terminals.push(terminal);
			return terminal;
		});
		Executor.runInTerminalAndWait = async (command, terminal, kind = 'tooling') => {
			commands.push({ command, kind });
			Executor.runInTerminal('', terminal, kind);
			if (kind === 'build') {
				fs.mkdirSync(assemblies, { recursive: true });
				fs.writeFileSync(path.join(assemblies, 'App.pe'), 'NFMRK2');
			}
			const success = kind === 'build' ? buildSucceeded : deploySucceeded;
			return { success, status: success ? 'success' : 'failure', exitCode: success ? 0 : 1 };
		};

		try {
			for (const scenario of [
				{ build: true, deploy: true, start: true },
				{ build: true, deploy: true, start: false },
				{ build: false, deploy: true, start: false },
				{ build: true, deploy: false, start: true }
			]) {
				await settings.update('deployment.startAfterDeploy', scenario.start, vscode.ConfigurationTarget.Global);
				commands.length = 0;
				buildSucceeded = scenario.build;
				deploySucceeded = scenario.deploy;
				await Dotnet.deploy(project, 'COM3', directory, 'Debug');
				assert.deepStrictEqual(commands.map(call => call.kind), scenario.build ? ['build', 'deployment'] : ['build']);
				if (scenario.build) {
					assert.ok(commands[1].command.includes("'--deploy'"));
					assert.ok(commands[1].command.includes("'COM3'"));
					assert.ok(commands[1].command.includes('nanoFramework.Tools.DebugBridge.dll'));
					assert.ok(commands[1].command.endsWith(`'${scenario.start}'`));
				}
			}
			assert.strictEqual(terminals.length, 1);
		} finally {
			await settings.update('deployment.startAfterDeploy', originalStartupSetting, vscode.ConfigurationTarget.Global);
			Executor.shouldShowTerminal = originalShowTerminal;
			Executor.shouldUseWsl = originalShouldUseWsl;
			os.platform = originalPlatform;
			Executor.runInTerminalAndWait = originalRunInTerminalAndWait;
			vscode.window.createTerminal = originalCreateTerminal;
			terminals.forEach(terminal => {
				Executor.onDidCloseTerminal(terminal);
				terminal.dispose();
			});
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Starts Preview applications only after successful content deployment in visible and hidden modes', async () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-preview-content-start-'));
		const project = createFamilyProject(directory, 'App', '2.0.0-preview.125');
		const projectDir = path.dirname(project);
		fs.writeFileSync(path.join(projectDir, 'config.json'), '{}');
		const settings = vscode.workspace.getConfiguration('nanoFramework');
		const originalSetting = settings.inspect<boolean>('deployment.startAfterDeploy')?.globalValue;
		const originalInitialize = NanoBridge.prototype.initialize;
		const originalConnect = NanoBridge.prototype.connect;
		const originalDeploy = NanoBridge.prototype.deployWithResult;
		const originalResume = NanoBridge.prototype.resumeDeployment;
		const originalTerminate = NanoBridge.prototype.terminate;
		const originalRunHidden = Executor.runHidden;
		const originalRunSpawn = Executor.runSpawn;
		const originalTerminal = Executor.runInTerminalAndWait;
		const events: string[] = [];
		let connected = false;
		let current = true;
		let failure = '';
		NanoBridge.prototype.initialize = async () => {
			await Promise.resolve();
			if (failure === 'cancel-assembly-initialize' || (events.includes('content') && failure === 'cancel-initialize')) {
				current = false;
			}
			return true;
		};
		NanoBridge.prototype.connect = async () => {
			await Promise.resolve();
			connected = true;
			if (failure === 'cancel-assembly-connect' || (events.includes('content') && failure === 'cancel-connect')) {
				current = false;
			}
			return true;
		};
		NanoBridge.prototype.terminate = async () => { connected = false; };
		const deploy = (start: boolean | undefined) => {
			events.push(start ? 'deploy:started' : 'deploy:waiting');
			if (failure === 'missing-content') {
				fs.unlinkSync(path.join(projectDir, 'config.json'));
			}
			return { success: failure !== 'assemblies', error: failure === 'assemblies' ? 'Assembly upload failed' : undefined };
		};
		const resume = () => {
			events.push('resume');
			return { success: failure !== 'resume', error: failure === 'resume' ? 'Resume rejected' : undefined };
		};
		const content = () => {
			assert.strictEqual(connected, false, 'Release the bridge serial connection before starting nanoff.');
			events.push('content');
			current = failure !== 'cancel';
			return { success: failure !== 'content', stderr: failure === 'content' ? 'Content upload failed' : undefined };
		};
		NanoBridge.prototype.deployWithResult = async (_path, _reboot, start) => deploy(start);
		NanoBridge.prototype.resumeDeployment = async () => resume();
		Executor.runHidden = async () => ({ success: true, stdout: 'nanoff 3.0.0' });
		Executor.runSpawn = async () => content();
		Executor.runInTerminalAndWait = async (command, _terminal, _kind, isCurrent) => {
			if ((command.includes("'--deploy'") && failure === 'cancel-assembly-terminal')
				|| (command.includes("'--resume'") && failure === 'cancel-resume-terminal')
				|| (command.startsWith('nanoff') && failure === 'cancel-content-terminal')) {
				current = false;
				assert.strictEqual(isCurrent?.(), false);
				return { success: false, status: 'failure', stderr: 'Deploy cancelled - a newer deploy was started.' };
			}
			const result = command.includes("'--deploy'")
				? deploy(command.endsWith("'true'"))
				: command.includes("'--resume'") ? resume() : content();
			return { ...result, status: result.success ? 'success' : 'failure', exitCode: result.success ? 0 : 1 };
		};
		try {
			for (const visible of [false, true]) {
				for (const scenario of [
					{ content: true, start: true, failure: '', events: ['deploy:waiting', 'content', 'resume'] },
					{ content: true, start: false, failure: '', events: ['deploy:waiting', 'content'] },
					{ content: false, start: true, failure: '', events: ['deploy:started'] },
					{ content: false, start: false, failure: '', events: ['deploy:waiting'] },
					{ content: true, start: true, failure: 'assemblies', events: ['deploy:waiting'] },
					{ content: true, start: true, failure: 'manifest', events: ['deploy:waiting'] },
					{ content: true, start: true, failure: 'missing-content', events: ['deploy:waiting'] },
					{ content: true, start: true, failure: 'content', events: ['deploy:waiting', 'content'] },
					{ content: true, start: true, failure: 'resume', events: ['deploy:waiting', 'content', 'resume'] },
					{ content: true, start: true, failure: 'cancel', events: ['deploy:waiting', 'content'] },
					...visible ? [
						{ content: true, start: true, failure: 'cancel-assembly-terminal', events: [] },
						{ content: true, start: true, failure: 'cancel-resume-terminal', events: ['deploy:waiting', 'content'] },
						{ content: true, start: true, failure: 'cancel-content-terminal', events: ['deploy:waiting'] }
					] : [
						{ content: true, start: true, failure: 'cancel-assembly-initialize', events: [] },
						{ content: true, start: true, failure: 'cancel-assembly-connect', events: [] },
						{ content: true, start: true, failure: 'cancel-initialize', events: ['deploy:waiting', 'content'] },
						{ content: true, start: true, failure: 'cancel-connect', events: ['deploy:waiting', 'content'] }
					]
				]) {
					await settings.update('deployment.startAfterDeploy', scenario.start, vscode.ConfigurationTarget.Global);
					fs.writeFileSync(project, scenario.content
						? '<Project><Content Include="config.json"><CopyToOutputDirectory>Always</CopyToOutputDirectory></Content></Project>'
						: '<Project />');
					events.length = 0;
					current = true;
					failure = scenario.failure;
					fs.writeFileSync(path.join(projectDir, 'config.json'), '{}');
					const manifestPath = path.join(directory, 'filedeployment.json');
					fs.rmSync(manifestPath, { recursive: true, force: true });
					if (failure === 'manifest') {
						fs.mkdirSync(manifestPath);
					}
					const error = await deployPreviewProject(path.join(projectDir, 'bin', 'Debug'), 'COM3',
						path.join(directory, 'App.sln'), 'Debug', projectDir, visible, { appendLine: () => {} }, () => current);
					assert.deepStrictEqual(events, scenario.events, `visible=${visible}, failure=${failure}`);
					assert.strictEqual(error === null, failure === '', error || '');
					assert.strictEqual(connected, false, 'Release the bridge after deployment or cancellation.');
					if (failure === 'manifest') {
						assert.match(error || '', /Error writing file deployment JSON/);
					} else if (failure === 'missing-content') {
						assert.match(error || '', /Content file no longer available/);
					} else if (failure.startsWith('cancel')) {
						assert.strictEqual(error, 'Deploy cancelled - a newer deploy was started.');
					}
				}
			}
		} finally {
			await settings.update('deployment.startAfterDeploy', originalSetting, vscode.ConfigurationTarget.Global);
			NanoBridge.prototype.initialize = originalInitialize;
			NanoBridge.prototype.connect = originalConnect;
			NanoBridge.prototype.deployWithResult = originalDeploy;
			NanoBridge.prototype.resumeDeployment = originalResume;
			NanoBridge.prototype.terminate = originalTerminate;
			Executor.runHidden = originalRunHidden;
			Executor.runSpawn = originalRunSpawn;
			Executor.runInTerminalAndWait = originalTerminal;
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Uses only enabled dotnet NuGet sources with a default fallback', () => {
		const defaultSource = 'https://api.nuget.org/v3/index.json';
		const configuredSources = [
			'E https://packages.example.test/v3/index.json',
			'D https://disabled.example.test/v3/index.json',
			'E https://mirror.example.test/v3/index.json',
			'EM C:\\Program Files (x86)\\Microsoft SDKs\\NuGetPackages\\',
			'DM C:\\Program Files (x86)\\DisabledPackages\\'
		].join('\r\n');

		assert.deepStrictEqual(selectNugetSources(configuredSources, defaultSource), [
			'https://packages.example.test/v3/index.json',
			'https://mirror.example.test/v3/index.json',
			'C:\\Program Files (x86)\\Microsoft SDKs\\NuGetPackages\\'
		]);
		assert.deepStrictEqual(
			selectNugetSources('D https://disabled.example.test/v3/index.json', defaultSource),
			[defaultSource]
		);
		assert.deepStrictEqual(selectNugetSources('', defaultSource), [defaultSource]);
	});

	test('Uses distinct stable and Preview template package families', () => {
		assert.deepStrictEqual(getTemplatePackages(templateRoot, 1, 'unitTest'), [
			{ id: 'nanoFramework.CoreLibrary', version: '1.17.11' },
			{ id: 'nanoFramework.TestFramework', version: '3.0.77' }
		]);
		assert.deepStrictEqual(getTemplatePackages(templateRoot, 2, 'unitTest'), [
			{ id: 'nanoFramework.CoreLibrary', version: '2.0.0-preview.125' },
			{ id: 'nanoFramework.TestFramework', version: '4.0.0-preview.74' }
		]);
	});

	test('Parses template packages with reordered and extra attributes', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-template-packages-'));
		const templateDirectory = path.join(
			directory,
			'projectTemplates',
			'v2',
			'CS.TestApplication-vs2022'
		);
		fs.mkdirSync(templateDirectory, { recursive: true });
		fs.writeFileSync(
			path.join(templateDirectory, 'CS.TestApplication-vs2022.vstemplate'),
			'<package version="4.0.0-preview.45" source="extension" id="nanoFramework.TestFramework" />',
			'utf8'
		);

		try {
			assert.deepStrictEqual(getTemplatePackages(directory, 2, 'unitTest'), [
				{ id: 'nanoFramework.TestFramework', version: '4.0.0-preview.45' }
			]);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Rejects a project template without the CSharp targets import', () => {
		const addTemplatePackages = Reflect.get(NfProject, 'AddTemplatePackages') as (
			project: string,
			packages: { id: string; version: string }[],
			family: 1 | 2
		) => string;
		const packages = [{ id: 'nanoFramework.CoreLibrary', version: '1.17.11' }];

		assert.throws(
			() => addTemplatePackages('<Project />', packages, 1),
			/NFProjectSystem\.CSharp\.targets import/
		);

		const project = addTemplatePackages(
			'<Project>\r\n  <Import Project="$(NanoFrameworkProjectSystemPath)NFProjectSystem.CSharp.targets" />\r\n</Project>',
			packages,
			1
		);
		assert.match(project, /nanoFramework\.CoreLibrary\.1\.17\.11\\lib\\mscorlib\.dll/);
		assert.match(project, /<None Include="packages\.config" \/>/);
	});

	test('Resolves the selected project family in a mixed-family solution', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-mixed-family-'));
		const solutionPath = path.join(directory, 'Mixed.sln');
		const stableProject = createFamilyProject(directory, 'StableApp', '1.17.11');
		const previewProject = createFamilyProject(path.join(directory, 'src'), 'PreviewApp', '2.0.0-preview.30');
		fs.writeFileSync(solutionPath, [
			`Project("{11A8DD76-328B-46DF-9F39-F559912D0360}") = "StableApp", "${path.relative(directory, stableProject)}", "{00000000-0000-0000-0000-000000000001}"`,
			'EndProject',
			`Project("{11A8DD76-328B-46DF-9F39-F559912D0360}") = "PreviewApp", "${path.relative(directory, previewProject)}", "{00000000-0000-0000-0000-000000000002}"`,
			'EndProject'
		].join('\r\n'), 'utf8');

		try {
			assert.strictEqual(getProjectFamily(stableProject), 1);
			assert.strictEqual(getProjectFamily(previewProject), 2);
			assert.throws(() => getProjectFamily(solutionPath), /cannot mix nanoFramework v1 and v2/i);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Resolves a nested Preview project from solution entries', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-nested-family-'));
		const solutionPath = path.join(directory, 'Preview.sln');
		const previewProject = createFamilyProject(path.join(directory, 'src', 'apps'), 'PreviewApp', '2.0.0-preview.30');
		fs.writeFileSync(
			solutionPath,
			`Project("{11A8DD76-328B-46DF-9F39-F559912D0360}") = "PreviewApp", "${path.relative(directory, previewProject)}", "{00000000-0000-0000-0000-000000000003}"\r\nEndProject`,
			'utf8'
		);

		try {
			assert.strictEqual(getProjectFamily(solutionPath), 2);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Selects the preview metadata task on macOS, Linux, and WSL only for v2', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-preview-build-'));
		const stableProject = createFamilyProject(directory, 'StableApp', '1.17.11');
		const previewProject = createFamilyProject(directory, 'PreviewApp', '2.0.0-preview.63');
		const sdkPath = path.join(directory, 'v2.0');
		const expectedPath = path.join(sdkPath, 'mdp', 'net8.0').replace(/\\/g, '/');
		const originalPlatform = os.platform;
		const originalShouldUseWsl = Executor.shouldUseWsl;

		try {
			for (const platform of ['darwin', 'linux', 'win32'] as const) {
				os.platform = () => platform;
				for (const useWsl of platform === 'win32' ? [false, true] : [false]) {
					Executor.shouldUseWsl = kind => useWsl && kind === 'build';
					assert.strictEqual(
						getPreviewMetadataTaskPath(previewProject, sdkPath),
						platform === 'win32' && !useWsl ? undefined : expectedPath,
						`${platform}, WSL=${useWsl}`
					);
					assert.strictEqual(getPreviewMetadataTaskPath(stableProject, sdkPath), undefined);
				}
			}
		} finally {
			os.platform = originalPlatform;
			Executor.shouldUseWsl = originalShouldUseWsl;
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Rejects an invalid nanoFramework project build target', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-invalid-project-'));
		const projectPath = path.join(directory, 'Invalid.nfproj');
		fs.writeFileSync(projectPath, '<Project />', 'utf8');

		try {
			assert.match(validateNanoFrameworkBuildTarget(projectPath) || '', /project is not valid/i);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Cleans platform-qualified intermediates for v1 and v2 without touching other configurations or projects', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-clean-project-'));
		const projects = [
			createFamilyProject(directory, 'StableApp', '1.17.11'),
			createFamilyProject(directory, 'PreviewApp', '2.0.0-preview.63')
		];
		const outputFolders = [
			['bin'],
			['obj'],
			['obj', 'Any CPU']
		];

		try {
			for (const project of projects) {
				const projectDir = path.dirname(project);
				for (const configuration of ['Debug', 'Release']) {
					for (const folders of outputFolders) {
						const outputDir = path.join(projectDir, ...folders, configuration);
						fs.mkdirSync(outputDir, { recursive: true });
						fs.writeFileSync(path.join(outputDir, 'App.pe'), 'stale build output');
					}
				}
				fs.writeFileSync(path.join(projectDir, 'obj', 'restore.cache'), 'shared restore state');
			}

			for (const [index, project] of projects.entries()) {
				const configuration = index === 0 ? 'Debug' : 'Release';
				const otherConfiguration = index === 0 ? 'Release' : 'Debug';
				const projectDir = path.dirname(project);
				const otherProjectDir = path.dirname(projects[1 - index]);
				cleanBinFiles(project, configuration);
				cleanBinFiles(project, configuration);

				for (const folders of outputFolders) {
					assert.strictEqual(fs.existsSync(path.join(projectDir, ...folders, configuration)), false);
					assert.strictEqual(
						fs.readFileSync(path.join(projectDir, ...folders, otherConfiguration, 'App.pe'), 'utf8'),
						'stale build output'
					);
					assert.strictEqual(fs.existsSync(path.join(otherProjectDir, ...folders, configuration)), true);
				}
				assert.strictEqual(
					fs.readFileSync(path.join(projectDir, 'obj', 'restore.cache'), 'utf8'),
					'shared restore state'
				);
				assert.strictEqual(fs.existsSync(project), true);
			}
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Cleans platform-qualified intermediates across solution projects while preserving packages', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-clean-solution-'));
		const solutionPath = path.join(directory, 'App.sln');
		const projectPaths = [
			createFamilyProject(directory, 'App', '1.17.11'),
			createFamilyProject(directory, 'Library', '1.17.11')
		];
		const packageDir = path.join(directory, 'packages', 'obj', 'Any CPU', 'Debug');

		try {
			for (const project of projectPaths) {
				const intermediateDir = path.join(path.dirname(project), 'obj', 'Any CPU', 'Debug');
				fs.mkdirSync(intermediateDir, { recursive: true });
				fs.writeFileSync(path.join(intermediateDir, 'App.pe'), 'stale intermediate');
			}
			fs.mkdirSync(packageDir, { recursive: true });
			fs.writeFileSync(path.join(packageDir, 'package.pe'), 'package content');

			cleanBinFiles(solutionPath);

			for (const project of projectPaths) {
				assert.strictEqual(fs.existsSync(path.join(path.dirname(project), 'obj', 'Any CPU', 'Debug')), false);
			}
			assert.strictEqual(fs.readFileSync(path.join(packageDir, 'package.pe'), 'utf8'), 'package content');
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Rejects a solution without a nanoFramework project', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-empty-solution-'));
		const solutionPath = path.join(directory, 'DesktopOnly.sln');
		fs.writeFileSync(
			solutionPath,
			'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Desktop", "Desktop.csproj", "{00000000-0000-0000-0000-000000000004}"',
			'utf8'
		);

		try {
			assert.match(validateNanoFrameworkBuildTarget(solutionPath) || '', /no nanoFramework project was found/i);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Accepts a valid nanoFramework project in an slnx solution', () => {
		const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-valid-slnx-'));
		const solutionPath = path.join(directory, 'App.slnx');
		const projectPath = createFamilyProject(directory, 'App', '1.17.11');
		fs.writeFileSync(solutionPath, '<Solution><Project Path="App/App.nfproj" /></Solution>', 'utf8');

		try {
			assert.strictEqual(validateNanoFrameworkBuildTarget(solutionPath), undefined);
			assert.strictEqual(validateNanoFrameworkBuildTarget(projectPath), undefined);
		} finally {
			fs.rmSync(directory, { recursive: true, force: true });
		}
	});

	test('Migrates project packages between v1 and preview v2', async () => {
		const fixture = createMigrationFixture(true);
		const originalGetVersions = NuGetService.getPackageVersions;
		NuGetService.getPackageVersions = async packageId => packageId === 'nanoFramework.CoreLibrary'
			? ['2.0.0-preview.10', '1.17.11']
			: ['2.0.0-preview.4', '1.4.0'];

		try {
			await NuGetManager.migrateProjectVersion(fixture.projectPath, 2, templateRoot);
			assert.strictEqual(NuGetManager.getProjectVersion(fixture.projectPath), 2);
			let project = fs.readFileSync(fixture.projectPath, 'utf8');
			let packages = fs.readFileSync(fixture.packagesPath, 'utf8');
			assert.match(project, /CoreLibrary\.2\.0\.0-preview\.125\\lib\\netnano1\.0/);
			assert.match(project, /System\.Text\.2\.0\.0-preview\.4\\lib\\netnano1\.0/);
			assert.match(project, /mscorlib, Version=2\.0\.0\.0/);
			assert.doesNotMatch(project, /Version=2\.0\.0-preview/);
			assert.match(project, /TestFramework\.4\.0\.0-preview\.74\\lib\\nanoFramework\.TestFramework\.dll/);
			assert.doesNotMatch(project, /TestFramework\.4\.0\.0-preview\.74\\lib\\netnano1\.0/);
			assert.match(packages, /TestFramework" version="4\.0\.0-preview\.74"/);

			await NuGetManager.migrateProjectVersion(fixture.projectPath, 1, templateRoot);
			assert.strictEqual(NuGetManager.getProjectVersion(fixture.projectPath), 1);
			project = fs.readFileSync(fixture.projectPath, 'utf8');
			packages = fs.readFileSync(fixture.packagesPath, 'utf8');
			assert.match(project, /CoreLibrary\.1\.17\.11/);
			assert.match(project, /System\.Text\.1\.4\.0\\lib\\System\.Text\.dll/);
			assert.doesNotMatch(project, /System\.Text\.1\.4\.0\\lib\\netnano1\.0/);
			assert.match(project, /TestFramework\.3\.0\.77/);
			assert.match(packages, /TestFramework" version="3\.0\.77"/);
		} finally {
			NuGetService.getPackageVersions = originalGetVersions;
			fs.rmSync(fixture.directory, { recursive: true, force: true });
		}
	});

	test('Rolls back migration when a project reference cannot be updated', async () => {
		const fixture = createMigrationFixture(false);
		const originalProject = fs.readFileSync(fixture.projectPath, 'utf8');
		const originalPackages = fs.readFileSync(fixture.packagesPath, 'utf8');
		const originalGetVersions = NuGetService.getPackageVersions;
		NuGetService.getPackageVersions = async () => ['2.0.0-preview.1'];

		try {
			await assert.rejects(NuGetManager.migrateProjectVersion(fixture.projectPath, 2, templateRoot));
			assert.strictEqual(fs.readFileSync(fixture.projectPath, 'utf8'), originalProject);
			assert.strictEqual(fs.readFileSync(fixture.packagesPath, 'utf8'), originalPackages);
		} finally {
			NuGetService.getPackageVersions = originalGetVersions;
			fs.rmSync(fixture.directory, { recursive: true, force: true });
		}
	});

	test('Updates only the selected NuGet package version', async () => {
		const fixture = createMigrationFixture(true);
		const packages = fs.readFileSync(fixture.packagesPath, 'utf8').replace(
			'<packages>',
			'<packages>\n  <package id="nanoFrameworkXSystemYText" version="9.9.9" targetFramework="netnano1.0" />'
		);
		fs.writeFileSync(fixture.packagesPath, packages, 'utf8');

		try {
			await NuGetManager.updatePackageVersion(
				fixture.projectPath,
				'nanoFramework.System.Text',
				'1.5.0'
			);

			const installed = new Map(
				NuGetManager.getInstalledPackages(fixture.projectPath).map(pkg => [pkg.id, pkg.version])
			);
			assert.strictEqual(installed.get('nanoFramework.System.Text'), '1.5.0');
			assert.strictEqual(installed.get('nanoFramework.CoreLibrary'), '1.17.11');
			assert.strictEqual(installed.get('nanoFramework.TestFramework'), '2.1.107');
			assert.strictEqual(installed.get('nanoFrameworkXSystemYText'), '9.9.9');

			const project = fs.readFileSync(fixture.projectPath, 'utf8');
			assert.match(project, /nanoFramework\.System\.Text\.1\.5\.0\\lib\\System\.Text\.dll/);
			assert.match(project, /nanoFramework\.CoreLibrary\.1\.17\.11/);
			assert.match(project, /nanoFramework\.TestFramework\.3\.0\.77/);
		} finally {
			fs.rmSync(fixture.directory, { recursive: true, force: true });
		}
	});
});

function createMigrationFixture(includeSystemTextReference: boolean) {
	const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nf-project-migration-'));
	const projectPath = path.join(directory, 'Migration.nfproj');
	const packagesPath = path.join(directory, 'packages.config');
	const systemTextReference = includeSystemTextReference ? `
    <Reference Include="System.Text, Version=1.4.0.0">
      <HintPath>..\\packages\\nanoFramework.System.Text.1.4.0\\lib\\System.Text.dll</HintPath>
    </Reference>` : '';
	fs.writeFileSync(projectPath, `<Project>
	<PropertyGroup>
		<IsTestProject>true</IsTestProject>
	</PropertyGroup>
  <ItemGroup>
    <Reference Include="mscorlib, Version=1.17.11.0">
      <HintPath>..\\packages\\nanoFramework.CoreLibrary.1.17.11\\lib\\mscorlib.dll</HintPath>
		</Reference>
		<Reference Include="nanoFramework.TestFramework, Version=3.0.77.0">
			<HintPath>..\\packages\\nanoFramework.TestFramework.3.0.77\\lib\\nanoFramework.TestFramework.dll</HintPath>
		</Reference>${systemTextReference}
  </ItemGroup>
</Project>`, 'utf8');
	fs.writeFileSync(packagesPath, `<packages>
  <package id="nanoFramework.CoreLibrary" version="1.17.11" targetFramework="netnano1.0" />
  <package id="nanoFramework.System.Text" version="1.4.0" targetFramework="netnano1.0" />
  <package id="nanoFramework.TestFramework" version="2.1.107" targetFramework="netnano1.0" />
</packages>`, 'utf8');
	return { directory, projectPath, packagesPath };
}

function createFamilyProject(root: string, name: string, coreLibraryVersion: string): string {
	const projectDirectory = path.join(root, name);
	const projectPath = path.join(projectDirectory, `${name}.nfproj`);
	fs.mkdirSync(projectDirectory, { recursive: true });
	fs.writeFileSync(
		projectPath,
		'<Project><Import Project="$(NanoFrameworkProjectSystemPath)NFProjectSystem.CSharp.targets" /></Project>',
		'utf8'
	);
	fs.writeFileSync(
		path.join(projectDirectory, 'packages.config'),
		`<packages><package id="nanoFramework.CoreLibrary" version="${coreLibraryVersion}" /></packages>`,
		'utf8');
	return projectPath;
}
