import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { bytesToBase64, setFailureNoticeText } from "@hatch/space-sdk/client";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };
import type { Actions } from "../../server/src/actions";
import { api } from "./api";
import {
  audioReady,
  claimPlaybackSession,
  decodeWav,
  playBuffer,
  stopAudio,
  unlockAudio,
} from "./audio";
import {
  VrmStage,
  type ActivitySignal,
  type Emotion,
  type JointPose,
  type Motion,
  type MotionSignal,
  type Pose,
  type PropEvent,
  type StageBackground,
} from "./vrm-stage";
// 預設角色模型唔入 repo（binary 太大，見 README）：自己俾 .vrm。
// 方法一：頁面拖放／上載自己嘅 .vrm（自訂上載），唔使改 code。
// 方法二：將 .vrm 切成 2MiB chunks 放 client/src/assets/ww4-0.bin…
// 再取消下面註解、刪走空陣列嗰行。
// The default character model is not in this repo (see README): supply
// your own .vrm via in-page upload, or split it into 2MiB chunks under
// client/src/assets/ and uncomment the imports below.
// import ww0 from "./assets/ww4-0.bin";
// import ww1 from "./assets/ww4-1.bin";
// ... (one import per chunk)
const WW_CHUNK_URLS: string[] = [];

const FIELDS = actionFields<typeof Actions>();

setFailureNoticeText(() => "出咗少少問題，請再試一次。");

const POSE_LABELS: Record<Pose, string> = {
  idle: "待機",
  hero: "叉腰",
  salute: "敬禮",
  kneeling: "跪姿",
  prayer: "合十",
  standing: "彎腰",
};
const MOTION_LABELS: Record<Motion, string> = { wave: "揮手", nod: "點頭", bow: "鞠躬" };

// 持續動作系統（自主生命層，永不停）：腦每句俾嘅關節姿勢
// 變成 held pose 一直保持，舞台再疊自主生命層——連續呼吸／
// 重心／臀擺／肩頭微動／視線遊走，隔幾秒自己做一個小動作
// （撥頭髮、伸懶腰、望四周、換企姿、踏步…），等回覆嗰陣
// 做思考動作，界王打字嗰陣傾身望住。耐冇對話只會放鬆少少
// （decay 上限 35%、intensity 有下限），幅度永遠唔歸零，
// 唔會再自己停低等。關咗「持續動作」只係 held／活動返舊
// 行為，生命層照樣郁。
const IDLE_JOINT: JointPose = {
  label: "",
  headPitch: 0,
  headYaw: 0,
  headRoll: 0,
  spinePitch: 0,
  spineYaw: 0,
  spineRoll: 0,
  chestPitch: 0,
  chestYaw: 0,
  hipsHeight: 0,
  hipsSway: 0,
  leftArmOut: 20,
  rightArmOut: 20,
  leftArmForward: 5,
  rightArmForward: 5,
  leftForearmBend: 15,
  rightForearmBend: 15,
  leftForearmIn: 0,
  rightForearmIn: 0,
  leftWrist: 0,
  rightWrist: 0,
};
const JOINT_KEYS = Object.keys(IDLE_JOINT).filter(
  (key) => key !== "label",
) as (keyof typeof IDLE_JOINT)[];

function decayedPose(held: JointPose, decay: number): JointPose {
  if (decay <= 0) return held;
  const out = { ...held };
  for (const key of JOINT_KEYS) {
    const from = held[key] as number;
    const to = IDLE_JOINT[key] as number;
    (out as unknown as Record<string, number>)[key] = from + (to - from) * decay;
  }
  return out;
}
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_MODEL_BYTES = 64 * 1024 * 1024;

// 情景劇情預設（同 server SCENARIOS 一致，blurb 顯示用）。
const SCENARIO_PRESETS = [
  { id: "escape", title: "逃避追殺", blurb: "俾人追緊，要一齊走佬搵藏身處。" },
  { id: "mission", title: "執行任務", blurb: "拍檔潛入目標地點，唔可以驚動任何人。" },
  { id: "apocalypse", title: "末日求生", blurb: "城市淪陷，喺廢墟入面搵物資求生。" },
  { id: "detective", title: "偵探查案", blurb: "偵探拍檔追查一宗離奇失蹤案。" },
  { id: "latenight", title: "深夜談心", blurb: "夜深人靜，瞓唔着慢慢傾心事。" },
] as const;

type ModelChoice = "ww" | "sample" | "custom";

/**
 * 情景圖一層（由 Open LLM VTuber GeneratedLayer 移植）：新圖
 * 載入好先接手，載入緊／失敗重試嗰陣舊圖繼續顯示，場景唔會
 * 變空白；url 變 null（取消情景／清除對話）即刻收起。
 * onShownChange 通知舞台有冇圖顯示緊，3D 角色跟住縮細／還原。
 */
function ScenePicture({
  url,
  onReady,
}: {
  url: string;
  onReady: (url: string) => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState(false);
  const retryTimer = useRef<number | undefined>(undefined);
  const src = attempt === 0 ? url : `${url}${url.includes("?") ? "&" : "?"}retry=${attempt}`;

  useEffect(() => () => window.clearTimeout(retryTimer.current), []);

  const retry = () => {
    if (attempt >= 24) return;
    window.clearTimeout(retryTimer.current);
    retryTimer.current = window.setTimeout(
      () => setAttempt((a) => a + 1),
      Math.min(500 * 2 ** attempt, 5_000),
    );
  };

  return (
    <img
      src={src}
      alt="情景圖"
      className={`absolute inset-0 h-full w-full object-cover transition-opacity duration-500 ${
        loaded ? "opacity-100" : "opacity-0"
      }`}
      onLoad={() => {
        setLoaded(true);
        onReady(url);
      }}
      onError={() => {
        setLoaded(false);
        retry();
      }}
    />
  );
}

function GeneratedSceneLayer({
  url,
  onShownChange,
}: {
  url: string | null;
  onShownChange: (shown: boolean) => void;
}) {
  const [shown, setShown] = useState<string | null>(null);
  const [incoming, setIncoming] = useState<string | null>(null);
  const shownRef = useRef<string | null>(null);

  useEffect(() => {
    if (!url) {
      shownRef.current = null;
      setShown(null);
      setIncoming(null);
      onShownChange(false);
    } else if (url === shownRef.current) {
      setIncoming(null);
      onShownChange(true);
    } else {
      setIncoming(url);
    }
  }, [url, onShownChange]);

  const layers = (url ? [shown, incoming === url ? incoming : null] : []).filter(
    (layer, index, all): layer is string => layer !== null && all.indexOf(layer) === index,
  );
  return (
    <>
      {layers.map((layer) => (
        <ScenePicture
          key={layer}
          url={layer}
          onReady={(readyUrl) => {
            if (readyUrl !== incoming) return;
            shownRef.current = readyUrl;
            setShown(readyUrl);
            setIncoming(null);
            onShownChange(true);
          }}
        />
      ))}
    </>
  );
}

/**
 * soul.md 編輯器（由 Open LLM VTuber SoulEditor 移植）：按角色
 * 儲存，改完撳儲存下一句回覆即時跟新內容；可以載入 .md 檔案
 * （檢查完先儲存先生效）或者還原預設。
 */
function SoulEditor({ choice, charName }: { choice: ModelChoice; charName: string }) {
  const [draft, setDraft] = useState<string | null>(null);
  const [saved, setSaved] = useState("");
  const [isDefault, setIsDefault] = useState(true);
  const [maxLength, setMaxLength] = useState(8000);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let live = true;
    setDraft(null);
    setNote(null);
    api.getSoul({ choice }).then(
      (r) => {
        if (!live) return;
        setDraft(r.soul);
        setSaved(r.soul);
        setIsDefault(r.isDefault);
        setMaxLength(r.maxLength);
      },
      () => {
        if (live) setNote("載入唔到 soul.md。閂咗再開過啦。");
      },
    );
    return () => {
      live = false;
    };
  }, [choice]);

  const dirty = draft !== null && draft !== saved;

  async function save() {
    if (draft === null || busy) return;
    if (!draft.trim()) {
      setNote("soul.md 唔可以空白；想還原就撳「還原預設」。");
      return;
    }
    setBusy(true);
    setNote(null);
    try {
      const r = await api.setSoul({ choice, soul: draft });
      setDraft(r.soul);
      setSaved(r.soul);
      setIsDefault(r.isDefault);
      setNote("儲存咗，下一句回覆即時跟新 soul。");
    } catch (error) {
      setNote(`儲存唔到（${error instanceof Error ? error.message : String(error)}）`);
    } finally {
      setBusy(false);
    }
  }

  async function reset() {
    if (busy) return;
    setBusy(true);
    setNote(null);
    try {
      const r = await api.resetSoul({ choice });
      setDraft(r.soul);
      setSaved(r.soul);
      setIsDefault(r.isDefault);
      setNote("還原咗預設 soul，下一句回覆即時生效。");
    } catch (error) {
      setNote(`還原唔到（${error instanceof Error ? error.message : String(error)}）`);
    } finally {
      setBusy(false);
    }
  }

  async function loadFile(picked: File | undefined) {
    if (!picked) return;
    const text = await picked.text();
    setDraft(text.slice(0, maxLength));
    setNote(`讀咗「${picked.name}」，檢查完撳「儲存 soul.md」先生效。`);
  }

  const smallButton =
    "rounded-full bg-[var(--surface2)] px-3.5 py-1.5 text-sm text-[var(--text)] disabled:opacity-50";

  return (
    <div className="mt-4 border-t border-[var(--border)] pt-3">
      <h3 className="text-sm font-semibold">{charName} 嘅 soul.md</h3>
      <p className="mt-1 text-xs leading-relaxed text-[var(--dim)]">
        佢嘅性格、說話方式同背景設定，用 Markdown 寫，按角色分開儲存。改完撳儲存，下一句回覆即時跟新內容。
        {isDefault && draft !== null ? "而家用緊預設內容。" : ""}
      </p>
      <label htmlFor="soul-text" className="mt-2 block text-xs font-semibold text-[var(--dim)]">
        soul.md 內容
      </label>
      <textarea
        id="soul-text"
        aria-label={`${charName} 嘅 soul.md 內容`}
        value={draft ?? ""}
        placeholder={draft === null ? "載入緊…" : undefined}
        disabled={draft === null || busy}
        {...FIELDS.setSoul.soul}
        rows={10}
        spellCheck={false}
        onChange={(event) => {
          setDraft(event.target.value);
          setNote(null);
        }}
        className="mt-1 w-full resize-y rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 font-mono text-xs leading-relaxed outline-none focus:border-[var(--accent)]"
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
          disabled={!dirty || busy}
          onClick={() => void save()}
        >
          {busy ? "儲存緊…" : "儲存 soul.md"}
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={draft === null || busy}
          onClick={() => fileRef.current?.click()}
        >
          載入 .md 檔案
        </button>
        <button
          type="button"
          className={smallButton}
          disabled={busy || (isDefault && !dirty)}
          onClick={() => void reset()}
        >
          還原預設
        </button>
        <input
          ref={fileRef}
          type="file"
          accept=".md,.markdown,.txt,text/markdown,text/plain"
          aria-label="載入 soul.md 檔案"
          className="hidden"
          onChange={(event) => {
            void loadFile(event.target.files?.[0]);
            event.target.value = "";
          }}
        />
        <span className="text-xs text-[var(--dim)]">
          {draft === null ? "" : `${draft.length} / ${maxLength} 字`}
          {dirty ? "・未儲存" : ""}
        </span>
      </div>
      {note && (
        <p role="status" className="mt-2 text-sm text-[var(--accent2)]">
          {note}
        </p>
      )}
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const state = useQuery({ queryKey: ["state"], queryFn: () => api.getState({}) });
  const invalidate = useCallback(
    () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    [queryClient],
  );

  const [emotion, setEmotion] = useState<Emotion>("happy");
  const [pose, setPose] = useState<Pose>("idle");
  const [motionSignal, setMotionSignal] = useState<MotionSignal | null>(null);
  // 持續動作：heldPose 係而家保持緊嘅對話姿勢（跨句、跨回合
  // 保持，下一句先過渡）；sentencePose 只係關咗持續動作嗰陣
  // 嘅舊行為（講完返 base）。intensity 跟情緒驅動微動作幅度／
  // 速度同強調拍子頻率。decay 係耐冇對話嘅放鬆程度 0–0.65。
  const [continuousOn, setContinuousOn] = useState(true);
  const [heldPose, setHeldPose] = useState<JointPose | null>(null);
  const [sentencePose, setSentencePose] = useState<JointPose | null>(null);
  const [intensity, setIntensity] = useState(0.5);
  const [decay, setDecay] = useState(0);
  // 持續活動循環（跳舞等）：跨回合、靜默都繼續，講嘢照郁；
  // 停掣／話停／揀姿勢／重置先停。server 有存，重開接返。
  const [activity, setActivity] = useState<ActivitySignal | null>(null);
  const jointTimers = useRef<number[]>([]);
  const lastActivityRef = useRef(Date.now());
  const lastPoseRef = useRef<JointPose | null>(null);
  const heldInitRef = useRef(false);
  const [speaking, setSpeaking] = useState(false);
  // 互動棒：界王喺畫面拖支棒，角色望住、伸手、俾反應。
  // 拖動模式分棒／鏡頭，唔同鏡頭 orbit 打架；深淺 slider
  // 同雙指推拉共用 propDepth。反應對白有節流，唔洗版。
  const [propOn, setPropOn] = useState(false);
  const [propMode, setPropMode] = useState<"prop" | "camera">("prop");
  const [propDepth, setPropDepth] = useState(0.4);
  const [propLabel, setPropLabel] = useState("");
  const [propLine, setPropLine] = useState<string | null>(null);
  const propReactRef = useRef({ lastLineAt: 0, lastVoiceAt: 0, counts: {} as Record<string, number> });
  const propLabelTimer = useRef<number | null>(null);
  const propLineTimer = useRef<number | null>(null);
  const [lookMode, setLookMode] = useState<"pointer" | "camera">("pointer");
  const [framing, setFraming] = useState<"upper" | "full">("upper");
  const [voiceOn, setVoiceOn] = useState(true);
  // 語音狀態標籤：俾界王一眼知把聲去到邊（未解鎖／已解鎖／
  // 播放緊／俾系統擋住），唔使估點解靜。
  const [voiceStatus, setVoiceStatus] = useState("未解鎖，撳試聽試聲");
  const [previewing, setPreviewing] = useState(false);
  const [message, setMessage] = useState("");
  const [stageAction, setStageAction] = useState("");
  // 自主生命層：界王打緊字（focus 或者有字）佢就傾身望住；
  // lifeLabel 係舞台回報佢而家自己做緊乜，顯示做標籤。
  const [composerFocused, setComposerFocused] = useState(false);
  const [lifeLabel, setLifeLabel] = useState("自己郁緊");
  const [pendingTurn, setPendingTurn] = useState<{ message: string; action: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const [personaDraft, setPersonaDraft] = useState("");
  const [confirmClear, setConfirmClear] = useState(false);
  // soul + 情景（由 Open LLM VTuber 移植）：情景圖全幅做主場景
  // 嗰陣 3D 角色縮細喺左下前面；自訂情景面板收埋，慳位置。
  const [sceneShown, setSceneShown] = useState(false);
  const [customScenarioOpen, setCustomScenarioOpen] = useState(false);
  const [customScenarioDraft, setCustomScenarioDraft] = useState("");
  const lastSceneErrorRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<HTMLDivElement>(null);
  const speakTimer = useRef<number | null>(null);
  const voiceTokenRef = useRef(0);
  const voiceInitRef = useRef(false);

  const data = state.data;
  // 語音開關由 server 記住，重開接返（只同步一次，之後以
  // 界王撳嗰下為準，唔俾 refetch 蓋返轉頭）。
  useEffect(() => {
    if (!data || voiceInitRef.current) return;
    voiceInitRef.current = true;
    setVoiceOn(data.voiceOn);
  }, [data]);
  // 每吓 tap 都喺手勢入面重試解鎖：iPhone 切後台／來電之後
  // AudioContext 會俾系統 suspended，唔重試就一直靜。
  useEffect(() => {
    const unlock = () => {
      void unlockAudio().then((ok) => {
        if (ok) setVoiceStatus((prev) => (prev.startsWith("播放") ? prev : "已解鎖"));
      });
    };
    window.addEventListener("pointerdown", unlock, true);
    return () => window.removeEventListener("pointerdown", unlock, true);
  }, []);
  const choice: ModelChoice = data?.choice ?? "ww";
  const scenario = data?.scenario ?? null;
  const sceneJob = data?.sceneJob ?? null;
  const sceneGenerating =
    sceneJob?.status === "queued" || sceneJob?.status === "generating";
  const charName = data?.charName ?? "Wonder Woman";
  // 背景：酒店房（預設）／原本舞台／情景圖。情景圖模式但未有圖
  // 嗰陣舞台顯示原本舞台加提示；有圖先全幅＋角色縮左下。
  const background: StageBackground = data?.background ?? "hotel";
  const stageBackground: StageBackground =
    background === "scene" ? (sceneShown ? "scene" : "stage") : background;
  const stageUrls =
    data?.model.source === "ww" ? WW_CHUNK_URLS : (data?.model.chunkUrls ?? null);
  const turns = useMemo(() => data?.turns ?? [], [data]);
  const lastReply = useMemo(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (turn && turn.role === "assistant") return turn.text;
    }
    return null;
  }, [turns]);

  const triggerMotion = useCallback((motion: Motion) => {
    setMotionSignal({ motion, nonce: Date.now() + Math.random() });
  }, []);

  const rawJoint: JointPose | null = continuousOn ? heldPose : sentencePose;
  const currentJoint: JointPose | null = rawJoint
    ? decayedPose(rawJoint, continuousOn ? decay : 0)
    : null;

  const clearJointTimers = useCallback(() => {
    for (const timer of jointTimers.current) window.clearTimeout(timer);
    jointTimers.current = [];
  }, []);

  const markActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
    setDecay(0);
  }, []);

  // 重開 space 都接返上次保持緊嘅姿勢（server 有存 held）。
  useEffect(() => {
    if (!data || heldInitRef.current) return;
    heldInitRef.current = true;
    if (data.heldPose) {
      setHeldPose(data.heldPose);
      lastPoseRef.current = data.heldPose;
      setIntensity(data.heldIntensity);
    }
    if (data.activity.mode !== "none") {
      setActivity({
        mode: data.activity.mode,
        bpm: data.activity.bpm,
        intensity: data.activity.intensity,
        label: data.activity.label,
      });
    }
  }, [data]);

  // 情景圖生成緊嗰陣 poll 收圖（script 全程自動生成，舊圖
  // 繼續顯示）；失敗就顯示中文原因一次，舊圖保留。
  useEffect(() => {
    if (!sceneGenerating) return;
    const timer = window.setInterval(() => {
      void api
        .getSceneImage({ choice })
        .then(() => invalidate())
        .catch(() => {});
    }, 3000);
    return () => window.clearInterval(timer);
  }, [sceneGenerating, choice, invalidate]);

  useEffect(() => {
    if (sceneJob?.status === "error" && sceneJob.error) {
      const key = `${sceneJob.startedAt}:${sceneJob.error}`;
      if (lastSceneErrorRef.current !== key) {
        lastSceneErrorRef.current = key;
        setNotice(sceneJob.error);
      }
    }
  }, [sceneJob]);

  // 放鬆（唔係停）：45 秒冇對話開始，之後 120 秒內 held 姿勢
  // 向放鬆待機靠攏最多 35%，保留 65% 姿勢味道；自主生命層
  // 同 intensity 下限保證佢一直自己郁，永遠唔會停低等。
  useEffect(() => {
    if (!continuousOn || !heldPose || activity) return;
    const timer = window.setInterval(() => {
      const silentMs = Date.now() - lastActivityRef.current;
      if (silentMs <= 45_000) return;
      const target = Math.min(0.35, ((silentMs - 45_000) / 120_000) * 0.35);
      setDecay((prev) => (Math.abs(prev - target) > 0.01 ? target : prev));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [continuousOn, heldPose, activity]);

  // 冇聲／瀏覽器聲嗰陣用字數估每句幾耐，照樣逐句切姿勢。
  // hold=true（持續動作開）最後一句姿勢一直保持；hold=false
  // 就舊行為，估完再停一陣返 base。
  const scheduleJointEstimate = useCallback(
    (segments: string[], poses: JointPose[], from: number, hold: boolean) => {
      clearJointTimers();
      const applyAt = (index: number) => {
        const pose = poses[Math.min(index, poses.length - 1)];
        if (!pose) return;
        if (hold) setHeldPose(pose);
        else setSentencePose(pose);
      };
      let at = 0;
      for (let i = from; i < segments.length; i++) {
        const segment = segments[i] ?? "";
        const duration = Math.min(10000, Math.max(6000, segment.length * 380));
        if (i > from) {
          const index = i;
          jointTimers.current.push(window.setTimeout(() => applyAt(index), at));
        }
        at += duration;
      }
      if (!hold) {
        jointTimers.current.push(
          window.setTimeout(() => setSentencePose(null), at + 4000),
        );
      }
    },
    [clearJointTimers],
  );

  // 舊行為（持續動作關）：講完停一陣返 base pose。
  const scheduleJointReturn = useCallback(() => {
    clearJointTimers();
    jointTimers.current.push(window.setTimeout(() => setSentencePose(null), 3500));
  }, [clearJointTimers]);

  const stopSpeaking = useCallback(() => {
    voiceTokenRef.current += 1;
    if (speakTimer.current) window.clearTimeout(speakTimer.current);
    speakTimer.current = null;
    stopAudio();
    window.speechSynthesis?.cancel();
    setSpeaking(false);
  }, []);

  // 瀏覽器聲：Fish／Muse 合成唔到嗰陣嘅最後後備。
  const speakBrowser = useCallback(
    (text: string, force = false) => {
      stopSpeaking();
      setSpeaking(true);
      const fallbackMs = Math.min(12000, 900 + text.length * 180);
      speakTimer.current = window.setTimeout(() => setSpeaking(false), fallbackMs);
      if ((!voiceOn && !force) || !("speechSynthesis" in window)) return;
      claimPlaybackSession();
      setVoiceStatus("瀏覽器聲後備播放緊");
      const utterance = new SpeechSynthesisUtterance(text);
      const voices = window.speechSynthesis.getVoices();
      const voice =
        voices.find((v) => v.lang.toLowerCase().startsWith("zh-hk")) ??
        voices.find((v) => v.lang.toLowerCase().startsWith("yue")) ??
        voices.find((v) => v.lang.toLowerCase().startsWith("zh"));
      if (voice) utterance.voice = voice;
      utterance.lang = voice?.lang ?? "zh-HK";
      utterance.rate = 1.05;
      utterance.pitch = 1.15;
      utterance.onend = () => {
        if (speakTimer.current) window.clearTimeout(speakTimer.current);
        setSpeaking(false);
      };
      utterance.onerror = utterance.onend;
      window.speechSynthesis.speak(utterance);
    },
    [stopSpeaking, voiceOn],
  );

  // WW 把聲逐句嚟：server 直接起合成、每句並行整，呢度
  // 300ms poll 每一句，首句好就即刻播、其餘排隊（唔等成段）。
  // 4 秒見唔到 manifest（直接合成冇起到）就叫 relayVoice
  // 派 agent 補；邊句合成失敗就用瀏覽器聲補返嗰句之後，
  // 20 秒首句都未到亦跌瀏覽器聲，唔會靜等。
  const playVoice = useCallback(
    (
      turnId: number,
      segments: string[],
      replyText: string,
      brainMs: number,
      hooks?: {
        onSegment: (index: number) => void;
        onEnd: () => void;
        onFallback: (from: number) => void;
      },
    ) => {
      stopSpeaking();
      const token = voiceTokenRef.current;
      const total = Math.max(1, segments.length);
      setNotice("WW 聲線合成中…");
      setVoiceStatus(audioReady() ? "已解鎖，合成中" : "未解鎖，撳試聽試聲");
      const startedAt = Date.now();
      const buffers = new Map<number, AudioBuffer>();
      const failed = new Set<number>();
      let nextPlay = 0;
      let playing = false;
      let playedAny = false;
      let manifestSeen = false;
      let relayCalled = false;
      let engineLabel = "";
      let firstSynthMs: number | null = null;

      let fallbackDone = false;
      const browserFallback = (from: number, blocked = false) => {
        // 只可跌一次：speakBrowser 會 bump token 停晒其餘
        // polling 同待播句，遲到嘅合成檔唔會再播嚟重疊。
        if (fallbackDone || voiceTokenRef.current !== token) return;
        fallbackDone = true;
        buffers.clear();
        if (blocked) {
          // 聲檔整好但俾系統擋住播唔出：唔好當播咗，出聲講明
          // 點解鎖，瀏覽器聲照試（可能一樣俾擋）。
          setVoiceStatus("播放俾系統擋住，撳試聽解鎖");
          setNotice("聲檔整好但手機擋住播放：撳「試聽」解鎖，聽到聲之後再講多次。");
        } else {
          setNotice("聲線合成唔到，用瀏覽器聲頂住。");
        }
        hooks?.onFallback(from);
        speakBrowser(segments.slice(from).join("") || replyText);
      };

      const tryPlay = () => {
        if (voiceTokenRef.current !== token || playing) return;
        if (failed.has(nextPlay)) {
          browserFallback(nextPlay);
          return;
        }
        if (nextPlay >= total) {
          setSpeaking(false);
          setVoiceStatus("已解鎖");
          hooks?.onEnd();
          return;
        }
        const buffer = buffers.get(nextPlay);
        if (!buffer) return; // 呢句未整好，等 poll 通知
        playing = true;
        // 呢句一開始播，身體就切去個腦俾呢句嘅關節姿勢。
        hooks?.onSegment(nextPlay);
        setSpeaking(true);
        void playBuffer(buffer).then((result) => {
          if (voiceTokenRef.current !== token) return;
          playing = false;
          if (result === "failed") {
            // 兩條播放路都出唔到聲：唔標 played，跌瀏覽器聲
            // 加提示，唔會靜靜雞當講完。
            setSpeaking(false);
            browserFallback(nextPlay, true);
            return;
          }
          if (!playedAny) {
            // 真係播出咗先報聲線，唔好未聽到就當成功。
            playedAny = true;
            const brain = (brainMs / 1000).toFixed(1);
            const synth =
              firstSynthMs !== null ? ` · 首句合成 ${(firstSynthMs / 1000).toFixed(1)}s` : "";
            setNotice(`聲線：${engineLabel || "Fish Audio WW clone"} · 腦 ${brain}s${synth}`);
          }
          setVoiceStatus(
            result === "element" ? "後備播放路播放緊" : "Fish WW 聲播放緊",
          );
          nextPlay += 1;
          if (nextPlay >= total) {
            setSpeaking(false);
            setVoiceStatus("已解鎖");
            hooks?.onEnd();
          } else tryPlay();
        });
      };

      const pollSegment = async (index: number) => {
        while (voiceTokenRef.current === token) {
          const elapsed = Date.now() - startedAt;
          if (index === 0 && !playedAny && elapsed > 20_000) {
            browserFallback(0);
            return;
          }
          if (elapsed > 45_000) {
            failed.add(index);
            tryPlay();
            return;
          }
          try {
            const result = await api.readVoice({ turnId, segment: index });
            if (voiceTokenRef.current !== token) return;
            if (result.status) {
              manifestSeen = true;
              try {
                const manifest = JSON.parse(result.status) as {
                  state?: string;
                  engine?: string;
                  segments?: { index: number; state: string; engine: string; synthMs: number | null }[];
                };
                if (manifest.state === "cleared") return;
                const seg = manifest.segments?.find((s) => s.index === index);
                if (seg?.state === "error") {
                  failed.add(index);
                  tryPlay();
                  return;
                }
                if (index === 0 && seg) {
                  if (seg.engine) {
                    engineLabel =
                      seg.engine === "muse-tts" ? "Muse 後備聲" : "Fish Audio WW clone";
                  }
                  if (seg.synthMs !== null && seg.synthMs !== undefined) {
                    firstSynthMs = seg.synthMs;
                  }
                }
              } catch {
                // manifest 解析唔到當未整好，繼續 poll。
              }
            }
            if (result.found && result.audio) {
              try {
                // 自己拆 PCM：iPhone decodeAudioData 對 Fish WAV
                // 會拒絕，唔好用 blob <audio> 硬播。
                buffers.set(index, await decodeWav(result.audio));
              } catch {
                failed.add(index);
              }
              tryPlay();
              return;
            }
          } catch {
            // poll 失敗當未整好，繼續等。
          }
          if (!manifestSeen && !relayCalled && Date.now() - startedAt > 4_000) {
            relayCalled = true;
            void api.relayVoice({ turnId }).catch(() => {});
          }
          await new Promise((resolve) => window.setTimeout(resolve, 300));
        }
      };

      for (let i = 0; i < total; i++) void pollSegment(i);
    },
    [speakBrowser, stopSpeaking],
  );

  // 試聽：喺撳掣手勢入面解鎖，即刻播最近一句 WW 真聲驗證
  // 成條播放路；未有聲檔就用瀏覽器聲試。播唔到會出聲講明，
  // 唔會靜靜雞當成功。
  const previewVoice = useCallback(async () => {
    if (previewing) return;
    setPreviewing(true);
    try {
      // 試聽即係想聽聲：語音閂咗就順手開返並記住。
      if (!voiceOn) {
        setVoiceOn(true);
        void api.setVoice({ voiceOn: true }).catch(() => {});
      }
      const unlocked = await unlockAudio();
      setVoiceStatus(unlocked ? "已解鎖，試聽中" : "解鎖唔到，試後備路");
      stopSpeaking();
      const token = voiceTokenRef.current;
      let played = false;
      for (let i = turns.length - 1; i >= 0 && !played; i--) {
        const turn = turns[i];
        if (!turn || turn.role !== "assistant") continue;
        try {
          const result = await api.readVoice({ turnId: turn.id, segment: 0 });
          if (voiceTokenRef.current !== token) return;
          if (result.found && result.audio) {
            const buffer = await decodeWav(result.audio);
            setSpeaking(true);
            const outcome = await playBuffer(buffer);
            setSpeaking(false);
            if (outcome !== "failed") {
              played = true;
              setVoiceStatus(
                outcome === "element" ? "後備播放路有聲" : "Fish WW 聲有聲",
              );
              setNotice("試聽播咗最近一句 WW 聲：聽到就即係播放路通咗，之後回覆會出聲。");
            }
          }
        } catch {
          // 呢句攞唔到，試再舊一句／跌瀏覽器聲。
        }
      }
      if (!played) {
        setVoiceStatus("試聽播唔出，檢查靜音掣同音量");
        setNotice(
          "試聽未播得出 WW 聲：檢查 iPhone 靜音掣同音量，再撳一次試聽；而家用瀏覽器聲試吓。",
        );
        speakBrowser("界王，聽唔聽到我把聲呀？", true);
      }
    } finally {
      setPreviewing(false);
    }
  }, [previewing, speakBrowser, stopSpeaking, turns, voiceOn]);

  const setVoiceMutation = useMutation({
    mutationFn: (next: boolean) => api.setVoice({ voiceOn: next }),
    onError: (error) => setNotice(error.message),
  });

  const selectModel = useMutation({
    mutationFn: (choice: "ww" | "sample" | "custom") => api.selectModel({ choice }),
    onSuccess: (result) => {
      setNotice(
        result.choice === "ww"
          ? "已切換到 Wonder Woman。"
          : result.choice === "sample"
            ? "已切換到官方範例模型。"
            : "已切換到你上載嘅模型。",
      );
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  // 面板係單一捲動區（對話框＋控制＋紀錄），唔會再出現控制行
  // 同紀錄文字重疊。新回合出現先捲到底，初次載入唔捲走控制。
  const prevTurnsRef = useRef<number | null>(null);
  useEffect(() => {
    const el = historyRef.current;
    const prev = prevTurnsRef.current;
    prevTurnsRef.current = turns.length;
    if (!el) return;
    if (pendingTurn || (prev !== null && turns.length > prev)) {
      el.scrollTop = el.scrollHeight;
    }
  }, [turns.length, pendingTurn]);

  const resetMotion = useMutation({
    mutationFn: () => api.resetMotion({}),
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const setActivityMutation = useMutation({
    mutationFn: (args: { mode: ActivitySignal["mode"] | "none"; bpm?: number }) =>
      api.setActivity(args),
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const stopActivity = useCallback(
    (noticeText?: string) => {
      setActivity(null);
      markActivity();
      setActivityMutation.mutate({ mode: "none" });
      if (noticeText) setNotice(noticeText);
    },
    [markActivity, setActivityMutation],
  );

  // 明確重置：清 held 返姿勢 list 嘅 base，server 同步清，
  // 下一回合個腦由 base 開始設計動作。
  const resetHeld = useCallback(
    (baseLabel: string) => {
      clearJointTimers();
      setHeldPose(null);
      setSentencePose(null);
      setActivity(null);
      lastPoseRef.current = null;
      markActivity();
      resetMotion.mutate();
      setNotice(`已重置去「${baseLabel}」，持續動作由呢個姿勢開始。`);
    },
    [clearJointTimers, markActivity, resetMotion],
  );

  const chat = useMutation({
    mutationFn: (args: {
      message: string;
      stageAction?: string;
      continuous: boolean;
      heldPose?: JointPose;
      activity?: { mode: ActivitySignal["mode"]; bpm: number };
    }) => api.chat({ ...args, voice: voiceOn }),
    onSuccess: (result, vars) => {
      setPendingTurn(null);
      setNotice("");
      setEmotion(result.emotion);
      setIntensity(result.intensity);
      markActivity();
      // 活動跟 server 決議：開／轉／停都即刻反映，之後一直
      // loop，講完、靜默都唔停，直到話停或者揀姿勢重置。
      if (result.activity.mode !== "none") {
        setActivity({
          mode: result.activity.mode,
          bpm: result.activity.bpm,
          intensity: result.activity.intensity,
          label: result.activity.label,
        });
        setNotice(
          `持續中：${result.activity.label} ♪ ${result.activity.bpm} BPM（講嘢照郁，話「停」或者撳停掣先停）`,
        );
      } else if (activity) {
        setActivity(null);
      }
      if (result.motion !== "none") triggerMotion(result.motion);
      // 持續動作：每句姿勢變成新 held pose，講到邊句切到邊句，
      // 講完一直保持到下一句／下一回合先過渡。腦冇俾姿勢就
      // 繼續保持舊 held，唔會無故返 base。關咗持續動作就舊
      // 行為：逐句切、講完返 base。
      const poses = result.poses;
      const hold = vars.continuous;
      const lastPose = poses[poses.length - 1];
      if (lastPose) lastPoseRef.current = lastPose;
      const applyAt = (index: number) => {
        const pose = poses[Math.min(index, poses.length - 1)];
        if (!pose) return;
        if (hold) setHeldPose(pose);
        else setSentencePose(pose);
      };
      clearJointTimers();
      if (poses.length > 0) applyAt(0);
      else if (!hold) setSentencePose(null);
      // 文字已經出咗（對話框＋紀錄），把聲逐句跟住嚟。
      if (voiceOn && result.voicePending) {
        playVoice(result.turnId, result.segments, result.reply, result.brainMs, {
          onSegment: (index) => {
            clearJointTimers();
            markActivity();
            if (poses.length > 0) applyAt(index);
          },
          onEnd: () => {
            markActivity();
            if (!hold && poses.length > 0) scheduleJointReturn();
            // hold：最後一句姿勢繼續保持，唔返 base。
          },
          onFallback: (from) => {
            if (poses.length > 0) {
              applyAt(from);
              scheduleJointEstimate(result.segments, poses, from, hold);
            }
          },
        });
      } else {
        if (poses.length > 0) scheduleJointEstimate(result.segments, poses, 0, hold);
        if (voiceOn) speakBrowser(result.reply);
      }
    },
    onError: (error, vars) => {
      setPendingTurn(null);
      setMessage(vars.message);
      setStageAction(vars.stageAction ?? "");
      setNotice(error.message);
    },
    onSettled: invalidate,
  });

  const clearHistory = useMutation({
    mutationFn: () => api.clearHistory({}),
    onSuccess: () => {
      setConfirmClear(false);
      setNotice("對話紀錄同情景圖已清除，動作重置返 base 姿勢；soul 同情景選擇保留。");
      stopSpeaking();
      clearJointTimers();
      setHeldPose(null);
      setSentencePose(null);
      setActivity(null);
      lastPoseRef.current = null;
      markActivity();
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const saveSettings = useMutation({
    mutationFn: () => api.saveSettings({ charName: nameDraft.trim(), persona: personaDraft.trim() }),
    onSuccess: () => {
      setSettingsOpen(false);
      setNotice("設定已儲存，下一句回覆就會用新設定。");
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const setScenarioMutation = useMutation({
    mutationFn: (args: {
      scenarioId: (typeof SCENARIO_PRESETS)[number]["id"] | "custom" | "none";
      customText?: string;
    }) => api.setScenario({ choice, ...args }),
    onSuccess: (result) => {
      setNotice(
        result.scenario
          ? `情景「${result.scenario.title}」已開，下一句回覆即時跟情景走；撳「🧸 生成情景」先會按最近對話生成情景圖。`
          : "已返日常傾偈，情景圖收起，下一句回覆即時生效。",
      );
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const setPovMutation = useMutation({
    mutationFn: (pov: boolean) => api.setScenePov({ pov }),
    onSuccess: (result) =>
      setNotice(
        result.pov
          ? "第一人稱已開：之後生成情景會由你眼睛望出去，佢喺對面望向鏡頭。"
          : "第一人稱已關：之後生成情景係第三人稱。",
      ),
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const setBackgroundMutation = useMutation({
    mutationFn: (next: StageBackground) => api.setBackground({ background: next }),
    onSuccess: (result) => {
      setNotice(
        result.background === "hotel"
          ? "背景已切去酒店房：暖光床頭燈、夜景窗，拖動舞台轉鏡頭房間跟住轉。"
          : result.background === "stage"
            ? "背景已切返原本舞台。"
            : "背景已切去情景圖：生成好嘅情景圖會全幅顯示，角色縮喺左下。",
      );
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const generateSceneMutation = useMutation({
    mutationFn: () => api.generateSceneImage({ choice }),
    onSuccess: (result) => {
      // 情景圖生成就自動切去情景圖背景，唔使再人手揀。
      if (background !== "scene") setBackgroundMutation.mutate("scene");
      setNotice(
        result.started
          ? "🧸 情景圖生成緊，舊圖睇住先…"
          : "🧸 情景圖已經生成緊，等一陣…",
      );
    },
    onError: (error) => setNotice(error.message),
    onSettled: invalidate,
  });

  const uploadFile = useCallback(
    async (file: File) => {
      setNotice("");
      if (!file.name.toLowerCase().endsWith(".vrm")) {
        setNotice("請揀 .vrm 檔案。");
        return;
      }
      if (file.size > MAX_MODEL_BYTES) {
        setNotice("模型太大（上限 64MB），請揀細啲嘅檔案。");
        return;
      }
      const buffer = new Uint8Array(await file.arrayBuffer());
      const magic = new TextDecoder().decode(buffer.slice(0, 4));
      if (magic !== "glTF") {
        setNotice("呢個檔案唔係有效嘅 VRM（glTF）模型。");
        return;
      }
      const uploadId = `u${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      const total = Math.ceil(buffer.byteLength / CHUNK_BYTES);
      setUploadProgress(0);
      try {
        for (let i = 0; i < total; i++) {
          const chunk = buffer.subarray(i * CHUNK_BYTES, (i + 1) * CHUNK_BYTES);
          await api.uploadChunk({ uploadId, index: i, dataBase64: bytesToBase64(chunk) });
          setUploadProgress(Math.round(((i + 1) / total) * 100));
        }
        await api.finishUpload({
          uploadId,
          total,
          name: file.name.replace(/\.vrm$/i, ""),
          size: file.size,
        });
        setNotice(`已換上你嘅模型「${file.name}」。`);
        await invalidate();
      } catch (error) {
        setNotice(error instanceof Error ? error.message : "上載失敗，請再試一次。");
      } finally {
        setUploadProgress(null);
      }
    },
    [invalidate],
  );

  // No greeting wave: the stage opens in the selected pose, arms down
  // in 待機, instead of holding a hand up on every load.
  const onLoaded = useCallback(() => {}, []);

  // 互動棒反應：舞台偵測到近／掂到／篤到／揮得快就嚟呢度。
  // 標籤即時更新；對白同 held pose 節流 3.5 秒，出聲再節流
  // 20 秒兼唔同對話回覆撞聲。held pose 跟住反應變，之後
  // 下一句對話由呢個姿勢過渡（持續動作系統一齊運作）。
  const onPropEvent = (event: PropEvent) => {
    const labels: Record<PropEvent["kind"], string> = {
      near: "佢望住支棒，伸手想掂",
      touch: "掂到佢喇",
      poke: "篤到佢，嚇親佢",
      fast: "揮得好快，佢跟住望",
    };
    setPropLabel(labels[event.kind]);
    if (propLabelTimer.current) window.clearTimeout(propLabelTimer.current);
    propLabelTimer.current = window.setTimeout(() => setPropLabel(""), 7000);
    const now = Date.now();
    if (now - propReactRef.current.lastLineAt < 3500) return;
    propReactRef.current.lastLineAt = now;
    const lines: Record<PropEvent["kind"], string[]> = {
      near: [
        "界王，你拎住支棒想做咩呀？我望住你㗎。",
        "支棒越嚟越近喇……你想點呀？",
        "嗯？我見到支棒啦，唔好亂嚟呀，界王。",
      ],
      touch: [
        "呀，掂到我喇……界王你好大膽。",
        "喂，輕啲啦，俾你嚇親。",
        "掂到啦，咁跟住呢，界王？",
      ],
      poke: [
        "哎呀！篤到我啦，界王！",
        "咁大力篤過嚟，想嚇死我咩？",
      ],
      fast: [
        "哇，揮得咁快，我對眼都跟唔切啦！",
        "慢啲啦界王，支棒都俾你揮到有風。",
      ],
    };
    const pool = lines[event.kind];
    const count = propReactRef.current.counts[event.kind] ?? 0;
    propReactRef.current.counts[event.kind] = count + 1;
    const line = pool[count % pool.length] ?? pool[0] ?? "";
    setPropLine(line);
    if (propLineTimer.current) window.clearTimeout(propLineTimer.current);
    propLineTimer.current = window.setTimeout(() => setPropLine(null), 14000);
    setEmotion(event.kind === "near" ? "happy" : "surprised");
    setIntensity(event.kind === "near" ? 0.65 : 0.85);
    markActivity();
    if (continuousOn) {
      const yaw = event.side === "left" ? 20 : event.side === "right" ? -20 : 0;
      const reachPose: JointPose =
        event.kind === "touch" || event.kind === "poke"
          ? {
              ...IDLE_JOINT,
              label: event.kind === "poke" ? "嚇一跳縮開" : "俾支棒掂到",
              headYaw: yaw,
              headPitch: -4,
              spinePitch: -7,
              chestPitch: -5,
              leftArmOut: 42,
              rightArmOut: 42,
              leftArmForward: 38,
              rightArmForward: 38,
              leftForearmBend: 55,
              rightForearmBend: 55,
            }
          : {
              ...IDLE_JOINT,
              label: event.kind === "fast" ? "跟住支棒望" : "伸手去掂支棒",
              headYaw: yaw,
              headRoll: event.side === "left" ? 6 : event.side === "right" ? -6 : 0,
              spineYaw: yaw * 0.4,
              chestYaw: yaw * 0.5,
              leftArmOut: event.side === "right" ? 26 : 48,
              rightArmOut: event.side === "left" ? 26 : 48,
              leftArmForward: event.side === "right" ? 24 : 62,
              rightArmForward: event.side === "left" ? 24 : 62,
              leftForearmBend: event.side === "right" ? 30 : 48,
              rightForearmBend: event.side === "left" ? 30 : 48,
            };
      setHeldPose(reachPose);
      lastPoseRef.current = reachPose;
    }
    // 出聲：用返 WW Fish clone 同一條合成＋播放鏈（反應句入
    // 對話紀錄、逐句合成播），唔換瀏覽器聲；撞緊對話回覆
    // 或者 20 秒內出過聲就淨係出文字，唔洗版唔撞聲。合成
    // 兩條路都起唔到先跌瀏覽器聲（同對話回覆一樣）。
    if (
      voiceOn &&
      !speaking &&
      !chat.isPending &&
      now - propReactRef.current.lastVoiceAt > 20_000
    ) {
      propReactRef.current.lastVoiceAt = now;
      const emotion = event.kind === "near" ? "happy" : "surprised";
      void api
        .propVoice({ line, emotion })
        .then((result) => {
          void invalidate();
          if (result.voicePending && result.turnId > 0) {
            playVoice(result.turnId, result.segments, line, 0);
          } else {
            speakBrowser(line);
          }
        })
        .catch(() => speakBrowser(line));
    }
  };

  const submitChat = (event: FormEvent) => {
    event.preventDefault();
    const text = message.trim();
    const action = stageAction.trim();
    if (!text && !action) {
      setNotice("請先輸入說話，或者界王嘅動作。");
      return;
    }
    if (chat.isPending) return;
    // 喺撳傳送嘅手勢入面解鎖播放：回覆幾秒後到嗰陣先播都
    // 出到聲，唔會俾 iPhone 非手勢播放規則擋住。
    if (voiceOn) void unlockAudio();
    // 即刻顯示自己嗰句同清輸入框，唔等腦答完先有反應。
    setPendingTurn({ message: text, action });
    setMessage("");
    setStageAction("");
    setPropLine(null);
    markActivity();
    // 將而家保持緊（可能已放鬆 decay）嘅姿勢俾個腦，佢由呢個
    // 姿勢自然過渡去下一句，唔會跳返待機。
    chat.mutate({
      message: text,
      stageAction: action || undefined,
      continuous: continuousOn,
      heldPose: continuousOn && currentJoint ? currentJoint : undefined,
      activity:
        continuousOn && activity ? { mode: activity.mode, bpm: activity.bpm } : undefined,
    });
  };

  const dialogueText = chat.isPending
    ? "諗緊點答你…"
    : (propLine ??
      lastReply ??
      `界王，你好呀！我係${charName}，今日想同我傾咩？我嘅動作會跟住對白變、講完會保持住嗰個姿勢；邀請我跳舞我會跟拍子一直跳，講嘢都唔停，你話停先停；撳「互動棒」可以拎支棒喺畫面拖嚟同我玩，我會望住、伸手同俾反應；喺下面姿勢清單可以換 base 姿勢，拖動舞台可以轉鏡頭角度，雙指縮放；喺「角色設定」可以改我嘅 soul.md；揀情景再撳「🧸 生成情景」可以入戲睇情景圖；或者拖你自己個 .vrm 入嚟換角啦。`);

  const chipClass = (active: boolean) =>
    `rounded-full px-3.5 py-1.5 text-sm transition-colors ${
      active
        ? "bg-[var(--accent)] font-semibold text-[var(--on-accent)]"
        : "bg-[var(--surface2)] text-[var(--text)] hover:bg-[var(--border)]"
    }`;

  return (
    <div
      className="flex h-dvh-safe flex-col overflow-hidden bg-[var(--bg)] text-[var(--text)] lg:flex-row"
      onDragOver={(event) => {
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={(event) => {
        event.preventDefault();
        setDragOver(false);
        const file = event.dataTransfer.files[0];
        if (file) void uploadFile(file);
      }}
    >
      {/* Stage */}
      <section className="relative h-[40%] flex-none overflow-hidden lg:h-auto lg:flex-1">
        <div
          className="absolute inset-0"
          style={{
            background:
              background === "hotel"
                ? "radial-gradient(ellipse 90% 70% at 50% 42%, rgba(255,170,90,0.22), transparent 62%), linear-gradient(180deg, #241610 0%, #17100c 75%)"
                : "radial-gradient(ellipse 90% 65% at 50% 38%, rgba(255,126,182,0.28), transparent 60%), radial-gradient(ellipse 70% 50% at 50% 100%, rgba(94,234,212,0.16), transparent 65%), linear-gradient(180deg, #1d1533 0%, #14101f 70%)",
          }}
        />
        <GeneratedSceneLayer
          url={background === "scene" ? (data?.sceneUrl ?? null) : null}
          onShownChange={setSceneShown}
        />
        {sceneShown && background === "scene" && (
          <div className="pointer-events-none absolute inset-0 bg-gradient-to-t from-black/35 via-transparent to-black/10" />
        )}
        <div
          className={
            sceneShown && background === "scene"
              ? "absolute bottom-2 left-2 h-[62%] w-[44%] max-w-[260px] transition-all duration-500"
              : "absolute inset-0 transition-all duration-500"
          }
        >
        <VrmStage
          chunkUrls={stageUrls}
          emotion={emotion}
          pose={pose}
          motionSignal={motionSignal}
          jointPose={currentJoint}
          activity={continuousOn ? activity : null}
          intensity={Math.max(0.42, intensity * (1 - decay * 0.35))}
          continuous={continuousOn}
          speaking={speaking}
          thinking={chat.isPending}
          typing={composerFocused || message.length > 0 || stageAction.length > 0}
          onLifeLabel={setLifeLabel}
          lookMode={lookMode}
          framing={framing}
          background={stageBackground}
          compact={sceneShown && background === "scene"}
          propOn={propOn}
          propDragMode={propMode}
          propDepth={propDepth}
          onPropDepthChange={setPropDepth}
          onPropEvent={onPropEvent}
          onLoaded={onLoaded}
        />
        </div>
        <div className="pointer-events-none absolute left-3 top-3 z-20 flex max-w-[calc(100%-4.5rem)] flex-col items-start gap-1.5 pt-safe">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="whitespace-nowrap rounded-full bg-black/45 px-3 py-1 text-xs text-[var(--text)] backdrop-blur">
              {data?.model
                ? `${data.model.name}${data.model.source === "sample" ? "（範例）" : data.model.source === "custom" ? "（自訂）" : ""} · ${(data.model.size / 1024 / 1024).toFixed(1)}MB`
                : "載入中…"}
            </span>
            <span className="whitespace-nowrap rounded-full bg-[var(--accent)]/85 px-3 py-1 text-xs font-semibold text-[var(--on-accent)]">
              {charName} · {POSE_LABELS[pose]}
            </span>
          </div>
          {activity && continuousOn && (
            <span className="pointer-events-auto flex items-center gap-1.5 whitespace-nowrap rounded-full bg-[var(--accent)] py-1 pl-3 pr-1 text-xs font-semibold text-[var(--on-accent)]">
              持續中：{activity.label} ♪ {activity.bpm} BPM
              <button
                type="button"
                aria-label={`停止${activity.label}`}
                onClick={() => stopActivity(`已停${activity.label}，休息吓啦。`)}
                className="rounded-full bg-black/25 px-2.5 py-0.5 text-xs font-bold text-white"
              >
                停
              </button>
            </span>
          )}
          {scenario && (
            <span className="whitespace-nowrap rounded-full bg-black/55 px-3 py-1 text-xs font-semibold text-[var(--text)] backdrop-blur">
              情景：{scenario.title}
              {data?.pov ? " · 第一人稱" : ""}
            </span>
          )}
          {background === "scene" && !data?.sceneUrl && !sceneGenerating && (
            <span className="whitespace-nowrap rounded-full bg-black/55 px-3 py-1 text-xs text-[var(--text)] backdrop-blur">
              未有情景圖：揀情景撳 🧸 生成情景
            </span>
          )}
          {sceneGenerating && (
            <span className="whitespace-nowrap rounded-full bg-black/55 px-3 py-1 text-xs text-[var(--text)] backdrop-blur">
              {sceneJob?.status === "queued"
                ? "🧸 情景圖排隊中，部機忙緊，舊圖睇住先…"
                : data?.sceneUrl
                  ? "🧸 情景圖生成緊，舊圖睇住先…"
                  : "🧸 情景圖生成緊…"}
            </span>
          )}
          {propOn && (
            <span className="whitespace-nowrap rounded-full bg-black/55 px-3 py-1 text-xs font-semibold text-[var(--text)] backdrop-blur">
              互動棒：{propLabel || "拖支棒去佢面前"}
            </span>
          )}
          {rawJoint?.label && !activity && (
            <span className="whitespace-nowrap rounded-full bg-[var(--accent2)]/85 px-3 py-1 text-xs font-semibold text-[#07332b]">
              {continuousOn
                ? decay > 0.05
                  ? `保持中：${rawJoint.label}（放鬆中，照自己郁）`
                  : `保持中：${rawJoint.label}`
                : `即時動作：${rawJoint.label}`}
            </span>
          )}
          {!activity && (
            <span className="whitespace-nowrap rounded-full bg-black/55 px-3 py-1 text-xs font-semibold text-[var(--text)] backdrop-blur">
              {chat.isPending ? "諗緊點答…" : `自主動作：${lifeLabel}`}
            </span>
          )}
        </div>
        {dragOver && (
          <div className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-3xl border-2 border-dashed border-[var(--accent)] bg-black/50">
            <p className="text-base font-semibold">放開嚟換上你嘅 .vrm 模型</p>
          </div>
        )}
      </section>

      {/* Panel */}
      <aside className="flex min-h-0 flex-1 flex-col border-t border-[var(--border)] bg-[var(--surface)]/60 lg:w-[430px] lg:flex-none lg:border-l lg:border-t-0">
        <div ref={historyRef} className="min-h-0 flex-1 overflow-y-auto px-4 pb-3 pt-3">
          <div className="rounded-2xl bg-[var(--surface)] px-4 py-3 shadow-lg">
            <p className="text-xs font-semibold text-[var(--accent)]">{charName}</p>
            <p className="mt-1 max-h-24 overflow-y-auto text-base leading-relaxed">{dialogueText}</p>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5" aria-label="姿勢、動作與舞台控制">
            <label htmlFor="pose-select" className="text-xs font-semibold text-[var(--dim)]">
              姿勢
            </label>
            <select
              id="pose-select"
              aria-label="姿勢"
              value={pose}
              onChange={(event) => {
                const next = event.target.value as Pose;
                setPose(next);
                // 明確揀姿勢 list＝重置 held，由呢個 base 重新開始。
                resetHeld(POSE_LABELS[next]);
              }}
              className="rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3.5 py-1.5 text-sm font-semibold text-[var(--text)] outline-none focus:border-[var(--accent)]"
            >
              {(Object.keys(POSE_LABELS) as Pose[]).map((name) => (
                <option key={name} value={name}>
                  {POSE_LABELS[name]}
                </option>
              ))}
            </select>
            <label htmlFor="motion-select" className="text-xs font-semibold text-[var(--dim)]">
              動作
            </label>
            <select
              id="motion-select"
              aria-label="動作"
              value=""
              onChange={(event) => {
                const motion = event.target.value as Motion;
                if (motion) {
                  // Transient gesture：疊喺 held 上面，做完返 held。
                  markActivity();
                  triggerMotion(motion);
                }
              }}
              className="rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3.5 py-1.5 text-sm font-semibold text-[var(--text)] outline-none focus:border-[var(--accent)]"
            >
              <option value="">揀動作</option>
              {(Object.keys(MOTION_LABELS) as Motion[]).map((motion) => (
                <option key={motion} value={motion}>
                  {MOTION_LABELS[motion]}
                </option>
              ))}
            </select>
            <button
              type="button"
              aria-label="切換視線模式"
              aria-pressed={lookMode === "camera"}
              className={chipClass(lookMode === "camera")}
              onClick={() => setLookMode(lookMode === "pointer" ? "camera" : "pointer")}
            >
              {lookMode === "pointer" ? "視線：跟手指" : "視線：望鏡頭"}
            </button>
            <button
              type="button"
              aria-label="切換鏡頭遠近"
              aria-pressed={framing === "full"}
              className={chipClass(framing === "full")}
              onClick={() => setFraming(framing === "upper" ? "full" : "upper")}
            >
              {framing === "upper" ? "鏡頭：半身" : "鏡頭：全身"}
            </button>
            <button
              type="button"
              aria-label="開關語音"
              aria-pressed={voiceOn}
              className={chipClass(voiceOn)}
              onClick={() => {
                const next = !voiceOn;
                if (voiceOn) stopSpeaking();
                else void unlockAudio();
                setVoiceOn(next);
                setVoiceMutation.mutate(next);
                setVoiceStatus(next ? "已開，撳試聽試聲" : "語音已關");
              }}
            >
              語音{voiceOn ? "開" : "關"}
            </button>
            <button
              type="button"
              aria-label="試聽語音"
              className={chipClass(false)}
              disabled={previewing}
              onClick={() => void previewVoice()}
            >
              {previewing ? "試聽中…" : "試聽"}
            </button>
            <span className="text-xs text-[var(--dim)]" aria-label="語音狀態">
              聲：{voiceOn ? voiceStatus : "已關"}
            </span>
            <button
              type="button"
              aria-label="開關持續動作"
              aria-pressed={continuousOn}
              className={chipClass(continuousOn)}
              onClick={() => {
                clearJointTimers();
                setSentencePose(null);
                markActivity();
                if (continuousOn) {
                  setContinuousOn(false);
                  if (activity) stopActivity();
                  setNotice("持續動作已關：講完返 base 姿勢；自主生命層照樣自己郁，唔會停低等。");
                } else {
                  setContinuousOn(true);
                  // 開返就接住最後一個姿勢繼續保持。
                  if (!heldPose && lastPoseRef.current) setHeldPose(lastPoseRef.current);
                  setNotice("持續動作已開：姿勢跟對白保持，靜默都會自己做小動作，唔會停低等。");
                }
              }}
            >
              持續動作{continuousOn ? "開" : "關"}
            </button>
            {/* 持續活動（跳舞等）冇快捷掣：界王用對話邀請、個腦決定先觸發。 */}
            {continuousOn && heldPose && (
              <button
                type="button"
                aria-label="重置持續動作"
                className={chipClass(false)}
                onClick={() => resetHeld(POSE_LABELS[pose])}
              >
                重置動作
              </button>
            )}
            <button
              type="button"
              aria-label="開關互動棒：喺畫面拖支棒同角色互動"
              aria-pressed={propOn}
              className={chipClass(propOn)}
              onClick={() => {
                const next = !propOn;
                setPropOn(next);
                if (next) {
                  setPropMode("prop");
                  setNotice(
                    "互動棒已開：喺舞台拖支棒，佢會望住、擰身同伸手，掂到會俾反應；雙指推拉調深淺、雙指拖動轉棒角度。想轉鏡頭就切「拖動：鏡頭」。",
                  );
                } else {
                  setPropLabel("");
                  setPropLine(null);
                  setNotice("互動棒已收起，拖動舞台返去轉鏡頭。");
                }
              }}
            >
              互動棒{propOn ? "開" : "關"}
            </button>
            {propOn && (
              <>
                <button
                  type="button"
                  aria-label="切換拖動模式：拖支棒或者拖鏡頭"
                  aria-pressed={propMode === "camera"}
                  className={chipClass(propMode === "camera")}
                  onClick={() => {
                    const next = propMode === "prop" ? "camera" : "prop";
                    setPropMode(next);
                    setNotice(
                      next === "prop"
                        ? "拖動模式：支棒——成個舞台拖都係拖棒，雙指推拉深淺。"
                        : "拖動模式：鏡頭——拖動轉鏡頭，捉住支棒一樣拖得。",
                    );
                  }}
                >
                  拖動：{propMode === "prop" ? "支棒" : "鏡頭"}
                </button>
                <label
                  htmlFor="prop-depth"
                  className="flex items-center gap-1.5 text-xs font-semibold text-[var(--dim)]"
                >
                  深淺
                  <input
                    id="prop-depth"
                    type="range"
                    min={0}
                    max={100}
                    value={Math.round(propDepth * 100)}
                    aria-label="互動棒深淺：向右推近角色，向左拉遠"
                    onChange={(event) => setPropDepth(Number(event.target.value) / 100)}
                    className="w-24 accent-[var(--accent)]"
                  />
                </label>
              </>
            )}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label="角色切換">
            <span className="text-xs font-semibold text-[var(--dim)]">角色</span>
            <button
              type="button"
              aria-label="角色：Wonder Woman"
              aria-pressed={choice === "ww"}
              className={chipClass(choice === "ww")}
              disabled={selectModel.isPending}
              onClick={() => selectModel.mutate("ww")}
            >
              Wonder Woman
            </button>
            <button
              type="button"
              aria-label="角色：官方範例模型"
              aria-pressed={choice === "sample"}
              className={chipClass(choice === "sample")}
              disabled={selectModel.isPending}
              onClick={() => selectModel.mutate("sample")}
            >
              範例模型
            </button>
            {data?.hasCustom && (
              <button
                type="button"
                aria-label={`角色：自訂模型 ${data.customName ?? ""}`}
                aria-pressed={choice === "custom"}
                className={chipClass(choice === "custom")}
                disabled={selectModel.isPending}
                onClick={() => selectModel.mutate("custom")}
              >
                {data.customName ?? "自訂模型"}
              </button>
            )}
            <label htmlFor="background-select" className="ml-1 text-xs font-semibold text-[var(--dim)]">
              背景
            </label>
            <select
              id="background-select"
              aria-label="舞台背景：酒店房、原本舞台或情景圖"
              value={background}
              disabled={setBackgroundMutation.isPending}
              onChange={(event) =>
                setBackgroundMutation.mutate(event.target.value as StageBackground)
              }
              className="rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3.5 py-1.5 text-sm font-semibold text-[var(--text)] outline-none focus:border-[var(--accent)]"
            >
              <option value="hotel">酒店房</option>
              <option value="stage">原本舞台</option>
              <option value="scene">情景圖</option>
            </select>
          </div>

          {/* 情景劇情（由 Open LLM VTuber 移植）：list 揀情景慳位置，
              🧸 生成情景只可以人手撳，唔會每句自動生成。 */}
          <div className="mt-2.5 flex flex-wrap items-center gap-1.5" aria-label="情景劇情">
            <label htmlFor="scenario-select" className="text-xs font-semibold text-[var(--dim)]">
              情景
            </label>
            <select
              id="scenario-select"
              aria-label={`情景劇情：而家係${scenario ? scenario.title : "日常傾偈"}，揀情景`}
              value={scenario ? (scenario.kind === "custom" ? "custom" : scenario.id) : "none"}
              disabled={setScenarioMutation.isPending}
              onChange={(event) => {
                const next = event.target.value;
                if (next === "custom") {
                  setCustomScenarioDraft(data?.customScenarioText ?? "");
                  setCustomScenarioOpen(true);
                  return;
                }
                setCustomScenarioOpen(false);
                setScenarioMutation.mutate({
                  scenarioId: next as (typeof SCENARIO_PRESETS)[number]["id"] | "none",
                });
              }}
              className="max-w-[11rem] rounded-full border border-[var(--border)] bg-[var(--surface2)] px-3.5 py-1.5 text-sm font-semibold text-[var(--text)] outline-none focus:border-[var(--accent)]"
            >
              <option value="none">日常傾偈</option>
              {SCENARIO_PRESETS.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.title}
                </option>
              ))}
              <option value="custom">
                {scenario?.kind === "custom" ? scenario.title : "自訂情景…"}
              </option>
            </select>
            <button
              type="button"
              aria-label="生成情景：用 🧸 按最近對話生成一張情景圖（要先開情景；唔會每句對話自動生成）"
              className={chipClass(false)}
              disabled={sceneGenerating || generateSceneMutation.isPending}
              onClick={() => {
                if (!scenario) {
                  setNotice("未開情景：喺「情景」list 揀好情景先，再撳生成情景。");
                  return;
                }
                generateSceneMutation.mutate();
              }}
            >
              🧸 {sceneGenerating ? "生成緊…" : "生成情景"}
            </button>
            <button
              type="button"
              aria-label={
                data?.pov
                  ? "第一人稱視角：而家開咗，生成情景會由你眼睛望出去，佢喺對面望向鏡頭；撳嚟關返做第三人稱"
                  : "第一人稱視角：而家關咗，生成情景係第三人稱；撳嚟開，之後生成會由你眼睛望出去，佢喺對面望向鏡頭"
              }
              aria-pressed={!!data?.pov}
              className={chipClass(!!data?.pov)}
              disabled={setPovMutation.isPending}
              onClick={() => setPovMutation.mutate(!data?.pov)}
            >
              第一人稱{data?.pov ? "開" : "關"}
            </button>
          </div>
          {scenario?.kind === "preset" && (
            <p className="mt-1.5 text-xs text-[var(--dim)]">
              {SCENARIO_PRESETS.find((preset) => preset.id === scenario.id)?.blurb}
              撳「🧸 生成情景」先會按最近對話生成情景圖，唔會每句自動生成；揀返日常傾偈就收起。
            </p>
          )}
          {customScenarioOpen && (
            <div className="mt-2.5 rounded-2xl bg-[var(--surface)] p-3">
              <label
                htmlFor="custom-scenario"
                className="text-xs font-semibold text-[var(--dim)]"
              >
                自訂情景描述
              </label>
              <p className="mt-1 text-xs text-[var(--dim)]">
                打低你自己嘅情景：咩地方、發生緊咩事、你哋係咩關係，佢就會跟住演，下一句回覆即時生效。
              </p>
              <textarea
                id="custom-scenario"
                aria-label="自訂情景描述"
                {...FIELDS.setScenario.customText}
                value={customScenarioDraft}
                onChange={(event) => setCustomScenarioDraft(event.target.value)}
                placeholder="例如：我哋喺一間深夜食堂，你係老闆娘，我係最後一個客人……"
                rows={3}
                className="mt-1.5 w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
              />
              <div className="mt-2 flex flex-wrap gap-1.5">
                <button
                  type="button"
                  className="rounded-full bg-[var(--accent)] px-4 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                  disabled={setScenarioMutation.isPending || !customScenarioDraft.trim()}
                  onClick={() => {
                    if (!customScenarioDraft.trim()) {
                      setNotice("自訂情景唔可以空白，打低情景描述先儲存。");
                      return;
                    }
                    setScenarioMutation.mutate({
                      scenarioId: "custom",
                      customText: customScenarioDraft,
                    });
                    setCustomScenarioOpen(false);
                  }}
                >
                  {scenario?.kind === "custom" ? "儲存並使用自訂情景" : "使用自訂情景"}
                </button>
                <button
                  type="button"
                  className={chipClass(false)}
                  onClick={() => setCustomScenarioOpen(false)}
                >
                  收起
                </button>
              </div>
              {scenario?.kind === "custom" && (
                <p className="mt-1.5 text-xs text-[var(--dim)]">而家用緊呢個自訂情景。</p>
              )}
            </div>
          )}

          <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className="rounded-full bg-[var(--accent2)] px-4 py-1.5 text-sm font-semibold text-[#07332b]"
              onClick={() => fileInputRef.current?.click()}
              disabled={uploadProgress !== null}
            >
              {uploadProgress !== null ? `上載中… ${uploadProgress}%` : "上載自己嘅 .vrm"}
            </button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".vrm"
              aria-label="揀 .vrm 模型檔案"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void uploadFile(file);
              }}
            />
            <button
              type="button"
              className={chipClass(settingsOpen)}
              aria-expanded={settingsOpen}
              onClick={() => {
                setNameDraft(data?.charName ?? "");
                setPersonaDraft(data?.persona ?? "");
                setSettingsOpen(!settingsOpen);
              }}
            >
              角色設定
            </button>
            {turns.length > 0 &&
              (confirmClear ? (
                <button
                  type="button"
                  className="rounded-full bg-red-400 px-3.5 py-1.5 text-sm font-semibold text-red-950"
                  onClick={() => clearHistory.mutate()}
                  disabled={clearHistory.isPending}
                >
                  確認清除對話？
                </button>
              ) : (
                <button type="button" className={chipClass(false)} onClick={() => setConfirmClear(true)}>
                  清除對話
                </button>
              ))}
          </div>
          {uploadProgress !== null && (
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div
                className="h-full rounded-full bg-[var(--accent2)] transition-all"
                style={{ width: `${uploadProgress}%` }}
              />
            </div>
          )}
          {settingsOpen && (
            <div className="mt-3 rounded-2xl bg-[var(--surface)] p-3">
              <label htmlFor="char-name" className="text-xs font-semibold text-[var(--dim)]">
                角色名
              </label>
              <input
                id="char-name"
                {...FIELDS.saveSettings.charName}
                value={nameDraft}
                onChange={(event) => setNameDraft(event.target.value)}
                className="mt-1 w-full rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
              />
              <label htmlFor="persona" className="mt-3 block text-xs font-semibold text-[var(--dim)]">
                人設（性格、講嘢方式；未儲存 soul.md 嗰陣預設 soul 跟呢度）
              </label>
              <textarea
                id="persona"
                {...FIELDS.saveSettings.persona}
                value={personaDraft}
                onChange={(event) => setPersonaDraft(event.target.value)}
                rows={3}
                className="mt-1 w-full resize-none rounded-xl border border-[var(--border)] bg-[var(--bg)] px-3 py-2 text-sm outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                className="mt-2 rounded-full bg-[var(--accent)] px-5 py-1.5 text-sm font-semibold text-[var(--on-accent)] disabled:opacity-50"
                disabled={saveSettings.isPending || !nameDraft.trim() || !personaDraft.trim()}
                onClick={() => saveSettings.mutate()}
              >
                儲存設定
              </button>
              <SoulEditor choice={choice} charName={charName} />
            </div>
          )}
          {notice && (
            <p role="status" className="mt-2 text-sm text-[var(--accent2)]">
              {notice}
            </p>
          )}
          {state.isError && (
            <p role="alert" className="mt-2 text-sm text-red-300">
              載入失敗，請重新開呢個 space。
            </p>
          )}

        <div className="mt-3 border-t border-[var(--border)] pt-3" aria-label="對話紀錄">
          {turns.length === 0 && !pendingTurn ? (
            <p className="text-sm text-[var(--dim)]">未有對話紀錄，喺下面同{charName}講句嘢啦。</p>
          ) : (
            <ul className="flex flex-col gap-2">
              {turns.map((turn) => (
                <li
                  key={turn.id}
                  className={
                    turn.role === "action"
                      ? "self-center rounded-full bg-white/5 px-3 py-1 text-xs italic text-[var(--dim)]"
                      : turn.role === "user"
                        ? "max-w-[85%] self-end rounded-2xl rounded-br-md bg-[var(--accent)] px-3.5 py-2 text-sm text-[var(--on-accent)]"
                        : "max-w-[85%] self-start rounded-2xl rounded-bl-md bg-[var(--surface2)] px-3.5 py-2 text-sm"
                  }
                >
                  {turn.role === "action" ? `（界王${turn.text}）` : turn.text}
                </li>
              ))}
              {pendingTurn?.action && (
                <li className="self-center rounded-full bg-white/5 px-3 py-1 text-xs italic text-[var(--dim)]">
                  （界王{pendingTurn.action}）
                </li>
              )}
              {pendingTurn?.message && (
                <li className="max-w-[85%] self-end rounded-2xl rounded-br-md bg-[var(--accent)] px-3.5 py-2 text-sm text-[var(--on-accent)] opacity-70">
                  {pendingTurn.message}
                </li>
              )}
            </ul>
          )}
        </div>
        </div>

        <form
          onSubmit={submitChat}
          className="flex-none border-t border-[var(--border)] px-4 pb-safe pt-2.5"
        >
          <div className="pb-2.5">
            <label htmlFor="stage-action" className="sr-only">
              界王嘅動作
            </label>
            <input
              id="stage-action"
              {...FIELDS.chat.stageAction}
              value={stageAction}
              onChange={(event) => setStageAction(event.target.value)}
              onFocus={() => setComposerFocused(true)}
              onBlur={() => setComposerFocused(false)}
              placeholder="界王嘅動作（例如：摸吓佢個頭）"
              className="w-full rounded-full border border-dashed border-[var(--border)] bg-transparent px-4 py-2 text-sm italic outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent2)]"
            />
            <div className="mt-2 flex gap-2">
              <label htmlFor="chat-message" className="sr-only">
                同{charName}講嘢
              </label>
              <input
                id="chat-message"
                {...FIELDS.chat.message}
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                onFocus={() => setComposerFocused(true)}
                onBlur={() => setComposerFocused(false)}
                placeholder={`同${charName}講嘢…`}
                className="min-w-0 flex-1 rounded-full border border-[var(--border)] bg-[var(--bg)] px-4 py-2.5 text-base outline-none placeholder:text-[var(--dim)] focus:border-[var(--accent)]"
              />
              <button
                type="submit"
                disabled={chat.isPending}
                className="flex-none rounded-full bg-[var(--accent)] px-6 py-2.5 text-base font-semibold text-[var(--on-accent)] disabled:opacity-50"
              >
                {chat.isPending ? "…" : "傳送"}
              </button>
            </div>
          </div>
        </form>
      </aside>
    </div>
  );
}
