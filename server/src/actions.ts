import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { asc, desc, eq } from "drizzle-orm";
import { contracts } from "@space/privileged";
import * as schema from "./schema";

const SAMPLE_URL =
  "https://pixiv.github.io/three-vrm/packages/three-vrm/examples/models/VRM1_Constraint_Twist_Sample.vrm";
const SAMPLE_PREFIX = "model/sample";
const SAMPLE_NAME = "官方範例模型";

// Default character model ships as bundled client asset chunks
// (not included in this repo, see README); the server only reports
// it as the default character. Adjust WW_NAME/WW_SIZE for your model.
const WW_NAME = "Wonder Woman";
const WW_SIZE = 19054224;

const emotionEnum = z.enum(["happy", "angry", "sad", "relaxed", "surprised", "neutral"]);
type Emotion = z.infer<typeof emotionEnum>;
const motionEnum = z.enum(["none", "wave", "nod", "bow"]);

// 持續活動循環（2026-12-28 界王「未有持續動作，如邀請佢跳舞」）：
// held pose 只係保持一個姿勢，跳舞呢類活動要一直郁。個腦每回合
// 輸出 activity（mode＋BPM＋intensity＋style），頁面用程序編舞
// 一直 loop（跟拍擺臀、交替舉手、彈跳、轉身、每幾拍換花式），
// 跨回合、靜默都繼續，講嘢嗰陣照跳（講嘢手勢疊細啲）；界王話
// 停／休息、揀姿勢 list／重置、或者對話明顯轉活動先停／轉。
// 活動存 settings，重開接返繼續。
const activityModeEnum = z.enum(["none", "dance", "sway", "spin", "clap", "march", "workout"]);
type ActivityMode = z.infer<typeof activityModeEnum>;
const activityInfo = z.object({
  mode: activityModeEnum,
  bpm: z.number(),
  intensity: z.number(),
  label: z.string(),
});
type ActivityInfo = z.infer<typeof activityInfo>;
const ACTIVITY_LABELS: Record<Exclude<ActivityMode, "none">, string> = {
  dance: "跳舞",
  sway: "搖擺",
  spin: "轉圈",
  clap: "拍手",
  march: "原地踏步",
  workout: "健身動作",
};
const ACTIVITY_DEFAULT_BPM: Record<Exclude<ActivityMode, "none">, number> = {
  dance: 112,
  sway: 76,
  spin: 96,
  clap: 104,
  march: 116,
  workout: 92,
};
function clampActivity(raw: {
  mode?: ActivityMode;
  bpm?: number;
  intensity?: number;
  label?: string;
} | null | undefined): ActivityInfo {
  const mode = raw?.mode ?? "none";
  if (mode === "none") return { mode, bpm: 0, intensity: 0, label: "" };
  const bpmRaw = typeof raw?.bpm === "number" && Number.isFinite(raw.bpm) ? raw.bpm : ACTIVITY_DEFAULT_BPM[mode];
  const intRaw = typeof raw?.intensity === "number" && Number.isFinite(raw.intensity) ? raw.intensity : 0.7;
  return {
    mode,
    bpm: Math.round(Math.min(160, Math.max(55, bpmRaw))),
    intensity: Math.min(1, Math.max(0.2, intRaw)),
    label: (raw?.label ?? "").trim().slice(0, 20) || ACTIVITY_LABELS[mode],
  };
}
async function loadActivity(ctx: Ctx): Promise<ActivityInfo> {
  const raw = await getSetting(ctx, "activity");
  if (!raw) return clampActivity(null);
  try {
    return clampActivity(JSON.parse(raw) as Partial<ActivityInfo>);
  } catch {
    return clampActivity(null);
  }
}
async function saveActivity(ctx: Ctx, activity: ActivityInfo) {
  await setSetting(ctx, "activity", activity.mode === "none" ? "" : JSON.stringify(activity));
}
// 後備意圖偵測：個腦漏咗俾 activity 都唔會唔跳——界王明講
// 跳舞／停，呢度兜底；停字優先過開始字（「唔好跳」唔會開跳）。
function detectActivityIntent(text: string): ActivityMode | "stop" | null {
  const t = text.toLowerCase();
  if (/(唔好跳|唔跳|停低|停啦|停呀|停吓|停下|休息|唔好再|唔好郁|停咗佢|stop)/.test(t)) return "stop";
  if (/(識唔識|會唔會|鍾唔鍾意|想唔想).{0,4}(跳舞|跳)/.test(t)) return null;
  if (/(跳舞|跳支舞|跳下舞|跳隻舞|一齊跳|跳俾|dance|跳啦|跳呀)/.test(t)) return "dance";
  if (/(轉圈|轉個圈|spin)/.test(t)) return "spin";
  if (/(拍手|拍掌|clap)/.test(t)) return "clap";
  if (/(原地踏步|踏步|行路俾|走動)/.test(t)) return "march";
  if (/(健身|做運動|深蹲|workout|exercise)/.test(t)) return "workout";
  if (/(搖擺|搖下|搖吓|sway)/.test(t)) return "sway";
  return null;
}

// 持續動作系統（2026-12-28 界王「整即時動作回應」→「設計持續
// 動作系統，跟據對話回應及保持動作」）：個腦每句直接輸出關節
// 角度（度），每句姿勢變成新嘅 held pose 一直保持到下一句／
// 下一回合，唔再講完返 base；held 存喺 settings（重開接返），
// 下一回合將而家保持緊嘅姿勢俾返個腦，佢由嗰度自然過渡。
// 數值喺呢度夾入安全範圍先俾頁面，幅度預設細啲，避免穿模／
// 自相交疊；腦冇俾姿勢就 poses=[]，頁面繼續保持舊 held。
// 角度定義（相對企直待機）：
// headPitch +低頭/-抬頭、headYaw 左右望、headRoll 側頭；
// spinePitch +前傾、spineYaw 扭腰、spineRoll 側彎；
// chestPitch/chestYaw 胸口前傾／扭；hipsHeight cm（負數蹲低）、
// hipsSway 臀部左右擺；armOut 手臂向外張開（0垂低、90平舉、
// 150舉高過頭）、armForward 手臂向前抬（0-90）、
// forearmBend 手肘彎曲（0伸直、90直角、130手近面）、
// forearmIn 前臂向內收（合十／叉腰／抱胸）、wrist 手腕屈伸。
const jointField = z.number().optional();
const rawJointPose = z.object({
  label: z.string().max(30).optional(),
  headPitch: jointField,
  headYaw: jointField,
  headRoll: jointField,
  spinePitch: jointField,
  spineYaw: jointField,
  spineRoll: jointField,
  chestPitch: jointField,
  chestYaw: jointField,
  hipsHeight: jointField,
  hipsSway: jointField,
  leftArmOut: jointField,
  rightArmOut: jointField,
  leftArmForward: jointField,
  rightArmForward: jointField,
  leftForearmBend: jointField,
  rightForearmBend: jointField,
  leftForearmIn: jointField,
  rightForearmIn: jointField,
  leftWrist: jointField,
  rightWrist: jointField,
});
type RawJointPose = z.infer<typeof rawJointPose>;

const JOINT_LIMITS: Record<string, [number, number, number]> = {
  // [min, max, default]
  headPitch: [-28, 34, 0],
  headYaw: [-38, 38, 0],
  headRoll: [-22, 22, 0],
  spinePitch: [-16, 28, 0],
  spineYaw: [-22, 22, 0],
  spineRoll: [-14, 14, 0],
  chestPitch: [-14, 20, 0],
  chestYaw: [-18, 18, 0],
  hipsHeight: [-14, 2, 0],
  hipsSway: [-12, 12, 0],
  leftArmOut: [0, 155, 20],
  rightArmOut: [0, 155, 20],
  leftArmForward: [0, 95, 5],
  rightArmForward: [0, 95, 5],
  leftForearmBend: [0, 140, 15],
  rightForearmBend: [0, 140, 15],
  leftForearmIn: [0, 75, 0],
  rightForearmIn: [0, 75, 0],
  leftWrist: [-45, 45, 0],
  rightWrist: [-45, 45, 0],
};

const jointPose = z.object({
  label: z.string(),
  headPitch: z.number(),
  headYaw: z.number(),
  headRoll: z.number(),
  spinePitch: z.number(),
  spineYaw: z.number(),
  spineRoll: z.number(),
  chestPitch: z.number(),
  chestYaw: z.number(),
  hipsHeight: z.number(),
  hipsSway: z.number(),
  leftArmOut: z.number(),
  rightArmOut: z.number(),
  leftArmForward: z.number(),
  rightArmForward: z.number(),
  leftForearmBend: z.number(),
  rightForearmBend: z.number(),
  leftForearmIn: z.number(),
  rightForearmIn: z.number(),
  leftWrist: z.number(),
  rightWrist: z.number(),
});
type JointPose = z.infer<typeof jointPose>;

function clampJointPose(raw: RawJointPose): JointPose {
  const out = { label: (raw.label ?? "").trim().slice(0, 30) } as JointPose;
  for (const [key, [min, max, fallback]] of Object.entries(JOINT_LIMITS)) {
    const value = raw[key as keyof RawJointPose];
    const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
    (out as unknown as Record<string, number>)[key] = Math.min(max, Math.max(min, num));
  }
  return out;
}

const EMOTION_INTENSITY: Record<Emotion, number> = {
  happy: 0.65,
  angry: 0.8,
  sad: 0.3,
  relaxed: 0.35,
  surprised: 0.85,
  neutral: 0.45,
};

function clampIntensity(value: number | undefined, emotion: Emotion): number {
  const num =
    typeof value === "number" && Number.isFinite(value) ? value : EMOTION_INTENSITY[emotion];
  return Math.min(1, Math.max(0, num));
}

// Held pose 存 settings 一個 JSON，重開 space 接返；解析唔到當冇。
interface HeldMotion {
  pose: JointPose;
  intensity: number;
  emotion: Emotion;
}

async function loadHeld(ctx: Ctx): Promise<HeldMotion | null> {
  const raw = await getSetting(ctx, "heldMotion");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      pose?: RawJointPose;
      intensity?: number;
      emotion?: string;
    };
    if (!parsed.pose) return null;
    const emotion = emotionEnum.safeParse(parsed.emotion ?? "neutral");
    const safeEmotion = emotion.success ? emotion.data : "neutral";
    return {
      pose: clampJointPose(parsed.pose),
      intensity: clampIntensity(parsed.intensity, safeEmotion),
      emotion: safeEmotion,
    };
  } catch {
    return null;
  }
}

async function saveHeld(ctx: Ctx, held: HeldMotion | null) {
  await setSetting(ctx, "heldMotion", held ? JSON.stringify(held) : "");
}

// 回覆切句逐句並行合成、首句好就播（2026-12-27「語音回應
// 好慢」：Fish 每句約 1.3s，慢嘅係等成段＋agent relay＋
// polling）。短碎片併入前一句，最多六句。
function splitSegments(text: string): string[] {
  const parts = text.match(/[^。！？!?…；;\n]+[。！？!?…；;]?/g) ?? [];
  const segments: string[] = [];
  for (const part of parts) {
    const piece = part.trim();
    if (!piece) continue;
    const last = segments[segments.length - 1];
    if (last !== undefined && piece.length < 6) {
      segments[segments.length - 1] = last + piece;
    } else {
      segments.push(piece);
    }
  }
  if (segments.length > 6) {
    return [...segments.slice(0, 5), segments.slice(5).join("")];
  }
  return segments.length > 0 ? segments : [text.trim()];
}

// 後備路徑：直接 spawn 唔到／頁面見唔到 manifest，先派 agent
// task 行同一 script（payload base64，唔使 shell 引號搏鬥）。
async function relayVoiceTask(
  ctx: Ctx,
  turnId: number,
  emotion: Emotion,
  segments: string[],
): Promise<boolean> {
  const bytes = new TextEncoder().encode(
    JSON.stringify({ turn: turnId, emotion, segments, queuedAtMs: Date.now() }),
  );
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const payload = btoa(binary);
  const command =
    `python3 ${process.env.SPACE_DIR ?? "<SPACE_DIR>"}/scripts/speak-reply.py` +
    ` --payload-b64 ${payload}`;
  const spawned = await ctx.agent.spawnTask(
    `Muse のスペース「VRM VTuber」で、Wonder Woman の返事の声を合成してください。次の2つだけを行ってください。ユーザーへの報告は要りません。\n\n1. 次のコマンドを1回だけ実行する。これは Fish Audio の Wonder Woman clone ボイス（失敗時は Muse TTS 後備）で返事を文ごとに並行合成し、shared/voice/ に書き込むだけです。失敗しても実行し直さないでください（課金されることがあります）。\n   ${command}\n2. このスペースの voiceReady アクションを { "ok": true } で呼ぶ。コマンドが失敗したときは { "ok": false } で呼ぶ。`,
    { expectsAction: "voiceReady", allowParallel: true },
  );
  return spawned.ok;
}
const choiceEnum = z.enum(["ww", "sample", "custom"]);
// 舞台背景：hotel＝3D 酒店房（預設）、stage＝原本舞台、
// scene＝情景圖全幅。存 settings `background`，重開接返。
const backgroundEnum = z.enum(["hotel", "stage", "scene"]);
type StageBackground = z.infer<typeof backgroundEnum>;
type ModelChoice = z.infer<typeof choiceEnum>;

const modelInfo = z.object({
  name: z.string(),
  source: choiceEnum,
  size: z.number(),
  chunkUrls: z.array(z.string()),
});
type ModelInfo = z.infer<typeof modelInfo>;

type ModelRow = typeof schema.modelMeta.$inferSelect;

async function chunkUrls(ctx: Ctx, prefix: string, chunks: number): Promise<string[]> {
  const urls: string[] = [];
  for (let i = 0; i < chunks; i++) {
    urls.push(await ctx.blobs.getUrl(`${prefix}/${i}.bin`));
  }
  return urls;
}

// model_meta row id=1 is the custom-upload slot (legacy rows may say "sample").
async function customModel(ctx: Ctx): Promise<ModelRow | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.modelMeta).where(eq(schema.modelMeta.id, 1)).limit(1);
  const row = rows[0];
  return row && row.source === "custom" ? row : null;
}

async function ensureSampleBlobs(ctx: Ctx): Promise<number> {
  const existing = await ctx.blobs.head(`${SAMPLE_PREFIX}/0.bin`);
  if (existing) return existing.size;
  const res = await fetch(SAMPLE_URL);
  if (!res.ok) throw new Error(`下載官方範例模型失敗（${res.status}），請稍後再試。`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const magic = new TextDecoder().decode(bytes.slice(0, 4));
  if (magic !== "glTF") throw new Error("範例模型檔案唔正確，請稍後再試。");
  await ctx.blobs.put(`${SAMPLE_PREFIX}/0.bin`, bytes, { contentType: "application/octet-stream" });
  return bytes.byteLength;
}

async function modelPayload(ctx: Ctx, choice: ModelChoice): Promise<ModelInfo> {
  if (choice === "ww") {
    return { name: WW_NAME, source: "ww", size: WW_SIZE, chunkUrls: [] };
  }
  if (choice === "custom") {
    const row = await customModel(ctx);
    if (row) {
      return {
        name: row.name,
        source: "custom",
        size: row.size,
        chunkUrls: await chunkUrls(ctx, row.blobPrefix, row.chunks),
      };
    }
    return { name: WW_NAME, source: "ww", size: WW_SIZE, chunkUrls: [] };
  }
  const head = await ctx.blobs.head(`${SAMPLE_PREFIX}/0.bin`);
  return {
    name: SAMPLE_NAME,
    source: "sample",
    size: head?.size ?? 0,
    chunkUrls: await chunkUrls(ctx, SAMPLE_PREFIX, 1),
  };
}

async function deletePrefix(ctx: Ctx, prefix: string) {
  const items = await ctx.blobs.list(`${prefix}/`);
  for (const item of items) await ctx.blobs.delete(item.key);
}

async function getSetting(ctx: Ctx, key: string): Promise<string | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings).where(eq(schema.settings.key, key)).limit(1);
  return rows[0]?.value ?? null;
}

async function setSetting(ctx: Ctx, key: string, value: string) {
  const db = ctx.db<typeof schema>();
  await db
    .insert(schema.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
}

async function modelChoice(ctx: Ctx): Promise<ModelChoice> {
  const raw = await getSetting(ctx, "modelChoice");
  return raw === "sample" || raw === "custom" ? raw : "ww";
}

const DEFAULT_NAME = "Wonder Woman";
const DEFAULT_PERSONA =
  "你係 Wonder Woman（神奇女俠），亞馬遜公主，勇敢、正直、溫柔而堅定。用廣東話口語同繁體中文同界王傾偈，親切有力量感，唔好太長氣。";
// Pre-WW defaults: upgrade untouched settings to the WW character.
const LEGACY_NAME = "小V";
const LEGACY_PERSONA =
  "你係一個活潑嘅 VTuber，用廣東話口語同繁體中文同界王傾偈，親切、帶少少幽默，唔好太長氣。";

async function charName(ctx: Ctx): Promise<string> {
  const saved = await getSetting(ctx, "charName");
  return !saved || saved === LEGACY_NAME ? DEFAULT_NAME : saved;
}

async function persona(ctx: Ctx): Promise<string> {
  const saved = await getSetting(ctx, "persona");
  return !saved || saved === LEGACY_PERSONA ? DEFAULT_PERSONA : saved;
}

// ===== soul.md + 情景劇情 + 情景圖（由 Open LLM VTuber 移植）=====
//
// 每個角色選擇（Wonder Woman／官方範例／自訂上載）有自己嘅
// soul.md（性格／說話方式／背景設定，settings `soul:<choice>`，
// 頁面編輯、載入 .md、還原預設；chat 每次新鮮讀，儲存後下一句
// 即時生效，未儲存過就用 defaultSoul()）同自己嘅情景（預設、
// 自訂描述，或者冇即日常傾偈，settings `scenario:<choice>` 帶
// 完整 prompt 嘅 JSON，摺入 soul 旁邊嘅 system prompt）。
// 「第一人稱」開關共用（settings `scene-pov`）：開咗情景圖用
// 第一人稱生成（由界王眼睛望出去，佢喺對面望向鏡頭，界王嘅手
// 可以入鏡，永遠唔出佢個樣），關咗第三人稱；撳掣嗰陣嘅選擇
// 寫入 job brief，之後轉開關唔影響已排隊嗰張。
//
// 情景圖只可以人手撳「生成情景」生成，永遠唔自動（唔逐句、
// 唔一開情景就生成）：按最近六句對白畫（最後兩句係時刻，之前
// 係地點／道具／位置上下文，未有對白就按情景開場），做主場景
// 全幅顯示，3D 角色縮細喺前面；生成緊／失敗舊圖保留，取消
// 情景收起，切換情景收起舊圖（blob 保留，再入返同一情景即刻
// 再顯示），清除對話連情景圖一齊清。生成全程 script 自動、
// 唔消耗 Muse 額度：scripts/scene-gen.py watcher daemon（由
// speak-reply.py 每則回覆確保在生）將 🧸 workflow 提交去界王
// 部 PC ComfyUI，prompt 由 xAI grok-4.3（SuperGrok OAuth，
// Experiential Labs 後備）分兩步寫（先抽情景事實，再寫 prompt、
// 關鍵動作行先），失敗後備模板 prompt；結果寫 shared/scene/，
// 頁面 poll 經 adoptImageResult 收編做 blob。watcher 死咗就經
// privileged startSceneGen 直接起同一個 script（detached），
// 再唔得先派一層薄 agent relay。PC 一次只行一個重型 job，
// 所以共用一條 queue（`image-active`／`image-queue`，同
// Open LLM VTuber 同一形狀，scene-gen.py 直接讀得）。

const SOUL_MAX_LENGTH = 8000;
const SCENARIO_CUSTOM_MAX_LENGTH = 1000;

const SCENARIOS = [
  {
    id: "escape",
    title: "逃避追殺",
    blurb: "俾人追緊，要一齊走佬搵藏身處。",
    prompt:
      "你同{userName}俾一班不明來歷嘅人追殺緊，剛啱閃入一條後巷暫避，追兵嘅腳步聲越嚟越近。你要帶住{userName}逃走、搵藏身處、判斷邊個可信邊個唔可信；氣氛緊張，但唔好血腥描寫。每句回覆都要推進逃亡，或者俾{userName}揀下一步點走。",
  },
  {
    id: "mission",
    title: "執行任務",
    blurb: "拍檔潛入目標地點，唔可以驚動任何人。",
    prompt:
      "你同{userName}係拍檔，今晚要潛入一座守衛森嚴嘅大廈，攞返一份重要文件，唔可以驚動任何人。你負責觀察同掩護，{userName}負責決定路線；用低聲、簡短嘅講法匯報情況，逐步推進任務，適時俾{userName}揀冒險定穩陣。",
  },
  {
    id: "apocalypse",
    title: "末日求生",
    blurb: "城市淪陷，喺廢墟入面搵物資求生。",
    prompt:
      "城市因為災變淪陷咗，你同{userName}係少數生還者，喺廢墟入面搵食物、水同安全嘅落腳點，天就快黑。你要同{userName}商量去邊、點分配物資、點避開危險；氣氛壓抑但要留住希望，唔好過份恐怖血腥。",
  },
  {
    id: "detective",
    title: "偵探查案",
    blurb: "偵探拍檔追查一宗離奇失蹤案。",
    prompt:
      "你同{userName}係偵探拍檔，追查一宗離奇失蹤案，手頭有幾條互相矛盾嘅線索。你負責整理證據、提出推理，{userName}負責決定查邊條線；每句俾少少新線索或者反問{userName}嘅睇法，唔好一次過揭曉真相。",
  },
  {
    id: "latenight",
    title: "深夜談心",
    blurb: "夜深人靜，瞓唔着慢慢傾心事。",
    prompt:
      "而家係深夜，你同{userName}瞓唔着，喺安靜嘅房入面慢慢傾心事。氣氛溫柔放鬆，唔好急住俾建議，多啲聆聽同輕輕追問，講吓回憶、煩惱同想做嘅事；語氣比平時柔和少少。",
  },
] as const;

type Scenario = {
  kind: "preset" | "custom";
  id: string;
  title: string;
  prompt: string;
};

const scenarioSchema = z.object({
  kind: z.enum(["preset", "custom"]),
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
});

const imageJobSchema = z.object({
  status: z.enum(["queued", "generating", "error"]),
  error: z.string().nullable(),
  startedAt: z.string(),
});

async function readSettings(ctx: Ctx): Promise<Map<string, string>> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.settings);
  return new Map(rows.map((r) => [r.key, r.value]));
}

async function deleteSetting(ctx: Ctx, key: string) {
  const db = ctx.db<typeof schema>();
  await db.delete(schema.settings).where(eq(schema.settings.key, key));
}

// Wonder Woman 預設 soul：由 Open LLM VTuber character2 嘅
// persona／speakingStyle 砌出嚟（情緒標籤嗰行換成 VRM 版嘅
// 情緒／關節姿勢／持續活動）。
const WW_SOUL_PERSONA =
  "Wonder Woman，界王嘅傾偈對象。英氣、正義、坦率，講嘢有分量但唔擺架子；重視真誠同勇氣，唔鍾意拐彎抹角。對界王係並肩作戰嘅夥伴，關心直接講出口，偶爾會用戰士嘅角度鼓勵佢。";
const WW_SOUL_STYLE =
  "講廣東話（繁體中文，香港用法），句子俐落有力，唔講書面語。叫用戶「界王」，自稱「我」。唔好太熱情，唔好講英文。";

function buildSoul(name: string, personaLine: string, styleText: string): string {
  return `# ${name} soul.md\n\n## 性格\n${personaLine}\n\n## 說話方式\n${styleText}\n\n## 背景設定\n- 叫用戶「界王」，自稱「我」。\n- 同界王傾偈嘅對象，唔係助手；唔好講書面語，唔好太熱情。\n- 如果界王叫你查嘢或者做嘢，唔好應承，叫佢去 Muse 嘅 chat 講。\n- 你有自己嘅情緒同身體：每句回覆嘅情緒、關節姿勢同持續活動（例如跳舞）會跟你當刻真係嘅感受同台詞走，姿勢講完會保持住。`;
}

async function defaultSoul(ctx: Ctx, choice: ModelChoice): Promise<string> {
  const name = await charName(ctx);
  const savedPersona = await getSetting(ctx, "persona");
  const personaEdited =
    !!savedPersona && savedPersona !== LEGACY_PERSONA && savedPersona !== DEFAULT_PERSONA;
  if (choice === "ww" && !personaEdited) {
    return buildSoul("Wonder Woman", WW_SOUL_PERSONA, WW_SOUL_STYLE);
  }
  // 範例／自訂角色（或者界王改過人設）：預設 soul 由而家嘅
  // 角色名＋人設砌出嚟，改過嘅人設唔會因為移植 soul 而失效。
  return buildSoul(
    name,
    await persona(ctx),
    "講廣東話（繁體中文，香港用法），叫用戶「界王」，自稱「我」，唔講書面語，唔好太長氣。",
  );
}

/** 生效中嘅 soul：用戶儲存咗嘅編輯，冇就用內置預設。 */
async function soulOf(
  ctx: Ctx,
  choice: ModelChoice,
): Promise<{ soul: string; isDefault: boolean }> {
  const saved = (await getSetting(ctx, `soul:${choice}`))?.trim();
  if (saved) return { soul: saved, isDefault: false };
  return { soul: await defaultSoul(ctx, choice), isDefault: true };
}

/** 某個角色生效中嘅情景（null = 日常傾偈）+ 上次自訂文字。 */
function scenarioOf(settings: Map<string, string>, choice: ModelChoice) {
  let scenario: Scenario | null = null;
  const raw = settings.get(`scenario:${choice}`);
  if (raw) {
    try {
      const parsed = scenarioSchema.safeParse(JSON.parse(raw));
      if (parsed.success && parsed.data.prompt.trim()) scenario = parsed.data;
    } catch {
      // 格式壞咗嘅紀錄當冇情景讀，唔好整壞頁面。
    }
  }
  return { scenario, customScenarioText: settings.get(`scenario-custom:${choice}`) ?? "" };
}

function povOf(settings: Map<string, string>): boolean {
  return settings.get("scene-pov") === "on";
}

function backgroundOf(settings: Map<string, string>): StageBackground {
  const raw = settings.get("background");
  return raw === "stage" || raw === "scene" ? raw : "hotel";
}

function quote(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** FNV-1a 64-bit 十六進制，同 Open LLM VTuber userTextHash 一樣。 */
function userTextHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(text)) {
    hash ^= BigInt(byte);
    hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
}

function scenarioFingerprint(scenario: Scenario): string {
  return userTextHash(`${scenario.kind}:${scenario.id}:${scenario.prompt}`);
}

// ----- 情景圖 prompt（模板後備 + LLM brief）-----

const SCENE_FIGURE: Record<ModelChoice, string> = {
  ww: "Wonder Woman, a heroic young woman with long wavy black hair, blue eyes, a gold tiara with a red star, wearing a red bustier with a gold W emblem, a gold belt, blue star-spangled shorts, silver bracelets and red boots",
  sample:
    "a cheerful anime-style young woman with long hair, wearing a casual outfit",
  custom: "an anime-style young woman character",
};

const BACKGROUND_SCENE: Record<string, string> = {
  escape:
    "a narrow rain-slick back alley between tall city buildings, steam rising from vents, glowing blank light panels without any writing in the far distance, puddles reflecting the lights, crates and fire escapes along the walls, a tense escape-route atmosphere",
  mission:
    "the shadowy interior of a high-security office building, a long corridor with glass walls and faint green security lights, a city skyline beyond floor-to-ceiling windows, a quiet infiltration atmosphere",
  apocalypse:
    "a ruined city street, cracked road, abandoned shops with broken windows, plants overgrowing the buildings, dust drifting in the light, a quiet post-disaster atmosphere",
  detective:
    "a moody detective office, a desk with case files, a corkboard of pinned photos joined by string, venetian blinds striping the light, a rain-streaked window over the city",
  latenight:
    "a quiet cozy bedroom late at night, a window with moonlight and distant city lights, a warm bedside lamp, soft blankets, a calm intimate atmosphere",
};

function backgroundLighting(hour: number): string {
  if (hour >= 6 && hour < 11) return "soft morning light";
  if (hour >= 11 && hour < 16) return "bright afternoon daylight";
  if (hour >= 16 && hour < 19) return "warm golden-hour evening light";
  return "night-time lighting with warm artificial lights";
}

function hongKongHour(): number {
  const hour = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Hong_Kong",
    hour: "numeric",
    hourCycle: "h23",
  }).format(new Date());
  const parsed = Number(hour);
  return Number.isFinite(parsed) ? parsed % 24 : 20;
}

type SceneLine = { speaker: "character" | "user" | "opening"; text: string };

type SceneBrief = {
  pov: boolean;
  characterName: string;
  figure: string;
  userName: string;
  scenarioTitle: string;
  scenarioPrompt: string;
  place: string;
  lighting: string;
  lines: SceneLine[];
};

function scenePromptBrief(args: {
  choice: ModelChoice;
  name: string;
  scenario: Scenario;
  lines: SceneLine[];
  hour: number;
  pov: boolean;
}): SceneBrief {
  return {
    pov: args.pov,
    characterName: args.name,
    figure: SCENE_FIGURE[args.choice],
    userName: "界王",
    scenarioTitle: args.scenario.title,
    scenarioPrompt: quote(args.scenario.prompt).slice(0, 600),
    place:
      args.scenario.kind === "preset" ? (BACKGROUND_SCENE[args.scenario.id] ?? "") : "",
    lighting: backgroundLighting(args.hour),
    lines: args.lines.map((l) => ({ speaker: l.speaker, text: quote(l.text).slice(0, 300) })),
  };
}

/** 模板 prompt：寫 prompt 嘅 LLM 失敗嗰陣嘅後備。 */
function sceneImagePrompt(args: {
  choice: ModelChoice;
  scenario: Scenario;
  line: string;
  speaker: SceneLine["speaker"];
  hour: number;
  pov: boolean;
}): string {
  const scene =
    args.scenario.kind === "preset"
      ? (BACKGROUND_SCENE[args.scenario.id] ?? "")
      : `the setting of this scene: ${quote(args.scenario.prompt).slice(0, 300)}`;
  const line = quote(args.line).slice(0, 300);
  const moment =
    args.speaker === "character"
      ? `she has just said, in Cantonese: 「${line}」 — show her in the action, expression and situation that line describes, mid-scene`
      : args.speaker === "user"
        ? `her companion has just said to her, in Cantonese: 「${line}」 — show her reacting to it in the situation that line describes, mid-scene`
        : `the scene is just beginning: ${line} — show her at the start of it`;
  if (args.pov) {
    return [
      "first-person POV shot, seen through her companion's eyes, anime scene illustration, full-bleed picture filling the entire frame edge to edge, the scene extends to all four edges",
      `${SCENE_FIGURE[args.choice]}, directly opposite the viewer at a natural conversational distance, facing the camera and looking toward the viewer, natural hands and anatomy`,
      scene,
      backgroundLighting(args.hour),
      `${moment} — stage it toward the viewer: her action, expression and gaze are directed at the camera, as if at the person whose eyes we see through`,
      "the viewer's own hands or forearms may enter the frame from the bottom edge only if the moment implies it, hands natural and gripping anything they hold; never show the viewer's face, head or body, no third-person companion, no second person",
      "atmospheric depth, no black borders, no letterbox, no frame, no vignette border, no black bars, no text, no letters, no words on signs, no watermark, no speech bubble",
    ]
      .join(", ")
      .slice(0, 1400);
  }
  return [
    "anime scene illustration, cinematic composition, full-bleed picture filling the entire frame edge to edge, the scene extends to all four edges",
    `${SCENE_FIGURE[args.choice]}, the main subject of the picture, seen in the scene at a natural distance, natural hands and anatomy`,
    scene,
    backgroundLighting(args.hour),
    moment,
    "if her companion is present, show him only from behind or as a silhouette at the edge of the scene, never a second close-up face",
    "atmospheric depth, no black borders, no letterbox, no frame, no vignette border, no black bars, no text, no letters, no words on signs, no watermark, no speech bubble",
  ]
    .join(", ")
    .slice(0, 1400);
}

/** 圖 job 嘅後備 relay，只喺 watcher 同直接啟動都唔得嗰陣用。 */
function imageRelayPrompt(jobId: string, imagePrompt: string): string {
  const shellPrompt = `'${imagePrompt.replaceAll("'", "'\\''")}'`;
  return `你係 Muse space「VRM VTuber」嘅情景圖生成 relay。生成全程由 script 自動做（提交去用戶部 PC 嘅 ComfyUI、等完成、下載、裁黑邊、寫結果檔，頁面會自己攞圖更新），你唔使望圖、唔使改 prompt、唔使交圖檔。照下面做，唔好做其他嘢。

1. 執行一次呢個命令。命令可能行幾分鐘（部機忙緊會喺 ComfyUI queue 等）；如果 exec 轉咗背景執行，等佢完成先繼續，唔好平行再 submit 第二次。runner 已設定好 endpoint 同認證，唔好將任何 token 寫入檔案、log 或回覆。
   python3 ${process.env.SPACE_DIR ?? "<SPACE_DIR>"}/scripts/scene-gen.py --job-id ${jobId} --prompt ${shellPrompt}
2. 命令完成之後（成功定失敗都好，失敗原因 script 已寫入結果檔，頁面會顯示中文提示），呼叫呢個 space 嘅 sceneGenAck action：{ "jobId": "${jobId}" }，就完成。`;
}

// ----- 情景圖 queue（scene-gen.py 讀嘅同一形狀）-----

type SlotJob = {
  jobId: string;
  status: "queued" | "generating" | "error";
  error: string | null;
  startedAt: number;
  lineHash?: string;
  scenarioFingerprint?: string;
};

type QueuedImageJob = {
  kind: "scene";
  characterId: ModelChoice;
  jobId: string;
  imagePrompt: string;
  sceneBrief?: SceneBrief;
  waitSeconds: number;
  queuedAt: number;
};

type ActiveImageJob = QueuedImageJob & { dispatchedAt: number };

type ImageMeta = {
  blobKey: string;
  lineHash?: string;
  scenarioFingerprint?: string;
};

const IMAGE_STALE_MS = 20 * 60_000;
const IMAGE_STALE_ERROR =
  "情景圖生成等太耐，部機可能忙緊或者 ComfyUI 未開；舊圖保留住，遲啲再撳生成情景啦。";
const IMAGE_SPAWN_ERROR = "啟動唔到生成情景圖嘅 script，舊圖保留住，再撳生成情景啦。";
const IMAGE_INVALID_ERROR = "生成出嚟嘅情景圖檔唔正常，舊圖保留住，再撳生成情景啦。";

function imageMetaOf(settings: Map<string, string>, choice: ModelChoice): ImageMeta | null {
  const raw = settings.get(`scene:${choice}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ImageMeta>;
    if (typeof parsed.blobKey !== "string" || !parsed.blobKey) return null;
    return {
      blobKey: parsed.blobKey,
      lineHash: typeof parsed.lineHash === "string" ? parsed.lineHash : undefined,
      scenarioFingerprint:
        typeof parsed.scenarioFingerprint === "string" ? parsed.scenarioFingerprint : undefined,
    };
  } catch {
    return null;
  }
}

function slotJobOf(settings: Map<string, string>, choice: ModelChoice): SlotJob | null {
  const raw = settings.get(`scene-job:${choice}`);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<SlotJob>;
    if (typeof parsed.jobId !== "string" || !parsed.jobId) return null;
    if (parsed.status !== "queued" && parsed.status !== "generating" && parsed.status !== "error") {
      return null;
    }
    return {
      jobId: parsed.jobId,
      status: parsed.status,
      error: typeof parsed.error === "string" ? parsed.error : null,
      startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
      lineHash: typeof parsed.lineHash === "string" ? parsed.lineHash : undefined,
      scenarioFingerprint:
        typeof parsed.scenarioFingerprint === "string" ? parsed.scenarioFingerprint : undefined,
    };
  } catch {
    return null;
  }
}

async function writeSlotJob(ctx: Ctx, choice: ModelChoice, job: SlotJob) {
  await setSetting(ctx, `scene-job:${choice}`, JSON.stringify(job));
}

function sceneBriefOf(raw: unknown): SceneBrief | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const b = raw as Partial<SceneBrief>;
  if (typeof b.characterName !== "string" || typeof b.figure !== "string") return undefined;
  if (!Array.isArray(b.lines) || b.lines.length === 0) return undefined;
  const lines = b.lines.flatMap((l) =>
    l && typeof l.text === "string" && l.text.trim()
      ? [
          {
            speaker:
              l.speaker === "user" || l.speaker === "opening"
                ? l.speaker
                : ("character" as const),
            text: l.text,
          },
        ]
      : [],
  );
  if (lines.length === 0) return undefined;
  return {
    pov: b.pov === true,
    characterName: b.characterName,
    figure: b.figure,
    userName: typeof b.userName === "string" ? b.userName : "",
    scenarioTitle: typeof b.scenarioTitle === "string" ? b.scenarioTitle : "",
    scenarioPrompt: typeof b.scenarioPrompt === "string" ? b.scenarioPrompt : "",
    place: typeof b.place === "string" ? b.place : "",
    lighting: typeof b.lighting === "string" ? b.lighting : "",
    lines,
  };
}

function choiceOf(raw: unknown): ModelChoice {
  return raw === "sample" || raw === "custom" ? raw : "ww";
}

function activeImageJobOf(settings: Map<string, string>): ActiveImageJob | null {
  const raw = settings.get("image-active");
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ActiveImageJob>;
    if (parsed.kind !== "scene") return null;
    if (typeof parsed.jobId !== "string" || !parsed.jobId) return null;
    return {
      kind: "scene",
      characterId: choiceOf(parsed.characterId),
      jobId: parsed.jobId,
      imagePrompt: typeof parsed.imagePrompt === "string" ? parsed.imagePrompt : "",
      sceneBrief: sceneBriefOf(parsed.sceneBrief),
      waitSeconds: typeof parsed.waitSeconds === "number" ? parsed.waitSeconds : 0,
      queuedAt: typeof parsed.queuedAt === "number" ? parsed.queuedAt : 0,
      dispatchedAt: typeof parsed.dispatchedAt === "number" ? parsed.dispatchedAt : 0,
    };
  } catch {
    return null;
  }
}

function queuedImageJobsOf(settings: Map<string, string>): QueuedImageJob[] {
  const raw = settings.get("image-queue");
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as Partial<QueuedImageJob>[];
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((job) =>
      job.kind === "scene" &&
      typeof job.jobId === "string" &&
      job.jobId &&
      typeof job.imagePrompt === "string"
        ? [
            {
              kind: "scene" as const,
              characterId: choiceOf(job.characterId),
              jobId: job.jobId,
              imagePrompt: job.imagePrompt,
              sceneBrief: sceneBriefOf(job.sceneBrief),
              waitSeconds: typeof job.waitSeconds === "number" ? job.waitSeconds : 0,
              queuedAt: typeof job.queuedAt === "number" ? job.queuedAt : 0,
            },
          ]
        : [],
    );
  } catch {
    return [];
  }
}

async function writeActiveImageJob(ctx: Ctx, job: ActiveImageJob | null) {
  if (job) await setSetting(ctx, "image-active", JSON.stringify(job));
  else await deleteSetting(ctx, "image-active");
}

async function writeQueuedImageJobs(ctx: Ctx, jobs: QueuedImageJob[]) {
  if (jobs.length > 0) await setSetting(ctx, "image-queue", JSON.stringify(jobs));
  else await deleteSetting(ctx, "image-queue");
}

/**
 * 冇嘢行緊就派 queue 頭嗰個。active 位置先喺 settings 佔咗，
 * watcher daemon 由 app.db 拎 job 生成（冇 agent、冇額度）；
 * watcher 死咗就經 privileged 直接起 script，再唔得先派薄
 * agent relay。排緊隊但 slot 已唔指向佢嘅 job 會丟棄。
 */
async function dispatchNextImageJob(ctx: Ctx): Promise<void> {
  for (;;) {
    const settings = await readSettings(ctx);
    if (activeImageJobOf(settings)) return;
    const queue = queuedImageJobsOf(settings);
    const head = queue[0];
    if (!head) return;
    await writeQueuedImageJobs(ctx, queue.slice(1));
    const slot = slotJobOf(settings, head.characterId);
    if (!slot || slot.jobId !== head.jobId) continue;
    await writeActiveImageJob(ctx, { ...head, dispatchedAt: Date.now() });
    await writeSlotJob(ctx, head.characterId, { ...slot, status: "generating" });
    let watcherAlive = false;
    try {
      watcherAlive = (await ctx.executePrivileged(contracts.readImageResult, { jobId: "" }))
        .watcherAlive;
    } catch {
      watcherAlive = false;
    }
    if (watcherAlive) return;
    let started = false;
    try {
      started = (
        await ctx.executePrivileged(contracts.startSceneGen, {
          jobId: head.jobId,
          prompt: head.imagePrompt,
        })
      ).started;
    } catch {
      started = false;
    }
    if (!started) {
      try {
        const result = await ctx.agent.spawnTask(
          imageRelayPrompt(head.jobId, head.imagePrompt),
          { expectsAction: "sceneGenAck", allowParallel: true },
        );
        started = result.ok;
      } catch {
        started = false;
      }
    }
    if (started) return;
    await writeActiveImageJob(ctx, null);
    const fresh = await readSettings(ctx);
    const current = slotJobOf(fresh, head.characterId);
    if (current?.jobId === head.jobId) {
      await writeSlotJob(ctx, head.characterId, {
        ...current,
        status: "error",
        error: IMAGE_SPAWN_ERROR,
      });
    }
  }
}

async function enqueueImageJob(ctx: Ctx, job: QueuedImageJob): Promise<void> {
  const settings = await readSettings(ctx);
  const queue = queuedImageJobsOf(settings).filter(
    (queued) => queued.characterId !== job.characterId,
  );
  queue.push(job);
  await writeQueuedImageJobs(ctx, queue);
  await dispatchNextImageJob(ctx);
}

async function releaseImageJob(ctx: Ctx, jobId: string): Promise<void> {
  const settings = await readSettings(ctx);
  if (activeImageJobOf(settings)?.jobId === jobId) await writeActiveImageJob(ctx, null);
  await dispatchNextImageJob(ctx);
}

async function reapStaleImageJob(ctx: Ctx): Promise<void> {
  const settings = await readSettings(ctx);
  const active = activeImageJobOf(settings);
  if (!active || Date.now() - active.dispatchedAt <= IMAGE_STALE_MS) return;
  await writeActiveImageJob(ctx, null);
  const slot = slotJobOf(settings, active.characterId);
  if (slot?.jobId === active.jobId && slot.status === "generating") {
    await writeSlotJob(ctx, active.characterId, {
      ...slot,
      status: "error",
      error: IMAGE_STALE_ERROR,
    });
  }
  await dispatchNextImageJob(ctx);
}

/** 丟棄一個角色排緊隊／進行中嘅情景圖 job（取消／切換情景、清除對話）。 */
async function cancelSlotJob(ctx: Ctx, choice: ModelChoice) {
  const settings = await readSettings(ctx);
  const slot = slotJobOf(settings, choice);
  await writeQueuedImageJobs(
    ctx,
    queuedImageJobsOf(settings).filter((queued) => queued.characterId !== choice),
  );
  await deleteSetting(ctx, `scene-job:${choice}`);
  if (slot && activeImageJobOf(settings)?.jobId === slot.jobId) {
    await writeActiveImageJob(ctx, null);
    await dispatchNextImageJob(ctx);
  }
}

function publicSlotJob(job: SlotJob | null) {
  return job
    ? { status: job.status, error: job.error, startedAt: new Date(job.startedAt).toISOString() }
    : null;
}

async function pictureUrl(ctx: Ctx, meta: ImageMeta | null): Promise<string | null> {
  if (!meta) return null;
  try {
    return await ctx.blobs.getUrl(meta.blobKey);
  } catch {
    return null;
  }
}

/**
 * 情景圖頁面見到嘅樣：只喺佢嘅情景生效嗰陣顯示；取消返日常
 * 就收起，切換情景收起舊場景嘅圖直到為新情景生成一張。
 */
async function sceneState(ctx: Ctx, choice: ModelChoice) {
  await reapStaleImageJob(ctx);
  await adoptImageResult(ctx, choice);
  await dispatchNextImageJob(ctx);
  const settings = await readSettings(ctx);
  const { scenario } = scenarioOf(settings, choice);
  const meta = imageMetaOf(settings, choice);
  const job = slotJobOf(settings, choice);
  const shows =
    scenario !== null && meta !== null && meta.scenarioFingerprint === scenarioFingerprint(scenario);
  return {
    sceneUrl: shows ? await pictureUrl(ctx, meta) : null,
    sceneJob: scenario ? publicSlotJob(job) : null,
  };
}

/**
 * 最近六句對白，最舊行先，俾情景圖畫。最後兩句係要畫嘅時刻；
 * 之前嘅句子係上下文。未有對白就得情景開場。
 */
async function lastDialogueLines(ctx: Ctx, scenario: Scenario): Promise<SceneLine[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.turns).orderBy(desc(schema.turns.id)).limit(12);
  const lines: SceneLine[] = [];
  for (const turn of rows.reverse()) {
    if (turn.role === "action") {
      lines.push({ speaker: "user", text: `（動作：${turn.text}）` });
    } else if (turn.role === "user") {
      lines.push({ speaker: "user", text: turn.text });
    } else {
      lines.push({ speaker: "character", text: turn.text });
    }
  }
  const lastSix = lines.slice(-6);
  return lastSix.length > 0 ? lastSix : [{ speaker: "opening", text: scenario.prompt }];
}

/**
 * 開始（或者排隊）一張按最新時刻嘅情景圖——只由用戶撳
 * 「生成情景」呼叫，永遠唔自動。撳一次永遠整一張新圖；
 * 生成緊同失敗嗰陣舊圖繼續顯示。
 */
async function triggerScenePicture(
  ctx: Ctx,
  choice: ModelChoice,
  lines: SceneLine[],
): Promise<boolean> {
  const settings = await readSettings(ctx);
  const { scenario } = scenarioOf(settings, choice);
  const last = lines[lines.length - 1];
  if (!scenario || !last || !last.text.trim()) return false;
  const slot = slotJobOf(settings, choice);
  if (
    slot &&
    (slot.status === "queued" || slot.status === "generating") &&
    Date.now() - slot.startedAt <= IMAGE_STALE_MS
  ) {
    return false;
  }
  const fingerprint = scenarioFingerprint(scenario);
  const lineHash = userTextHash(lines.map((l) => `${l.speaker}:${l.text.trim()}`).join("\n"));
  const jobId = crypto.randomUUID();
  await writeSlotJob(ctx, choice, {
    jobId,
    status: "queued",
    error: null,
    startedAt: Date.now(),
    lineHash,
    scenarioFingerprint: fingerprint,
  });
  const hour = hongKongHour();
  const pov = povOf(settings);
  const name = await charName(ctx);
  await enqueueImageJob(ctx, {
    kind: "scene",
    characterId: choice,
    jobId,
    imagePrompt: sceneImagePrompt({
      choice,
      scenario,
      line: last.text,
      speaker: last.speaker,
      hour,
      pov,
    }),
    sceneBrief: scenePromptBrief({ choice, name, scenario, lines, hour, pov }),
    waitSeconds: 0,
    queuedAt: Date.now(),
  });
  return true;
}

function decodeGeneratedImage(imageBase64: string): {
  bytes: Uint8Array;
  ext: string;
  contentType: string;
} | null {
  let bytes: Uint8Array;
  try {
    const binary = atob(imageBase64);
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } catch {
    return null;
  }
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  const kind =
    bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
      ? { ext: "png", contentType: "image/png" }
      : bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
        ? { ext: "jpg", contentType: "image/jpeg" }
        : bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP"
          ? { ext: "webp", contentType: "image/webp" }
          : null;
  if (!kind || bytes.byteLength < 10_000 || bytes.byteLength > 12 * 1024 * 1024) return null;
  return { bytes, ...kind };
}

/** 收 scene-gen.py 嘅結果檔，變成角色嘅情景圖 blob，釋放 queue。 */
async function adoptImageResult(ctx: Ctx, choice: ModelChoice): Promise<void> {
  const settings = await readSettings(ctx);
  const slot = slotJobOf(settings, choice);
  if (!slot || slot.status !== "generating") return;
  let result;
  try {
    result = await ctx.executePrivileged(contracts.readImageResult, { jobId: slot.jobId });
  } catch {
    return;
  }
  if (!result.found) return;
  await saveGeneratedImage(ctx, {
    choice,
    jobId: slot.jobId,
    imageBase64: result.ok ? result.imageBase64 : undefined,
    error: result.error ?? undefined,
    superseded: result.superseded,
  });
}

async function saveGeneratedImage(
  ctx: Ctx,
  args: {
    choice: ModelChoice;
    jobId: string;
    imageBase64?: string;
    error?: string;
    superseded?: boolean;
  },
): Promise<{ ok: boolean; stale: boolean }> {
  const settings = await readSettings(ctx);
  const slot = slotJobOf(settings, args.choice);
  if (!slot || slot.jobId !== args.jobId) {
    await releaseImageJob(ctx, args.jobId);
    return { ok: args.superseded === true, stale: true };
  }
  if (args.superseded) {
    await deleteSetting(ctx, `scene-job:${args.choice}`);
    await releaseImageJob(ctx, args.jobId);
    return { ok: true, stale: true };
  }
  if (args.error || !args.imageBase64) {
    await writeSlotJob(ctx, args.choice, {
      ...slot,
      status: "error",
      error: args.error ?? "生成唔到情景圖，舊圖保留住，再撳生成情景啦。",
    });
    await releaseImageJob(ctx, args.jobId);
    return { ok: true, stale: false };
  }
  const image = decodeGeneratedImage(args.imageBase64);
  if (!image) {
    await writeSlotJob(ctx, args.choice, {
      ...slot,
      status: "error",
      error: IMAGE_INVALID_ERROR,
    });
    await releaseImageJob(ctx, args.jobId);
    return { ok: true, stale: false };
  }
  const oldMeta = imageMetaOf(settings, args.choice);
  const blobKey = `scene/${args.choice}/${args.jobId}.${image.ext}`;
  await ctx.blobs.put(blobKey, image.bytes, { contentType: image.contentType });
  const fresh = await readSettings(ctx);
  if (slotJobOf(fresh, args.choice)?.jobId !== args.jobId) {
    await ctx.blobs.delete(blobKey).catch(() => undefined);
    await releaseImageJob(ctx, args.jobId);
    return { ok: false, stale: true };
  }
  await setSetting(
    ctx,
    `scene:${args.choice}`,
    JSON.stringify({
      blobKey,
      updatedAt: new Date().toISOString(),
      lineHash: slot.lineHash,
      scenarioFingerprint: slot.scenarioFingerprint,
    }),
  );
  await deleteSetting(ctx, `scene-job:${args.choice}`);
  if (oldMeta && oldMeta.blobKey !== blobKey) {
    await ctx.blobs.delete(oldMeta.blobKey).catch(() => undefined);
  }
  await releaseImageJob(ctx, args.jobId);
  return { ok: true, stale: false };
}

export const Actions = {
  getState: defineAction({
    description: "Returns the selected VRM character (Wonder Woman by default, sample, or custom upload), recent chat turns, character settings, the character's scenario, custom scenario text, first-person toggle, and scene image state.",
    request: z.object({}),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({
      model: modelInfo,
      choice: choiceEnum,
      hasCustom: z.boolean(),
      customName: z.string().nullable(),
      turns: z.array(
        z.object({
          id: z.number(),
          role: z.enum(["user", "assistant", "action"]),
          text: z.string(),
          emotion: z.string().nullable(),
          actionName: z.string().nullable(),
          createdAt: z.string(),
        }),
      ),
      charName: z.string(),
      persona: z.string(),
      heldPose: jointPose.nullable(),
      heldIntensity: z.number(),
      activity: activityInfo,
      scenario: scenarioSchema.nullable(),
      customScenarioText: z.string(),
      pov: z.boolean(),
      voiceOn: z.boolean(),
      background: backgroundEnum,
      sceneUrl: z.string().nullable(),
      sceneJob: imageJobSchema.nullable(),
    }),
    async handler(ctx) {
      const db = ctx.db<typeof schema>();
      const choice = await modelChoice(ctx);
      const custom = await customModel(ctx);
      const held = await loadHeld(ctx);
      const settings = await readSettings(ctx);
      const recent = await db.select().from(schema.turns).orderBy(desc(schema.turns.id)).limit(60);
      return {
        model: await modelPayload(ctx, choice),
        choice,
        hasCustom: custom !== null,
        customName: custom?.name ?? null,
        turns: recent.reverse().map((t) => ({
          id: t.id,
          role: t.role,
          text: t.text,
          emotion: t.emotion,
          actionName: t.actionName,
          createdAt: t.createdAt.toISOString(),
        })),
        charName: await charName(ctx),
        persona: await persona(ctx),
        heldPose: held?.pose ?? null,
        heldIntensity: held?.intensity ?? 0.5,
        activity: await loadActivity(ctx),
        ...scenarioOf(settings, choice),
        pov: povOf(settings),
        voiceOn: settings.get("voice") !== "off",
        background: backgroundOf(settings),
        ...(await sceneState(ctx, choice)),
      };
    },
  }),

  selectModel: defineAction({
    description: "Switches the stage character between Wonder Woman, the official sample model, and the uploaded custom model.",
    request: z.object({ choice: choiceEnum }),
    response: z.object({ model: modelInfo, choice: choiceEnum }),
    async handler(ctx, args) {
      if (args.choice === "sample") await ensureSampleBlobs(ctx);
      if (args.choice === "custom" && !(await customModel(ctx))) {
        throw new Error("未有上載過自訂模型，請先上載 .vrm。");
      }
      await setSetting(ctx, "modelChoice", args.choice);
      ctx.invalidateQueries();
      return { model: await modelPayload(ctx, args.choice), choice: args.choice };
    },
  }),

  uploadChunk: defineAction({
    description: "Stores one base64 chunk of a user-uploaded .vrm file.",
    request: z.object({
      uploadId: z.string().regex(/^[a-z0-9-]{8,64}$/),
      index: z.number().int().min(0).max(63),
      dataBase64: z.string().min(1).max(4_000_000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const binary = atob(args.dataBase64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
      await ctx.blobs.put(`model/custom-${args.uploadId}/${args.index}.bin`, bytes, {
        contentType: "application/octet-stream",
      });
      return { ok: true };
    },
  }),

  finishUpload: defineAction({
    description: "Activates a fully uploaded custom .vrm model after verifying all chunks arrived.",
    request: z.object({
      uploadId: z.string().regex(/^[a-z0-9-]{8,64}$/),
      total: z.number().int().min(1).max(64),
      name: z.string().trim().min(1).max(120),
      size: z.number().int().positive().max(64 * 1024 * 1024),
    }),
    response: z.object({ model: modelInfo }),
    async handler(ctx, args) {
      const prefix = `model/custom-${args.uploadId}`;
      const items = await ctx.blobs.list(`${prefix}/`);
      if (items.length !== args.total) {
        throw new Error(`上載未完成（收到 ${items.length}/${args.total} 段），請再試一次。`);
      }
      const db = ctx.db<typeof schema>();
      const prev = await customModel(ctx);
      const row: ModelRow = {
        id: 1,
        name: args.name,
        source: "custom",
        blobPrefix: prefix,
        chunks: args.total,
        size: args.size,
        updatedAt: new Date(),
      };
      await db
        .insert(schema.modelMeta)
        .values(row)
        .onConflictDoUpdate({ target: schema.modelMeta.id, set: row });
      if (prev && prev.blobPrefix !== prefix) {
        await deletePrefix(ctx, prev.blobPrefix);
      }
      await setSetting(ctx, "modelChoice", "custom");
      ctx.invalidateQueries();
      return { model: await modelPayload(ctx, "custom") };
    },
  }),

  saveSettings: defineAction({
    description: "Saves the character name and persona text used for chat replies.",
    request: z.object({
      charName: z.string().trim().min(1).max(40),
      persona: z.string().trim().min(1).max(2000),
    }),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx, args): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      for (const [key, value] of [
        ["charName", args.charName],
        ["persona", args.persona],
      ] as const) {
        await db
          .insert(schema.settings)
          .values({ key, value })
          .onConflictDoUpdate({ target: schema.settings.key, set: { value } });
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  chat: defineAction({
    description: "Sends 界王's message (and optional stage action) to the VTuber character and returns her reply text immediately with emotion, intensity, transient motion, per-sentence joint-angle poses (degrees, clamped; each becomes the held pose until the next sentence/turn when continuous is on, transitioning from the heldPose passed in or the stored one), the resulting held pose, the sustained activity loop (dance/sway/spin/clap/march/workout with BPM, persisted across turns and silence until stopped; pass current activity in), sentence segments and brain timing; unless voice is false, each sentence is synthesized in parallel in the background (Fish Audio WW clone with emotion tags, Muse TTS fallback) for readVoice, first sentence first.",
    request: z.object({
      message: z.string().trim().max(1000),
      stageAction: z.string().trim().max(300).optional(),
      voice: z.boolean().optional(),
      continuous: z.boolean().optional(),
      heldPose: rawJointPose.optional(),
      activity: z
        .object({ mode: activityModeEnum, bpm: z.number().optional() })
        .optional(),
    }),
    response: z.object({
      reply: z.string(),
      emotion: emotionEnum,
      intensity: z.number(),
      motion: motionEnum,
      poses: z.array(jointPose),
      heldPose: jointPose.nullable(),
      activity: activityInfo,
      turnId: z.number(),
      voicePending: z.boolean(),
      segments: z.array(z.string()),
      brainMs: z.number(),
    }),
    privileged: [contracts.startVoice],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const message = args.message.trim();
      const stageAction = args.stageAction?.trim() ?? "";
      if (!message && !stageAction) throw new Error("請先輸入說話或者動作。");

      if (stageAction) {
        await db.insert(schema.turns).values({ role: "action", text: stageAction });
      }
      if (message) {
        await db.insert(schema.turns).values({ role: "user", text: message });
      }

      const name = await charName(ctx);
      // soul.md + 情景（由 Open LLM VTuber 移植）：每次新鮮讀，
      // 儲存後下一句即時生效；情景摺入 soul 旁邊嘅 system。
      const choiceNow = await modelChoice(ctx);
      const { soul } = await soulOf(ctx, choiceNow);
      const { scenario } = scenarioOf(await readSettings(ctx), choiceNow);
      const scenarioBlock = scenario
        ? `\n\n而家情景劇情：「${scenario.title}」。${scenario.prompt} 保持你嘅性格跟情景演落去，每句推進少少或者俾界王揀下一步；唔好跳出情景講日常嘢，除非界王明顯轉話題。`
        : "";
      const history = await db.select().from(schema.turns).orderBy(asc(schema.turns.id)).limit(200);
      // 歷史俾少啲、回覆短啲：腦快啲，合成亦快啲。
      const recent = history.slice(-12);
      const transcript = recent
        .map((t) =>
          t.role === "assistant"
            ? `${name}：${t.text}`
            : t.role === "action"
              ? `（界王嘅動作：${t.text}）`
              : `界王：${t.text}`,
        )
        .join("\n");

      // 持續動作：而家保持緊嘅姿勢以頁面傳嚟嗰個為準（可能已
      // 放鬆 decay），冇就用存低嗰個；關咗持續動作就唔用 held。
      const continuous = args.continuous !== false;
      const storedHeld = continuous ? await loadHeld(ctx) : null;
      const currentHeld: JointPose | null = !continuous
        ? null
        : args.heldPose
          ? clampJointPose(args.heldPose)
          : (storedHeld?.pose ?? null);
      const heldBlock = currentHeld
        ? `\n\n你而家保持緊呢個姿勢（講完上一句之後一直保持到而家，身體有呼吸同微動作，唔係定死）：「${currentHeld.label || "（冇標籤）"}」，角度大約係 ${JSON.stringify({ ...currentHeld, label: undefined })}。今次嘅姿勢要由呢個姿勢自然過渡過去：情境延續就保持或者微調（細改動），唔好無故跳返待機或者突然變另一個大姿勢；界王嘅動作或者話題轉變先慢慢變過去。`
        : "";

      const storedActivity = await loadActivity(ctx);
      const currentActivity: ActivityInfo = !continuous
        ? clampActivity(null)
        : args.activity
          ? clampActivity(args.activity)
          : storedActivity;
      const activityBlock =
        currentActivity.mode !== "none"
          ? `\n\n你而家持續緊「${currentActivity.label}」（${currentActivity.bpm} BPM），身體一直跟拍子郁緊，講嘢嗰陣都唔停。今次 activity 要照俾返同一個 mode（可以微調 bpm／intensity，例如界王叫快啲慢啲），除非界王叫你停／休息，或者話題明顯轉去另一樣活動，先俾 mode none 或者新 mode。唔好無故停。`
          : `\n\n如果界王邀請或者叫你做持續郁嘅活動（跳舞、搖擺、轉圈、拍手、原地踏步、健身動作，或者其他要一直郁嘅嘢），activity 就俾對應 mode（跳舞 dance、搖擺 sway、轉圈 spin、拍手 clap、原地踏步 march、健身 workout；其他活動揀最接近嘅 mode，label 寫返活動名），bpm 跟氣氛揀（慢歌搖擺 70-85、一般跳舞 100-120、快歌／健身 120-140），intensity 0.4-1。活動會一直持續到界王叫停為止，你講嘢嗰陣照郁。淨係傾偈、冇活動就俾 mode none。`;

      let result: {
        reply: string;
        emotion: Emotion;
        intensity: number;
        motion: z.infer<typeof motionEnum>;
        poses: JointPose[];
        activity: ActivityInfo | null;
      };
      const brainBegan = Date.now();
      try {
        const raw = await ctx.inference.complete(
          `以下係你同界王嘅對話紀錄，最後嗰行係界王最新嘅說話或者動作。請以${name}嘅身份回覆一至兩句，合共唔好超過七十字，繁體中文廣東話口語，唔好加旁白或者括號動作描述。揀一個最配合你心情嘅情緒、一個情緒強度 intensity（0至1，越激動越大，佢會驅動你微動作嘅幅度速度同講嘢拍子頻率），同一個短暫身體動作 motion（揮手／點頭／鞠躬係疊喺保持姿勢上面嘅強調動作，做完會返去保持姿勢；唔好每句都做，情緒強或者打招呼／道謝先用，唔做就揀 none）。

同時設計你嘅持續動作：poses 陣列每一句回覆對應一個姿勢（回覆一句就一個、兩句就兩個），用關節角度（度）砌出嚟。每一句嘅姿勢講完之後會一直保持住（有呼吸、重心轉移、頭部微動作，唔會定死），直到下一句或者下一回合先平滑過渡去新姿勢，所以要揀一個可以自然保持耐啲嘅姿勢，唔好係半路嘅極端動作。動作要配合嗰句對白、你嘅情緒，同埋界王嘅動作（例如界王摸你個頭，你就側頭、微微低頭、抬手去擋或者摸返自己個頭，然後保持住嗰個反應）。label 用幾個字寫低呢個姿勢係咩（例如「攤手聳肩」「舉高右手揮手」「雙手合十」）。跳緊舞／做緊持續活動嗰陣，poses 俾細幅度嘅上身姿勢就得，編舞會疊喺上面。${heldBlock}${activityBlock}

角度意思（相對企直待機，唔寫就係待機值）：
- headPitch 正數低頭、負數抬頭（-28至34）；headYaw 左右望（-38至38）；headRoll 側頭（-22至22）
- spinePitch 正數腰向前傾（-16至28）；spineYaw 扭腰（-22至22）；spineRoll 腰側彎（-14至14）
- chestPitch 胸口前傾（-14至20）；chestYaw 胸口扭（-18至18）
- hipsHeight 厘米，負數蹲低（-14至2）；hipsSway 臀部左右擺（-12至12）
- leftArmOut／rightArmOut 手臂向外張開：20係垂低待機、90平舉、140舉高過頭（0至155）
- leftArmForward／rightArmForward 手臂向前抬：5待機、45向前伸一半、85直指向前（0至95）
- leftForearmBend／rightForearmBend 手肘彎：15待機、60半彎、110手近胸面、135手掂面（0至140）
- leftForearmIn／rightForearmIn 前臂向內收，合十／叉腰／抱胸先用（0至75）
- leftWrist／rightWrist 手腕屈伸（-45至45）

參考砌法（唔好照抄，要跟對白變）：攤手聳肩＝雙手 out 55、forward 30、bend 35、headRoll 10；舉手揮手＝右手 out 145、bend 25、headRoll -8；合十拜託＝雙手 forward 45、out 8、bend 115、in 55、headPitch 14；叉腰自信＝雙手 out 38、bend 85、in 60、chestPitch -8、headPitch -6；掩面害羞＝雙手 forward 55、bend 132、in 30、headPitch 18；指向前方＝右手 forward 85、bend 6、spineYaw -10；思考托腮＝右手 bend 128、in 35、headRoll 12、headPitch 8；抱胸＝雙手 forward 25、bend 95、in 65；伸懶腰＝雙手 out 150、spinePitch -12、headPitch -14；微微鞠躬＝spinePitch 22、chestPitch 10、headPitch 16、雙手垂低。

幅度預設細啲、自然啲：一般傾偈手臂 out 唔好過 70、腰同頭唔好擰到盡；只有揮手、舉手、伸懶腰、驚訝先用大角度，而且大角度姿勢保持耐會攰，下一句要識得慢慢放返落嚟少少。兩隻手唔好同時做完全對稱嘅大動作，左右有少少分別先似真人。唔好俾會穿模嘅組合（例如雙手同時 bend 140 又 in 75 會交叉入身體）。\n\n${transcript}`,
          {
            system: `${soul}${scenarioBlock}\n你個名係${name}，係一個 VRM 3D VTuber，而家喺直播舞台上面同界王傾偈。稱呼用戶做「界王」。你嘅身體會跟你俾嘅關節角度郁並保持住嗰個姿勢，下一句先過渡，所以每句都要俾一個配合對白、可以保持嘅姿勢，同埋由而家保持緊嘅姿勢自然變過去。`,
            schema: z.object({
              reply: z.string().min(1).max(300),
              emotion: emotionEnum,
              intensity: z.number().min(0).max(1).optional(),
              motion: motionEnum,
              poses: z.array(rawJointPose).max(4).optional(),
              activity: z
                .object({
                  mode: activityModeEnum,
                  bpm: z.number().min(40).max(200).optional(),
                  intensity: z.number().min(0).max(1).optional(),
                  label: z.string().max(30).optional(),
                })
                .optional(),
            }),
            timeout_secs: 60,
          },
        );
        result = {
          reply: raw.reply,
          emotion: raw.emotion,
          intensity: clampIntensity(raw.intensity, raw.emotion),
          motion: raw.motion,
          poses: (raw.poses ?? []).slice(0, 4).map(clampJointPose),
          activity: raw.activity ? clampActivity(raw.activity) : null,
        };
      } catch {
        result = {
          reply: "唔好意思呀界王，我啱啱諗唔到點答，你再講多次好唔好？",
          emotion: "sad",
          intensity: EMOTION_INTENSITY.sad,
          motion: "none",
          poses: [],
          activity: null,
        };
      }

      // 最後一句姿勢成為新 held 並存低；腦冇俾姿勢就保持舊
      // held（唔覆寫），關咗持續動作就唔存。
      const newHeldPose = result.poses[result.poses.length - 1] ?? null;
      const heldPose = continuous ? (newHeldPose ?? currentHeld) : null;
      if (continuous && newHeldPose) {
        await saveHeld(ctx, {
          pose: newHeldPose,
          intensity: result.intensity,
          emotion: result.emotion,
        });
      }

      // 活動決議：界王明講停就停、明講跳舞就開（兜底）；否則
      // 跟個腦俾嘅 activity；個腦冇俾就保持而家嘅活動繼續，
      // 唔會因為傾多句就無故停跳。關咗持續動作就唔開活動。
      const intent = detectActivityIntent(`${message} ${stageAction}`);
      let finalActivity: ActivityInfo;
      if (!continuous || intent === "stop") {
        finalActivity = clampActivity(null);
      } else if (intent && (result.activity === null || result.activity.mode === "none")) {
        finalActivity = clampActivity({
          mode: intent,
          intensity: Math.max(0.6, result.intensity),
        });
      } else if (result.activity !== null) {
        finalActivity = result.activity;
      } else {
        finalActivity = currentActivity;
      }
      await saveActivity(ctx, finalActivity);

      const inserted = await db
        .insert(schema.turns)
        .values({
          role: "assistant",
          text: result.reply,
          emotion: result.emotion,
          actionName: result.motion,
        })
        .returning({ id: schema.turns.id });
      const turnId = inserted[0]?.id ?? 0;
      const brainMs = Date.now() - brainBegan;
      const segments = splitSegments(result.reply);

      // 把聲逐句並行整，文字唔等聲：經 privileged startVoice
      // 直接 spawn scripts/speak-reply.py（detached），唔再派
      // agent relay（舊路徑 relay＋成段合成要 4–5.7s，Fish
      // 每句本身約 1.3s）。直接起唔到先跌返 agent relay；
      // 頁面 4 秒見唔到 manifest 亦會叫 relayVoice 補派。
      // 兩條路都唔得就 voicePending=false，頁面即刻瀏覽器聲。
      let voicePending = false;
      if (args.voice !== false && turnId > 0) {
        try {
          const started = await ctx.executePrivileged(contracts.startVoice, {
            turnId,
            emotion: result.emotion,
            segments,
            queuedAtMs: Date.now(),
          });
          voicePending = started.started;
        } catch {
          voicePending = false;
        }
        if (!voicePending) {
          voicePending = await relayVoiceTask(ctx, turnId, result.emotion, segments);
        }
      }

      ctx.invalidateQueries();
      return { ...result, heldPose, activity: finalActivity, turnId, voicePending, segments, brainMs };
    },
  }),

  voiceReady: defineAction({
    description: "Acknowledges the background voice synthesis task for a chat reply.",
    request: z.object({ ok: z.boolean() }),
    response: z.object({ ok: z.literal(true) }),
    async handler(): Promise<{ ok: true }> {
      return { ok: true };
    },
  }),

  // 互動棒反應聲：反應句入對話紀錄（佢真係講咗出口），用返
  // 同一條 Fish WW clone 合成鏈（startVoice 直接 spawn，唔得
  // 先 agent relay），頁面用 readVoice 逐句播，唔換瀏覽器聲。
  propVoice: defineAction({
    description: "Records an interactive-prop reaction line as an assistant turn and synthesizes it with the same Fish Audio WW clone voice chain as chat replies (direct spawn, agent relay fallback) for readVoice playback.",
    request: z.object({
      line: z.string().trim().min(1).max(80),
      emotion: emotionEnum,
    }),
    response: z.object({
      turnId: z.number(),
      voicePending: z.boolean(),
      segments: z.array(z.string()),
    }),
    privileged: [contracts.startVoice],
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const inserted = await db
        .insert(schema.turns)
        .values({ role: "assistant", text: args.line, emotion: args.emotion })
        .returning({ id: schema.turns.id });
      const turnId = inserted[0]?.id ?? 0;
      const segments = splitSegments(args.line);
      let voicePending = false;
      if (turnId > 0) {
        try {
          const started = await ctx.executePrivileged(contracts.startVoice, {
            turnId,
            emotion: args.emotion,
            segments,
            queuedAtMs: Date.now(),
          });
          voicePending = started.started;
        } catch {
          voicePending = false;
        }
        if (!voicePending) {
          voicePending = await relayVoiceTask(ctx, turnId, args.emotion, segments);
        }
      }
      ctx.invalidateQueries();
      return { turnId, voicePending, segments };
    },
  }),

  relayVoice: defineAction({
    description: "Fallback: if the direct voice synthesis for an assistant turn never started (page saw no manifest), dispatch an agent task to synthesize its sentences instead.",
    request: z.object({ turnId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select()
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId))
        .limit(1);
      const turn = rows[0];
      if (!turn || turn.role !== "assistant") return { ok: false };
      const parsed = emotionEnum.safeParse(turn.emotion ?? "neutral");
      const ok = await relayVoiceTask(
        ctx,
        args.turnId,
        parsed.success ? parsed.data : "neutral",
        splitSegments(turn.text),
      );
      return { ok };
    },
  }),

  readVoice: defineAction({
    description: "Reads one synthesized sentence WAV (segment index) for an assistant turn (Fish Audio WW clone, or Muse TTS fallback); found=false while it is still synthesizing, status is the manifest with per-segment state, engine and timings.",
    request: z.object({
      turnId: z.number().int().positive(),
      segment: z.number().int().min(0).max(5).optional(),
    }),
    response: z.object({
      found: z.boolean(),
      audio: z.string(),
      status: z.string().nullable(),
    }),
    privileged: [contracts.readVoice],
    async handler(ctx, args) {
      // 清咗嘅對話嘅聲唔再俾返，舊回覆唔會播返出嚟。
      const db = ctx.db<typeof schema>();
      const rows = await db
        .select({ id: schema.turns.id })
        .from(schema.turns)
        .where(eq(schema.turns.id, args.turnId))
        .limit(1);
      if (!rows[0]) {
        return { found: false, audio: "", status: JSON.stringify({ state: "cleared" }) };
      }
      return ctx.executePrivileged(contracts.readVoice, {
        name: `turn-${args.turnId}-s${args.segment ?? 0}.wav`,
      });
    },
  }),

  resetMotion: defineAction({
    description: "Clears the held continuous-motion pose and stops any sustained activity loop so the character returns to the selected base pose and the next reply designs motion from there.",
    request: z.object({}),
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      await saveHeld(ctx, null);
      await saveActivity(ctx, clampActivity(null));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  setActivity: defineAction({
    description: "Stops the sustained activity loop (mode none only; activities such as dance start only through dialogue in chat, never from a UI button).",
    request: z.object({
      mode: activityModeEnum,
      bpm: z.number().min(40).max(200).optional(),
      intensity: z.number().min(0).max(1).optional(),
    }),
    response: z.object({ activity: activityInfo }),
    async handler(ctx, args) {
      // 持續活動只可以經對話觸發（chat 入面個腦決定）；呢度只俾停。
      if (args.mode !== "none") {
        throw new Error("持續活動要用對話邀請先開始，唔可以用掣觸發。");
      }
      const activity = clampActivity(args);
      await saveActivity(ctx, activity);
      ctx.invalidateQueries();
      return { activity };
    },
  }),

  getSoul: defineAction({
    description: "指定角色（Wonder Woman／範例／自訂，唔指定就係當前角色）而家生效嘅 soul.md 內容（性格／說話方式／背景設定）。",
    request: z.object({ choice: choiceEnum.optional() }),
    response: z.object({
      choice: choiceEnum,
      soul: z.string(),
      isDefault: z.boolean(),
      maxLength: z.number(),
    }),
    async handler(ctx, args) {
      const choice = args.choice ?? (await modelChoice(ctx));
      return { choice, ...(await soulOf(ctx, choice)), maxLength: SOUL_MAX_LENGTH };
    },
  }),

  setSoul: defineAction({
    description: "儲存指定角色嘅 soul.md，儲存後下一句回覆即時跟新內容；每個角色（Wonder Woman／範例／自訂）分開儲存。",
    request: z.object({
      choice: choiceEnum,
      soul: z.string().trim().min(1, "soul.md 唔可以空白").max(SOUL_MAX_LENGTH),
    }),
    response: z.object({ choice: choiceEnum, soul: z.string(), isDefault: z.boolean() }),
    async handler(ctx, args) {
      await setSetting(ctx, `soul:${args.choice}`, args.soul);
      ctx.invalidateQueries();
      return { choice: args.choice, soul: args.soul, isDefault: false };
    },
  }),

  resetSoul: defineAction({
    description: "將指定角色嘅 soul.md 還原做預設內容，下一句回覆即時生效。",
    request: z.object({ choice: choiceEnum }),
    response: z.object({ choice: choiceEnum, soul: z.string(), isDefault: z.boolean() }),
    async handler(ctx, args) {
      await deleteSetting(ctx, `soul:${args.choice}`);
      ctx.invalidateQueries();
      return { choice: args.choice, soul: await defaultSoul(ctx, args.choice), isDefault: true };
    },
  }),

  setScenario: defineAction({
    description:
      "揀指定角色嘅情景劇情（逃避追殺／執行任務／末日求生／偵探查案／深夜談心、自訂描述，或者 none 取消返日常傾偈）；按角色儲存，下一句回覆即時跟情景走；開情景唔會自動生成情景圖，要撳「生成情景」（generateSceneImage）先按最近對話生成；取消／切換情景就收起情景圖。",
    request: z.object({
      choice: choiceEnum,
      scenarioId: z.enum([...SCENARIOS.map((s) => s.id), "custom", "none"] as const),
      customText: z.string().trim().max(SCENARIO_CUSTOM_MAX_LENGTH).optional(),
    }),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({
      choice: choiceEnum,
      scenario: scenarioSchema.nullable(),
      customScenarioText: z.string(),
      sceneUrl: z.string().nullable(),
      sceneJob: imageJobSchema.nullable(),
    }),
    async handler(ctx, args) {
      const before = scenarioOf(await readSettings(ctx), args.choice).scenario;
      if (args.scenarioId === "none") {
        await deleteSetting(ctx, `scenario:${args.choice}`);
      } else {
        let scenario: Scenario;
        if (args.scenarioId === "custom") {
          const text = args.customText?.trim() ?? "";
          if (!text) throw new Error("自訂情景唔可以空白，打低情景描述先儲存。");
          const firstLine = text.split("\n")[0]?.trim() ?? "";
          scenario = {
            kind: "custom",
            id: "custom",
            title: firstLine.length > 14 ? `自訂：${firstLine.slice(0, 14)}…` : `自訂：${firstLine}`,
            prompt: text,
          };
          await setSetting(ctx, `scenario-custom:${args.choice}`, text);
        } else {
          const preset = SCENARIOS.find((s) => s.id === args.scenarioId);
          if (!preset) throw new Error("搵唔到呢個情景。");
          scenario = {
            kind: "preset",
            id: preset.id,
            title: preset.title,
            prompt: preset.prompt.replaceAll("{userName}", "界王"),
          };
        }
        await setSetting(ctx, `scenario:${args.choice}`, JSON.stringify(scenario));
      }
      const settings = await readSettings(ctx);
      const { scenario } = scenarioOf(settings, args.choice);
      const sameScenario =
        before !== null &&
        scenario !== null &&
        scenarioFingerprint(before) === scenarioFingerprint(scenario);
      if (!sameScenario) {
        // 取消咗或者轉咗情景就收起情景圖：取消排緊隊嘅 job，
        // 行緊嗰個嘅結果落地就過期。新情景撳「生成情景」之前
        // 唔會生成圖；blob 保留俾再入返同一個情景。
        await cancelSlotJob(ctx, args.choice);
      }
      ctx.invalidateQueries();
      return {
        choice: args.choice,
        ...scenarioOf(settings, args.choice),
        ...(await sceneState(ctx, args.choice)),
      };
    },
  }),

  setScenePov: defineAction({
    description:
      "開／關第一人稱模式（持久保存）：開咗之後撳「生成情景」，情景圖用第一人稱視角生成——由界王眼睛望出去，角色喺對面望向鏡頭，界王嘅手可以入鏡但唔出佢個樣；關咗就照舊第三人稱。只影響之後撳生成情景嘅圖，唔會自動生成，亦唔影響已經生成緊嗰張。",
    request: z.object({ pov: z.boolean() }),
    response: z.object({ pov: z.boolean() }),
    async handler(ctx, args) {
      await setSetting(ctx, "scene-pov", args.pov ? "on" : "off");
      ctx.invalidateQueries();
      return { pov: args.pov };
    },
  }),

  setBackground: defineAction({
    description:
      "切換 VRM 舞台背景並持久保存：hotel＝3D 酒店房（床、床頭燈暖光、夜景窗，鏡頭 orbit 跟住轉）、stage＝原本粉紅舞台、scene＝情景圖全幅（角色縮細喺左下；未生成情景圖嗰陣顯示原本舞台加提示）。生成情景圖嗰陣頁面會自動切去 scene。",
    request: z.object({ background: backgroundEnum }),
    response: z.object({ background: backgroundEnum }),
    async handler(ctx, args) {
      await setSetting(ctx, "background", args.background);
      ctx.invalidateQueries();
      return { background: args.background };
    },
  }),

  setVoice: defineAction({
    description:
      "開關語音回覆並持久保存（重開接返）：開咗回覆逐句用 Fish Audio WW clone 合成喺頁面播（Muse／瀏覽器聲後備），閂咗就淨係文字、唔合成。",
    request: z.object({ voiceOn: z.boolean() }),
    response: z.object({ voiceOn: z.boolean() }),
    async handler(ctx, args) {
      await setSetting(ctx, "voice", args.voiceOn ? "on" : "off");
      ctx.invalidateQueries();
      return { voiceOn: args.voiceOn };
    },
  }),

  generateSceneImage: defineAction({
    description:
      "「生成情景」掣：用 🧸（界王部 PC 嘅 ComfyUI）按最近對話（最後兩句係要畫嘅時刻，之前幾句係地點／道具／位置上下文；未有對話就按情景開場）手動生成一張情景圖，設做指定角色嘅情景圖全幅顯示；情景圖唔會每句對話自動生成，開情景亦唔會自動生成。生成全程由 script（scene-gen.py watcher）自動做：先經 xAI grok-4.3（SuperGrok OAuth，失敗後備 Experiential Labs）兩步寫英文圖像 prompt（先抽場景事實，再寫 prompt 並將關鍵動作放最前，再失敗後備模板），再提交 PC ComfyUI，唔經 Muse agent、唔消耗 Muse 額度；第一人稱開咗就用第一人稱視角，以撳掣嗰陣嘅開關為準；生成期間舊圖保留，頁面 poll getSceneImage 自動攞圖；未開情景會出中文錯誤。",
    request: z.object({ choice: choiceEnum }),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({
      started: z.boolean(),
      sceneUrl: z.string().nullable(),
      sceneJob: imageJobSchema.nullable(),
    }),
    async handler(ctx, args) {
      const settings = await readSettings(ctx);
      const { scenario } = scenarioOf(settings, args.choice);
      if (!scenario) throw new Error("未開情景：揀好情景先，再撳生成情景。");
      const existing = slotJobOf(settings, args.choice);
      if (
        existing &&
        (existing.status === "queued" || existing.status === "generating") &&
        Date.now() - existing.startedAt <= IMAGE_STALE_MS
      ) {
        return { started: false, ...(await sceneState(ctx, args.choice)) };
      }
      const lines = await lastDialogueLines(ctx, scenario);
      const started = await triggerScenePicture(ctx, args.choice, lines);
      ctx.invalidateQueries();
      return { started, ...(await sceneState(ctx, args.choice)) };
    },
  }),

  getSceneImage: defineAction({
    description:
      "指定角色而家嘅情景圖同生成狀態（頁面等生成嗰陣 poll；sceneUrl 係 null 即係未有圖、或者冇用情景收起咗）。情景圖只會撳「生成情景」先按最近對話生成，唔會每句自動生成；生成全程 script 自動，poll 會自動攞 script 寫好嘅結果圖。",
    request: z.object({ choice: choiceEnum }),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({
      sceneUrl: z.string().nullable(),
      sceneJob: imageJobSchema.nullable(),
    }),
    async handler(ctx, args) {
      return sceneState(ctx, args.choice);
    },
  }),

  sceneJobCurrent: defineAction({
    description:
      "確認呢個情景圖 job 仲係有效（情景取消咗／轉咗、或者有新一次生成取代咗就 current=false）。生成 script 自己會查，呢個保留俾相容。",
    request: z.object({
      choice: choiceEnum,
      jobId: z.string().min(1).max(80),
    }),
    response: z.object({ current: z.boolean() }),
    async handler(ctx, args) {
      const settings = await readSettings(ctx);
      const { scenario } = scenarioOf(settings, args.choice);
      const slot = slotJobOf(settings, args.choice);
      return {
        current:
          scenario !== null &&
          slot?.jobId === args.jobId &&
          slot.scenarioFingerprint === scenarioFingerprint(scenario),
      };
    },
  }),

  saveSceneImage: defineAction({
    description:
      "交生成好嘅情景圖（imageBase64 用 $file 傳圖檔），或者生成失敗嘅中文原因（error），或者已被取消／取代（superseded=true）；jobId 對唔上就唔採用，舊圖保留。正常生成唔使呼叫呢個：script 寫結果檔，頁面 poll 自動攞；呢個保留俾相容。",
    request: z.object({
      choice: choiceEnum,
      jobId: z.string().min(1).max(80),
      imageBase64: z.string().min(1).max(16_000_000).optional(),
      error: z.string().trim().min(1).max(300).optional(),
      superseded: z.boolean().optional(),
    }),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({ ok: z.boolean(), stale: z.boolean() }),
    async handler(ctx, args) {
      return saveGeneratedImage(ctx, args);
    },
  }),

  sceneGenAck: defineAction({
    description:
      "生成 script 嘅 fallback relay 完成通知（script 已寫結果檔，頁面 poll 會自動攞圖；呢個 action 只係俾 relay 有個結尾）。",
    request: z.object({ jobId: z.string().min(1).max(80) }),
    response: z.object({ ok: z.boolean() }),
    async handler(): Promise<{ ok: true }> {
      return { ok: true };
    },
  }),

  clearHistory: defineAction({
    description: "Clears all chat turns, resets the held motion pose and activity, and clears the scene image; soul.md, scenario choice and first-person toggle are kept.",
    request: z.object({}),
    privileged: [contracts.readImageResult, contracts.startSceneGen],
    response: z.object({ ok: z.literal(true) }),
    async handler(ctx): Promise<{ ok: true }> {
      const db = ctx.db<typeof schema>();
      // 情景圖一齊清（同 Open LLM VTuber clearHistory 一樣）：
      // 記錄清咗嘅 job id，等 scene-gen watcher 掃走結果檔；
      // blob 同 meta 即刻刪，畫面即刻收起。對話紀錄係共用嘅，
      // 所以三個角色嘅情景圖都清；soul／情景／POV 保留。
      const settings = await readSettings(ctx);
      const clearedJobs: string[] = [];
      for (const choice of ["ww", "sample", "custom"] as const) {
        const meta = imageMetaOf(settings, choice);
        const slot = slotJobOf(settings, choice);
        if (meta) clearedJobs.push(meta.blobKey.split("/").at(-1)?.replace(/\.[^.]+$/, "") ?? "");
        if (slot) clearedJobs.push(slot.jobId);
        await cancelSlotJob(ctx, choice);
        await deleteSetting(ctx, `scene:${choice}`);
        if (meta) await ctx.blobs.delete(meta.blobKey).catch(() => undefined);
      }
      const keptJobs = clearedJobs.filter(Boolean);
      if (keptJobs.length > 0) {
        let prev: string[] = [];
        try {
          const parsed = JSON.parse(settings.get("cleared-image-jobs") ?? "[]") as unknown;
          if (Array.isArray(parsed)) prev = parsed.filter((v): v is string => typeof v === "string");
        } catch {
          prev = [];
        }
        await setSetting(
          ctx,
          "cleared-image-jobs",
          JSON.stringify([...new Set([...prev, ...keptJobs])].slice(-100)),
        );
      }
      await db.delete(schema.turns);
      await saveHeld(ctx, null);
      await saveActivity(ctx, clampActivity(null));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),
} satisfies ActionsModule;
