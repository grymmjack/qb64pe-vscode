import * as assert from "assert";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";

// End-to-end smoke test: every language provider exercised through VS Code's
// own execute*Provider commands against the fixture workspace.
const FIXTURES = path.resolve(__dirname, "../../../../test/fixtures");
const BASICS = path.join(FIXTURES, "basics.bas");
const MAIN = path.join(FIXTURES, "include/main.bas");

async function waitFor(cond: () => boolean, timeoutMs = 3000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

let basics: vscode.TextDocument;
let scratch: vscode.TextDocument;
let scratchPath: string;

function pos(doc: vscode.TextDocument, needle: string, offset = 0): vscode.Position {
  for (let i = 0; i < doc.lineCount; i++) {
    const c = doc.lineAt(i).text.indexOf(needle);
    if (c >= 0) return new vscode.Position(i, c + offset);
  }
  throw new Error(`"${needle}" not found in ${doc.fileName}`);
}
const line = (doc: vscode.TextDocument, needle: string) => pos(doc, needle).line;

describe("QB64PE providers (extension host)", function () {
  before(async () => {
    basics = await vscode.workspace.openTextDocument(BASICS);
    await vscode.window.showTextDocument(basics);
    const ext = vscode.extensions.getExtension("grymmjack.qb64pe")!;
    const api = await ext.activate();
    await api.workspaceIndex.whenReady();

    scratchPath = path.join(os.tmpdir(), `qb64pe-int-${process.pid}.bas`);
    fs.writeFileSync(
      scratchPath,
      ["TYPE Vec2", "    x AS SINGLE", "    y AS SINGLE", "END TYPE", "DIM p AS Vec2", "p.x = 1", "p.", "PRINT p.x", ""].join("\n")
    );
    scratch = await vscode.workspace.openTextDocument(scratchPath);
  });

  after(() => {
    try { fs.unlinkSync(scratchPath); } catch { /* ignore */ }
  });

  it("go to definition", async () => {
    const defs = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeDefinitionProvider", basics.uri, pos(basics, "PRINT Add(1, 2)", 6));
    assert.strictEqual(defs.length, 1);
    assert.strictEqual(defs[0].range.start.line, line(basics, "FUNCTION Add"));
    assert.strictEqual(defs[0].range.start.character, "FUNCTION ".length);
  });

  it("go to definition across an $INCLUDE", async () => {
    const main = await vscode.workspace.openTextDocument(MAIN);
    const defs = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeDefinitionProvider", main.uri, pos(main, "DeepValue&"));
    assert.strictEqual(path.basename(defs[0].uri.fsPath), "deep.bm");
    const file = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeDefinitionProvider", main.uri, pos(main, "'$INCLUDE:'lib.bi'", 12));
    assert.strictEqual(path.basename(file[0].uri.fsPath), "lib.bi");
  });

  it("find references", async () => {
    const refs = await vscode.commands.executeCommand<vscode.Location[]>(
      "vscode.executeReferenceProvider", basics.uri, pos(basics, "SUB InitGame", 4));
    assert.deepStrictEqual(refs.map((r) => r.range.start.line).sort((a, b) => a - b),
      [line(basics, "InitGame"), line(basics, "SUB InitGame")]);
  });

  it("hover", async () => {
    const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
      "vscode.executeHoverProvider", basics.uri, pos(basics, "PRINT Add(1, 2)", 6));
    const text = (hovers[0].contents[0] as vscode.MarkdownString).value;
    assert.ok(text.includes("FUNCTION Add (a AS INTEGER, b AS INTEGER)"), text);
    assert.ok(text.includes("Adds two integers."), text);
  });

  it("document symbols (outline) with hierarchy", async () => {
    const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
      "vscode.executeDocumentSymbolProvider", basics.uri);
    const init = symbols.find((s) => s.name === "InitGame")!;
    assert.deepStrictEqual(init.children.map((c) => c.name), ["initialised", "i"]);
    assert.strictEqual(init.range.end.line, line(basics, "END SUB"));
  });

  it("completion lists in-scope user symbols before keywords", async () => {
    const list = await vscode.commands.executeCommand<vscode.CompletionList>(
      "vscode.executeCompletionItemProvider", basics.uri, pos(basics, "PRINT Add(1, 2)", 5));
    const labels = list.items.map((i) => String(i.label));
    assert.ok(labels.includes("InitGame") && labels.includes("PRINT"), labels.slice(0, 20).join());
    const sorted = [...list.items].sort((a, b) => String(a.sortText ?? a.label).localeCompare(String(b.sortText ?? b.label)));
    assert.ok(sorted.findIndex((i) => i.label === "InitGame") < sorted.findIndex((i) => i.label === "PRINT"));
  });

  it("member completion after a dot", async () => {
    const list = await vscode.commands.executeCommand<vscode.CompletionList>(
      "vscode.executeCompletionItemProvider", scratch.uri, new vscode.Position(6, 2), ".");
    assert.deepStrictEqual(list.items.map((i) => String(i.label)), ["x", "y"]);
  });

  it("signature help", async () => {
    const help = await vscode.commands.executeCommand<vscode.SignatureHelp>(
      "vscode.executeSignatureHelpProvider", basics.uri, pos(basics, "PRINT Add(1, 2)", "PRINT Add(1, ".length), "(");
    assert.ok(help.signatures[0].label.startsWith("FUNCTION Add"), help.signatures[0].label);
    assert.strictEqual(help.activeParameter, 1);
  });

  it("rename", async () => {
    const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      "vscode.executeDocumentRenameProvider", scratch.uri, new vscode.Position(4, 4), "player");
    const edits = edit.get(scratch.uri);
    assert.strictEqual(edits.length, 4); // DIM p, p.x =, p., PRINT p.x
    assert.ok(edits.every((e) => e.newText === "player"));
  });

  it("document highlights", async () => {
    const highlights = await vscode.commands.executeCommand<vscode.DocumentHighlight[]>(
      "vscode.executeDocumentHighlights", basics.uri, pos(basics, "X = X + 1"));
    assert.strictEqual(highlights.length, 3);
    assert.strictEqual(highlights.filter((h) => h.kind === vscode.DocumentHighlightKind.Write).length, 2);
  });

  it("workspace symbols", async () => {
    const symbols = await vscode.commands.executeCommand<vscode.SymbolInformation[]>(
      "vscode.executeWorkspaceSymbolProvider", "DeepVal");
    assert.ok(symbols.some((s) => s.name === "DeepValue&"));
  });

  it("folding ranges", async () => {
    const ranges = await vscode.commands.executeCommand<vscode.FoldingRange[]>(
      "vscode.executeFoldingRangeProvider", basics.uri);
    assert.ok(ranges.some((r) => r.start === line(basics, "SUB InitGame") && r.end === line(basics, "END SUB") - 1));
  });

  it("hover uses live-converted help from the installed QB64PE source", async () => {
    const install = path.resolve(__dirname, "../../../../test/fixtures/qb64pe-install");
    const cfg = vscode.workspace.getConfiguration("qb64pe");
    await cfg.update("installPath", install, vscode.ConfigurationTarget.Global);
    try {
      const kw = path.join(os.tmpdir(), `qb64pe-help-${process.pid}.bas`);
      fs.writeFileSync(kw, "c = _RGB32(255, 0, 0)\n");
      const doc = await vscode.workspace.openTextDocument(kw);
      const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider", doc.uri, new vscode.Position(0, 6));
      const text = (hovers[0].contents[0] as vscode.MarkdownString).value;
      assert.ok(text.includes("## [_RGB32]"), "live title header");
      assert.ok(text.includes("#### PARAMETERS"), "converted section");
      assert.ok(text.includes('<span style="color:#'), "coloured output preserved");
      assert.ok(text.includes("<style"), "hover style header prepended");
      assert.ok(!text.includes("{{") && !text.includes("[["), "no raw wiki markup");
      fs.unlinkSync(kw);

      // A keyword the install does not ship falls back to the bundled snapshot.
      const kw2 = path.join(os.tmpdir(), `qb64pe-help2-${process.pid}.bas`);
      fs.writeFileSync(kw2, "LOCATE 1, 1\n");
      const doc2 = await vscode.workspace.openTextDocument(kw2);
      const h2 = await vscode.commands.executeCommand<vscode.Hover[]>(
        "vscode.executeHoverProvider", doc2.uri, new vscode.Position(0, 1));
      assert.ok(h2.length > 0 && (h2[0].contents[0] as vscode.MarkdownString).value.length > 0,
        "bundled fallback still provides LOCATE help");
      fs.unlinkSync(kw2);
    } finally {
      await cfg.update("installPath", undefined, vscode.ConfigurationTarget.Global);
    }
  });

  it("F1 (extension.showHelp) opens the live-converted page", async () => {
    const install = path.resolve(__dirname, "../../../../test/fixtures/qb64pe-install");
    const cfg = vscode.workspace.getConfiguration("qb64pe");
    await cfg.update("installPath", install, vscode.ConfigurationTarget.Global);
    await cfg.update("isOpenHelpInEditModeEnabled", false, vscode.ConfigurationTarget.Global);
    const file = path.join(os.tmpdir(), `qb64pe-f1-${process.pid}.bas`);
    fs.writeFileSync(file, "c = _RGB32(1, 2, 3)\n");
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      const editor = await vscode.window.showTextDocument(doc);
      editor.selection = new vscode.Selection(0, 4, 0, 10); // select "_RGB32"
      await vscode.commands.executeCommand("extension.showHelp");

      const opened = await waitFor(() =>
        vscode.window.tabGroups.all
          .flatMap((g) => g.tabs)
          .some((t) => /RGB32/i.test(t.label))
      );
      assert.ok(opened, "a preview/editor tab for _RGB32 should open");
    } finally {
      await vscode.commands.executeCommand("workbench.action.closeAllEditors");
      await cfg.update("installPath", undefined, vscode.ConfigurationTarget.Global);
      fs.unlinkSync(file);
    }
  });

  it("call hierarchy", async () => {
    const [item] = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
      "vscode.prepareCallHierarchy", basics.uri, pos(basics, "FUNCTION Add", 9));
    assert.strictEqual(item.name, "Add");
    const incoming = await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>(
      "vscode.provideIncomingCalls", item);
    assert.strictEqual(incoming.length, 1);
    assert.strictEqual(incoming[0].from.name, "basics.bas"); // module-level PRINT Add(1, 2)
    assert.strictEqual(incoming[0].fromRanges[0].start.line, line(basics, "PRINT Add(1, 2)"));
  });

  it("semantic tokens", async () => {
    const tokens = await vscode.commands.executeCommand<vscode.SemanticTokens>(
      "vscode.provideDocumentSemanticTokens", basics.uri);
    assert.ok(tokens && tokens.data.length >= 5 * 10, `got ${tokens?.data.length ?? 0} ints`);
  });

  it("format puts labels on their own line, but not `Sub1: Sub2` calls", async () => {
    const file = path.join(os.tmpdir(), `qb64pe-int-labels-${process.pid}.bas`);
    fs.writeFileSync(file, ["retry: PRINT 1", "Sub1: Sub2", "GOTO retry", "SUB Sub1", "END SUB", "SUB Sub2", "END SUB", ""].join("\n"));
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
        "vscode.executeFormatDocumentProvider", doc.uri, { tabSize: 4, insertSpaces: true });
      const out = new vscode.WorkspaceEdit();
      out.set(doc.uri, edits ?? []);
      await vscode.workspace.applyEdit(out);
      assert.deepStrictEqual(doc.getText().split("\n").slice(0, 4), ["retry:", "PRINT 1", "Sub1: Sub2", "GOTO retry"]);
    } finally {
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  });

  it("format leaves comments untouched (whole-line, REM and trailing)", async () => {
    const file = path.join(os.tmpdir(), `qb64pe-int-comments-${process.pid}.bas`);
    const src = [
      "' if x=1 then print a-b, c:d",
      "REM print x+y  ;  end",
      "x=1+2 ' set x=1+2 and print it: done",
      "if x=3 then print x '   keep   SPACING, \"quotes\" -1",
      "remaining=5",
      "",
    ];
    fs.writeFileSync(file, src.join("\n"));
    const config = vscode.workspace.getConfiguration("qb64pe");
    await config.update("isFormatEnabled", true, vscode.ConfigurationTarget.Global);
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
        "vscode.executeFormatDocumentProvider", doc.uri, { tabSize: 4, insertSpaces: true });
      const out = new vscode.WorkspaceEdit();
      out.set(doc.uri, edits ?? []);
      await vscode.workspace.applyEdit(out);
      const lines = doc.getText().split("\n");
      assert.strictEqual(lines[0], src[0]);
      assert.strictEqual(lines[1], src[1]);
      assert.ok(lines[2].endsWith(" ' set x=1+2 and print it: done"), lines[2]);
      assert.ok(lines[3].endsWith(" '   keep   SPACING, \"quotes\" -1"), lines[3]);
      assert.ok(/^\S+ = 1 \+ 2 '/.test(lines[2]), lines[2]);
      assert.ok(!/'/.test(lines[4]), lines[4]);
    } finally {
      await config.update("isFormatEnabled", undefined, vscode.ConfigurationTarget.Global);
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  });

  it("Run Without Debugging builds and runs a program in a folder with spaces", async function () {
    const compiler = process.env.QB64PE_COMPILER ?? path.resolve(__dirname, "../../../../../qb64pe/qb64pe");
    if (!fs.existsSync(compiler)) return this.skip();
    this.timeout(90000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qb64pe int run "));
    const file = path.join(dir, "my program.bas");
    const result = path.join(dir, "ran.txt");
    fs.writeFileSync(file, ["$CONSOLE:ONLY", `OPEN "${result}" FOR OUTPUT AS #1`, 'PRINT #1, "ok"', "CLOSE #1", "SYSTEM", ""].join("\n"));
    const config = vscode.workspace.getConfiguration("qb64pe");
    // Quoted on purpose: people quote the setting when the path has spaces.
    await config.update("compilerPath", `"${compiler}"`, vscode.ConfigurationTarget.Global);
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc);
      await vscode.debug.startDebugging(undefined, { type: "QB64PE", request: "launch", name: "run" }, { noDebug: true });
      assert.ok(await waitFor(() => fs.existsSync(result), 80000), "the program was not built and run");
    } finally {
      await config.update("compilerPath", undefined, vscode.ConfigurationTarget.Global);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("F5 enforces declarations when asked, without reusing an older build", async function () {
    const compiler = process.env.QB64PE_COMPILER ?? path.resolve(__dirname, "../../../../../qb64pe/qb64pe");
    if (!fs.existsSync(compiler)) return this.skip();
    this.timeout(120000);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qb64pe int debug "));
    const file = path.join(dir, "my program.bas");
    fs.writeFileSync(file, "$CONSOLE:ONLY\nx = 1\nPRINT x\nSYSTEM\n");
    const config = vscode.workspace.getConfiguration("qb64pe");
    const set = (key: string, value: unknown) => config.update(key, value, vscode.ConfigurationTarget.Global);
    const launches: { success: boolean; message?: string }[] = [];
    let ended = 0;
    const tracker = vscode.debug.registerDebugAdapterTrackerFactory("QB64PE", {
      createDebugAdapterTracker: () => ({
        onDidSendMessage: (m) => {
          if (m.type === "response" && m.command === "launch") launches.push({ success: m.success, message: m.message });
        },
      }),
    });
    const onEnd = vscode.debug.onDidTerminateDebugSession(() => ended++);
    const debug = async () => {
      const n = launches.length;
      const e = ended;
      vscode.debug.startDebugging(undefined, { type: "QB64PE", request: "launch", name: "debug", program: file })
        .then(undefined, () => { /* a failed launch is what we check for */ });
      assert.ok(await waitFor(() => launches.length > n, 50000), "no launch response");
      await waitFor(() => ended > e, 5000);
      return launches[n];
    };
    await set("compilerPath", compiler);
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc);
      const first = await debug();
      assert.ok(first.success, first.message);
      await set("isCompilerOptionExplicitEnabled", true);
      for (const attempt of ["first", "repeated"]) {
        const r = await debug();
        assert.ok(!r.success && /Compilation failed/.test(r.message ?? ""), `${attempt} run used an unchecked build`);
      }
    } finally {
      tracker.dispose();
      onEnd.dispose();
      await set("compilerPath", undefined);
      await set("isCompilerOptionExplicitEnabled", undefined);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lint checks unsaved edits and enforces declarations when asked", async function () {
    const compiler = process.env.QB64PE_COMPILER ?? path.resolve(__dirname, "../../../../../qb64pe/qb64pe");
    if (!fs.existsSync(compiler)) return this.skip();
    this.timeout(90000);
    const file = path.join(os.tmpdir(), `qb64pe-int-explicit-${process.pid}.bas`);
    fs.writeFileSync(file, "x = 1\nPRINT x\n");
    const config = vscode.workspace.getConfiguration("qb64pe");
    const set = (key: string, value: unknown) => config.update(key, value, vscode.ConfigurationTarget.Global);
    await set("compilerPath", compiler);
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      const editor = await vscode.window.showTextDocument(doc);
      const undeclared = () =>
        vscode.languages.getDiagnostics(doc.uri)
          .filter((d) => d.source === "QB64PE-lint" && /Variable 'x'.*not defined/.test(d.message))
          .map((d) => d.range.start.line);
      const lintUntil = async (line: number, what: string) => {
        await vscode.commands.executeCommand("extension.runLint");
        assert.ok(await waitFor(() => undeclared().includes(line), 30000), what);
      };

      await set("isLintOptionExplicitEnabled", true);
      await lintUntil(0, "-e did not report the undeclared variable");
      await set("isLintSyntaxCheckOnly", false);
      await editor.edit((e) => e.insert(new vscode.Position(0, 0), "' comment\n"));
      await lintUntil(1, "full-compile lint did not report it");
      await set("isLintSyntaxCheckOnly", undefined);
      await set("isLintOptionExplicitEnabled", undefined);
      await editor.edit((e) => e.insert(new vscode.Position(0, 0), "OPTION _EXPLICIT\n"));
      await lintUntil(2, "an unsaved OPTION _EXPLICIT was ignored");
    } finally {
      for (const key of ["compilerPath", "isLintSyntaxCheckOnly", "isLintOptionExplicitEnabled"]) await set(key, undefined);
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  });

  it("lint (-z) streams to a terminal and reports compiler errors as Problems", async function () {
    const compiler = process.env.QB64PE_COMPILER ?? path.resolve(__dirname, "../../../../../qb64pe/qb64pe");
    if (!fs.existsSync(compiler)) return this.skip();
    this.timeout(60000);
    const file = path.join(os.tmpdir(), `qb64pe-int-lint-${process.pid}.bas`);
    fs.writeFileSync(file, ["x = 1", "PRINT x", "GOTO nowhere", ""].join("\n"));
    const config = vscode.workspace.getConfiguration("qb64pe");
    await config.update("compilerPath", compiler, vscode.ConfigurationTarget.Global);
    try {
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc);
      await vscode.commands.executeCommand("extension.runLint");
      const lint = () => vscode.languages.getDiagnostics(doc.uri).filter((d) => d.source === "QB64PE-lint");
      assert.ok(await waitFor(() => lint().length > 0, 50000), "no QB64PE-lint diagnostics");
      assert.strictEqual(lint()[0].range.start.line, 2);
      assert.match(lint()[0].message, /Label 'nowhere' not defined/);
      assert.ok(vscode.window.terminals.some((t) => t.name === "QB64PE: Lint"), "no lint terminal");
    } finally {
      await config.update("compilerPath", undefined, vscode.ConfigurationTarget.Global);
      try { fs.unlinkSync(file); } catch { /* ignore */ }
    }
  });
});
