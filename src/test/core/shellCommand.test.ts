import * as assert from "assert";
import { commandLine, quoteArg, shellKind, unquotePath } from "../../core/shellCommand";

describe("core/shellCommand", () => {
  const compiler = "C:\\QB64 x64 4.6.0 PE\\qb64pe.exe";
  const source = "C:\\QB64 x64 4.6.0 PE\\AsciiPede7.bas";
  const exe = "C:\\QB64 x64 4.6.0 PE\\AsciiPede7.exe";
  const build = [[compiler, "-c", source, "-o", exe, "-x", "-f:MaxCompilerProcesses=8"], [exe]];

  it("recognizes shells by path or name", () => {
    assert.strictEqual(shellKind("C:\\WINDOWS\\System32\\cmd.exe", "win32"), "cmd");
    assert.strictEqual(
      shellKind("C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "win32"),
      "powershell"
    );
    assert.strictEqual(shellKind("pwsh", "linux"), "powershell");
    assert.strictEqual(shellKind("C:\\Program Files\\Git\\bin\\bash.exe", "win32"), "posix");
    assert.strictEqual(shellKind("gitbash", "win32"), "posix");
    assert.strictEqual(shellKind("/usr/bin/fish", "linux"), "posix");
  });

  it("falls back to the platform's default shell", () => {
    assert.strictEqual(shellKind(undefined, "win32"), "powershell");
    assert.strictEqual(shellKind("", "linux"), "posix");
  });

  it("builds and runs from a folder with spaces in cmd.exe", () => {
    assert.strictEqual(
      commandLine(build, "cmd"),
      `"${compiler}" -c "${source}" -o "${exe}" -x -f:MaxCompilerProcesses=8 & "${exe}"`
    );
  });

  it("uses the call operator in PowerShell", () => {
    assert.strictEqual(
      commandLine(build, "powershell"),
      `& '${compiler}' -c '${source}' -o '${exe}' -x '-f:MaxCompilerProcesses=8'; & '${exe}'`
    );
  });

  it("quotes for POSIX shells only where needed", () => {
    assert.strictEqual(
      commandLine([["/opt/qb64pe/qb64pe", "-c", "/home/me/my games/a.bas"], ["/home/me/my games/a.run"]], "posix"),
      "/opt/qb64pe/qb64pe -c '/home/me/my games/a.bas'; '/home/me/my games/a.run'"
    );
  });

  it("escapes characters that are special to the shell", () => {
    assert.strictEqual(quoteArg("C:\\a&b\\(x).bas", "cmd"), '"C:\\a&b\\(x).bas"');
    assert.strictEqual(quoteArg("C:\\Rick's $x\\a.bas", "powershell"), "'C:\\Rick''s $x\\a.bas'");
    assert.strictEqual(quoteArg("/tmp/Rick's $x/a.bas", "posix"), "'/tmp/Rick'\\''s $x/a.bas'");
    assert.strictEqual(quoteArg("C:\\a\\b.bas", "posix"), "'C:\\a\\b.bas'");
  });

  it("drops quotes the user put around a path setting", () => {
    assert.strictEqual(unquotePath(`"${compiler}"`), compiler);
    assert.strictEqual(unquotePath(` '${compiler}' `), compiler);
    assert.strictEqual(unquotePath(compiler), compiler);
    assert.strictEqual(unquotePath(undefined), "");
  });
});
