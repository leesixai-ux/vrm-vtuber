#!/usr/bin/env python3
"""喺 PC 生成情景圖（或者背景圖），全程 script 自動。

用戶要求生情景圖唔經 Muse agent（「生情景圖全程自動，不用消耗
muse額度」，2026-12-24）。Space 後端自己做唔到——2026-12-24
驗證過：privileged handler 只見到 space 資料夾（唯讀），讀唔到
.env 入面嘅 Cloudflare Access token（CF_ACCESS_CLIENT_ID /
CF_ACCESS_CLIENT_SECRET），佢 spawn 嘅子 process 會跟 handler
一齊死。所以工作喺呢度行，係一個 VM script，同 cosy-speak.py 一樣：

  --ensure-watcher   Watcher daemon 未行就啟動佢。fast-reply.py
                     每則回覆都叫呢個，開頁預熱都叫，所以用戶撳
                     「生成情景」嗰陣 watcher 通常已經行緊，撳掣
                     完全唔消耗 agent turn。
  --watch            Daemon：輪詢 app.db 睇派咗嘅圖片 job
                     （settings `image-active`，由 actions.ts
                     認領），喺 PC ComfyUI 生成（🧸 Anima + Ojisan
                     workflow，$COMFYUI_BASE_URL，service token
                     由 .env 讀入 header，永遠唔寫 log），再將結果
                     寫去 shared/scene/<jobId>.img + <jobId>.json。
                     頁面輪詢（getSceneImage）經 privileged handler
                     將檔案收編做 blob，同 readVoice 收編 wav 一樣
                     形狀。閒置幾個鐘就退出；下一則回覆會重新確保
                     佢行緊。
  --job-id/--prompt  直接生成一個 job。呢個係冇 watcher 行緊嗰陣
                     嘅後備（VM 重啟、開頁未回覆就撳）：actions.ts
                     spawn 一個薄 agent 轉交，佢全部工作就係呢一次
                     exec 加一個 ack action——script 亦會確保
                     watcher 行緊，等下次撳掣唔使 agent。

提交之前，job 會同 app.db 入面嘅 slot 行核對
（`scene-job:<character>` / `bg-job:<character>`）：已取消或者
已被取代嘅 job 咩都唔生成，報告 superseded。圖片 prompt 由用戶
SuperGrok OAuth 上嘅 xAI grok-4.3 寫（scripts/xai_brain.py，
token 永遠唔入呢個檔或者任何 log）——係較強嘅 reasoning model，
唔係快速 non-reasoning 回覆腦——後備係經 custom.experientiallabs
helper 嘅 Experiential Labs glm-5.3-flash-uncensored（key 只經
Secure Vault surrogate）。佢由 job 嘅 sceneBrief 讀最後六行對話
（喺 talk.ts server 嗰邊砌；最後兩行係要畫嘅時刻，之前嘅帶住
地點、道具同位置），分兩步寫英文 🧸 prompt：先抽可核對嘅情景
事實，再寫 prompt、關鍵動作行先。撳掣嗰陣「第一人稱」開關開住
（brief pov）嗰陣，兩步都以用戶眼睛嘅第一人稱佈景：佢喺對面，
面向兼望向鏡頭，用戶隻手可以入鏡，塊面永遠唔入；關咗就係平常
第三人稱情景。兩行對話加淺層一次性 prompt 經常捉唔到情況
（「情景圖未拎到情況」，2026-12-24）。全程唔涉及 Muse agent。
如果 LLM 呼叫失敗或者回傳用唔到嘅嘢，就改用隊列行入面嘅模板
prompt（talk.ts 入面嘅 sceneImagePrompt），等撳掣永遠唔會卡住。

圖片會用確定性方法檢查：magic bytes 同大小，近黑 letterbox 邊框
會用 PIL 裁走（生成圖以前試過帶 letterbox 返嚟；舊 agent 流程係
用眼睇呢樣）。而家冇文字／解剖用眼檢查——嗰啲由 prompt 同
workflow 嘅 negative 負責，圖唔好就再撳一次。

只用 Python 標準庫加 PIL。呢度唔會 log prompt、對話或者任何憑證。

Watcher 亦會喺「清除對話」（clearHistory）之後掃尾：後端刪唔到
檔案（唯讀資料夾），所以清除嗰陣會將已清除 turn id 同情景 job id
記錄喺 settings（`cleared-voice-turns` / `cleared-image-jobs`），
兼刪走圖片 blob 本身，而呢個 daemon 就刪 shared/voice/ 入面舊
語音 wav 同呢度嘅情景結果檔。readVoice 會即刻拒絕已清除 turn，
所以就算未掃，舊嘢都唔會再播；掃尾只係刪檔。只刪已清除角色嘅
檔——turn 仍然存在嘅 wav（另一個角色嘅，或者新鮮 sandbox 測試
turn）同仍然被 slot／隊列／圖片引用嘅結果檔都會保留。
"""
import argparse
import http.client
import json
import os
import random
import re
import sqlite3
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import xai_brain  # noqa: E402（同一目錄；SuperGrok OAuth 個腦）

HOME = Path.home()
SPACE = Path(__file__).resolve().parent.parent
BASE = os.environ.get("COMFYUI_BASE_URL", "http://127.0.0.1:8188").rstrip("/")
CF_ENV = Path(os.environ.get("CF_ACCESS_ENV_FILE", str(SPACE / ".env")))
WORKFLOW = SPACE / "scripts" / "teddy-background-workflow.json"
OUT = SPACE / "shared" / "scene"
HEARTBEAT = OUT / "watcher.json"
LOG = OUT / "watcher.log"
GEN_TIMEOUT = 900  # 包埋喺忙碌 PC 隊列等嘅時間
# 寫情景 prompt 嘅 LLM（同回覆同一個腦）：
# 先經 SuperGrok OAuth 用 xAI grok（xai_brain.py），後備
# Experiential Labs glm-5.3-flash-uncensored，經 connector
# helper 到達，helper 以 surrogate 形式帶住憑證——xAI token
# 同 API key 都永遠唔入呢個 script 或者佢嘅 log。
LLM_HELPER = os.environ.get("LLM_HELPER", "")  # 可選 helper；唔係就用 EXPERIENTIAL_* 環境變數
LLM_MODEL = "glm-5.3-flash-uncensored"
LLM_TIMEOUT = 45  # 慢嘅 prompt-writer 唔可以拖住撳掣
XAI_TIMEOUT = 60  # grok-4.3 每次呼叫要 reasoning 幾秒
XAI_SCENE_MODEL = "grok-4.3"  # 只做 prompt writer；回覆保持快
HEARTBEAT_FRESH = 180  # 秒；privileged.ts 用同一窗口
IDLE_EXIT = 6 * 3600  # 冇 job 咁耐 watcher 就離開
RESULT_KEEP = 2 * 3600  # 舊過呢個秒數嘅結果檔會被刪除
VOICE_OUT = SPACE / "shared" / "voice"
SWEEP_EVERY = 15  # watcher 入面兩次已清除檔掃尾之間嘅秒數
VOICE_GRACE = 10  # 咁新鮮嘅 wav 可能係合成緊落地
RESULT_GRACE = 60  # 咁新鮮嘅結果可能畀頁面收編緊


def log(message: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S%z")
    with open(LOG, "a", encoding="utf-8") as fh:
        fh.write(f"{stamp} {message}\n")


def cf_headers() -> dict:
    """Cloudflare Access service-token header（如果有設定）。

    數值嚟自環境入面嘅 CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET，
    或者 CF_ACCESS_ENV_FILE（預設 ./.env）。兩個都冇設定嗰陣
    （例如本機 ComfyUI http://127.0.0.1:8188）就唔送 header。
    數值永遠唔離開呢個 dict，亦永遠唔寫 log。
    """
    vals = {k: os.environ.get(k, "") for k in
            ("CF_ACCESS_CLIENT_ID", "CF_ACCESS_CLIENT_SECRET")}
    if not all(vals.values()) and CF_ENV.exists():
        for line in CF_ENV.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("export "):
                line = line[7:]
            if "=" in line:
                key, value = line.split("=", 1)
                vals.setdefault(key.strip(), value.strip().strip('"').strip("'"))
                if not vals.get(key.strip()):
                    vals[key.strip()] = value.strip().strip('"').strip("'")
    if vals.get("CF_ACCESS_CLIENT_ID") and vals.get("CF_ACCESS_CLIENT_SECRET"):
        return {
            "CF-Access-Client-Id": vals["CF_ACCESS_CLIENT_ID"],
            "CF-Access-Client-Secret": vals["CF_ACCESS_CLIENT_SECRET"],
        }
    return {}


def request(path: str, headers: dict, timeout: int = 30, data: bytes | None = None,
            content_type: str | None = None, extra: dict | None = None) -> bytes:
    req = urllib.request.Request(f"{BASE}{path}", data=data,
                                 method="POST" if data is not None else "GET")
    # Cloudflare 會封 urllib 預設簽名（error 1010）。
    req.add_header("User-Agent", "muse-talk-scene/1.0")
    for key, value in headers.items():
        req.add_header(key, value)
    for key, value in (extra or {}).items():
        req.add_header(key, value)
    if content_type:
        req.add_header("Content-Type", content_type)
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return res.read()


def download(path: str, headers: dict) -> bytes:
    """用 Range 續傳下載；tunnel 經常截斷大圖。"""
    data = b""
    total = None
    last: Exception | None = None
    for _ in range(30):
        extra = {"Accept-Encoding": "identity"}
        if data:
            extra["Range"] = f"bytes={len(data)}-"
        try:
            req = urllib.request.Request(f"{BASE}{path}", method="GET")
            req.add_header("User-Agent", "muse-talk-scene/1.0")
            for key, value in {**headers, **extra}.items():
                req.add_header(key, value)
            with urllib.request.urlopen(req, timeout=120) as res:
                body = res.read()
                if res.status == 200:
                    data = body
                    length = res.headers.get("Content-Length")
                    total = int(length) if length else None
                else:
                    data += body
                    cr = res.headers.get("Content-Range") or ""
                    if "/" in cr:
                        total = int(cr.rsplit("/", 1)[1])
            if total is None or len(data) >= total:
                return data
        except http.client.IncompleteRead as exc:
            last = exc
            data += exc.partial or b""
            time.sleep(1)
        except Exception as exc:  # noqa: BLE001 - 會重試，之後先報告
            last = exc
            time.sleep(2)
    raise last or RuntimeError("download failed")


def crop_black_borders(data: bytes) -> tuple[bytes, float]:
    """如果圖片帶住近黑 letterbox 邊框返嚟，就裁走佢。

    只刪最邊緣、基本上全近黑嘅行／列，而且永遠唔多過任何一邊
    尺寸嘅四分之一，等真正暗嘅情景保留到邊緣。回傳圖片同邊框
    佔成幅圖嘅比例，等 letterbox 太勁嘅圖可以重新生成一次，
    而唔係裁到得返一條。
    """
    try:
        import io

        from PIL import Image

        img = Image.open(io.BytesIO(data)).convert("RGB")
        w, h = img.size
        px = img.load()
        step = max(1, min(w, h) // 200)

        def row_dark(y: int) -> bool:
            return all(max(px[x, y]) < 16 for x in range(0, w, step))

        def col_dark(x: int) -> bool:
            return all(max(px[x, y]) < 16 for y in range(0, h, step))

        top = 0
        while top < h // 4 and row_dark(top):
            top += 1
        bottom = h
        while bottom > h - h // 4 and row_dark(bottom - 1):
            bottom -= 1
        left = 0
        while left < w // 4 and col_dark(left):
            left += 1
        right = w
        while right > w - w // 4 and col_dark(right - 1):
            right -= 1
        if (left, top, right, bottom) == (0, 0, w, h):
            return data, 0.0
        removed = 1 - ((right - left) * (bottom - top)) / (w * h)
        out = io.BytesIO()
        img.crop((left, top, right, bottom)).save(out, format="PNG")
        return out.getvalue(), removed
    except Exception:  # noqa: BLE001 - 裁剪係盡力而為
        return data, 0.0


def image_kind(data: bytes) -> str | None:
    if len(data) > 8 and data[:4] == b"\x89PNG":
        return "png"
    if len(data) > 3 and data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if len(data) > 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


class SceneError(Exception):
    """一個已經附帶中文頁面訊息嘅失敗。"""


def generate_once(prompt: str) -> tuple[bytes, float]:
    """由 PC 生成一幅 🧸 圖；ComfyUI 自己嘅隊列會串行化重 job。"""
    try:
        headers = cf_headers()
    except Exception as exc:
        raise SceneError("讀唔到連接部機嘅設定，生成唔到情景圖；舊圖保留住。") from exc
    workflow = json.loads(WORKFLOW.read_text(encoding="utf-8"))
    seed = random.randint(0, 2**31 - 1)
    for node in workflow.values():
        inputs = node.get("inputs", {})
        for key, value in list(inputs.items()):
            if isinstance(value, str) and "<PROMPT>" in value:
                inputs[key] = value.replace("<PROMPT>", prompt)
            if key in ("seed", "noise_seed"):
                inputs[key] = seed
    began = time.monotonic()
    try:
        submitted = json.loads(request(
            "/prompt", headers, timeout=60,
            data=json.dumps({"prompt": workflow, "client_id": uuid.uuid4().hex}).encode(),
            content_type="application/json"))
        prompt_id = submitted["prompt_id"]
    except Exception as exc:
        raise SceneError("連唔到部機 ComfyUI（可能未開機），生成唔到情景圖；舊圖保留住，遲啲再撳生成情景啦。") from exc
    history = None
    while time.monotonic() - began < GEN_TIMEOUT:
        time.sleep(3)
        try:
            data = json.loads(request(f"/history/{prompt_id}", headers, timeout=30))
        except Exception:  # noqa: BLE001 - tunnel 暫時打嗝，繼續輪詢
            continue
        if prompt_id in data:
            history = data[prompt_id]
            break
    if history is None:
        raise SceneError("情景圖生成等太耐，部機可能忙緊；舊圖保留住，遲啲再撳生成情景啦。")
    status = history.get("status", {})
    if status.get("status_str") == "error":
        raise SceneError("部機 ComfyUI 生成嗰陣出錯，生成唔到情景圖；舊圖保留住，再撳生成情景啦。")
    for node_out in history.get("outputs", {}).values():
        for item in node_out.get("images", []):
            query = urllib.parse.urlencode({
                "filename": item["filename"],
                "subfolder": item.get("subfolder", ""),
                "type": item.get("type", "output"),
            })
            try:
                data = download(f"/view?{query}", headers)
            except Exception as exc:
                raise SceneError("生成好咗但下載唔到張圖，舊圖保留住，再撳生成情景啦。") from exc
            data, border = crop_black_borders(data)
            if image_kind(data) is None or not (10_000 <= len(data) <= 12 * 1024 * 1024):
                raise SceneError("生成出嚟嘅情景圖檔唔正常，舊圖保留住，再撳生成情景啦。")
            return data, border
    raise SceneError("部機冇出到圖，舊圖保留住，再撳生成情景啦。")


def generate(prompt: str) -> bytes:
    """生成；如果圖片帶 letterbox 返嚟，就重新生成一次。

    舊 agent 流程係用眼睇圖、見黑邊就重試；確定性等價做法係用
    crop_black_borders 量到嘅邊框比例。重試失敗或者更差嗰陣，
    保留第一幅圖。
    """
    image, border = generate_once(prompt)
    if border <= 0.18:
        return image
    try:
        retry, retry_border = generate_once(
            prompt + ", full-bleed, edge to edge, no black borders, "
                     "no letterbox, natural anatomy, no text, "
                     "blank signs without any writing")
    except SceneError:
        return image
    return retry if retry_border < border else image


# ----- prompt-writer LLM：先情景事實，後 prompt -----
#
# 兩行對話加快速 non-reasoning 回覆腦經常捉唔到情況
# （「情景圖未拎到情況」，2026-12-24）：地點、道具同位置
# 通常喺幾行之前，淺層一次性 prompt 出嚟得外貌加氣氛。
# 所以 brief 而家帶最後六行（最後兩行 = 要畫嘅時刻，之前 =
# 上下文），writer 改用 grok-4.3（較強 reasoning model，
# 每次呼叫約 5 秒——同約 25 秒生成比唔算咩）分兩步：
# 先抽可核對情景事實，再由事實寫 prompt、關鍵動作行先。
# Experiential Labs glm 係後備 writer；模板 prompt 係最後手段。
# （續上：兩步做法等情況唔會畀外貌擠走。）
# 所以情況先至唔會再唔見咗。

PROMPT_SUFFIX = (
    ", full-bleed picture filling the entire frame edge to edge, "
    "no black borders, no letterbox, no frame, no vignette border, "
    "no black bars, no text, no letters, no words on signs, "
    "no watermark, no speech bubble, natural hands and anatomy"
)


def clean_llm_prompt(content: str) -> str | None:
    """將 LLM 回覆變成用得嘅英文圖片 prompt，唔得就回傳 None。

    一行逗號分隔短語；code fence、引號同 prompt 本身之前嘅
    前言都會剝走。回覆大部分唔係 ASCII（model 用中文答）或者
    太短、帶唔到情景嗰陣會拒絕，等模板 prompt 接手。
    """
    text = content.strip().strip("`").strip()
    # 如果 model 加咗「Prompt:」呢類開頭標籤，就丟棄佢。
    if ":" in text[:20] and "\n" not in text[:20]:
        head, _, rest = text.partition(":")
        if len(head.split()) <= 3 and rest.strip():
            text = rest.strip()
    text = " ".join(text.split()).strip('"').strip("'").strip()
    if len(text) < 80:
        return None
    ascii_ratio = sum(1 for ch in text if ord(ch) < 128) / len(text)
    if ascii_ratio < 0.9:
        return None
    text = text[:1400].rstrip(", ")
    if "no text" not in text.lower():
        text += PROMPT_SUFFIX
    return text


def experiential_chat(payload: dict) -> str:
    """用你自己 API key 直接叫 OpenAI-compatible 後備。

    喺環境／.env 設定 EXPERIENTIAL_API_KEY 同
    EXPERIENTIAL_BASE_URL（例如 https://your-provider.example.com/v1）。
    Key 只做 Authorization header 傳送，永遠唔寫 log。
    """
    import urllib.request as _rq
    key = os.environ["EXPERIENTIAL_API_KEY"]
    base = os.environ.get("EXPERIENTIAL_BASE_URL", "").rstrip("/")
    req = _rq.Request(f"{base}/chat/completions",
                      data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
                      method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", f"Bearer {key}")
    with _rq.urlopen(req, timeout=LLM_TIMEOUT) as res:
        result = json.loads(res.read().decode("utf-8"))
    return result["choices"][0]["message"]["content"]


def brain_chat(messages: list[dict], max_tokens: int,
               temperature: float) -> tuple[str, str] | None:
    """一次 prompt-writer 呼叫：先 grok-4.3，後備 Experiential glm。

    回傳 (content, provider) 或者 None。回覆腦繼續用快速
    non-reasoning model；只有情景 prompt 先畀 grok-4.3 嘅
    reasoning 成本。
    """
    try:
        return xai_brain.chat(messages, max_tokens=max_tokens,
                              temperature=temperature, timeout=XAI_TIMEOUT,
                              model=XAI_SCENE_MODEL), "grok-4.3"
    except Exception:
        pass  # xAI 冇反應／拒絕：下面由 Experiential 寫
    payload = {
        "model": LLM_MODEL,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": temperature,
        "reasoning_effort": "low",
    }
    env = dict(os.environ)
    env["HOME"] = str(HOME)
    try:
        if LLM_HELPER:
            proc = subprocess.run(
                [sys.executable, LLM_HELPER, "chat-json"],
                input=json.dumps(payload, ensure_ascii=False),
                capture_output=True, text=True, timeout=LLM_TIMEOUT, env=env,
            )
            result = json.loads(proc.stdout)
            if result.get("status") != 200:
                return None
            content = result["body"]["choices"][0]["message"]["content"]
        else:
            content = experiential_chat(payload)
    except Exception:  # noqa: BLE001 - 呼叫方後備去模板
        return None
    if not isinstance(content, str) or not content.strip():
        return None
    return content, "experiential"


def llm_scene_prompt(brief: dict) -> tuple[str, str] | None:
    """由最後六行寫 🧸 prompt；失敗回傳 None。

    第一步抽情景事實（地點、佢嘅動作／姿勢／位置、同伴、道具、
    鏡頭、光線、咩要出現咩唔要出現）；第二步將事實變成 prompt，
    關鍵動作行先，佢嘅外貌之後，等身份唔再擠走情況。Brief 嚟自
    app.db 嘅隊列行；workflow 已經喺前面加咗 quality tags 同
    @411llust0j1s4n trigger，所以 model 只寫主體／情景部分。
    呢度唔會 log brief、事實或者 prompt。
    """
    lines = [line for line in (brief.get("lines") or []) if isinstance(line, dict)]
    if not lines:
        return None
    character = str(brief.get("characterName") or "the character")
    user_name = str(brief.get("userName") or "her companion")
    # POV 模式（「第一人稱」開關，撳掣嗰陣開住）：經用戶眼睛嘅
    # 第一人稱——佢喺對面，面向兼望向鏡頭；用戶隻手可以入鏡，
    # 塊面永遠唔入，亦冇第三人稱同伴。關咗就係平常第三人稱情景。
    # 所以兩種佈景要分清楚寫明。
    pov = brief.get("pov") is True

    def render(line: dict) -> str:
        speaker = line.get("speaker")
        who = character if speaker == "character" else (
            user_name if speaker == "user" else "scene opening")
        return f"{who}: {str(line.get('text') or '')[:300]}"

    # 最後兩行係時刻；之前全部係上下文。
    # 得一行開場白嗰陣，嗰行本身就係時刻。
    if len(lines) == 1 and lines[0].get("speaker") == "opening":
        context, moment = [], lines
    else:
        context, moment = lines[-6:-2], lines[-2:]
    dialogue = ""
    if context:
        dialogue += ("Earlier lines (context only — they establish where "
                     "they are, what she is holding and who is where; do "
                     "not draw an earlier action or a place they have "
                     "left):\n" + "\n".join(render(l) for l in context) + "\n")
    dialogue += ("Final lines (THE MOMENT TO DRAW — the picture must show "
                 "exactly this happening):\n"
                 + "\n".join(render(l) for l in moment))
    setting = (
        f"Character: {brief.get('figure') or character}\n"
        f"Scenario: {brief.get('scenarioTitle') or ''} — "
        f"{str(brief.get('scenarioPrompt') or '')[:600]}\n"
        + (f"Place: {brief['place']}\n" if brief.get("place") else "")
        + (f"Lighting: {brief['lighting']}\n" if brief.get("lighting") else "")
        + ("Camera mode: FIRST-PERSON POV — the picture is seen through "
           "her companion's eyes; he is the camera, not a person in the "
           "scene.\n" if pov else "")
        + "Dialogue (Chinese):\n" + dialogue
    )

    facts_system = (
        "You are the continuity editor for an anime scene illustration. "
        "Read the scenario and dialogue and extract the exact physical "
        "scene at the final moment, in English, under these headings "
        "only: MOMENT (one sentence: what is physically happening right "
        "now), LOCATION (the specific place they are in at the final "
        "moment), CHARACTER (her action, pose, body position, expression, "
        "gaze direction, and what each hand is doing or holding), "
        f"COMPANION (where {user_name} physically is and what he is "
        "doing, or 'not present'), PROPS (every object mentioned that is "
        "still in the scene, with its position), ENVIRONMENT (visible "
        "surroundings, weather, background elements), CAMERA (shot "
        "distance and angle that shows the action and the place), "
        "LIGHTING, MUST_SHOW (3 to 5 checkable visual facts a viewer "
        "could tick off in the finished picture), MUST_NOT_SHOW (places, "
        "actions or objects from earlier lines that are no longer true). "
        "Rules: the latest line wins when lines conflict; carry forward "
        "place, props, clothing state and positions from the context "
        "lines unless the final lines change them; if the final lines "
        "are speech, a question or a plan, stage the physical action "
        "they imply or prepare for — never depict talking itself; be "
        "concrete about spatial relations (left/right, foreground/"
        "background, beside/behind/above); do not invent major props or "
        "people the dialogue does not imply; refer to the companion only "
        "as 'her companion', never by name."
        + (" POV MODE: the camera IS her companion's eyes, first-person. "
           "CAMERA must be a first-person POV shot at his eye level, "
           "looking at her opposite him; CHARACTER must have her facing "
           "and looking toward the camera/viewer, her action directed "
           "at the viewer where the moment implies it; COMPANION is "
           "'the viewer/camera — only his hands or forearms may enter "
           "the frame from the bottom edge, never his face, head or "
           "body, and no third-person figure of him'; MUST_SHOW must "
           "include the first-person POV framing and her gaze toward "
           "the camera; MUST_NOT_SHOW must include his face and any "
           "third-person view of him." if pov else "")
        + " Output only the headings and their facts, no preamble."
    )
    facts_reply = brain_chat(
        [{"role": "system", "content": facts_system},
         {"role": "user", "content": setting}],
        max_tokens=700, temperature=0.3)
    if not facts_reply:
        return None
    facts, provider = facts_reply
    facts = facts.strip()
    if len(facts) < 80 or \
            sum(1 for ch in facts if ord(ch) < 128) / len(facts) < 0.85:
        return None

    prompt_system = (
        "You write image-generation prompts for an anime illustration "
        "model (Anima + Ojisan LoRA) from extracted scene facts. Write "
        "ONE English prompt, comma-separated descriptive phrases, 80 to "
        "130 words, no explanation, no quotes, no label. Rules:\n"
        "- OPEN with the key action as one concrete clause naming her "
        "and what she is physically doing right now, including what her "
        "hands hold or touch — the action comes before her appearance, "
        "so the situation leads and identity follows.\n"
        "- Then her appearance exactly as given, kept short.\n"
        "- Then the specific location and environment, the props with "
        "their positions, and every MUST_SHOW fact, each as a visible "
        "detail with spatial relations (left/right, foreground/"
        "background, beside/behind).\n"
        + ("- FIRST-PERSON POV: open the prompt with the exact phrase "
           "'first-person POV shot, seen through her companion's eyes' "
           "before the key action. She is directly opposite the viewer "
           "at a natural conversational distance, facing the camera and "
           "looking toward the viewer, her action directed at the "
           "viewer where the facts imply it. The viewer's own hands or "
           "forearms may enter the frame from the bottom edge only if "
           "the moment implies it (reaching, holding, handing over), "
           "gripping anything they hold — never a floating object. "
           "Never show the viewer's face, head or body, and no "
           "third-person companion or second person anywhere in the "
           "scene.\n" if pov else
           f"- If {user_name} is present, he must be visibly in the scene "
           "in the position the facts give, described with the exact "
           "phrase 'seen from behind, his back and shoulder visible, face "
           "not visible' — never a second close-up face, and never "
           "reduced to a floating object or a lone limb: anything he "
           "holds must show his hand gripping it.\n")
        + "- End with the camera distance/angle and the lighting. Full "
        "color anime scene illustration, cinematic composition, the "
        "scene fills the whole frame edge to edge.\n"
        "- Refer to the companion only as 'her companion', never by name.\n"
        "- Concrete visible detail only: no mood or atmosphere words "
        "unless tied to something visible, no dialogue, no quoted "
        "speech, nothing from MUST_NOT_SHOW.\n"
        "- No text, no letters, no words or writing on signs, no speech "
        "bubbles, no watermark, no black borders or letterbox; any "
        "signs, panels or posters in the scene must be completely blank.\n"
        "- Do not include quality tags, artist names or trigger words; "
        "the workflow adds those."
    )
    prompt_reply = brain_chat(
        [{"role": "system", "content": prompt_system},
         {"role": "user", "content":
          f"Character appearance: {brief.get('figure') or character}\n"
          f"Scene facts:\n{facts[:3000]}"}],
        max_tokens=500, temperature=0.4)
    if not prompt_reply:
        return None
    written = clean_llm_prompt(prompt_reply[0])
    if not written:
        return None
    if pov:
        # 用確定性方法強制 POV 佈景，同下面同伴佈景一樣：writer
        # 可能丟棄第一人稱框架或者佢望鏡頭嘅視線，圖片 model
        # 之後就會漂返去第三人稱情景。
        # 所以要喺呢度補返。
        written = written.replace(
            "her companion seen from behind, his back and shoulder "
            "visible, face not visible", "her companion behind the camera")
        if "first-person" not in written.lower():
            written = ("first-person POV shot, seen through her "
                       "companion's eyes, " + written)
        lowered = written.lower()
        if "toward the viewer" not in lowered and \
                "toward the camera" not in lowered and \
                "at the viewer" not in lowered and \
                "at the camera" not in lowered:
            clause = (", she faces the camera and looks directly toward "
                      "the viewer, the viewer's face, head and body "
                      "never visible")
            if PROMPT_SUFFIX in written:
                written = written.replace(PROMPT_SUFFIX,
                                          clause + PROMPT_SUFFIX)
            else:
                written += clause
        return written, f"llm-{prompt_reply[1]}-2step-pov"
    # Writer 有時會丟棄同伴佈景，圖片 model 之後會完全收埋佢
    # （浮空雨傘、得一隻肢——2026-12-24 測試見過）。
    # 用確定性方法強制佢出現。
    if "companion" in written.lower() and "from behind" not in written.lower():
        clause = (", her companion seen from behind, his back and "
                  "shoulder visible, face not visible")
        if PROMPT_SUFFIX in written:
            written = written.replace(PROMPT_SUFFIX, clause + PROMPT_SUFFIX)
        else:
            written += clause
    return written, f"llm-{prompt_reply[1]}-2step"


def write_result(job_id: str, payload: dict, image: bytes | None = None) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    if image is not None:
        tmp = OUT / f".{job_id}.img.part"
        tmp.write_bytes(image)
        os.replace(tmp, OUT / f"{job_id}.img")
    tmp = OUT / f".{job_id}.json.part"
    tmp.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp, OUT / f"{job_id}.json")
    (OUT / f"{job_id}.running").unlink(missing_ok=True)


def run_job(job_id: str, prompt: str, brief: dict | None = None) -> dict:
    """生成一個 job，將結果檔留畀頁面收編。

    有 sceneBrief 嗰陣，prompt-writer LLM 先分兩步由最後六行寫
    prompt；任何失敗都後備去模板 prompt，等撳掣永遠唔卡。只 log
    來源同時間，永遠唔 log 對話或者 prompt。
    """
    began = time.monotonic()
    # 運行鎖：直接啟動（--job-id）同 watcher 可能同時見到同一個
    # active job。另一邊已經鎖住生成緊就等佢嘅結果，唔好重複
    # 提交去 PC；自己鎖到先生成。
    OUT.mkdir(parents=True, exist_ok=True)
    lock = OUT / f"{job_id}.running"
    try:
        holder = lock.read_text(encoding="utf-8").strip()
        fresh = time.time() - lock.stat().st_mtime < GEN_TIMEOUT + 300
    except OSError:
        holder, fresh = "", False
    if fresh and holder and holder != str(os.getpid()):
        deadline = time.monotonic() + GEN_TIMEOUT + 300
        while time.monotonic() < deadline:
            result_file = OUT / f"{job_id}.json"
            if result_file.exists():
                try:
                    return json.loads(result_file.read_text(encoding="utf-8"))
                except Exception:
                    break
            time.sleep(3)
    try:
        lock.write_text(str(os.getpid()), encoding="utf-8")
    except OSError:
        pass
    prompt_source = "template"
    prompt_ms = 0
    if brief:
        prompt_began = time.monotonic()
        try:
            written = llm_scene_prompt(brief)
        except Exception:  # noqa: BLE001 - 下面有後備，永遠唔卡
            written = None
        prompt_ms = round((time.monotonic() - prompt_began) * 1000)
        if written:
            prompt, prompt_source = written
    try:
        image = generate(prompt)
    except SceneError as exc:
        payload = {"ok": False, "error": str(exc),
                   "promptSource": prompt_source, "promptMs": prompt_ms,
                   "ms": round((time.monotonic() - began) * 1000)}
        write_result(job_id, payload)
        log(f"job {job_id} error prompt={prompt_source} promptMs={prompt_ms} "
            f"ms={payload['ms']}")
        return payload
    payload = {"ok": True, "error": None, "bytes": len(image),
               "promptSource": prompt_source, "promptMs": prompt_ms,
               "ms": round((time.monotonic() - began) * 1000)}
    write_result(job_id, payload, image)
    log(f"job {job_id} ok prompt={prompt_source} promptMs={prompt_ms} "
        f"bytes={len(image)} ms={payload['ms']}")
    return payload


# ----- 由 app.db 讀隊列（唯讀，同 fast-reply.py 一樣） -----

def settings_of(db_path: Path) -> dict:
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        try:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
        finally:
            conn.close()
        return dict(rows)
    except Exception:  # noqa: BLE001 - DB 欠缺／鎖住當冇 job 讀
        return {}


def db_candidates() -> list[Path]:
    """耐用 DB，之後新鮮 sandbox 副本（最新先）。"""
    candidates = [SPACE / "app.db"]
    build = SPACE / ".space-build" / "data-workspaces"
    if build.is_dir():
        fresh = [p / "app.db" for p in build.iterdir()
                 if (p / "app.db").exists()
                 and time.time() - (p / "app.db").stat().st_mtime < 1800]
        candidates += sorted(fresh, key=lambda p: -p.stat().st_mtime)
    return candidates


def job_by_id(job_id: str) -> dict | None:
    """用 id 攞一個排隊／進行中 job 行，畀直接 --job-id 轉交用。

    轉交指令只帶模板 prompt（對話永遠唔經 agent prompt 傳）；
    畀 LLM prompt-writer 嘅 sceneBrief 改為喺呢度由 app.db 讀返。
    """
    for db_path in db_candidates():
        settings = settings_of(db_path)
        rows = []
        for key in ("image-active", "image-queue"):
            raw = settings.get(key)
            if not raw:
                continue
            try:
                parsed = json.loads(raw)
            except Exception:  # noqa: BLE001
                continue
            rows += parsed if isinstance(parsed, list) else [parsed]
        for job in rows:
            if isinstance(job, dict) and job.get("jobId") == job_id:
                return job
    return None


def active_job() -> dict | None:
    """已派嘅圖片 job，嚟自耐用 DB 或者新鮮 sandbox 副本。

    Sandbox／audit 運行寫入 .space-build/ 底下副本（同
    fast-reply.py 一樣查法），所以測試撳掣都會真生成。
    """
    for db_path in db_candidates():
        settings = settings_of(db_path)
        raw = settings.get("image-active")
        if not raw:
            continue
        try:
            job = json.loads(raw)
        except Exception:  # noqa: BLE001
            continue
        if not job.get("jobId") or not job.get("imagePrompt"):
            continue
        if (OUT / f"{job['jobId']}.json").exists():
            continue  # 已經生成；頁面輪詢嗰陣會收編佢
        lock = OUT / f"{job['jobId']}.running"
        try:
            if time.time() - lock.stat().st_mtime < GEN_TIMEOUT + 300:
                continue  # 另一邊（直接啟動）生成緊，唔好重複
        except OSError:
            pass
        slot_key = ("bg-job:" if job.get("kind") == "background" else "scene-job:") \
            + str(job.get("characterId", "character1"))
        try:
            slot = json.loads(settings.get(slot_key) or "{}")
        except Exception:  # noqa: BLE001
            slot = {}
        job["_slot_current"] = slot.get("jobId") == job["jobId"]
        return job
    return None


def heartbeat() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    tmp = OUT / ".watcher.json.part"
    tmp.write_text(json.dumps({"pid": os.getpid(), "at": time.time()}), encoding="utf-8")
    os.replace(tmp, HEARTBEAT)


def watcher_alive() -> bool:
    try:
        return time.time() - HEARTBEAT.stat().st_mtime < HEARTBEAT_FRESH
    except OSError:
        return False


def ensure_watcher() -> bool:
    if watcher_alive():
        return True
    OUT.mkdir(parents=True, exist_ok=True)
    env = dict(os.environ)
    env["HOME"] = str(HOME)
    with open(LOG, "ab") as log_fh:
        subprocess.Popen(
            [sys.executable, str(Path(__file__).resolve()), "--watch"],
            stdout=log_fh, stderr=subprocess.STDOUT,
            stdin=subprocess.DEVNULL, start_new_session=True,
            env=env, cwd=HOME,
        )
    for _ in range(30):
        if watcher_alive():
            break
        time.sleep(0.1)
    return watcher_alive()


def cleanup() -> None:
    now = time.time()
    for path in OUT.glob("*.running"):
        try:
            if now - path.stat().st_mtime > RESULT_KEEP:
                path.unlink()
        except OSError:
            pass
    for path in OUT.glob("*.img"):
        try:
            if now - path.stat().st_mtime > RESULT_KEEP:
                path.unlink()
                path.with_suffix(".json").unlink(missing_ok=True)
        except OSError:
            pass


# ----- 清除對話之後掃尾（舊語音 + 舊情景圖檔） -----

def db_snapshot(db_path: Path) -> tuple[dict, set] | None:
    """由一個 DB 攞 settings + turn id，讀唔到就回傳 None。

    同 settings_of 唔同（欠 job 當冇 job 讀），掃尾喺 DB 讀唔到
    嗰陣咩都唔可以刪：佢分唔到已清除檔同活檔。
    """
    try:
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=5)
        try:
            settings = dict(conn.execute("SELECT key, value FROM settings"))
            turns = {row[0] for row in conn.execute("SELECT id FROM turns")}
        finally:
            conn.close()
        return settings, turns
    except Exception:  # noqa: BLE001 - DB 讀唔到：掃尾咩都唔刪
        return None


def referenced_job_ids(settings: dict) -> set:
    """Settings 表仍然指住嘅圖片 job id（進行中、排隊中、
    某角色 job slot，或者佢存住圖片嘅 blob key）。"""
    ids = set()
    for key, raw in settings.items():
        try:
            if key in ("image-active", "image-queue"):
                parsed = json.loads(raw)
                for job in parsed if isinstance(parsed, list) else [parsed]:
                    if isinstance(job, dict) and job.get("jobId"):
                        ids.add(str(job["jobId"]))
            elif key.startswith(("scene-job:", "bg-job:")):
                job_id = json.loads(raw).get("jobId")
                if job_id:
                    ids.add(str(job_id))
            elif key.startswith(("scene:", "bg:")):
                blob_key = json.loads(raw).get("blobKey") or ""
                stem = str(blob_key).rsplit("/", 1)[-1].rsplit(".", 1)[0]
                if stem:
                    ids.add(stem)
        except Exception:  # noqa: BLE001 - 格式壞咗嘅行咩都唔引用
            continue
    return ids


def cleared_ids(settings: dict, key: str) -> set:
    try:
        parsed = json.loads(settings.get(key) or "[]")
    except Exception:  # noqa: BLE001
        return set()
    return set(parsed) if isinstance(parsed, list) else set()


def sweep_cleared() -> None:
    """清除對話之後刪舊語音 wav 同情景結果檔。

    Wav 喺佢 turn 已清除（clearHistory 喺耐用 DB 記錄）或者喺
    任何 DB 都唔存在嗰陣刪；結果檔喺佢 job 已清除或者再冇嘢
    引用嗰陣刪。另一個角色嘅 turn 同圖片仍然存在兼被引用，
    所以佢嗰啲保留；新鮮 sandbox DB 副本都計，等測試 turn 嘅
    語音唔會喺 audit 頁面底下被掃走。已清除清單只由耐用 DB 讀：
    sandbox 清除永遠唔可以刪真正檔案。
    """
    snapshots = []
    for db_path in db_candidates():
        if not db_path.exists():
            if db_path == SPACE / "app.db":
                return
            continue
        snapshot = db_snapshot(db_path)
        if snapshot is None:
            return
        snapshots.append(snapshot)
    if not snapshots:
        return
    live_turns = set().union(*(turns for _, turns in snapshots))
    referenced = set().union(*(referenced_job_ids(s) for s, _ in snapshots))
    durable = snapshots[0][0]
    cleared_turns = cleared_ids(durable, "cleared-voice-turns")
    cleared_jobs = cleared_ids(durable, "cleared-image-jobs")
    now = time.time()
    removed_voice = removed_scene = 0
    if VOICE_OUT.is_dir():
        for path in VOICE_OUT.glob("turn-*.wav"):
            match = re.fullmatch(r"turn-(\d+)-s\d+\.wav", path.name)  # VRM 版聲檔名 turn-<id>-s<i>.wav
            if not match:
                continue
            turn_id = int(match.group(1))
            if turn_id in live_turns and turn_id not in cleared_turns:
                continue
            try:
                if now - path.stat().st_mtime < VOICE_GRACE:
                    continue
                path.unlink()
                removed_voice += 1
            except OSError:
                pass
    if OUT.is_dir():
        for path in OUT.iterdir():
            if path.suffix not in (".img", ".json") or path.name == "watcher.json":
                continue
            job_id = path.stem
            if job_id in referenced and job_id not in cleared_jobs:
                continue
            try:
                if now - path.stat().st_mtime < RESULT_GRACE:
                    continue
                path.unlink()
                removed_scene += 1
            except OSError:
                pass
    if removed_voice or removed_scene:
        log(f"sweep cleared files voice={removed_voice} scene={removed_scene}")


def watch() -> int:
    if watcher_alive():
        return 0  # 另一個 watcher 已經做緊
    log(f"watcher start pid={os.getpid()}")
    last_job_at = time.monotonic()
    last_heartbeat = 0.0
    last_sweep = 0.0
    while time.monotonic() - last_job_at < IDLE_EXIT:
        # Heartbeat 最多每 60 秒一次：佢係 space 入面嘅檔，
        # 每次輪詢重寫會令之後每次 build 睇落過期。
        if time.monotonic() - last_heartbeat >= 60:
            heartbeat()
            last_heartbeat = time.monotonic()
        # 清除對話留低舊語音／情景檔畀呢次掃尾（後端刪唔到佢哋）；
        # 第一次即刻行。
        if time.monotonic() - last_sweep >= SWEEP_EVERY:
            last_sweep = time.monotonic()
            try:
                sweep_cleared()
            except Exception:  # noqa: BLE001 - 掃尾唔可以殺死 watcher
                pass
        job = active_job()
        if job is None:
            time.sleep(3)
            continue
        last_job_at = time.monotonic()
        if not job.pop("_slot_current", False):
            write_result(job["jobId"], {"ok": False, "superseded": True, "error": None})
            log(f"job {job['jobId']} superseded, not generated")
            continue
        brief = job.get("sceneBrief") if job.get("kind") == "scene" else None
        run_job(job["jobId"], job["imagePrompt"],
                brief if isinstance(brief, dict) else None)
        cleanup()
    log("watcher idle exit")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--ensure-watcher", action="store_true",
                        help='watcher daemon 未行就啟動佢')
    parser.add_argument("--watch", action="store_true", help='行 watcher daemon')
    parser.add_argument("--job-id", help='直接生成呢個 job（後備轉交）')
    parser.add_argument("--prompt", default="", help='--job-id 用嘅圖片 prompt')
    args = parser.parse_args()
    os.umask(0o022)
    if args.watch:
        return watch()
    if args.ensure_watcher:
        print(json.dumps({"watcher": ensure_watcher()}))
        return 0
    if args.job_id:
        # 先攞運行鎖，先至確保 watcher——唔係 watcher 會同呢個
        # 直接生成撞車，同一張圖生成兩次。
        OUT.mkdir(parents=True, exist_ok=True)
        try:
            (OUT / f"{args.job_id}.running").write_text(
                str(os.getpid()), encoding="utf-8")
        except OSError:
            pass
        # 後備轉交亦留低一個 watcher，
        # 等下次撳掣唔使 agent。
        ensure_watcher()
        if (OUT / f"{args.job_id}.json").exists():
            (OUT / f"{args.job_id}.running").unlink(missing_ok=True)
            print(json.dumps({"ok": True, "already": True}))
            return 0
        job = job_by_id(args.job_id) or {}
        brief = job.get("sceneBrief") if job.get("kind") == "scene" else None
        payload = run_job(args.job_id, args.prompt or job.get("imagePrompt", ""),
                          brief if isinstance(brief, dict) else None)
        print(json.dumps(payload, ensure_ascii=False))
        return 0
    parser.error("--ensure-watcher, --watch or --job-id required")
    return 2


if __name__ == "__main__":
    sys.exit(main())
