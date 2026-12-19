import * as vscode from "vscode";
import * as debugadapter from "@vscode/debugadapter";
import { QB64DebugSession } from "./QB64DebugSession";
import { WorkspaceSymbolIndex } from "./WorkspaceSymbolIndex";
import { compilerSettingArgs, CompilerArgOverrides, configuredCompilerPath, executableExtension } from "./compilerArgs";
import { commandLine, shellKind } from "../core/shellCommand";
import * as path from "path";

var ownTerminal: vscode.Terminal;

/**
 * Reveal the Run and Debug view and/or the Debug Console (each opt-in via
 * qb64pe.debug.focus*OnStart), immediately and fire-and-forget. Called from
 * resolveDebugConfiguration so the panes appear the moment F5 is pressed —
 * before compilation — giving live feedback while the build runs. Reveal the
 * view first and the console last so, when both are on, the console ends
 * focused. Both `.focus` commands also un-hide a collapsed pane.
 */
export function revealDebugPanes(): void {
	const cfg = vscode.workspace.getConfiguration("qb64pe");
	const wantView = cfg.get<boolean>("debug.focusRunDebugViewOnStart", true);
	const wantConsole = cfg.get<boolean>("debug.focusDebugConsoleOnStart", true);
	const run = (command: string) =>
		Promise.resolve(vscode.commands.executeCommand(command)).then(undefined, () => {
			/* command unavailable in this VS Code build — ignore */
		});
	if (wantView) {
		run("workbench.view.debug");
	}
	if (wantConsole) {
		run("workbench.debug.action.focusRepl");
		run("workbench.panel.repl.view.focus");
	}
}
export class DebugAdapterDescriptorFactory implements vscode.DebugAdapterDescriptorFactory {
	constructor(private readonly workspaceIndex?: WorkspaceSymbolIndex) {}

	createDebugAdapterDescriptor(session: vscode.DebugSession): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
		// Three flavors share the "QB64PE" debug type:
		//  - a `command` config runs that command in a terminal (the 0.11.1 launcher);
		//  - a `buildAndRun` config (Ctrl+F5) builds & runs that file in a terminal;
		//  - a `program` config (F5 "Start Debugging") drives the real vwatch
		//    debugger via QB64DebugSession.
		if (session.configuration.command || session.configuration.buildAndRun) {
			const command = session.configuration.command
				? String(session.configuration.command)
				: undefined;
			if (!command && !configuredCompilerPath()) {
				vscode.window.showErrorMessage("No QB64PE compiler configured. Set qb64pe.compilerPath to build and run.");
				return new vscode.DebugAdapterInlineImplementation(new DummyDebugSession());
			}
			const terminal = this.getTerminal(session.configuration);
			if (!session.configuration.hasOwnProperty("showTerminal") || session.configuration.showTerminal) {
				terminal.show();
			}
			terminal.sendText(command ?? buildAndRunCommand(session.configuration, terminal));
			return new vscode.DebugAdapterInlineImplementation(new DummyDebugSession());
		}

		if (this.workspaceIndex) {
			return new vscode.DebugAdapterInlineImplementation(
				new QB64DebugSession(this.workspaceIndex.index)
			);
		}

		vscode.window.showErrorMessage(
			`QB64PE debugger is not available (symbol index missing). Add a "command" to your launch configuration to build & run instead.`
		);
		return new vscode.DebugAdapterInlineImplementation(new DummyDebugSession());
	}

	getTerminal(configuration: vscode.DebugConfiguration): vscode.Terminal {
		if (
			configuration.hasOwnProperty("terminalIndex") && Number.isInteger(configuration.terminalIndex) &&
			configuration.terminalIndex >= 0 && configuration.terminalIndex < vscode.window.terminals.length
		) {
			return vscode.window.terminals[configuration.terminalIndex];
		}

		if (!ownTerminal || ownTerminal.exitStatus) {
			let name = "QB64PE";
			if (configuration.hasOwnProperty("terminalName")) {
				name = String(configuration.terminalName);
			}
			ownTerminal = vscode.window.createTerminal(name);
		}
		return ownTerminal;
	}
}

/**
 * The build & run command line for a `buildAndRun` config, written for the shell
 * the terminal is running so paths with spaces work in all of them.
 */
function buildAndRunCommand(config: vscode.DebugConfiguration, terminal: vscode.Terminal): string {
	const source = String(config.buildAndRun);
	const { dir, name } = path.parse(source);
	const exe = path.join(dir, name + executableExtension());
	const { args } = compilerSettingArgs(config as CompilerArgOverrides);
	// terminal.state.shell (VS Code 1.98+) is the shell actually running there;
	// older versions, and terminals still starting up, only have the default.
	const detected = (terminal.state as { shell?: string } | undefined)?.shell;
	const kind = shellKind(detected ?? vscode.env.shell, process.platform);
	return commandLine([[configuredCompilerPath(), "-c", source, "-o", exe, "-x", ...args], [exe]], kind);
}

export class DummyDebugSession extends debugadapter.DebugSession {
	protected initializeRequest(): void {
		this.sendEvent(new debugadapter.TerminatedEvent());
	}
}


/**
 * Supplies a default "build & run the current file" configuration so pressing
 * F5 on a QB64PE file works without a launch.json. VS Code calls this with an
 * empty config when none is defined; we fill in the compile-and-run command.
 */
export class QB64PEDebugConfigurationProvider
	implements vscode.DebugConfigurationProvider {
	/**
	 * Offered when VS Code asks what to run (F5 with no launch.json, or the
	 * "Add Configuration" list). Returning the debug config here means picking
	 * "QB64PE" starts the real debugger rather than the terminal build & run.
	 */
	provideDebugConfigurations(
		_folder: vscode.WorkspaceFolder | undefined
	): vscode.ProviderResult<vscode.DebugConfiguration[]> {
		return [
			{
				name: "QB64PE: Debug",
				type: "QB64PE",
				request: "launch",
				program: "${file}",
				stopOnEntry: false,
			},
		];
	}

	resolveDebugConfiguration(
		_folder: vscode.WorkspaceFolder | undefined,
		config: vscode.DebugConfiguration
	): vscode.ProviderResult<vscode.DebugConfiguration> {
		if (!config.type && !config.request && !config.name) {
			const editor = vscode.window.activeTextEditor;
			if (!editor || editor.document.languageId !== "QB64PE") {
				return undefined; // nothing to run
			}
			config.type = "QB64PE";
			config.request = "launch";
			config.name = "QB64PE";
		}

		// Reveal the debug UI the instant F5 is pressed — this runs before the
		// adapter is created and long before QB64DebugSession.launchRequest
		// compiles, so the user sees the Debug Console (and its "Flattened…/
		// Compiling…" output) immediately instead of waiting out a stalled
		// compile. onDidStartDebugSession is too late: for QB64PE it fires only
		// after the compile completes. Fire-and-forget so config resolution isn't
		// blocked. Applies to both the debugger and terminal build & run paths.
		if (config.type === "QB64PE") {
			revealDebugPanes();
		}

		// "Run Without Debugging" (Ctrl+F5) and explicit `command` configs keep
		// the terminal build & run launcher. "Start Debugging" (F5) with no
		// command drives the vwatch debugger, so we give it a `program` instead.
		if (config.command) {
			return config;
		}
		if (config.noDebug) {
			// Build & run WITHOUT $DEBUG. The output extension is per-OS configurable
			// (qb64pe.run.*ExecutableExtension; defaults .exe on Windows, .run
			// elsewhere) so it matches the F5 build and stays gitignorable. Honor the
			// same qb64pe.debug.* compiler settings as the F5 build (per-launch
			// overrides on the config win).
			// The command itself is built once VS Code has resolved ${file} and the
			// terminal (so its shell's quoting rules) is known: buildAndRunCommand().
			config.buildAndRun = "${file}";
			return config;
		}
		if (!config.program) {
			config.program = "${file}";
		}
		return config;
	}
}
