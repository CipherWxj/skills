// Derived from the local AG Pilot desktop adapter. See ../LICENSE.
import { execFile } from "node:child_process";
import { lstat, readFile, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const root = path.join(homedir(), ".gemini", "antigravity");
const daemon = path.join(root, "daemon");
const allowed = ["哈基米", "Antigravity"].map(name =>
  `/Applications/${name}.app/Contents/Resources/bin/language_server`);

// Use only the user's live desktop server. Never expose the hub contents in results or logs.
async function discover() {
  const live = [];
  const directory = await lstat(daemon).catch(() => null);
  if (!directory) throw new Error("请先在这台 Mac 上打开哈基米（Antigravity）。");
  if (!directory.isDirectory() || directory.uid !== process.getuid() || directory.mode & 0o022)
    throw new Error("Unsafe Antigravity daemon directory");
  for (const file of await readdir(daemon)) {
    if (!/^hub_\d+\.json$/.test(file)) continue;
    const name = path.join(daemon, file);
    try {
      const s = await lstat(name);
      if (!s.isFile() || s.uid !== process.getuid() || s.mode & 0o077) continue;
      const {pid, httpPort, csrfToken} = JSON.parse(await readFile(name, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isInteger(httpPort) ||
          httpPort <= 0 || httpPort > 65535 || !csrfToken) continue;
      const ps = await exec("/bin/ps", ["-p", String(pid), "-o", "uid=,comm="], {timeout: 3000});
      const binary = allowed.find(b => ps.stdout.trim().replace(/^([0-9]+)\s+/, "$1 ") === `${process.getuid()} ${b}`);
      if (!binary) continue;
      const listeners = await exec("/usr/sbin/lsof",
        ["-nP", "-a", "-p", String(pid), "-iTCP", "-sTCP:LISTEN", "-Fn"], {timeout: 5000});
      const address = `127.0.0.1:${httpPort}`;
      if (listeners.stdout.split("\n").includes("n" + address))
        live.push({binary, address, csrfToken});
    } catch {
      // The app removes or replaces these files during a restart.
    }
  }
  if (live.length !== 1) throw new Error(`检测到 ${live.length} 个可用的哈基米桌面实例。请确认只在本机运行一个已登录的哈基米实例。`);
  return live[0];
}

export async function desktopClient() {
  const {binary, address, csrfToken} = await discover();
  const env = {
    HOME: homedir(), PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8",
    ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: csrfToken
  };
  return async (command, args) => {
    let result;
    try {
      const {stdout} = await exec(binary, ["agentapi", command, ...args], {
        env, cwd: root, timeout: 20000, maxBuffer: 1024 * 1024
      });
      result = JSON.parse(stdout);
    } catch (err) {
      try { result = JSON.parse(err.stdout); } catch {
        throw new Error(`agentapi ${command} failed (${err.code ?? "invalid response"}). Check the app before retrying.`);
      }
      if (!result?.error) throw new Error(`agentapi ${command} failed. Check the app before retrying.`);
    }
    if (result?.error) throw new Error(String(result.error).replaceAll(csrfToken, "[redacted]").slice(0, 350));
    return result.response ?? result;
  };
}

export function transcriptSteps(raw) {
  const rows = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let item;
    // A partially written final row must not make an older answer look current.
    try { item = JSON.parse(line); } catch { return []; }
    if (Number.isInteger(item?.step_index)) rows.push(item);
  }
  return rows;
}

export async function readSteps(id) {
  const file = path.join(root, "brain", id, ".system_generated", "logs", "transcript.jsonl");
  try { return transcriptSteps(await readFile(file, "utf8")); } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

export function finishedTask(row) {
  if (row.type !== "SYSTEM_MESSAGE" || !row.content?.includes("[Message]")) return;
  return row.content.match(/\bsender=(\S+\/task-\d+)\s/)?.[1];
}

export function currentReply(steps, after = -1) {
  const last = steps.at(-1);
  if (!last || last.step_index <= after || last.type !== "PLANNER_RESPONSE" ||
      last.status !== "DONE" || last.tool_calls?.length || typeof last.content !== "string" ||
      !last.content.trim()) return null;
  // A planner can post a progress update while a background command is still running.
  const running = new Set();
  for (const row of steps) {
    if (row.step_index <= after) continue;
    if (row.status === "RUNNING") {
      const task = row.content?.match(/background task with task id: (\S+\/task-\d+)/)?.[1];
      if (task) running.add(task);
    }
    const finished = finishedTask(row);
    if (finished) running.delete(finished);
  }
  if (running.size) return null;
  return { text: last.content, step: last.step_index, timestamp: last.created_at };
}
