import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const sleep = spawn(
  process.execPath,
  ["-e", "setTimeout(() => undefined, 60_000)"],
  { stdio: "ignore" }
);
if (process.env.TREE_SLEEP_PID_FILE) {
  writeFileSync(process.env.TREE_SLEEP_PID_FILE, String(sleep.pid), "utf8");
}

const command = process.env.ACP_AGENT_COMMAND;
const args = JSON.parse(process.env.ACP_AGENT_ARGS ?? "[]");
if (!command) {
  throw new Error("ACP_AGENT_COMMAND is required");
}
const agent = spawn(command, args, { stdio: "inherit" });
agent.once("exit", (code, signal) => {
  sleep.kill("SIGKILL");
  process.exit(code ?? (signal ? 1 : 0));
});
