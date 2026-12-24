import {spawn, execFile} from "node:child_process";
import {constants, createReadStream} from "node:fs";
import {access, mkdir, readdir, lstat} from "node:fs/promises";
import {homedir} from "node:os";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {promisify} from "node:util";
import {createHash} from "node:crypto";

const home = homedir();
const binaries = [
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  "/Applications/Codex.app/Contents/Resources/codex",
  "/opt/homebrew/bin/codex", "/usr/local/bin/codex", join(home, ".local/bin/codex")
];
export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const digest = text => createHash("sha256").update(text).digest("hex");

async function binary() {
  for (const file of binaries) {
    try { await access(file, constants.X_OK); return file; } catch {}
  }
  throw new Error("没有找到本机 Codex CLI，请确认 ChatGPT 或 Codex 已安装。");
}

// Never pass a desktop agent's credentials or session variables to the other process.
function cliEnv() {
  const env = {HOME: home, PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
    CODEX_MEET_HAKIMI_RECEIVING: "1"};
  for (const key of ["USER","LOGNAME","LANG","LC_ALL","SHELL","TMPDIR"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return env;
}

export async function checkCodex() {
  const file = await binary();
  try { await promisify(execFile)(file, ["login", "status"], {env: cliEnv(), timeout: 10000}); }
  catch { throw new Error("未确认 Codex 登录状态。请在本机检查 codex login status。"); }
}

export function argumentsFor(id) {
  const flags = ["exec","--sandbox","read-only","--skip-git-repo-check","--web-search","disabled","--json"];
  if (id !== undefined && !uuid.test(id)) throw new Error("Codex 对话标识无效。");
  // The CLI rejects the fresh-thread flags on resume.
  return flags.concat(id ? ["resume",id,"-"] : ["--no-subagents","--no-read-memories","-"]);
}

export async function askCodex({id, prompt, dir, started, waitMs = 150000}) {
  const exe = await binary();
  const cwd = join(dir, "dialogue");
  await mkdir(cwd, {recursive:true,mode:0o700});
  const stat = await lstat(cwd);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o077)
    throw new Error("Codex 对话目录权限异常。");
  const child = spawn(exe, argumentsFor(id), {cwd,env:cliEnv(),stdio:["pipe","pipe","pipe"]});
  const closed = new Promise(resolve => {
    child.once("error", () => resolve(-1));
    child.once("close", code => resolve(code));
  });
  let reply, session, failed = false, complete = false, timedOut = false;
  const timer = setTimeout(() => { timedOut = true; child.kill("SIGTERM"); },waitMs);
  const force = setTimeout(() => child.kill("SIGKILL"),waitMs+5000);
  try {
    child.stderr.resume();
    child.stdin.on("error", () => { failed = true; });
    child.stdin.end(prompt);
    const lines = createInterface({input:child.stdout,crlfDelay:Infinity});
    for await (const line of lines) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (e.type === "thread.started") {
        if (session || !uuid.test(e.thread_id) || (id && id !== e.thread_id))
          throw new Error("Codex 的返回会话与当前配对不一致，已停止。");
        session = e.thread_id;
        await started(session);
      } else if (e.type === "item.completed" && e.item?.type === "agent_message") {
        reply = e.item.text;
      } else if (e.type === "turn.failed") failed = true;
      else if (e.type === "turn.completed") complete = true;
    }
    const exit = await closed;
    if (timedOut) throw new Error("Codex 等待超时，已停止本次进程。先用 read 检查结果，勿自动重发。");
    if (exit !== 0 || failed || !session || !complete || !reply?.trim())
      throw new Error("Codex 未返回已完成的文字答复。请用 status 检查连接，勿自动重发。");
    return {id:session, reply};
  } finally {
    clearTimeout(timer);
    clearTimeout(force);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
}

// Look up only the dedicated CLI session when a caller requests the previous result.
async function logFile(id) {
  if (!uuid.test(id)) throw new Error("无效的 Codex 会话标识。");
  const base = join(home, ".codex", "sessions");
  const days = async (p, re) => (await readdir(p, {withFileTypes:true}))
    .filter(d => d.isDirectory() && re.test(d.name)).map(d => d.name).sort().reverse();
  for (const y of await days(base, /^\d{4}$/)) {
    for (const m of await days(join(base,y), /^\d\d$/)) {
      for (const d of await days(join(base,y,m), /^\d\d$/)) {
        const dir = join(base,y,m,d);
        const file = (await readdir(dir,{withFileTypes:true})).find(f => f.isFile() &&
          f.name.startsWith("rollout-") && f.name.endsWith("-"+id+".jsonl"));
        if (file) return join(dir,file.name);
      }
    }
  }
  throw new Error("未找到当前配对的 Codex 对话记录。");
}

export class CodexTurnFailed extends Error {
  constructor(turn, reason) {
    super(/workspace routing discovery failed|network|connect|DNS/i.test(reason ?? "")
      ? "Codex 本次连接工作区失败，未获回复。请检查网络和哈基米的本次联网授权，不要自动重发。"
      : "Codex 已结束本轮但未能完成回答。请检查登录和网络，勿自动重发。");
    this.turn = turn;
  }
}

export async function readCodex(state) {
  const lines = createInterface({input:createReadStream(await logFile(state.id)),crlfDelay:Infinity});
  let reply, turn, failure, matches=false;
  for await (const line of lines) {
    if (!line.includes('"event_msg"') && !line.includes('"role":"user"')) continue;
    let row;
    try {row=JSON.parse(line);} catch {continue;}
    const p=row.payload;
    if (row.type === "event_msg" && p.type === "task_started") {
      turn=p.turn_id; matches=false; reply=undefined; failure=undefined;
    }
    if (row.type==="response_item" && p.role==="user") {
      matches = p.content?.some(c => c.type==="input_text" && digest(c.text)===state.hash);
    }
    if (row.type==="event_msg" && p.type==="task_complete" && p.turn_id===turn && matches) {
      reply=p.last_agent_message;
      failure=p.error;
    }
  }
  if (!matches || !turn || state.previous === turn || (state.turn && state.turn !== turn))
    throw new Error("未发现本次提问对应的 Codex 完整回复，不能使用旧回复。");
  if (failure) throw new CodexTurnFailed(turn, failure.message);
  if (!reply?.trim()) throw new Error("尚未发现本次提问对应的 Codex 完整回复。请稍后使用 read。");
  return {reply,turn};
}
