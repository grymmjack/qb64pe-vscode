"use strict";
import * as vscode from "vscode";
import * as net from "net";
import * as cp from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import * as crypto from "crypto";
import {
  LoggingDebugSession,
  InitializedEvent,
  StoppedEvent,
  TerminatedEvent,
  OutputEvent,
  Thread,
  StackFrame,
  Source,
  Scope,
  Handles,
} from "@vscode/debugadapter";
import { DebugProtocol } from "@vscode/debugprotocol";
import {
  SymbolIndex,
  normalizeBase,
  normalizePath,
  createIncludeResolver,
} from "../core/index";
import {
  flatten,
  absolutizeMetaPaths,
  buildReverseMap,
  LineOrigin,
} from "../core/flatten";
import { parseContent } from "../core/parser";
import { QB64Symbol } from "../core/symbols";
import {
  FrameReader,
  encode,
  mkl,
  mki,
  packLineList,
  interpret,
  decodeValue,
  VWatchIn,
  VWatchOut,
  CallStackFrame,
} from "../core/vwatchProtocol";
import { ResolvedVar, resolveGlobals, resolveLocals, sourceName } from "../core/vwatchVars";
import { ArrayBounds, optionBase, parseArrayBounds } from "../core/arrayBounds";
import {
  compareValues,
  hitConditionMet,
  parseCondition,
} from "../core/vwatchConditions";
import {
  ExprEnv,
  ExprError,
  Value,
  evaluateExpression,
  formatResult,
} from "../core/vwatchExpr";
import { compilerSettingArgs, configuredCompilerPath, executableExtension, isCompilerOptionExplicitEnabled } from "./compilerArgs";
import { unquotePath } from "../core/shellCommand";
import {
  KeepAboveHandle,
  keepAboveDeclareLines,
  keepAboveIsCompiledIn,
  keepWindowAbove,
} from "./keepAbove";

const THREAD_ID = 1;
const THREAD_NAME = "QB64PE program";

/** ANSI SGR codes for the Debug Console (it renders these). */
const ANSI = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[90m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  magenta: "\x1b[35m",
} as const;

/** A held variablesResponse collecting async get-var replies. */
interface VarBatch {
  response: DebugProtocol.VariablesResponse;
  remaining: number;
  vars: DebugProtocol.Variable[];
  settled: boolean;
  /** Ordering for the settled list (default: alphabetical by name). */
  sort?: (a: DebugProtocol.Variable, b: DebugProtocol.Variable) => number;
}

/** What a DAP variablesReference points at. */
type RefTarget =
  | { kind: "locals" }
  | { kind: "globals" }
  | { kind: "constants" }
  | {
      kind: "udt";
      typeName: string;
      localIndex: number;
      isLocal: boolean;
      scope: string;
      baseOffset: number;
    }
  | {
      kind: "array";
      name: string;
      localIndex: number;
      isLocal: boolean;
      scope: string;
      varType: string;
      varSize: number;
      lower: number;
      upper: number;
    };

interface UdtField {
  name: string;
  sendType: string;
  size: number | null; // null when the field's size is unknown (breaks offsets)
  offset: number; // NaN once an unknown field precedes it
  isArray: boolean;
  isUDT: boolean;
  udtType?: string;
  /** A variable-length STRING member: occupies an 8-byte descriptor slot, but
   * its text lives elsewhere so it can't be read by a raw byte read. */
  isVarString?: boolean;
}

interface UdtLayout {
  fields: UdtField[];
  size: number; // NaN if any member size is unknown
}

/** A breakpoint with optional condition / hit-count. */
interface BpInfo {
  line: number;
  condition?: string;
  hitCondition?: string;
  hits: number;
}

/** QB64 scalar type -> {send name, byte size}. Packed, no alignment. */
const SCALAR_SIZES: Record<string, { sendType: string; size: number }> = {
  "_BYTE": { sendType: "_BYTE", size: 1 },
  "_UNSIGNED _BYTE": { sendType: "_UNSIGNED _BYTE", size: 1 },
  "INTEGER": { sendType: "INTEGER", size: 2 },
  "_UNSIGNED INTEGER": { sendType: "_UNSIGNED INTEGER", size: 2 },
  "LONG": { sendType: "LONG", size: 4 },
  "_UNSIGNED LONG": { sendType: "_UNSIGNED LONG", size: 4 },
  "_INTEGER64": { sendType: "_INTEGER64", size: 8 },
  "_UNSIGNED _INTEGER64": { sendType: "_UNSIGNED _INTEGER64", size: 8 },
  "SINGLE": { sendType: "SINGLE", size: 4 },
  "DOUBLE": { sendType: "DOUBLE", size: 8 },
  "_FLOAT": { sendType: "_FLOAT", size: 32 },
  "_OFFSET": { sendType: "_OFFSET", size: 8 },
  "_UNSIGNED _OFFSET": { sendType: "_UNSIGNED _OFFSET", size: 8 },
};

interface QB64LaunchArguments
  extends DebugProtocol.LaunchRequestArguments {
  /** Path to the `.bas` to compile and debug. */
  program: string;
  /** Path to the QB64PE compiler executable. */
  compilerPath?: string;
  /** TCP base port to host on (the debuggee connects back to it). */
  port?: number;
  /** Stop on the program's first executable line. */
  stopOnEntry?: boolean;
  /** Append `$DEBUG` to a temp copy if the source lacks it. */
  autoAddDebug?: boolean;
  /** Milliseconds to wait for the debuggee to connect back. */
  timeoutMs?: number;
  /** Reuse the previous build when the source is unchanged. */
  cacheBuild?: boolean;
  /** Parallel C++ compiler processes (-f:MaxCompilerProcesses). 0 = auto. */
  maxCompilerProcesses?: number;
  /** -f:OptimizeCppProgram — "default" | "on" | "off". */
  optimizeCppProgram?: string;
  /** -f:StripDebugSymbols — "default" | "on" | "off". */
  stripDebugSymbols?: string;
  /** -f:AbsoluteDebugPaths — "default" | "on" | "off". */
  absoluteDebugPaths?: string;
  /** -f:ExtraCppFlags — extra C++ compiler flags (empty = none). */
  extraCppFlags?: string;
  /** -f:ExtraLinkerFlags — extra linker flags (empty = none). */
  extraLinkerFlags?: string;
}

/**
 * A DAP debug session that bridges VS Code to QB64PE's `vwatch` debugger.
 *
 * We are the vwatch *host*: we listen on a TCP port, compile the program with
 * `$DEBUG`, spawn it with `QB64DEBUGPORT` set, and translate the length-framed
 * vwatch protocol (see {@link ../core/vwatchProtocol}) to/from DAP. The
 * {@link SymbolIndex} maps vwatch's line/sub information back to real source
 * locations.
 *
 * M1 scope: connect, breakpoints, stop-on-line, continue, pause, terminate.
 * Stepping and the full call stack (M2) and variables (M3) build on this.
 */
export class QB64DebugSession extends LoggingDebugSession {
  private server?: net.Server;
  private socket?: net.Socket;
  private child?: cp.ChildProcess;
  /** Keeps the program window on top (qb64pe.debug.keepWindowOnTop). */
  private keepAbove?: KeepAboveHandle;
  private readonly reader = new FrameReader();

  private args!: QB64LaunchArguments;
  private program = "";
  private compiledProgram = ""; // the file actually compiled (may be a temp copy)
  private tempProgram?: string; // temp copy to clean up, if any
  private lineCount = 1;

  /** The compiler's generated C variable table (for live variable values). */
  private generatedC = "";
  private globals: ResolvedVar[] = [];
  private compilerPath = "";

  /** Flattened-line → original (file, line), and the reverse map. */
  private origins: LineOrigin[] = [];
  private flatByFile = new Map<string, Map<number, number>>();
  private flatText = ""; // the flattened source we compiled (for type parsing)
  /** The source file of the current stop (may be an $INCLUDEd file). */
  private currentFile = "";

  /** Breakpoints requested by VS Code, keyed by file path. */
  private readonly breakpoints = new Map<string, BpInfo[]>();
  /** Whether the handshake/`run` has been sent. */
  private launched = false;
  private stopOnEntry = false;
  private timeoutTimer?: ReturnType<typeof setTimeout>;

  /** Current stop state, for building the stack trace. */
  private currentLine = 0;
  private currentSub = "";
  private callStack: CallStackFrame[] = [];
  private callStackReady = false;
  /**
   * stackTrace responses held until the call stack arrives. VS Code can issue
   * several stackTrace requests before we have the frames (notably on a
   * step-into), and every one must be answered or it tears down the session —
   * so this is a queue, not a single slot.
   */
  private pendingStackTraces: DebugProtocol.StackTraceResponse[] = [];

  constructor(private readonly index: SymbolIndex) {
    super("qb64pe-debug.txt");
    this.setDebuggerLinesStartAt1(true);
    this.setDebuggerColumnsStartAt1(true);
  }

  // ---- DAP lifecycle -------------------------------------------------------

  /** Log every incoming DAP request so we can see the VS Code ↔ adapter flow. */
  protected dispatchRequest(request: DebugProtocol.Request): void {
    if (this.isTracing()) this.output(`  [dap] ${request.command}\n`);
    super.dispatchRequest(request);
  }

  protected initializeRequest(
    response: DebugProtocol.InitializeResponse,
    _args: DebugProtocol.InitializeRequestArguments
  ): void {
    response.body = response.body || {};
    response.body.supportsConfigurationDoneRequest = true;
    response.body.supportsTerminateRequest = true;
    response.body.supportsGotoTargetsRequest = true; // "set next line" (jump to cursor)
    response.body.supportsEvaluateForHovers = true; // hover a variable to see its value
    response.body.supportsConditionalBreakpoints = true; // break if <expr>
    response.body.supportsHitConditionalBreakpoints = true; // break on Nth hit
    // M5 capability (set variable) is added when that write path lands.
    this.sendResponse(response);
    this.sendEvent(new InitializedEvent());
  }

  protected async launchRequest(
    response: DebugProtocol.LaunchResponse,
    args: QB64LaunchArguments
  ): Promise<void> {
    // Fill launch-arg gaps from the qb64pe.debug.* settings.
    const cfg = vscode.workspace.getConfiguration("qb64pe");
    if (args.port === undefined) args.port = cfg.get<number>("debug.basePort", 9000);
    if (args.autoAddDebug === undefined)
      args.autoAddDebug = cfg.get<boolean>("debug.autoAddDebug", true);
    if (args.timeoutMs === undefined)
      args.timeoutMs = cfg.get<number>("debug.timeoutMs", 15000);

    this.args = args;
    this.stopOnEntry = !!args.stopOnEntry;
    this.program = args.program;

    this.divider(`🐛 QB64PE Debug · ${path.basename(this.program || "program")}`);

    if (!this.program || !fs.existsSync(this.program)) {
      this.fail(response, `Program not found: ${this.program}`);
      return;
    }

    const compilerPath = this.resolveCompilerPath(args);
    this.compilerPath = compilerPath;
    if (!compilerPath) {
      this.fail(
        response,
        "No QB64PE compiler configured. Set qb64pe.compilerPath or the launch config's compilerPath."
      );
      return;
    }

    // Flatten every $INCLUDE inline so the whole program compiles as one main
    // module — the only way QB64PE instruments (and thus debugs) code that lives
    // in .bi/.bm files. A line map translates flattened lines back to the real
    // files. $DEBUG is appended (a global toggle) if the program lacks it.
    try {
      this.prepareCompiledProgram(args);
    } catch (e) {
      this.fail(response, `Could not prepare source: ${e}`);
      return;
    }

    this.lineCount = this.origins.length + 2;
    this.logProgramStats();

    // Host first, so the debuggee can connect the instant it starts.
    let port: number;
    try {
      port = await this.startServer(args.port ?? 9000);
    } catch (e) {
      this.fail(response, `Could not open a debug port: ${e}`);
      return;
    }

    const exePath = this.exePathFor(this.compiledProgram);

    // Reuse the previous build when the flattened source is byte-identical and
    // the executable + cached variable manifest are still present — turns a
    // repeat debug session of a large project from minutes into instant.
    let producedExe = this.tryUseCachedBuild(args, exePath);
    if (producedExe) {
      this.status("Reusing cached build (no source changes).\n", { icon: "♻️", color: "green" });
    } else {
      // Drop the old cache first: if this build fails, the next run must not
      // pair the new source with the previous executable.
      for (const suffix of [".manifest", ".explicit.manifest"]) {
        fs.rmSync(this.compiledProgram + suffix, { force: true });
      }
      fs.writeFileSync(this.compiledProgram, this.flatText, "latin1");
      const compileStart = Date.now();
      const ok = await this.compile(compilerPath, this.compiledProgram, exePath);
      if (!ok) {
        this.fail(response, "Compilation failed — see the debug console.");
        return;
      }
      this.loadVariableManifest(compilerPath, compileStart);
      producedExe = this.findProducedExe(exePath);
      if (!producedExe) {
        this.fail(
          response,
          `Compiler reported success but no executable was found near ${exePath}.`
        );
        return;
      }
      this.saveBuildCache();
    }

    // Arm a connection timeout so a program without $DEBUG (or that refuses to
    // connect) does not hang the session forever.
    const timeoutMs = args.timeoutMs ?? 15000;
    this.timeoutTimer = setTimeout(() => {
      if (!this.launched) {
        this.output(
          `Debuggee did not connect within ${timeoutMs}ms. Checklist: the program compiled ` +
            `with $DEBUG (auto-added unless qb64pe.debug.autoAddDebug is off); nothing else is ` +
            `using port ${port}; and — on Windows — the firewall is allowing the local ` +
            `connection (allow it once if prompted). Increase qb64pe.debug.timeoutMs for very ` +
            `large programs.\n`,
          "stderr"
        );
        this.terminate("connect timeout");
      }
    }, timeoutMs);

    this.spawnDebuggee(producedExe, port);
    this.sendResponse(response);
  }

  protected setBreakPointsRequest(
    response: DebugProtocol.SetBreakpointsResponse,
    args: DebugProtocol.SetBreakpointsArguments
  ): void {
    const file = args.source.path ?? "";
    const requested = args.breakpoints ?? [];
    const key = normalizePath(file);

    // A breakpoint binds if its line maps into the flattened program (which now
    // includes every $INCLUDEd file). Lines with no mapping (blank, or a file
    // not part of this program) are reported unverified.
    this.breakpoints.set(
      key,
      requested
        .filter((b) => this.toFlat(file, b.line) !== undefined)
        .map((b) => ({
          line: b.line,
          condition: b.condition,
          hitCondition: b.hitCondition,
          hits: 0,
        }))
    );
    if (this.launched && this.socket) {
      this.send(VWatchOut.ClearAllBreakpoints);
      for (const line of this.allBreakpointLines()) {
        this.send(VWatchOut.SetBreakpoint, mkl(line));
      }
    }

    response.body = {
      breakpoints: requested.map((b) => {
        const flat = this.toFlat(file, b.line);
        return flat !== undefined
          ? { verified: true, line: b.line }
          : {
              verified: false,
              line: b.line,
              message: "This line is not part of the compiled program.",
            };
      }),
    };
    this.sendResponse(response);
  }

  protected configurationDoneRequest(
    response: DebugProtocol.ConfigurationDoneResponse,
    _args: DebugProtocol.ConfigurationDoneArguments
  ): void {
    this.sendResponse(response);
  }

  protected threadsRequest(
    response: DebugProtocol.ThreadsResponse
  ): void {
    response.body = { threads: [new Thread(THREAD_ID, THREAD_NAME)] };
    this.sendResponse(response);
  }

  protected stackTraceRequest(
    response: DebugProtocol.StackTraceResponse,
    _args: DebugProtocol.StackTraceArguments
  ): void {
    // The call stack is requested on each stop; hold the response until it
    // arrives so the panel shows every frame, not just the current one.
    if (this.callStackReady) {
      this.respondStackTrace(response);
    } else {
      this.pendingStackTraces.push(response);
    }
  }

  private flushPendingStackTrace(): void {
    const pending = this.pendingStackTraces;
    this.pendingStackTraces = [];
    for (const response of pending) this.respondStackTrace(response);
  }

  private respondStackTrace(response: DebugProtocol.StackTraceResponse): void {
    const frames = this.buildFrames();
    response.body = { stackFrames: frames, totalFrames: frames.length };
    this.sendResponse(response);
  }

  /**
   * Build DAP frames from the vwatch call stack. vwatch sends frames as verbatim
   * `subname, line NNN` strings ordered outermost→innermost (the current sub
   * last); we reverse them so frame 0 is the live position and override its line
   * with the actual stop line. When the stack is empty we are in the main
   * module, so a single live frame is shown.
   */
  private buildFrames(): StackFrame[] {
    if (this.callStack.length === 0) {
      return [
        new StackFrame(
          0,
          this.currentSub || "(main)",
          this.sourceFor(this.currentFile || this.program),
          this.currentLine
        ),
      ];
    }
    const innermostFirst = [...this.callStack].reverse();
    return innermostFirst.map((frame, i) => {
      // Frame 0 is the live position; deeper frames report a flattened line,
      // which the line map turns back into the real (file, line).
      if (i === 0) {
        return new StackFrame(
          0,
          frame.sub || this.currentSub || "(main)",
          this.sourceFor(this.currentFile || this.program),
          this.currentLine
        );
      }
      const origin = frame.line ? this.fromFlat(frame.line) : undefined;
      const file = origin?.file ?? this.program;
      const line = origin?.line ?? frame.line ?? 0;
      return new StackFrame(i, frame.sub || "(main)", this.sourceFor(file), line);
    });
  }

  // ---- variable manifest (M3) ----------------------------------------------

  /**
   * Read the compiler's generated C from `<compilerDir>/internal/temp` and pull
   * out the vwatch variable table. Only files written by this compile are read
   * (by mtime) so a previous program's tables are ignored.
   */
  private loadVariableManifest(compilerPath: string, sinceMs: number): void {
    try {
      const tempDir = path.join(path.dirname(compilerPath), "internal", "temp");
      if (!fs.existsSync(tempDir)) return;
      const parts: string[] = [];
      for (const name of fs.readdirSync(tempDir)) {
        if (!name.toLowerCase().endsWith(".txt")) continue;
        const full = path.join(tempDir, name);
        try {
          const st = fs.statSync(full);
          if (st.mtimeMs + 2000 < sinceMs) continue; // stale (older than this compile)
          parts.push(fs.readFileSync(full, "latin1"));
        } catch {
          /* skip unreadable file */
        }
      }
      this.generatedC = parts.join("\n");
      this.globals = resolveGlobals(this.generatedC);
      if (this.isTracing()) {
        this.output(
          `Loaded variable manifest: ${this.globals.length} global(s).\n`
        );
      }
    } catch (e) {
      this.output(`Could not read variable manifest: ${e}\n`, "stderr");
    }
  }

  // ---- variables (M3) ------------------------------------------------------
  //
  // Live values: the compiler's generated C gives us each variable's slot in
  // vwatch_global_vars[] / vwatch_local_vars[] (see core/vwatchVars). For each
  // in-scope variable we issue a get-var request and decode the `address read:`
  // reply. Requests are async, so a variablesResponse is held until its replies
  // arrive (or a short timeout). Arrays and UDTs are listed but not yet read.

  private readonly refs = new Handles<RefTarget>();
  private varSeq = 0;
  /** Cached OPTION BASE (0/1) for the flattened program, for array lower bounds. */
  private optionBaseCache?: 0 | 1;
  /** tempIndex -> the pending get-var it belongs to. */
  private readonly varPending = new Map<
    number,
    { batch: VarBatch; name: string; varType: string; ref?: number }
  >();
  /** tempIndex -> a promise-based read (expression evaluation). */
  private readonly readPending = new Map<number, (bytes: Buffer | null) => void>();
  private readonly evalPending = new Map<
    number,
    { response: DebugProtocol.EvaluateResponse; varType: string; name?: string }
  >();
  /** UPPER type name -> TYPE symbol (built lazily from the index). */
  private typeByName?: Map<string, QB64Symbol>;
  private readonly udtLayoutCache = new Map<string, UdtLayout | null>();

  protected scopesRequest(
    response: DebugProtocol.ScopesResponse,
    _args: DebugProtocol.ScopesArguments
  ): void {
    response.body = {
      scopes: [
        new Scope("Locals", this.refs.create({ kind: "locals" }), false),
        new Scope("Module & Globals", this.refs.create({ kind: "globals" }), false),
        new Scope("Constants", this.refs.create({ kind: "constants" }), false),
      ],
    };
    this.sendResponse(response);
  }

  protected variablesRequest(
    response: DebugProtocol.VariablesResponse,
    args: DebugProtocol.VariablesArguments
  ): void {
    const target = this.refs.get(args.variablesReference);

    if (!target || target.kind === "constants") {
      response.body = { variables: this.constantVariables() };
      this.sendResponse(response);
      return;
    }

    if (target.kind === "udt") {
      this.expandUdt(response, target);
      return;
    }

    if (target.kind === "array") {
      this.expandArray(response, target);
      return;
    }

    // A scope: list its variables (scalars read live, UDTs/arrays expandable).
    const isLocal = target.kind === "locals";
    const arrayLimit = vscode.workspace
      .getConfiguration("qb64pe")
      .get<number>("debug.arrayExpandLimit", 256);
    const vars = isLocal ? this.currentLocalVars() : this.globals;
    const scope = isLocal ? this.currentSub : "";

    const immediate: DebugProtocol.Variable[] = [];
    const batch: VarBatch = { response, remaining: 0, vars: immediate, settled: false };

    for (const v of vars) {
      const name = sourceName(v, scope, this.programSyms());
      if (v.isUDT && !v.isArray) {
        const typeName = this.udtTypeOf(v.name);
        const ref = typeName
          ? this.refs.create({
              kind: "udt",
              typeName,
              localIndex: v.index,
              isLocal,
              scope,
              baseOffset: 0,
            })
          : 0;
        immediate.push({
          name,
          value: typeName ? `{${typeName}}` : "<UDT>",
          variablesReference: ref,
        });
      } else if (v.isArray) {
        // Expand a 1-D scalar array whose literal bounds we can recover from its
        // DIM (so we never read past the real end). Everything else (UDT arrays,
        // dynamic/multi-dim, or over the limit) keeps the watch-by-index hint.
        const bounds = !v.isUDT && arrayLimit > 0 ? this.arrayBoundsOf(v.name) : null;
        const count = bounds ? bounds.upper - bounds.lower + 1 : 0;
        if (bounds && count > 0 && count <= arrayLimit) {
          const ref = this.refs.create({
            kind: "array",
            name,
            localIndex: v.index,
            isLocal,
            scope,
            varType: v.varType,
            varSize: v.size,
            lower: bounds.lower,
            upper: bounds.upper,
          });
          immediate.push({
            name: name + "()",
            value: `<${v.varType}(${bounds.lower}..${bounds.upper})>`,
            variablesReference: ref,
            indexedVariables: count,
          });
        } else {
          immediate.push({
            name: name + "()",
            value: `<array of ${v.isUDT ? "TYPE" : v.varType}> — Watch ${name}(index)`,
            variablesReference: 0,
          });
        }
      } else {
        this.requestScalar(batch, isLocal, scope, v.index, 0, 0, v.varType, v.size, name);
      }
    }

    if (batch.remaining === 0) {
      this.settleVarBatch(batch);
    } else {
      setTimeout(() => this.settleVarBatch(batch), 700);
    }
  }

  /** Expand a UDT variable/field into its members. */
  private expandUdt(
    response: DebugProtocol.VariablesResponse,
    target: Extract<RefTarget, { kind: "udt" }>
  ): void {
    const layout = this.udtLayout(target.typeName);
    const immediate: DebugProtocol.Variable[] = [];
    const batch: VarBatch = { response, remaining: 0, vars: immediate, settled: false };

    for (const f of layout?.fields ?? []) {
      const offset = target.baseOffset + f.offset;
      if (f.isVarString) {
        // Slot size is known (keeps later offsets right) but the text isn't
        // inline — show a placeholder instead of decoding the descriptor bytes.
        immediate.push({ name: f.name, value: "<string>", variablesReference: 0 });
      } else if (f.isArray || f.size === null || Number.isNaN(offset)) {
        immediate.push({
          name: f.name,
          value: f.isArray ? "<array>" : "<?>",
          variablesReference: 0,
        });
      } else if (f.isUDT && f.udtType) {
        const ref = this.refs.create({
          kind: "udt",
          typeName: f.udtType,
          localIndex: target.localIndex,
          isLocal: target.isLocal,
          scope: target.scope,
          baseOffset: offset,
        });
        immediate.push({ name: f.name, value: `{${f.udtType}}`, variablesReference: ref });
      } else {
        this.requestScalar(
          batch,
          target.isLocal,
          target.scope,
          target.localIndex,
          1, // element > 0 marks a UDT member
          offset,
          f.sendType,
          f.size,
          f.name
        );
      }
    }

    if (batch.remaining === 0) {
      this.settleVarBatch(batch);
    } else {
      setTimeout(() => this.settleVarBatch(batch), 700);
    }
  }

  /** Queue a get-var for one scalar/field value into a batch. */
  private requestScalar(
    batch: VarBatch,
    isLocal: boolean,
    scope: string,
    localIndex: number,
    element: number,
    elementOffset: number,
    varType: string,
    varSize: number,
    name: string
  ): void {
    if (!this.socket) {
      batch.vars.push({ name, value: "<no session>", variablesReference: 0 });
      return;
    }
    const tempIndex = ++this.varSeq;
    batch.remaining += 1;
    this.varPending.set(tempIndex, { batch, name, varType });
    this.issueGetVar({
      isLocal,
      scope,
      localIndex,
      element,
      elementOffset,
      varType,
      varSize,
      tempIndex,
    });
  }

  /** Expand an array variable into its elements name(lower)..name(upper). */
  private expandArray(
    response: DebugProtocol.VariablesResponse,
    target: Extract<RefTarget, { kind: "array" }>
  ): void {
    const immediate: DebugProtocol.Variable[] = [];
    // Elements arrive out of order (async reads); sort by index, not by name
    // (which would put "(10)" before "(2)").
    const indexOf = (v: DebugProtocol.Variable) => {
      const m = /\((-?\d+)\)$/.exec(v.name);
      return m ? parseInt(m[1], 10) : 0;
    };
    const batch: VarBatch = {
      response,
      remaining: 0,
      vars: immediate,
      settled: false,
      sort: (a, b) => indexOf(a) - indexOf(b),
    };

    for (let i = target.lower; i <= target.upper; i++) {
      this.requestArrayElement(batch, target, i);
    }

    if (batch.remaining === 0) {
      this.settleVarBatch(batch);
    } else {
      // Scale the safety timeout a little with element count; early-settles once
      // every read has come back.
      const budget = Math.min(5000, 700 + batch.remaining * 8);
      setTimeout(() => this.settleVarBatch(batch), budget);
    }
  }

  /** Queue a get-var for one array element into a batch. */
  private requestArrayElement(
    batch: VarBatch,
    target: Extract<RefTarget, { kind: "array" }>,
    index: number
  ): void {
    const name = `${target.name}(${index})`;
    if (!this.socket) {
      batch.vars.push({ name, value: "<no session>", variablesReference: 0 });
      return;
    }
    const tempIndex = ++this.varSeq;
    batch.remaining += 1;
    this.varPending.set(tempIndex, { batch, name, varType: target.varType });
    this.issueGetVar({
      isLocal: target.isLocal,
      scope: target.scope,
      localIndex: target.localIndex,
      isArray: true,
      arrayIndexes: [index],
      varType: target.varType,
      varSize: target.varSize,
      tempIndex,
    });
  }

  /**
   * Literal bounds of a 1-D array, recovered from its source DIM/REDIM, or null
   * when they aren't integer literals (dynamic/multi-dim) — in which case the
   * array is left as a watch-by-index hint rather than risk an out-of-bounds read.
   */
  private arrayBoundsOf(name: string): ArrayBounds | null {
    const base = (this.optionBaseCache ??= optionBase(this.flatText));
    const norm = (s: string) => s.replace(/[%&!#$~]+$/, "").toUpperCase();
    const wanted = norm(name);
    const sym = this.programSyms().find(
      (s) => s.type === "VARIABLE" && s.isArray && norm(s.name) === wanted
    );
    if (!sym) return null;
    const line = this.flatText.split(/\r?\n/)[sym.line];
    if (!line) return null;
    return parseArrayBounds(line, sym.name.replace(/[%&!#$~]+$/, ""), base);
  }

  /** CONST symbols with their static values (always correct, no protocol). */
  private constantVariables(): DebugProtocol.Variable[] {
    const seen = new Set<string>();
    const consts = this.programSyms().filter((s) => {
      if (s.type !== "CONST") return false;
      const k = s.name.toUpperCase();
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    return consts.map((s) => ({
      name: s.name,
      value: s.value ?? "<const>",
      variablesReference: 0,
      presentationHint: { kind: "data", attributes: ["constant", "readOnly"] },
    }));
  }

  /** Locals of the current routine, from the compiler manifest. */
  private currentLocalVars(): ResolvedVar[] {
    if (!this.currentSub) return [];
    return resolveLocals(this.generatedC, this.currentSub);
  }

  /**
   * Build and send a get-var request. Field order mirrors the QB64PE IDE
   * (`ide_methods.bas`): tempIndex, isArray, dimLine, localIndex, array-indexes
   * (length-prefixed), arrayElementSize, element, elementOffset, varSize,
   * storage, scope, varType.
   */
  private issueGetVar(o: {
    isLocal: boolean;
    scope: string;
    localIndex: number;
    isArray?: boolean;
    arrayIndexes?: number[];
    element?: number;
    elementOffset?: number;
    varType: string;
    varSize: number;
    tempIndex: number;
  }): void {
    const idxBuf =
      o.arrayIndexes && o.arrayIndexes.length
        ? Buffer.concat(o.arrayIndexes.map((n) => mkl(n)))
        : Buffer.alloc(0);
    const scopeBuf = Buffer.from(o.scope, "latin1");
    const typeBuf = Buffer.from(o.varType, "latin1");
    const payload = Buffer.concat([
      mkl(o.tempIndex),
      Buffer.from([o.isArray ? 1 : 0]),
      mkl(0), // originalVarLineNumber (skip the pre-DIM guard)
      mkl(o.localIndex),
      mkl(idxBuf.length),
      idxBuf,
      mkl(0), // arrayElementSize (0 → stride = varSize, fine for scalar elements)
      mkl(o.element ?? 0),
      mkl(o.elementOffset ?? 0),
      mkl(o.varSize),
      mkl(o.tempIndex), // storage (echoed back; reuse the tag)
      mki(scopeBuf.length),
      scopeBuf,
      mki(typeBuf.length),
      typeBuf,
    ]);
    this.send(o.isLocal ? VWatchOut.GetLocalVar : VWatchOut.GetGlobalVar, payload);
  }

  private onAddressRead(read: { tempIndex: number; bytes: Buffer }): void {
    const reader = this.readPending.get(read.tempIndex);
    if (reader) {
      this.readPending.delete(read.tempIndex);
      reader(read.bytes);
      return;
    }
    const cond = this.condPending.get(read.tempIndex);
    if (cond) {
      this.condPending.delete(read.tempIndex);
      const value = this.formatValue(cond.varType, read.bytes);
      if (compareValues(value, cond.op, cond.rhs)) {
        this.reportStop(cond.line, "breakpoint");
      } else {
        this.send(VWatchOut.Run); // condition false → keep running
      }
      return;
    }
    const info = this.varPending.get(read.tempIndex);
    if (info) {
      this.varPending.delete(read.tempIndex);
      info.batch.vars.push({
        name: info.name,
        value: this.formatValue(info.varType, read.bytes, info.name),
        variablesReference: info.ref ?? 0,
      });
      info.batch.remaining -= 1;
      if (info.batch.remaining <= 0) this.settleVarBatch(info.batch);
      return;
    }
    const ev = this.evalPending.get(read.tempIndex);
    if (ev) {
      this.evalPending.delete(read.tempIndex);
      ev.response.body = {
        result: this.formatValue(ev.varType, read.bytes, ev.name),
        variablesReference: 0,
      };
      this.sendResponse(ev.response);
    }
  }

  private formatValue(varType: string, bytes: Buffer, name?: string): string {
    const decoded = decodeValue(varType, bytes);
    if (!decoded) return "<unreadable>";
    let text = decoded.text + (decoded.approximate ? " (approx)" : "");
    const color = name ? this.colorHint(name, varType, decoded.text) : "";
    return text + color;
  }

  /**
   * If a variable looks like a QB64 `_RGB32` colour (name contains color/fg/bg
   * and the value is a 32-bit integer packed as &HAARRGGBB), append a readable
   * `#RRGGBB A:nn` hint. The Variables panel can't show a real swatch.
   */
  private colorHint(name: string, varType: string, valueText: string): string {
    if (varType.toUpperCase().includes("STRING")) return "";
    if (!/colou?r|(^|_)fg($|_)|(^|_)bg($|_)|(^|_)clr/i.test(name)) return "";
    const n = Number(valueText);
    if (!Number.isInteger(n)) return "";
    const v = n >>> 0; // treat as unsigned 32-bit
    const a = (v >>> 24) & 0xff;
    const r = (v >>> 16) & 0xff;
    const g = (v >>> 8) & 0xff;
    const b = v & 0xff;
    const hex = (x: number) => x.toString(16).padStart(2, "0").toUpperCase();
    return `  (#${hex(r)}${hex(g)}${hex(b)} A:${a})`;
  }

  private settleVarBatch(batch: VarBatch): void {
    if (batch.settled) return;
    batch.settled = true;
    batch.vars.sort(batch.sort ?? ((a, b) => a.name.localeCompare(b.name)));
    batch.response.body = { variables: batch.vars };
    this.sendResponse(batch.response);
  }

  // ---- type layout ---------------------------------------------------------

  /** Symbols parsed directly from the program being debugged. */
  private parsedProgram?: QB64Symbol[];
  private programSyms(): QB64Symbol[] {
    if (!this.parsedProgram) {
      try {
        // Parse the flattened source so TYPEs/vars from $INCLUDEs are included.
        this.parsedProgram = parseContent(
          this.flatText || fs.readFileSync(this.program, "latin1"),
          this.program
        );
      } catch {
        this.parsedProgram = [];
      }
    }
    return this.parsedProgram;
  }

  /**
   * The TYPE name of a variable. Resolved from a direct parse of the program
   * (authoritative for the file being debugged) and the workspace index (covers
   * `$INCLUDE`d declarations when they are indexed).
   */
  private udtTypeOf(name: string): string | undefined {
    const local = this.programSyms().find(
      (s) => s.type === "VARIABLE" && s.name.toUpperCase() === name && s.dataType
    );
    const dt =
      local?.dataType ??
      this.index
        .lookupBase(name)
        .find((s) => s.type === "VARIABLE" && s.dataType)?.dataType;
    return dt && this.types().has(dt.toUpperCase()) ? dt : undefined;
  }

  private types(): Map<string, QB64Symbol> {
    if (!this.typeByName) {
      this.typeByName = new Map();
      for (const s of this.index.allSymbols()) {
        if (s.type === "TYPE") this.typeByName.set(s.name.toUpperCase(), s);
      }
      for (const s of this.programSyms()) {
        if (s.type === "TYPE") this.typeByName.set(s.name.toUpperCase(), s);
      }
    }
    return this.typeByName;
  }

  /** Packed field layout of a TYPE (byte offsets), or null if unknown. */
  private udtLayout(typeName: string): UdtLayout | null {
    const key = typeName.toUpperCase();
    const cached = this.udtLayoutCache.get(key);
    if (cached !== undefined) return cached;
    const sym = this.types().get(key);
    if (!sym) {
      this.udtLayoutCache.set(key, null);
      return null;
    }
    const fields: UdtField[] = [];
    let offset = 0;
    for (const m of sym.members ?? []) {
      const info = m.isArray ? null : this.memberInfo(m.dataType);
      const size = info ? info.size : null;
      fields.push({
        name: m.name,
        sendType: info?.sendType ?? "",
        size,
        offset,
        isArray: !!m.isArray,
        isUDT: !!info?.isUDT,
        udtType: info?.udtType,
        isVarString: !!info?.isVarString,
      });
      offset = size === null ? NaN : offset + size;
    }
    const layout: UdtLayout = { fields, size: offset };
    this.udtLayoutCache.set(key, layout);
    return layout;
  }

  /** How to request a TYPE member of the given declared type. */
  private memberInfo(
    dataType: string | undefined
  ): { sendType: string; size: number; isUDT?: boolean; udtType?: string; isVarString?: boolean } | null {
    if (!dataType) return null;
    const t = dataType.trim();
    const fixed = /^STRING\s*\*\s*(\d+)$/i.exec(t);
    if (fixed) return { sendType: `STRING * ${fixed[1]}`, size: parseInt(fixed[1], 10) };
    // A variable-length STRING inside a TYPE occupies a fixed 8-byte descriptor
    // slot (verified via _OFFSET on QB64PE x64); its text lives elsewhere, so we
    // keep the slot size (so later members' offsets stay correct) but flag it as
    // unreadable-by-byte-read.
    if (/^STRING$/i.test(t)) {
      return { sendType: "STRING", size: 8, isVarString: true };
    }
    const scalar = SCALAR_SIZES[t.toUpperCase()];
    if (scalar) return { sendType: scalar.sendType, size: scalar.size };
    const nested = this.udtLayout(t);
    if (nested && !Number.isNaN(nested.size)) {
      return { sendType: "UDT", size: nested.size, isUDT: true, udtType: t };
    }
    return null; // unknown type
  }

  // ---- evaluate (Watch / hover) --------------------------------------------

  protected evaluateRequest(
    response: DebugProtocol.EvaluateResponse,
    args: DebugProtocol.EvaluateArguments
  ): void {
    const expr = (args.expression || "").trim();
    const hover = args.context === "hover";

    // Fast paths for the shapes the Variables view also shows, so they keep
    // their exact rendering (colour hints, `<use name(index)>` guidance).
    // Array element with literal indexes:  name(i)  or  name(i, j)
    const arr = /^([A-Za-z_][A-Za-z0-9_]*)[%&!#$~]?\s*\(\s*(-?\d+(?:\s*,\s*-?\d+)*)\s*\)$/.exec(expr);
    if (arr && this.findVar(arr[1].toUpperCase())?.v.isArray) {
      this.evaluateArray(response, arr[1], arr[2], hover);
      return;
    }

    // Member path:  name.field.field  (on a TYPE variable)
    const member = /^([A-Za-z_][A-Za-z0-9_]*)(\.[A-Za-z_][A-Za-z0-9_]*)+$/.exec(expr);
    if (member && this.findVar(member[1].toUpperCase())?.v.isUDT) {
      this.evaluateMember(response, expr, hover);
      return;
    }

    // Plain variable name.
    if (/^[A-Za-z_][A-Za-z0-9_.]*[%&!#$~`]*$/.test(expr)) {
      const found = this.findVar(expr.replace(/[%&!#$~`]+$/, "").toUpperCase());
      if (found) {
        if (found.v.isArray || found.v.isUDT) {
          this.unresolved(response, hover, found.v.isArray ? "<use name(index)>" : "<use name.field>");
          return;
        }
        this.evalGetVar(response, found.isLocal, {
          localIndex: found.v.index,
          varType: found.v.varType,
          varSize: found.v.size,
          name: found.v.name,
        });
        return;
      }
    }

    // Anything else is an expression: `(t * f) - INT(t * f)`, `x + 1 > y`, ...
    // Constants also land here, resolved only from the program being debugged:
    // a workspace-wide lookup let `CONST F = 698.46` in an unrelated file
    // shadow variable `f`.
    if (!this.socket) {
      this.reply(response, "<no session>");
      return;
    }
    evaluateExpression(expr, this.exprEnv()).then(
      (value) => this.reply(response, formatResult(value)),
      (err) =>
        // Hover over a word that isn't a variable (a keyword, a SUB name)
        // fails quietly so the language hover shows instead.
        this.unresolved(
          response,
          hover,
          err instanceof ExprError ? `<${err.message}>` : `<error: ${err}>`
        )
    );
  }

  /** The variable reader the expression evaluator runs against. */
  private exprEnv(depth = 0): ExprEnv {
    const strip = (n: string) => n.replace(/[%&!#$~`]+$/, "").toUpperCase();
    const decode = (varType: string, bytes: Buffer | null, what: string): Value => {
      if (!bytes) throw new ExprError(`no reply reading ${what}`);
      const d = decodeValue(varType, bytes);
      if (!d) throw new ExprError(`cannot read ${what}`);
      return varType.toUpperCase().startsWith("STRING") ? d.text : Number(d.text);
    };
    return {
      isArray: (name) => !!this.findVar(strip(name))?.v.isArray,
      element: async (name, indexes) => {
        const found = this.findVar(strip(name))!;
        if (found.v.isUDT) throw new ExprError(`${name}() is an array of TYPE; watch name(i).field`);
        const bytes = await this.readVar(found.isLocal, {
          localIndex: found.v.index,
          varType: found.v.varType,
          varSize: found.v.size,
          isArray: true,
          arrayIndexes: indexes,
        });
        return decode(found.v.varType, bytes, `${name}(${indexes.join(", ")})`);
      },
      value: async (name) => {
        const found = this.findVar(strip(name));
        if (found) {
          if (found.v.isArray) throw new ExprError(`${name} is an array; use ${name}(index)`);
          if (found.v.isUDT) throw new ExprError(`${name} is a TYPE; use ${name}.field`);
          const bytes = await this.readVar(found.isLocal, {
            localIndex: found.v.index,
            varType: found.v.varType,
            varSize: found.v.size,
          });
          return decode(found.v.varType, bytes, name);
        }
        if (name.includes(".")) {
          const leaf = this.resolveMember(name);
          if (typeof leaf === "string") throw new ExprError(leaf.replace(/^<|>$/g, ""));
          const bytes = await this.readVar(leaf.isLocal, leaf.req);
          return decode(leaf.req.varType, bytes, name);
        }
        const base = normalizeBase(name);
        const constant = this.programSyms().find(
          (sym) => sym.type === "CONST" && normalizeBase(sym.name) === base
        );
        if (constant?.value !== undefined && depth < 8) {
          return evaluateExpression(constant.value, this.exprEnv(depth + 1));
        }
        throw new ExprError(`${name} not in scope`);
      },
    };
  }

  /** Issue a get-var and resolve with the raw bytes (null on timeout). */
  private readVar(
    isLocal: boolean,
    req: {
      localIndex: number;
      varType: string;
      varSize: number;
      isArray?: boolean;
      arrayIndexes?: number[];
      element?: number;
      elementOffset?: number;
    }
  ): Promise<Buffer | null> {
    return new Promise((resolve) => {
      const tempIndex = ++this.varSeq;
      this.readPending.set(tempIndex, resolve);
      this.issueGetVar({ isLocal, scope: isLocal ? this.currentSub : "", tempIndex, ...req });
      setTimeout(() => {
        if (this.readPending.delete(tempIndex)) resolve(null);
      }, 700);
    });
  }

  /** Reply with a message, or (on hover) an error so the language hover wins. */
  private unresolved(
    response: DebugProtocol.EvaluateResponse,
    hover: boolean,
    message: string
  ): void {
    if (hover) {
      this.sendErrorResponse(response, { id: 1002, format: "" });
    } else {
      this.reply(response, message);
    }
  }

  private evaluateArray(
    response: DebugProtocol.EvaluateResponse,
    name: string,
    indexText: string,
    hover: boolean
  ): void {
    const found = this.findVar(name.toUpperCase());
    const indexes = indexText
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => !Number.isNaN(n));
    if (!found || !found.v.isArray || found.v.isUDT || indexes.length === 0) {
      this.unresolved(response, hover, "<no such array element>");
      return;
    }
    this.evalGetVar(response, found.isLocal, {
      localIndex: found.v.index,
      varType: found.v.varType,
      varSize: found.v.size,
      name: found.v.name,
      isArray: true,
      arrayIndexes: indexes,
    });
  }

  private evaluateMember(
    response: DebugProtocol.EvaluateResponse,
    expr: string,
    hover: boolean
  ): void {
    const leaf = this.resolveMember(expr);
    if (typeof leaf === "string") {
      // `{TYPE}` / `<string>` are answers, not failures.
      if (/^[{]|^<string>$/.test(leaf)) this.reply(response, leaf);
      else this.unresolved(response, hover, leaf);
      return;
    }
    this.evalGetVar(response, leaf.isLocal, { ...leaf.req, name: leaf.name });
  }

  /**
   * Byte location of `name.field.field` inside a TYPE variable, or a message
   * (`<no such field>`, `{TYPE}` for a nested TYPE, `<string>` for a
   * variable-length string member, whose text isn't stored inline).
   */
  private resolveMember(expr: string):
    | string
    | {
        isLocal: boolean;
        name: string;
        req: {
          localIndex: number;
          varType: string;
          varSize: number;
          element: number;
          elementOffset: number;
        };
      } {
    const parts = expr.split(".");
    const base = this.findVar(parts[0].replace(/[%&!#$~]+$/, "").toUpperCase());
    if (!base || !base.v.isUDT) return "<not a TYPE variable>";
    let typeName = this.udtTypeOf(base.v.name);
    let offset = 0;
    let leaf: { sendType: string; size: number } | null = null;
    for (let i = 1; i < parts.length && typeName; i++) {
      const layout = this.udtLayout(typeName);
      const field = layout?.fields.find(
        (f) => f.name.toUpperCase() === parts[i].toUpperCase()
      );
      if (!field || field.size === null || Number.isNaN(offset)) return "<no such field>";
      offset += field.offset;
      if (i === parts.length - 1) {
        if (field.isUDT) return `{${field.udtType}}`;
        if (field.isVarString) return "<string>";
        leaf = { sendType: field.sendType, size: field.size };
      } else {
        typeName = field.udtType;
      }
    }
    if (!leaf) return "<no such field>";
    return {
      isLocal: base.isLocal,
      name: parts[parts.length - 1],
      req: {
        localIndex: base.v.index,
        varType: leaf.sendType,
        varSize: leaf.size,
        element: 1,
        elementOffset: offset,
      },
    };
  }

  /** Find a variable by (upper-case) name in locals first, then globals. */
  private findVar(upper: string): { v: ResolvedVar; isLocal: boolean } | undefined {
    const local = this.currentLocalVars().find((v) => v.name === upper);
    if (local) return { v: local, isLocal: true };
    const global = this.globals.find((v) => v.name === upper);
    if (global) return { v: global, isLocal: false };
    return undefined;
  }

  /** Issue a get-var and answer an evaluate response when it replies. */
  private evalGetVar(
    response: DebugProtocol.EvaluateResponse,
    isLocal: boolean,
    o: {
      localIndex: number;
      varType: string;
      varSize: number;
      isArray?: boolean;
      arrayIndexes?: number[];
      element?: number;
      elementOffset?: number;
      name?: string;
    }
  ): void {
    if (!this.socket) {
      this.reply(response, "<no session>");
      return;
    }
    const { name, ...req } = o;
    const tempIndex = ++this.varSeq;
    this.evalPending.set(tempIndex, { response, varType: o.varType, name });
    this.issueGetVar({
      isLocal,
      scope: isLocal ? this.currentSub : "",
      tempIndex,
      ...req,
    });
    setTimeout(() => {
      if (this.evalPending.delete(tempIndex)) {
        this.reply(response, "<no reply>");
      }
    }, 700);
  }

  private reply(response: DebugProtocol.EvaluateResponse, result: string): void {
    response.body = { result, variablesReference: 0 };
    this.sendResponse(response);
  }

  protected continueRequest(
    response: DebugProtocol.ContinueResponse,
    _args: DebugProtocol.ContinueArguments
  ): void {
    this.send(VWatchOut.Run);
    this.sendResponse(response);
  }

  protected nextRequest(
    response: DebugProtocol.NextResponse,
    _args: DebugProtocol.NextArguments
  ): void {
    this.send(VWatchOut.StepOver);
    this.sendResponse(response);
  }

  protected stepInRequest(
    response: DebugProtocol.StepInResponse,
    _args: DebugProtocol.StepInArguments
  ): void {
    this.send(VWatchOut.Step);
    this.sendResponse(response);
  }

  protected stepOutRequest(
    response: DebugProtocol.StepOutResponse,
    _args: DebugProtocol.StepOutArguments
  ): void {
    this.send(VWatchOut.StepOut);
    this.sendResponse(response);
  }

  protected gotoTargetsRequest(
    response: DebugProtocol.GotoTargetsResponse,
    args: DebugProtocol.GotoTargetsArguments
  ): void {
    // Offer the requested line as a jump target ("set next line"). The target
    // id is the flattened line vwatch expects; only offer it if it maps.
    const flat = this.toFlat(args.source.path ?? this.currentFile, args.line);
    response.body = {
      targets:
        flat !== undefined
          ? [{ id: flat, label: `Line ${args.line}`, line: args.line }]
          : [],
    };
    this.sendResponse(response);
  }

  protected gotoRequest(
    response: DebugProtocol.GotoResponse,
    args: DebugProtocol.GotoArguments
  ): void {
    this.send(VWatchOut.SetNextLine, mkl(args.targetId)); // targetId is a flat line
    this.sendResponse(response);
  }

  protected pauseRequest(
    response: DebugProtocol.PauseResponse,
    _args: DebugProtocol.PauseArguments
  ): void {
    this.send(VWatchOut.Break);
    this.sendResponse(response);
  }

  protected terminateRequest(
    response: DebugProtocol.TerminateResponse,
    _args: DebugProtocol.TerminateArguments
  ): void {
    this.terminate("terminate request");
    this.sendResponse(response);
  }

  protected disconnectRequest(
    response: DebugProtocol.DisconnectResponse,
    _args: DebugProtocol.DisconnectArguments
  ): void {
    this.terminate("disconnect request");
    this.sendResponse(response);
  }

  // ---- vwatch host ---------------------------------------------------------

  private startServer(basePort: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket));
      this.server = server;
      let port = basePort;
      const tryListen = () => {
        server.once("error", (err: NodeJS.ErrnoException) => {
          if (err.code === "EADDRINUSE" && port < basePort + 50) {
            port += 1;
            setImmediate(tryListen);
          } else {
            reject(err);
          }
        });
        server.listen(port, "127.0.0.1", () => resolve(port));
      };
      tryListen();
    });
  }

  private onConnection(socket: net.Socket): void {
    if (this.socket) {
      // Only one debuggee expected; ignore extra connections.
      socket.destroy();
      return;
    }
    this.socket = socket;
    this.status("Debuggee connected.\n", { icon: "🔌", color: "green" });
    socket.on("data", (chunk) => this.onData(chunk));
    socket.on("error", () => {
      /* handled by close */
    });
    socket.on("close", () => {
      if (this.socket === socket) this.terminate("socket close");
    });
  }

  private onData(chunk: Buffer): void {
    this.reader.push(chunk);
    let raw;
    while ((raw = this.reader.next()) !== null) {
      try {
        this.dispatch(interpret(raw));
      } catch (e) {
        this.output(`[dispatch error] ${e instanceof Error ? e.stack : e}\n`, "stderr");
      }
    }
  }

  private dispatch(msg: ReturnType<typeof interpret>): void {
    this.traceRx(msg);
    switch (msg.kind) {
      case "me":
        this.onHandshake();
        break;
      case "hwnd":
        // Window handle; not needed for M1 (used for foreground on Windows).
        break;
      case "stopped":
        this.onStop(msg.line, msg.reason === "breakpoint" ? "breakpoint" : "step");
        break;
      case "currentSub":
        this.currentSub = msg.name;
        break;
      case "callStackSize":
        // The count precedes the frames; nothing to do but await "call stack".
        break;
      case "callStack":
        this.callStack = msg.frames;
        this.callStackReady = true;
        this.flushPendingStackTrace();
        break;
      case "addressRead":
        this.onAddressRead(msg.read);
        break;
      case "error":
        this.output(`Runtime error at line ${msg.line}.\n`, "stderr");
        this.onStop(msg.line, "exception");
        break;
      case "enterInput":
        this.output("(program is waiting for input)\n");
        break;
      case "quit":
        this.output(`${msg.reason}\n`);
        this.terminate("quit: " + msg.reason);
        break;
      case "unknown":
        this.output(`[vwatch] unhandled: ${msg.command}\n`);
        break;
    }
  }

  // ---- protocol tracing ----------------------------------------------------

  private tracing?: boolean;
  private isTracing(): boolean {
    if (this.tracing === undefined) {
      this.tracing = vscode.workspace
        .getConfiguration("qb64pe")
        .get<boolean>("debug.trace", true);
    }
    return this.tracing;
  }

  private traceRx(msg: ReturnType<typeof interpret>): void {
    if (!this.isTracing()) return;
    let detail = "";
    if (msg.kind === "stopped") detail = `${msg.reason} line ${msg.line}`;
    else if (msg.kind === "currentSub") detail = msg.name;
    else if (msg.kind === "callStack") detail = `${msg.frames.length} frame(s)`;
    else if (msg.kind === "callStackSize") detail = String(msg.count);
    else if (msg.kind === "quit") detail = msg.reason;
    else if (msg.kind === "unknown") detail = msg.command;
    this.output(`  ← ${msg.kind}${detail ? " " + detail : ""}\n`);
  }

  /** After the debuggee announces itself: send the setup sequence, then run. */
  private onHandshake(): void {
    if (this.launched) return;
    this.launched = true;
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);

    this.send(VWatchOut.Vwatch, "ok"); // MUST be first
    this.send(VWatchOut.LineCount, mkl(this.lineCount));

    const lines = this.allBreakpointLines();
    this.send(VWatchOut.BreakpointCount, mkl(lines.length));
    this.send(VWatchOut.BreakpointList, packLineList(lines));
    this.send(VWatchOut.SkipCount, mkl(0));
    this.send(VWatchOut.SkipList, Buffer.alloc(0));

    // `break` stops at the first line; `run` proceeds (stopping only at a
    // breakpoint on the entry line).
    this.status(
      `Handshake complete; breakpoints at [${lines.join(", ") || "none"}]; ` +
        `${this.stopOnEntry ? "stopping at entry" : "running"}.\n`,
      { icon: "🤝", color: "cyan" }
    );
    this.send(this.stopOnEntry ? VWatchOut.Break : VWatchOut.Run);
  }

  /**
   * Handle a stop. For a breakpoint with a hit-count and/or condition, decide
   * whether to actually stop: hit-counts are checked synchronously, conditions
   * are evaluated by reading a variable live (so the real stop is deferred until
   * the value arrives). Otherwise report the stop immediately.
   */
  private onStop(line: number, reason: string): void {
    if (reason === "breakpoint") {
      const bp = this.breakpointAt(line);
      if (bp) {
        if (bp.hitCondition) {
          bp.hits += 1;
          if (!hitConditionMet(bp.hitCondition, bp.hits)) {
            this.send(VWatchOut.Run); // skip this hit
            return;
          }
        }
        if (bp.condition) {
          this.checkCondition(line, bp.condition);
          return;
        }
      }
    }
    this.reportStop(line, reason);
  }

  /** Actually pause: map the flat line to its source, then notify VS Code. */
  private reportStop(flatLine: number, reason: string): void {
    const origin = this.fromFlat(flatLine);
    this.currentFile = origin?.file ?? this.program;
    this.currentLine = origin?.line ?? flatLine;
    this.status(
      `Stopped at ${path.basename(this.currentFile)}:${this.currentLine} (${reason}).\n`,
      { icon: "⏸️", color: "yellow" }
    );
    this.callStackReady = false;
    this.callStack = [];
    this.refs.reset(); // variable references are per-stop
    // The debuggee already sends "current sub" with every stop, so only the
    // call stack needs requesting (while it is polling in its main loop).
    this.send(VWatchOut.CallStack);
    const stopped = new StoppedEvent(reason, THREAD_ID);
    // Single-thread program: mark all threads stopped so VS Code reliably
    // switches the toolbar to the paused state (continue/step enabled).
    (stopped.body as DebugProtocol.StoppedEvent["body"]).allThreadsStopped = true;
    this.sendEvent(stopped);
  }

  /** tempIndex -> a deferred conditional-breakpoint decision. */
  private readonly condPending = new Map<
    number,
    { line: number; op: string; rhs: string; varType: string }
  >();

  /**
   * Evaluate a conditional breakpoint by reading its variable live, then either
   * report the stop or resume. Only simple `<var> <op> <literal>` conditions are
   * supported; anything else (or a read failure) stops, which is the safe
   * default for a breakpoint the user placed deliberately.
   */
  private checkCondition(line: number, condition: string): void {
    const parsed = parseCondition(condition);
    const found = parsed
      ? this.findVar(parsed.name.replace(/[%&!#$~]+$/, "").toUpperCase())
      : undefined;
    if (!parsed || !found || found.v.isArray || found.v.isUDT || !this.socket) {
      this.reportStop(line, "breakpoint");
      return;
    }
    const tempIndex = ++this.varSeq;
    this.condPending.set(tempIndex, {
      line,
      op: parsed.op,
      rhs: parsed.rhs,
      varType: found.v.varType,
    });
    this.issueGetVar({
      isLocal: found.isLocal,
      scope: found.isLocal ? this.currentSub : "",
      localIndex: found.v.index,
      varType: found.v.varType,
      varSize: found.v.size,
      tempIndex,
    });
    setTimeout(() => {
      if (this.condPending.delete(tempIndex)) this.reportStop(line, "breakpoint");
    }, 700);
  }

  /** The breakpoint at a flattened line, via the line map. */
  private breakpointAt(flatLine: number): BpInfo | undefined {
    const origin = this.fromFlat(flatLine);
    if (!origin) return undefined;
    return this.breakpoints
      .get(normalizePath(origin.file))
      ?.find((b) => b.line === origin.line);
  }

  /** Every breakpoint as a flattened line number to send to vwatch. */
  private allBreakpointLines(): number[] {
    const set = new Set<number>();
    for (const [key, bps] of this.breakpoints) {
      const byLine = this.flatByFile.get(key);
      for (const b of bps) {
        const flat = byLine?.get(b.line);
        if (flat !== undefined) set.add(flat);
      }
    }
    return [...set].sort((a, b) => a - b);
  }

  private send(command: string, value?: Buffer | string): void {
    if (!this.socket) return;
    if (this.isTracing()) {
      let detail = "";
      if (Buffer.isBuffer(value) && value.length === 4) {
        detail = " " + value.readInt32LE(0);
      } else if (typeof value === "string") {
        detail = " " + value;
      }
      this.output(`  → ${command}${detail}\n`);
    }
    this.socket.write(encode(command, value));
  }

  // ---- compile + spawn -----------------------------------------------------

  private resolveCompilerPath(args: QB64LaunchArguments): string {
    return unquotePath(args.compilerPath) || configuredCompilerPath();
  }

  /**
   * Flatten the program's $INCLUDE graph into a temp file to compile, recording
   * the flattened-line → (file, line) map. `$DEBUG` is appended if absent
   * (a global toggle; appending keeps flattened line numbers intact).
   */
  private prepareCompiledProgram(args: QB64LaunchArguments): void {
    const resolver = createIncludeResolver([path.dirname(this.program)]);
    const result = flatten(normalizePath(this.program), {
      readFile: (p) => {
        try {
          return fs.readFileSync(p, "latin1");
        } catch {
          return null;
        }
      },
      resolve: (spec, from) => resolver(from, spec),
      resolveLibrary: (spec, from) => this.resolveLibrary(spec, from),
    });
    this.origins = result.origins;
    this.flatByFile = buildReverseMap(result.origins, normalizePath);

    const hasDebug = /^[ \t]*\$DEBUG\b/im.test(result.text);
    if (!hasDebug && args.autoAddDebug === false) {
      throw new Error(
        "Program has no $DEBUG metacommand and qb64pe.debug.autoAddDebug is off."
      );
    }
    // The source may compile from the temp folder, so file paths the compiler
    // resolves against the source's folder must be made absolute (DECLARE
    // LIBRARY is handled by flatten).
    let text = absolutizeMetaPaths(result.text, result.origins);
    // macOS / Windows keep the window on top from inside the program: append
    // the helper's DECLARE LIBRARY (after everything, so line numbers hold).
    if (
      keepAboveIsCompiledIn() &&
      vscode.workspace.getConfiguration("qb64pe").get<boolean>("debug.keepWindowOnTop", false)
    ) {
      try {
        text += os.EOL + keepAboveDeclareLines().join(os.EOL) + os.EOL;
      } catch (err) {
        this.output(`keep on top: could not write helper header: ${err}\n`, "stderr");
      }
    }
    this.flatText = hasDebug ? text : text + os.EOL + "$DEBUG" + os.EOL;

    const base = path.basename(this.program, path.extname(this.program));
    // The temp file is written later (only on a cache miss).
    this.compiledProgram = path.join(
      this.tempDirFor(),
      `.${base}.debug${path.extname(this.program)}`
    );
    this.tempProgram = this.compiledProgram;
    if (this.isTracing()) {
      this.output(
        `Flattened ${this.flatByFile.size} file(s) into ${this.origins.length} lines.\n`
      );
    }
  }

  /**
   * Where the flattened `.NAME.debug.BAS` + `.manifest` (the build cache) live.
   * "system" (default): a stable per-program folder under the OS temp dir, so
   * the cache survives between sessions without cluttering the project and the
   * OS clears it eventually. "program": next to the program (the old behavior).
   */
  private tempDirFor(): string {
    const where = vscode.workspace
      .getConfiguration("qb64pe")
      .get<string>("debug.tempFolder", "system");
    if (where === "program") return path.dirname(this.program);
    const id = crypto.createHash("sha1").update(normalizePath(this.program)).digest("hex").slice(0, 10);
    const base = path.basename(this.program, path.extname(this.program)).replace(/[^\w.-]+/g, "_");
    const dir = path.join(os.tmpdir(), "qb64pe-vscode", `${base}-${id}`);
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch (err) {
      this.output(`Could not create ${dir} (${err}); using the program's folder.\n`, "stderr");
      return path.dirname(this.program);
    }
  }

  private buildCachePath(): string {
    // Named after the setting, so turning it on recompiles (and so checks) a
    // program whose source hasn't changed.
    return this.compiledProgram + (isCompilerOptionExplicitEnabled() ? ".explicit" : "") + ".manifest";
  }

  /**
   * If caching is on and the previous build's flattened source matches the
   * current one (byte-identical), and the executable + cached manifest still
   * exist, reuse them and skip compilation entirely. Returns the exe or null.
   */
  private tryUseCachedBuild(
    args: QB64LaunchArguments,
    exePath: string
  ): string | undefined {
    const cfg = vscode.workspace.getConfiguration("qb64pe");
    const enabled = args.cacheBuild ?? cfg.get<boolean>("debug.cacheBuild", true);
    if (!enabled) return undefined;
    try {
      if (fs.readFileSync(this.compiledProgram, "latin1") !== this.flatText) {
        return undefined; // source changed → must recompile
      }
      const exe = this.findProducedExe(exePath);
      if (!exe) return undefined;
      const cache = this.buildCachePath();
      if (!fs.existsSync(cache)) return undefined;
      this.generatedC = fs.readFileSync(cache, "latin1");
      this.globals = resolveGlobals(this.generatedC);
      return exe;
    } catch {
      return undefined;
    }
  }

  /** Persist the variable manifest next to the temp so a cache hit can reuse it. */
  private saveBuildCache(): void {
    try {
      fs.writeFileSync(this.buildCachePath(), this.generatedC, "latin1");
    } catch {
      /* non-fatal: next run just recompiles */
    }
  }

  /**
   * A `DECLARE LIBRARY "spec"` header lives next to its declaring file; after
   * flattening moves the declaration, rewrite the spec to that absolute path so
   * the compiler still finds the header. Only user libraries (a sibling
   * `spec.h`) are rewritten; system libraries are left alone.
   */
  private resolveLibrary(spec: string, fromFile: string): string | null {
    if (!spec) return null;
    const clean = spec.replace(/^\.[\\/]/, "").replace(/\\/g, "/");
    if (path.isAbsolute(clean)) return null;
    const dir = path.dirname(fromFile);
    // A header, the library itself, or QB64's lib<name> form: any of these
    // means the spec is local and must be absolutized to compile from temp.
    const stem = path.join(dir, clean);
    const libStem = path.join(path.dirname(stem), "lib" + path.basename(stem));
    const exts = ["", ".h", ".hpp", ".a", ".o", ".so", ".dll", ".dylib"];
    const hasHeader = exts.some(
      (ext) => fs.existsSync(stem + ext) || (ext !== "" && fs.existsSync(libStem + ext))
    );
    return hasHeader ? path.join(dir, clean).replace(/\\/g, "/") : null;
  }

  /** Flattened line for an editor (file, line), if it maps. */
  private toFlat(file: string, line: number): number | undefined {
    return this.flatByFile.get(normalizePath(file))?.get(line);
  }

  /** Original (file, line) for a flattened line, if it maps. */
  private fromFlat(flatLine: number): LineOrigin | undefined {
    return this.origins[flatLine - 1];
  }

  private exePathFor(_sourceFile: string): string {
    // Always beside the program (even when the source compiled is in temp), so
    // its working directory and relative runtime paths are the program's own.
    const dir = path.dirname(this.program);
    const base = path.basename(this.program, path.extname(this.program));
    // Configurable per-OS (qb64pe.run.*ExecutableExtension); defaults .exe on
    // Windows, .run on Linux/macOS. findProducedExe() still probes in case the
    // compiler names it differently.
    return path.join(dir, base + executableExtension());
  }

  /**
   * Find the executable the compiler actually produced. QB64PE keeps a `.run`
   * extension but drops `.exe` on non-Windows (and platforms vary), so probe the
   * likely names first, then fall back to scanning the folder for a matching
   * binary — so an unexpected name on macOS/Windows still launches.
   */
  private findProducedExe(exePath: string): string | undefined {
    const stem = exePath.replace(/\.(run|exe)$/i, "");
    const isFile = (p: string) => {
      try {
        return fs.existsSync(p) && fs.statSync(p).isFile();
      } catch {
        return false;
      }
    };
    const named = [exePath, stem + ".run", stem + ".exe", stem].find(isFile);
    if (named) return named;

    // Fallback: any freshly-produced file in the folder that starts with the
    // program's base name and isn't obviously source/build debris.
    try {
      const dir = path.dirname(stem);
      const base = path.basename(stem).toLowerCase();
      const skip = /\.(bas|bi|bm|o|a|h|c|cpp|txt|md|manifest|map|obj|lib)$/i;
      const matches = fs
        .readdirSync(dir)
        .filter((n) => n.toLowerCase().startsWith(base) && !skip.test(n))
        .map((n) => path.join(dir, n))
        .filter(isFile)
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      return matches[0];
    } catch {
      return undefined;
    }
  }

  private compile(
    compilerPath: string,
    sourceFile: string,
    exePath: string
  ): Promise<boolean> {
    return new Promise((resolve) => {
      // Parallelize the C++/g++ phase — the big win on large projects. 0/unset
      // = auto-detect cores; 1 = single-threaded escape hatch.
      const cfg = vscode.workspace.getConfiguration("qb64pe");
      // Shared with the Ctrl+F5 build & run (DebugAdapterDescriptorFactory), so
      // both honor the same qb64pe.debug.* compiler settings — the debug build
      // just adds $DEBUG (via the flattened source) on top.
      const { procs, args: settingArgs } = compilerSettingArgs(this.args);
      const args = ["-c", sourceFile, "-o", exePath, "-x", ...settingArgs];

      // Show the exact build command (a divider separates it from the stats).
      const q = (a: string) => (/\s/.test(a) ? `"${a}"` : a);
      const cmdStr = [compilerPath, ...args].map(q).join(" ");
      const decorate = (this.decorateConsole ??= cfg.get<boolean>("debug.decorateConsole", true));
      this.divider("🛠️  Build command");
      this.output((decorate ? `  ${ANSI.cyan}${cmdStr}${ANSI.reset}` : `  ${cmdStr}`) + "\n");
      this.rule();

      const t0 = Date.now();
      this.status(
        `Compiling ${path.basename(sourceFile)} with $DEBUG (${procs} compiler process${procs === 1 ? "" : "es"})...\n`,
        { icon: "🔨", color: "cyan" }
      );
      const proc = cp.spawn(compilerPath, args, { cwd: path.dirname(this.program) });
      proc.stdout?.on("data", (d) => this.output(d.toString()));
      proc.stderr?.on("data", (d) => this.output(d.toString(), "stderr"));
      proc.on("error", (err) => {
        this.status(`Failed to run compiler: ${err.message}\n`, { icon: "❌", color: "red", category: "stderr" });
        resolve(false);
      });
      proc.on("close", (code) => {
        this.status(
          `Compile ${code === 0 ? "succeeded" : "FAILED (exit " + code + ")"} in ${this.humanDuration(Date.now() - t0)}\n`,
          code === 0
            ? { icon: "✅", color: "green" }
            : { icon: "❌", color: "red", category: "stderr" }
        );
        resolve(code === 0);
      });
    });
  }

  private spawnDebuggee(exePath: string, port: number): void {
    this.status(`Launching (QB64DEBUGPORT=${port})...\n`, { icon: "🚀", color: "cyan" });
    const child = cp.spawn(exePath, [], {
      cwd: path.dirname(exePath),
      env: { ...process.env, QB64DEBUGPORT: String(port) },
    });
    this.child = child;
    if (
      child.pid &&
      vscode.workspace.getConfiguration("qb64pe").get<boolean>("debug.keepWindowOnTop", false)
    ) {
      this.keepAbove = keepWindowAbove(child.pid, (msg) => this.output(`${msg}\n`, "stderr"));
    }
    child.stdout?.on("data", (d) => this.output(d.toString()));
    child.stderr?.on("data", (d) => this.output(d.toString(), "stderr"));
    child.on("error", (err) => {
      this.output(`Failed to launch program: ${err.message}\n`, "stderr");
      this.terminate("child error");
    });
    child.on("close", () => {
      // The socket 'close' usually fires first; this is a backstop.
      this.terminate("child close");
    });
  }

  // ---- source mapping ------------------------------------------------------

  private sourceFor(file: string): Source {
    return new Source(path.basename(file), file);
  }

  // ---- teardown ------------------------------------------------------------

  private terminated = false;
  private terminate(reason = "unknown"): void {
    if (!this.terminated) this.status(`Session ending (${reason}).\n`, { icon: "⏹️", color: "dim" });
    if (this.terminated) return;
    this.terminated = true;
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    try {
      if (this.socket) {
        this.send(VWatchOut.Free);
        this.socket.destroy();
      }
    } catch {
      /* ignore */
    }
    this.keepAbove?.dispose();
    try {
      this.child?.kill();
    } catch {
      /* ignore */
    }
    try {
      this.server?.close();
    } catch {
      /* ignore */
    }
    // The flattened temp + its .manifest are the build cache; they are left in
    // place (system temp or the program's folder, per qb64pe.debug.tempFolder)
    // so an unchanged program relaunches without recompiling.
    this.sendEvent(new TerminatedEvent());
  }

  private output(text: string, category: "stdout" | "stderr" = "stdout"): void {
    this.sendEvent(new OutputEvent(text, category));
  }

  /**
   * Emit a timestamped launcher milestone (compile start/end, connect, stop, …)
   * with an optional emoji + ANSI colour (the Debug Console renders SGR codes).
   * Decorations are toggled by qb64pe.debug.decorateConsole; the timestamp is
   * always shown. Raw compiler/program output and trace lines stay on plain
   * output() so the progress bar and program text aren't prefixed.
   */
  private status(
    text: string,
    opts: { icon?: string; color?: keyof typeof ANSI; category?: "stdout" | "stderr" } = {}
  ): void {
    const cfg = vscode.workspace.getConfiguration("qb64pe");
    const decorate = (this.decorateConsole ??= cfg.get<boolean>("debug.decorateConsole", true));
    const use12 = (this.time12h ??= cfg.get<string>("debug.timeFormat", "12-hour") !== "24-hour");
    const d = new Date();
    const p = (n: number, w = 2) => String(n).padStart(w, "0");
    const h = d.getHours();
    const hms = `${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
    const ts = use12
      ? `${(h % 12) || 12}:${hms} ${h < 12 ? "AM" : "PM"}`
      : `${p(h)}:${hms}`;
    const nl = text.endsWith("\n");
    const body = nl ? text.slice(0, -1) : text;
    let line: string;
    if (decorate) {
      const icon = opts.icon ? `${opts.icon} ` : "";
      const col = opts.color ? ANSI[opts.color] : "";
      line = `${ANSI.dim}[${ts}]${ANSI.reset} ${icon}${col}${body}${col ? ANSI.reset : ""}`;
    } else {
      line = `[${ts}] ${body}`;
    }
    this.output(line + (nl ? "\n" : ""), opts.category ?? "stdout");
  }
  private decorateConsole?: boolean;
  private time12h?: boolean;

  /** "45.6s", "9m 5.6s (545.6s)", "1h 2m 3.0s (3723.0s)" — human first, raw secs in parens. */
  private humanDuration(ms: number): string {
    const total = ms / 1000;
    const secs = `${total.toFixed(1)}s`;
    if (total < 60) return secs;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const parts = [];
    if (h) parts.push(`${h}h`);
    parts.push(`${m}m`);
    parts.push(`${s.toFixed(1)}s`);
    return `${parts.join(" ")} (${secs})`;
  }

  /** A plain full-width horizontal rule (no title), to close a section. */
  private rule(): void {
    const decorate = (this.decorateConsole ??= vscode.workspace
      .getConfiguration("qb64pe")
      .get<boolean>("debug.decorateConsole", true));
    const line = "─".repeat(64);
    this.output((decorate ? `${ANSI.cyan}${line}${ANSI.reset}` : line) + "\n");
  }

  /** A full-width rule with a centered-ish title, to separate F5 runs. */
  private divider(title: string): void {
    const decorate = (this.decorateConsole ??= vscode.workspace
      .getConfiguration("qb64pe")
      .get<boolean>("debug.decorateConsole", true));
    const rule = "─".repeat(64);
    if (decorate) {
      this.output(
        `${ANSI.cyan}${rule}${ANSI.reset}\n${ANSI.bold}${ANSI.cyan}  ${title}${ANSI.reset}\n${ANSI.cyan}${rule}${ANSI.reset}\n`
      );
    } else {
      this.output(`${rule}\n  ${title}\n${rule}\n`);
    }
  }

  /**
   * A one-time "character sheet" for the program: how many files/directories
   * were flattened into one, line counts, and symbol tallies (SUBs, FUNCTIONs,
   * TYPEs, CONSTs, variables by type, DECLARE LIBRARY). Printed under the run
   * divider. Best-effort — wrapped so a stats hiccup never blocks a debug run.
   */
  private logProgramStats(): void {
    try {
      const decorate = (this.decorateConsole ??= vscode.workspace
        .getConfiguration("qb64pe")
        .get<boolean>("debug.decorateConsole", true));
      const n = (x: number) => x.toLocaleString("en-US");
      const dim = (t: string) => (decorate ? `${ANSI.dim}${t}${ANSI.reset}` : t);

      // Files / directories / lines from the flatten origins + text.
      const files = new Set<string>();
      const dirs = new Set<string>();
      for (const o of this.origins) {
        files.add(o.file);
        dirs.add(path.dirname(o.file));
      }
      const lines = this.flatText.split(/\r?\n/);
      let code = 0;
      for (const raw of lines) {
        const t = raw.trim();
        if (t && !t.startsWith("'") && !/^REM(\s|$)/i.test(t)) code++;
      }

      // Symbol tallies from the parsed flattened program.
      const syms = this.programSyms();
      const isRoutine = (s: QB64Symbol, t: "SUB" | "FUNCTION") => s.type === t;
      const subs = syms.filter((s) => isRoutine(s, "SUB") && !s.isExternal).length;
      const funcs = syms.filter((s) => isRoutine(s, "FUNCTION") && !s.isExternal).length;
      const ext = syms.filter((s) => (s.type === "SUB" || s.type === "FUNCTION") && s.isExternal);
      const libs = new Set(ext.map((s) => s.library).filter((x): x is string => !!x));
      const types = syms.filter((s) => s.type === "TYPE").length;
      const consts = syms.filter((s) => s.type === "CONST").length;
      const labels = syms.filter((s) => s.type === "LABEL").length;
      // Split variables into built-in scalar types (shown in full — there are
      // only ~15) vs user-defined TYPE (UDT) variables (summarized), so the
      // breakdown is meaningful instead of "+N more" distinct type names.
      const vars = syms.filter((s) => s.type === "VARIABLE");
      const typeSet = this.types();
      const builtin = new Map<string, number>();
      const udtTypes = new Set<string>();
      let udtVars = 0;
      let untyped = 0;
      for (const v of vars) {
        if (!v.dataType) {
          untyped++;
          continue;
        }
        const key = v.dataType.toUpperCase();
        if (typeSet.has(key)) {
          udtVars++;
          udtTypes.add(key);
        } else {
          builtin.set(key, (builtin.get(key) ?? 0) + 1);
        }
      }
      // ---- pretty aligned table ----
      const col = (t: string, c: keyof typeof ANSI) => (decorate ? `${ANSI[c]}${t}${ANSI.reset}` : t);
      const lbl = (t: string, w: number) => col(t.padEnd(w), "cyan");
      const val = (v: number, w: number) => col(n(v).padStart(w), "green");
      const header = (t: string) =>
        this.output((decorate ? `${ANSI.magenta}${ANSI.bold}  ${t}${ANSI.reset}` : `  ${t}`) + "\n");

      // Two-column key/value grid.
      header("📊 Program");
      const grid: Array<[string, number, string, number]> = [
        ["Files", files.size, "SUBs", subs],
        ["Directories", dirs.size, "FUNCTIONs", funcs],
        ["Lines", lines.length, "TYPEs", types],
        ["Code lines", code, "CONSTs", consts],
        ["Libraries", libs.size, "Labels", labels],
        ["Lib routines", ext.length, "Variables", vars.length],
      ];
      const w0 = Math.max(...grid.map((r) => r[0].length));
      const w1 = Math.max(...grid.map((r) => n(r[1]).length));
      const w2 = Math.max(...grid.map((r) => r[2].length));
      const w3 = Math.max(...grid.map((r) => n(r[3]).length));
      for (const [a, b, c, d] of grid) {
        this.output(`    ${lbl(a, w0)}  ${val(b, w1)}      ${lbl(c, w2)}  ${val(d, w3)}\n`);
      }

      // Variables by type — aligned, counts right-justified.
      const entries = [...builtin.entries()].sort((a, b) => b[1] - a[1]);
      if (entries.length || udtVars || untyped) {
        header("🔤 Variables by type");
        const rows: Array<[string, number, string?]> = entries.map(([t, c]) => [t, c]);
        if (udtVars) rows.push(["UDT-typed", udtVars, `in ${n(udtTypes.size)} type${udtTypes.size === 1 ? "" : "s"}`]);
        if (untyped) rows.push(["untyped", untyped]);
        const tw = Math.max(...rows.map((r) => r[0].length));
        const cw = Math.max(...rows.map((r) => n(r[1]).length));
        for (const [t, c, note] of rows) {
          this.output(`      ${lbl(t, tw)}  ${val(c, cw)}${note ? "  " + dim(note) : ""}\n`);
        }
      }
    } catch {
      /* stats are cosmetic — never block a debug run */
    }
  }

  private fail(response: DebugProtocol.Response, message: string): void {
    this.output(message + "\n", "stderr");
    this.sendErrorResponse(response, { id: 1001, format: message });
    this.terminate("fail: " + message);
  }
}

