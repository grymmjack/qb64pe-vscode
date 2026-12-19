/**
 * Command lines for the terminal build & run (Ctrl+F5), quoted for the shell
 * that will read them. The shells disagree on everything that matters here:
 *  - cmd.exe only quotes with `"`, and separates commands with `&` (a `;` is
 *    passed on to the program as an argument);
 *  - PowerShell separates with `;`, but a quoted path on its own is a string
 *    that gets printed. Running it takes the call operator `&`;
 *  - POSIX shells (and fish, Git Bash) separate with `;` and run quoted paths.
 */
export type ShellKind = "cmd" | "powershell" | "posix";

/**
 * Classify a shell from its executable path (`C:\\Windows\\System32\\cmd.exe`)
 * or a bare name (`pwsh`). Unknown shells fall back to the platform's default.
 */
export function shellKind(shell: string | undefined, platform: string): ShellKind {
  const name = (shell ?? "")
    .split(/[\\/]/)
    .pop()!
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (name === "cmd") return "cmd";
  if (/^(powershell|pwsh)/.test(name)) return "powershell";
  if (/^(sh|bash|gitbash|zsh|fish|dash|ksh|csh|tcsh)$/.test(name)) return "posix";
  return platform === "win32" ? "powershell" : "posix";
}

/** Quote one argument, leaving plain words bare so the command stays readable. */
export function quoteArg(arg: string, kind: ShellKind): string {
  switch (kind) {
    case "cmd":
      return /^[\w.:\\/=+-]+$/.test(arg) ? arg : `"${arg}"`;
    case "powershell":
      // Bare `-f:a.b` is split at the dot by PowerShell, so only simple
      // switches and plain paths stay unquoted.
      return /^(-\w+|[\w:\\/][\w.:\\/-]*)$/.test(arg) ? arg : `'${arg.replace(/'/g, "''")}'`;
    case "posix":
      return /^[\w.:/=+,@%-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
  }
}

/** One line that runs each command (program followed by its arguments) in turn. */
export function commandLine(commands: string[][], kind: ShellKind): string {
  return commands
    .map((words) => {
      const line = words.map((w) => quoteArg(w, kind)).join(" ");
      return kind === "powershell" ? `& ${line}` : line;
    })
    .join(kind === "cmd" ? " & " : "; ");
}

/**
 * A path setting as the user meant it: trimmed, without the quotes people add
 * around paths containing spaces (Windows' "Copy as path" adds them too).
 */
export function unquotePath(value: string | undefined): string {
  const s = (value ?? "").trim();
  const m = /^(["'])(.*)\1$/.exec(s);
  return m ? m[2].trim() : s;
}
