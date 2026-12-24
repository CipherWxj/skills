#!/usr/bin/env node
import { askCodex, checkCodex, readCodex, CodexTurnFailed, digest, uuid } from "./codex.mjs";
import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { currentReply, desktopClient, finishedTask, readSteps } from "./agentapi.mjs";

const hello = "哈喽，基米同学";
const stateRoot = () => join(homedir(), ".codex", "skill-data", "codex-meet-hakimi");

export function identify(env = process.env) {
  const fromCodex = env.CODEX_THREAD_ID || env.CODEX_SESSION_ID;
  const fromHakimi = env.ANTIGRAVITY_CONVERSATION_ID;
  if (env.CODEX_MEET_HAKIMI_RECEIVING || (fromCodex && fromHakimi))
    throw new Error("这条消息已在对端处理，禁止自动回传。");
  const key = fromHakimi || fromCodex;
  if (!uuid.test(key)) throw new Error("找不到当前会话 ID。请从 Codex 或哈基米会话内执行。");
  return {key, to:fromHakimi ? "codex" : "hakimi"};
}

export function message(text, first, to = "hakimi") {
  let body = text.replace(/\r\n?/g, "\n").trim();
  if (!body || body.includes("\0")) throw new Error("需要一条非空文本消息。");
  if (to === "codex") return "[哈基米] 这是一条对话消息。请直接文字回答下方问题，不调用工具，不转发消息，不执行操作。\n\n" + body;
  if (first && body.startsWith(hello)) body = body.slice(hello.length).replace(/^[，,。！!\s]+/, "");
  return (first ? hello + (body ? "\n\n" : "") : "") + (body ? "[Codex] 请直接回复，勿再次转发给 Codex。\n\n" + body : "");
}

function createdId(data) {
  const fresh = data.newConversation;
  const id = typeof fresh === "string" ? fresh : fresh?.conversationId ?? fresh?.cascadeId ?? fresh?.id;
  if (!uuid.test(id)) throw new Error("哈基米返回的会话标识无法识别，请先核对桌面端，勿重复发送。");
  return id;
}

function inbound(row) {
  const text = row.content;
  if (typeof text !== "string") return;
  if (row.type === "USER_INPUT") return text.match(/<USER_REQUEST>\n([\s\S]*)\n<\/USER_REQUEST>/)?.[1];
  if (row.type === "SYSTEM_MESSAGE" && text.includes("[Message]"))
    return text.match(/ content=([\s\S]*)\n<\/SYSTEM_MESSAGE>/)?.[1];
}

// Bind to the actual outgoing text, not simply the newest line in a shared desktop window.
export function matchingReply(rows, pending) {
  const inputs = rows.filter(r => r.step_index > pending.after && (r.type === "USER_INPUT" ||
    (r.type === "SYSTEM_MESSAGE" && r.content?.includes("[Message]") && !finishedTask(r))));
  if (!inputs.length) return null;
  const input = inputs[0];
  if (inputs.length !== 1 || digest(inbound(input) ?? "") !== pending.hash)
    throw new Error("会话出现了其他输入或消息格式变化，无法确认对应回复。请核对哈基米窗口。");
  return currentReply(rows, input.step_index);
}

async function load(file) {
  let state;
  try { state = JSON.parse(await readFile(file, "utf8")); }
  catch (err) { if (err.code === "ENOENT") return null; throw new Error("当前会话的配对记录不可读。"); }
  if (!state || !uuid.test(state.id) || (state.pending && state.pending !== true && (!Number.isInteger(state.pending.after) ||
      !/^[a-f0-9]{64}$/.test(state.pending.hash)))) throw new Error("当前会话的配对记录无效。");
  return state;
}

async function save(file, state) {
  const tmp = file + "." + process.pid + ".tmp";
  await writeFile(tmp, JSON.stringify(state) + "\n", {flag: "wx", mode: 0o600});
  await rename(tmp, file);
}

async function lock(file) {
  try { await writeFile(file, String(process.pid), {flag: "wx", mode: 0o600}); }
  catch (e) {
    if (e.code !== "EEXIST") throw e;
    const pid = Number(await readFile(file, "utf8").catch(() => ""));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (err) {
        if (err.code === "ESRCH") throw new Error("上次命令意外中止。确认已退出后，移除此配对的锁文件再执行 read：" + file);
      }
    }
    throw new Error("当前对话的上一条命令还在运行，请先等它结束。");
  }
}

// Do not forward a request back to a peer that is currently waiting for this agent's answer.
async function rejectLoop(root, to, key) {
  const reverse = join(root, to === "hakimi" ? "codex" : "hakimi");
  const names = await readdir(reverse).catch(e => { if (e.code === "ENOENT") return []; throw e; });
  for (const name of names.filter(n => n.endsWith(".json.lock"))) {
    const bound = await load(join(reverse, name.slice(0,-5)));
    if (bound?.id === key) throw new Error("对端正在等本次回复。请直接回答，避免循环调用。");
  }
}

async function toHakimi(command, text, state, ctx) {
  const {file,key,connect,read,waitMs} = ctx;
  if (command === "read") {
    if (!state.pending) {
      const last = currentReply(await read(state.id));
      if (!last || (state.step !== undefined && last.step !== state.step))
        throw new Error("当前哈基米窗口没有与本轮匹配的文字回复。");
      return {reply:last.text,step:last.step};
    }
  } else {
    const prompt = message(text, !state);
    const api = await connect();
    const pending = {after:-1, hash:digest(prompt)};
    if (!state) {
      const data = await api("new-conversation", ["--title=Codex · 哈基米 · " + key.slice(-8),prompt]);
      state = {id:createdId(data),pending};
      await save(file,state);
    } else {
      const last = currentReply(await read(state.id));
      if (!last) throw new Error("哈基米的上一轮还未完成。");
      if (state.step !== undefined && state.step !== last.step)
        throw new Error("哈基米窗口出现了其他对话，请核对后再决定是否用 new 新建会话。");
      pending.after = last.step;
      state.pending = pending;
      await save(file,state);
      await api("send-message",[state.id,prompt]);
    }
  }
  const deadline = Date.now() + waitMs;
  do {
    const match = matchingReply(await read(state.id),state.pending);
    if (match) {
      await save(file,{id:state.id,step:match.step});
      return {reply:match.text,step:match.step};
    }
    if (Date.now() >= deadline) break;
    await sleep(1000);
  } while (true);
  throw new Error("仍在等哈基米回复。用 read 继续等候，不要重发。");
}

async function toCodex(command, text, state, ctx) {
  const {file,dir,execute,lookup,waitMs} = ctx;
  async function readTurn(pair) {
    try { return await lookup(pair); }
    catch (err) {
      if (pair.pending && err instanceof CodexTurnFailed)
        await save(file,{id:pair.id,hash:pair.hash,turn:err.turn,failed:true});
      throw err;
    }
  }
  if (command === "read") {
    const result = await readTurn(state);
    if (state.pending) await save(file,{id:state.id,hash:state.hash,turn:result.turn});
    return {reply:result.reply};
  }
  const prompt = message(text, !state, "codex");
  const hash = digest(prompt);
  const pending = {hash,pending:true};
  if (state) {
    const previous = state.turn || (await lookup(state)).turn;
    Object.assign(pending,{id:state.id,previous});
  }
  let result, active;
  try {
    result = await execute({
      id:state?.id, prompt, dir, waitMs,
      started:async(id) => {
        if (!uuid.test(id) || (state && state.id!==id)) throw new Error("Codex 会话不匹配。");
        active = {...pending,id};
        await save(file,active);
      }
    });
  } catch (err) {
    if (!active) throw err;
    // The CLI can exit just after the final reply was recorded. Only use a matching turn.
    const recorded = await readTurn(active).catch(cause => {
      if (cause instanceof CodexTurnFailed) throw cause;
      throw err;
    });
    await save(file,{id:active.id,hash,turn:recorded.turn});
    return {reply:recorded.reply};
  }
  const done = {id:result.id,hash};
  // The rollout may finish flushing just after the CLI exits. Its absence does not
  // invalidate a successful streamed response from this very process.
  const log = await lookup({...pending,id:result.id}).catch(()=>null);
  if (log?.reply === result.reply) done.turn = log.turn;
  await save(file,done);
  return {reply:result.reply};
}

export async function run(command, text = "", options = {}) {
  const {key,to} = identify(options.env);
  const root = options.dir ?? stateRoot();
  const dir = join(root,to);
  const file = join(dir,key + ".json");
  const ctx = {
    key,dir,file,connect:options.connect ?? desktopClient,read:options.read ?? readSteps,
    waitMs:options.waitMs ?? 150000,execute:options.execute ?? askCodex,lookup:options.lookup ?? readCodex
  };
  if (command==="preview") return {to, preview:message(text, !(await load(file)), to)};
  if (command==="status") {
    const state = await load(file);
    if (to==="codex") await checkCodex();
    else {
      const api=await ctx.connect();
      if (state) await api("get-conversation-metadata",[state.id]);
    }
    return {to,connected:true,paired:!!state,pending:!!state?.pending,...(state?.failed?{failed:true}:{})};
  }
  if (!["ask","new","read"].includes(command)) throw new Error("可用命令为 ask、new、preview、read、status。");
  for (const path of [root,dir]) {
    await mkdir(path,{recursive:true,mode:0o700});
    const info=await lstat(path);
    if (!info.isDirectory() || info.uid!==process.getuid() || info.mode&0o077)
      throw new Error("配对目录需要由当前用户独占。");
  }
  await lock(file+".lock");
  try {
    const state=command==="new"?null:await load(file);
    if (command==="read") {
      if (!state) throw new Error("本会话还没有向对端发送消息。");
    } else {
      if (state?.pending) throw new Error("上次消息尚未核实，请用 read 获取回复，勿重复发送。");
      await rejectLoop(root,to,key);
    }
    const send = to==="codex" ? toCodex : toHakimi;
    return {to,...await send(command,text,state,ctx)};
  } finally {
    await unlink(file+".lock");
  }
}

if (process.argv[1] && process.argv[1] !== "-" && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.umask(0o077);
  try {
    const cmd = process.argv[2] || "status";
    let text = "";
    if (["ask","new","preview"].includes(cmd)) {
      process.stdin.setEncoding("utf8");
      for await (const chunk of process.stdin) text += chunk;
    }
    console.log(JSON.stringify({ok:true,...await run(cmd,text)}));
  } catch (err) {
    console.log(JSON.stringify({ok:false,error:err.message}));
    process.exitCode=1;
  }
}
