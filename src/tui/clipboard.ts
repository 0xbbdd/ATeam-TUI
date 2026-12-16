import { spawn } from "node:child_process";

export interface ClipboardCopyOptions {
  readonly stdout?: Pick<NodeJS.WriteStream, "isTTY" | "write">;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * Copies text to the user's clipboard using both OSC 52 (for modern terminals,
 * tmux, and SSH sessions) and a best-effort native OS clipboard command.
 */
export function copyTextToClipboard(
  text: string,
  options: ClipboardCopyOptions = {}
): boolean {
  if (text.length === 0) return false;
  const stdout = options.stdout ?? process.stdout;
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  let attempted = false;

  // 1. OSC 52 works in iTerm2, Ghostty, WezTerm, Kitty, Alacritty, VS Code,
  //    Windows Terminal, and across SSH.
  if (stdout.isTTY) {
    try {
      const encoded = Buffer.from(text, "utf8").toString("base64");
      stdout.write(`\u001B]52;c;${encoded}\u0007`);
      attempted = true;
    } catch {
      // Ignore TTY write errors.
    }
  }

  // 2. Best-effort OS clipboard command so local desktop clipboards update even
  //    in terminals that restrict OSC 52.
  const candidates = clipboardCommands(platform, env);
  if (candidates.length > 0) {
    trySpawnClipboard(candidates, 0, text);
    attempted = true;
  }

  return attempted;
}

interface ClipboardCommand {
  readonly command: string;
  readonly args: readonly string[];
}

function clipboardCommands(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv
): ClipboardCommand[] {
  if (platform === "darwin") {
    return [{ command: "pbcopy", args: [] }];
  }
  if (platform === "win32") {
    return [{ command: "clip", args: [] }];
  }
  const commands: ClipboardCommand[] = [];
  if (env.WAYLAND_DISPLAY) {
    commands.push({ command: "wl-copy", args: [] });
  }
  commands.push(
    { command: "xclip", args: ["-selection", "clipboard"] },
    { command: "xsel", args: ["--clipboard", "--input"] }
  );
  if (!env.WAYLAND_DISPLAY) {
    commands.push({ command: "wl-copy", args: [] });
  }
  return commands;
}

function trySpawnClipboard(
  commands: readonly ClipboardCommand[],
  index: number,
  text: string
): void {
  const candidate = commands[index];
  if (!candidate) return;
  try {
    const child = spawn(candidate.command, [...candidate.args], {
      stdio: ["pipe", "ignore", "ignore"],
      detached: process.platform !== "win32"
    });
    let fellBack = false;
    const fallback = (): void => {
      if (fellBack) return;
      fellBack = true;
      trySpawnClipboard(commands, index + 1, text);
    };
    child.once("error", fallback);
    child.stdin?.once("error", () => {
      // Ignore EPIPE when the clipboard tool exits early.
    });
    child.stdin?.end(text, "utf8");
    child.unref();
  } catch {
    trySpawnClipboard(commands, index + 1, text);
  }
}
