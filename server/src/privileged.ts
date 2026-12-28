// 回覆把聲喺 VM 入面整（scripts/speak-reply.py：Fish Audio WW
// clone 情緒標籤主聲，Muse TTS 後備），逐句並行合成寫入
// <space>/shared/voice/turn-<id>-s<i>.wav，manifest
// turn-<id>.json 一開波就寫、每句更新。
//
// 2026-12-27 用戶：「語音回應好慢」。量度：腦 2.3–4.6s、
// agent relay＋成段合成 4.0–5.7s、polling 再等最多 1.5s；
// Fish 每句本身只係約 1.3s。所以 chat action 經呢度
// startVoice 直接 spawn script（detached，唔等佢完成），
// 唔再派 agent task relay；頁面 6 秒內見唔到 manifest 先
// 經 relayVoice action 派 agent 做後備。Fish key 留喺
// Secure Vault，helper 以 surrogate 攞，唔入呢度。
//
// schema 寫喺 contract 入面：build 只複製 contract 定義本身嘅
// 文字，所以放喺 contract 以外變數入面嘅 schema 會搵唔到。
import { definePrivilegedContracts, definePrivilegedHandlers, z } from "@hatch/space-sdk";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

export const contracts = definePrivilegedContracts({
  startVoice: {
    request: z.object({
      turnId: z.number().int().positive(),
      emotion: z.enum(["happy", "angry", "sad", "relaxed", "surprised", "neutral"]),
      segments: z.array(z.string().min(1).max(300)).min(1).max(6),
      queuedAtMs: z.number(),
    }),
    response: z.object({
      started: z.boolean(),
    }),
    timeoutMs: 10_000,
  },
  readVoice: {
    request: z.object({
      name: z.string().regex(/^turn-\d+-s\d+\.wav$/),
    }),
    response: z.object({
      found: z.boolean(),
      audio: z.string(),
      status: z.string().nullable(),
    }),
    timeoutMs: 20_000,
  },

  // 情景圖（由 Open LLM VTuber 移植）：scripts/scene-gen.py 嘅
  // watcher daemon 喺 PC ComfyUI（🧸）生成，寫入
  // shared/scene/<jobId>.img + .json；readImageResult 將結果交俾
  // 收編做 blob 嘅 action，兼報告 watcher 仲喺唔喺度（jobId 係
  // "" 就只問 watcher）。startSceneGen 係 watcher 死咗嗰陣嘅
  // 直接啟動（detached，同 startVoice 一樣），唔使 agent relay；
  // 兩樣都唔得先由 actions 派薄 agent relay。
  readImageResult: {
    request: z.object({ jobId: z.string().regex(/^[A-Za-z0-9-]{0,80}$/) }),
    response: z.object({
      found: z.boolean(),
      ok: z.boolean(),
      superseded: z.boolean(),
      error: z.string().nullable(),
      imageBase64: z.string(),
      watcherAlive: z.boolean(),
    }),
    timeoutMs: 30_000,
  },
  startSceneGen: {
    request: z.object({
      jobId: z.string().regex(/^[A-Za-z0-9-]{8,80}$/),
      prompt: z.string().min(1).max(2000),
    }),
    response: z.object({ started: z.boolean() }),
    timeoutMs: 10_000,
  },
});
export const handlers = definePrivilegedHandlers(contracts, {
  async startVoice({ turnId, emotion, segments, queuedAtMs }) {
    try {
      const local = join(process.cwd(), "scripts", "speak-reply.py");
      const fallback = join(process.env.SPACE_DIR ?? process.cwd(), "scripts", "speak-reply.py");
      const script = existsSync(local) ? local : fallback;
      const child = spawn("python3", [script, "--stdin-json"], {
        detached: true,
        stdio: ["pipe", "ignore", "ignore"],
        cwd: process.env.HOME ?? process.cwd(),
        env: { ...process.env, HOME: process.env.HOME ?? process.cwd() },
      });
      let childDead = false;
      child.on("error", () => {
        childDead = true;
      });
      child.on("exit", () => {
        childDead = true;
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(
        JSON.stringify({ turn: turnId, emotion, segments, queuedAtMs }),
      );
      child.unref();
      // script 一開波就寫 manifest；等佢出現先算起到（通常
      // 一兩百毫秒）。child 早死（script 唔見／寫唔到檔）就
      // 回 started:false，chat 即刻跌返 agent relay，唔使
      // 頁面等 4 秒先補派。等唔切但 child 未死就當起到，
      // 頁面 4 秒見唔到 manifest 仍會補派。
      const manifest = join(
        dirname(dirname(script)),
        "shared",
        "voice",
        `turn-${turnId}.json`,
      );
      const deadline = Date.now() + 600;
      while (Date.now() < deadline) {
        if (existsSync(manifest)) return { started: true };
        if (childDead) return { started: false };
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      return { started: !childDead };
    } catch {
      return { started: false };
    }
  },

  async readVoice({ name }) {
    const dir = join(process.cwd(), "shared", "voice");
    const statusPath = join(dir, name.replace(/-s\d+\.wav$/, ".json"));
    let status: string | null = null;
    try {
      status = readFileSync(statusPath, "utf8");
    } catch {
      status = null;
    }
    const path = join(dir, name);
    // speak-reply.py 用另一個名寫檔再改名，所以存在嘅檔一定完整。
    if (existsSync(path)) {
      return { found: true, audio: readFileSync(path).toString("base64"), status };
    }
    return { found: false, audio: "", status };
  },

  async readImageResult({ jobId }) {
    const dir = join(process.cwd(), "shared", "scene");
    // scene-gen.py watcher 嘅 heartbeat；新鮮嘅話 actions 會派
    // job 俾佢做，唔新鮮就直接起 script（startSceneGen）。
    let watcherAlive = false;
    try {
      watcherAlive = Date.now() - statSync(join(dir, "watcher.json")).mtimeMs < 180_000;
    } catch {
      watcherAlive = false;
    }
    const none = {
      found: false,
      ok: false,
      superseded: false,
      error: null,
      imageBase64: "",
      watcherAlive,
    };
    if (!jobId) return none;
    let raw: string | null = null;
    try {
      raw = readFileSync(join(dir, `${jobId}.json`), "utf8");
    } catch {
      return none;
    }
    try {
      const result = JSON.parse(raw) as {
        ok?: boolean;
        superseded?: boolean;
        error?: string | null;
      };
      if (result.superseded) return { ...none, found: true, superseded: true };
      if (!result.ok) {
        return {
          ...none,
          found: true,
          error: typeof result.error === "string" ? result.error : null,
        };
      }
      const imagePath = join(dir, `${jobId}.img`);
      if (!existsSync(imagePath)) return none;
      return {
        ...none,
        found: true,
        ok: true,
        imageBase64: readFileSync(imagePath).toString("base64"),
      };
    } catch {
      return none;
    }
  },

  async startSceneGen({ jobId, prompt }) {
    try {
      const local = join(process.cwd(), "scripts", "scene-gen.py");
      const fallback = join(process.env.SPACE_DIR ?? process.cwd(), "scripts", "scene-gen.py");
      const script = existsSync(local) ? local : fallback;
      if (!existsSync(script)) return { started: false };
      const child = spawn("python3", [script, "--job-id", jobId, "--prompt", prompt], {
        detached: true,
        stdio: "ignore",
        cwd: process.env.HOME ?? process.cwd(),
        env: { ...process.env, HOME: process.env.HOME ?? process.cwd() },
      });
      let childDead = false;
      child.on("error", () => {
        childDead = true;
      });
      child.on("exit", () => {
        childDead = true;
      });
      child.unref();
      // 生成要幾分鐘，唔等佢完成；等一陣確認 child 冇即刻死
      // （script 唔見／起唔到）先算起到，死咗就俾 actions
      // 跌返 agent relay。
      await new Promise((resolve) => setTimeout(resolve, 500));
      return { started: !childDead };
    } catch {
      return { started: false };
    }
  },
});
