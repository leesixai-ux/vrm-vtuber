# VRM VTuber

3D VRM VTuber 對話 space（Muse web artifact）嘅 source backup。繁體中文／廣東話介面：載入 VRM 角色（three + @pixiv/three-vrm），同佢傾偈，佢會用表情、關節姿勢同持續動作回應——講完保持姿勢、邀請跳舞會跟拍子一直跳、靜置都有自主生命層（呼吸、視線遊走、自發小動作）唔會定格。另有酒店房 3D 背景連燈光、互動棒、soul.md 人設、情景劇情＋情景圖生成、逐句語音合成播放。

## 呢個 repo 有咩／冇咩

有：client（React + three-vrm 舞台）、server actions、Drizzle migrations、scripts（語音合成、情景圖生成、xAI brain client）、space 設定。

**冇（要自己俾返）**：

- **預設角色 .vrm 模型**：binary 太大唔入 repo。用頁面拖放／上載自己嘅 `.vrm`（自訂上載）就得；或者將模型切成 2MiB chunks 放 `client/src/assets/ww4-0.bin`、`ww4-1.bin`…，再喺 `client/src/App.tsx` 取消 chunk import 註解（見該檔註解同 `client/src/assets/README.md`），並按模型改 `server/src/actions.ts` 嘅 `WW_NAME`／`WW_SIZE`。冇俾模型嗰陣可用官方範例模型（server 首次載入自動下載 pixiv three-vrm 範例）。
- **任何 key／token／endpoint**：全部經環境變數，見 `.env.example`。冇 key 嗰陣對話同 3D 舞台照行（個腦經 Muse runtime 嘅 inference），語音跌瀏覽器聲，情景圖生成唔到。
- 對話紀錄、記憶、語音檔、情景圖、`app.db`、blob 儲存：全部唔入 repo，restore 係全新開始。
- `@hatch/space-sdk`：Muse runtime 提供，唔喺 npm。`package.json` 指向 `file:./vendor/space-sdk.tgz` 佔位；喺 Muse 入面 restore 嗰陣 runtime 會俾返。`three` 0.188.0、`@pixiv/three-vrm` 3.7.0、`@types/three` 0.188.0 係公開 npm 版本。

## 結構

```
client/    React 介面 + vrm-stage.tsx（3D 舞台、動作系統、酒店房、互動棒）
server/    actions.ts（對話腦、模型、soul/情景、語音/情景圖派工）、privileged.ts（spawn scripts、讀結果檔）、schema.ts
drizzle/   SQL migrations
scripts/   speak-reply.py（逐句語音合成）、scene-gen.py（ComfyUI 情景圖 watcher）、
           xai_brain.py（xAI OAuth chat client）、teddy-background-workflow.json（ComfyUI workflow）
shared/    runtime 寫語音／情景圖結果（唔入 git，見 .gitignore）
```

## Restore 步驟

1. 喺 Muse 開一個 TypeScript web artifact，將呢度啲檔放返入去（保留目錄結構）。
2. 俾返角色模型（上載 `.vrm`，或者 chunk 方法見上）。
3. 需要語音／情景圖先至設定 `.env.example` 入面嘅環境變數（Fish Audio helper＋reference id、ComfyUI endpoint 等）；唔設定都開到頁。
4. 情景圖 workflow 需要 ComfyUI 有對應模型檔（Anima base、Qwen text encoder／VAE、Ojisan LoRA，檔名見 `scripts/teddy-background-workflow.json`），換自己 workflow 改嗰個 json 就得。

## 環境變數

見 `.env.example`，逐個有註解。真值永遠唔好 commit；`.env` 已喺 `.gitignore`。

---

# VRM VTuber (English)

Source backup of a 3D VRM VTuber chat space (Muse web artifact). Traditional Chinese / Cantonese UI: loads a VRM character (three + @pixiv/three-vrm) you chat with; she answers with expressions, per-sentence joint poses and sustained motion — poses are held after speaking, a dance invitation starts a beat-driven loop that keeps going, and an always-on life layer (breathing, gaze wander, spontaneous gestures) means she never freezes while idle. Also: a 3D hotel-room background with lighting, an interactive prop rod, editable soul.md persona, scenario roleplay with generated scene images, and per-sentence voice synthesis/playback.

## What's in / out

In: client (React + three-vrm stage), server actions, Drizzle migrations, scripts (voice synthesis, scene-image generation, xAI brain client), space config.

**Out (supply your own)**:

- **Default character .vrm model**: too large for the repo. Drag/drop or upload your own `.vrm` in the page, or split a model into 2MiB chunks at `client/src/assets/ww4-0.bin`, `ww4-1.bin`, …, uncomment the chunk imports in `client/src/App.tsx` (see comments there and `client/src/assets/README.md`), and adjust `WW_NAME`/`WW_SIZE` in `server/src/actions.ts`. Without a model, the official pixiv three-vrm sample model is fetched by the server on first load.
- **All keys/tokens/endpoints**: environment variables only, see `.env.example`. Without them, chat and the 3D stage still work (brain via the Muse runtime's inference), voice falls back to the browser voice, and scene-image generation is unavailable.
- Conversation history, memories, voice files, scene images, `app.db`, blob storage: none in the repo; a restore starts fresh.
- `@hatch/space-sdk`: provided by the Muse runtime, not on npm. `package.json` points at a `file:./vendor/space-sdk.tgz` placeholder; the runtime supplies it when restoring inside Muse. `three` 0.188.0, `@pixiv/three-vrm` 3.7.0, `@types/three` 0.188.0 are public npm versions.

## Layout

```
client/    React UI + vrm-stage.tsx (3D stage, motion system, hotel room, prop rod)
server/    actions.ts (chat brain, models, soul/scenarios, voice/scene dispatch),
           privileged.ts (spawns scripts, reads result files), schema.ts
drizzle/   SQL migrations
scripts/   speak-reply.py (per-sentence voice synthesis), scene-gen.py (ComfyUI
           scene-image watcher), xai_brain.py (xAI OAuth chat client),
           teddy-background-workflow.json (ComfyUI workflow)
shared/    runtime voice/scene results (git-ignored)
```

## Restore

1. Create a TypeScript web artifact in Muse and drop these files in, keeping the layout.
2. Supply a character model (upload a `.vrm`, or the chunk method above).
3. Set the `.env.example` variables only if you want voice / scene images (Fish Audio helper + reference id, ComfyUI endpoint, …); the page opens without them.
4. The scene-image workflow needs matching ComfyUI model files (Anima base, Qwen text encoder/VAE, Ojisan LoRA — filenames in `scripts/teddy-background-workflow.json`); swap in your own workflow by editing that JSON.

## Environment variables

See `.env.example` (each entry commented). Never commit real values; `.env` is git-ignored.
