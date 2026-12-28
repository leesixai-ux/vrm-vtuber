#!/usr/bin/env python3
"""用 Wonder Woman 把聲講一則回覆，逐句並行合成（2026-12-27
用戶：「語音回應好慢」——量度：腦 2.3–4.6s、成段合成連
agent relay 4.0–5.7s、client polling 再等最多 1.5s）。

主聲 Fish Audio（model s2.1-pro-free），經已連接嘅
custom.fish-audio connector helper 合成，key 留喺 Secure Vault、
以 surrogate 形式去到 helper，永遠唔入呢個 script／log。聲模
係用戶俾嘅 WW 原聲 clone 私人聲模（reference id 由
環境變數 FISH_REFERENCE_ID 提供，唔入 repo）。

回覆喺 server 切成句子（segments），呢度用 thread pool 並行
合成每一句，邊句好邊句落檔：shared/voice/turn-<id>-s<i>.wav，
manifest turn-<id>.json 一開波就寫（state synthesizing），
每句完成即更新（engine、synthMs），頁面 300ms poll 首句、
好就播、其餘排隊。manifest 帶 relayMs（排隊到 script 起動）
同每句 synthMs，邊段慢一目了然。

情緒標籤：回覆情緒轉 Fish S2 語氣標籤加喺句首，速度用
[slow]/[fast] 標籤（s2.1-pro-free 唔收 prosody.speed）。
Fish 失敗嗰句跌 Muse TTS 後備（WW 語氣庫中文女聲變體）；
兩者都失敗嗰句標 error，頁面用瀏覽器聲補嗰句，唔會靜。

入參三種（唔 log 回覆文字或者憑證）：
  --stdin-json          stdin 讀 {"turn","emotion","segments","queuedAtMs"}
                        （privileged handler 直接 spawn 用呢個）
  --payload-b64 <b64>   同一 JSON base64（agent relay 後備路徑用）
  --turn N --emotion E --text "..."   手動測試，呢度自己切句
  --setup               只檢查 helper 同 tts，唔合成
"""
import argparse
import base64
import json
import os
import re
import struct
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

HOME = Path.home()
SPACE = Path(__file__).resolve().parent.parent
OUT = SPACE / "shared" / "voice"
FISH_HELPER = Path(os.environ.get("FISH_TTS_HELPER", "fish_tts.py"))
TTS = Path(os.environ.get("MUSE_TTS_BIN", "tts"))
REFERENCE_ID = os.environ.get("FISH_REFERENCE_ID", "")
MODEL = "s2.1-pro-free"
KEEP_SECONDS = 24 * 60 * 60
SEG_TIMEOUT = 35  # 每句每引擎上限；逾時跌後備，唔好拖成段
MAX_PARALLEL = 3

FISH_TONES = {
    "happy": {"tags": "[happy][fast]", "temperature": 0.82},
    "angry": {"tags": "[angry][fast]", "temperature": 0.9},
    "sad": {"tags": "[sad][slow]", "temperature": 0.62},
    "relaxed": {"tags": "[calm][soft][slow]", "temperature": 0.65},
    "surprised": {"tags": "[surprised][fast]", "temperature": 0.9},
    "neutral": {"tags": "", "temperature": 0.7},
}
MUSE_TONES = {
    "happy": {"voice": "avocado_v2:MAI_01_zh_cn_2dcea7d1", "speed": 104},
    "angry": {"voice": "avocado_v2:vd_c8_zh_cn_0ab7a131d001", "speed": 110},
    "sad": {"voice": "avocado_v2:vd_c8_zh_cn_a19351c1ad4b", "speed": 86},
    "relaxed": {"voice": "avocado_v2:vd_c8_zh_cn_a19351c1ad4b", "speed": 90},
    "surprised": {"voice": "avocado_v2:vd_c8_zh_cn_e22f676de729", "speed": 112},
    "neutral": {"voice": "avocado_v2:vd_c8_zh_cn_0ab7a131d001", "speed": 98},
}


def write_atomic(path: Path, data: bytes) -> None:
    tmp = path.with_name(f".{path.name}.{threading.get_ident()}.part")
    tmp.write_bytes(data)
    os.replace(tmp, path)


def split_segments(text: str) -> list[str]:
    """手動測試用嘅切句；正式路徑 server 切好先傳入。"""
    parts = re.findall(r"[^。！？!?…；;\n]+[。！？!?…；;]?", text)
    segments: list[str] = []
    for part in parts:
        piece = part.strip()
        if not piece:
            continue
        if segments and len(piece) < 6:
            segments[-1] += piece
        else:
            segments.append(piece)
    if len(segments) > 6:
        segments = segments[:5] + ["".join(segments[5:])]
    return segments or [text.strip()]


def remove_old() -> None:
    now = time.time()
    try:
        paths = list(OUT.glob("turn-*"))
    except OSError:
        return
    for path in paths:
        try:
            if now - path.stat().st_mtime > KEEP_SECONDS:
                path.unlink()
        except OSError:
            pass


def normalize_wav(audio: bytes) -> bytes:
    """修正 Fish 串流 WAV 嘅佔位尺寸（接近 4GB 假數），
    部分瀏覽器（尤其 iPhone Safari）會解唔到。"""
    if len(audio) < 44 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        raise RuntimeError("fish returned a non-WAVE file")
    buf = bytearray(audio)
    struct.pack_into("<I", buf, 4, len(buf) - 8)
    offset = 12
    while offset + 8 <= len(buf):
        chunk = bytes(buf[offset:offset + 4])
        size = struct.unpack_from("<I", buf, offset + 4)[0]
        if chunk == b"data":
            struct.pack_into("<I", buf, offset + 4, len(buf) - offset - 8)
            return bytes(buf)
        if size > len(buf) - offset - 8:
            break
        offset += 8 + size + (size % 2)
    raise RuntimeError("fish WAVE has no data chunk")


def synth_fish(emotion: str, text: str, out_path: Path) -> dict:
    tone = FISH_TONES.get(emotion, FISH_TONES["neutral"])
    tag = tone["tags"]
    spoken = f"{tag} {text}" if tag else text
    tmp = out_path.with_name(f".{out_path.name}.fish.part.wav")
    tmp.unlink(missing_ok=True)
    proc = subprocess.run(
        [sys.executable, str(FISH_HELPER), "--text", spoken,
         "--output", str(tmp), "--reference-id", REFERENCE_ID,
         "--model", MODEL, "--format", "wav",
         "--temperature", str(tone["temperature"])],
        capture_output=True, text=True, timeout=SEG_TIMEOUT,
        env={**os.environ, "HOME": str(HOME)}, cwd=HOME)
    if proc.returncode != 0:
        detail = proc.stdout.strip()[:200]
        raise RuntimeError(f"fish helper exit {proc.returncode} {detail}")
    audio = tmp.read_bytes()
    tmp.unlink(missing_ok=True)
    if len(audio) < 1000:
        raise RuntimeError("fish returned a tiny file")
    audio = normalize_wav(audio)
    write_atomic(out_path, audio)
    return {"bytes": len(audio), "tag": tag}


def synth_muse(emotion: str, text: str, out_path: Path) -> dict:
    tone = MUSE_TONES.get(emotion, MUSE_TONES["neutral"])
    tmp = out_path.with_name(f".{out_path.name}.muse.part.wav")
    tmp.unlink(missing_ok=True)
    proc = subprocess.run(
        [str(TTS), "speak", "--voice", tone["voice"],
         "--speed", str(tone["speed"]), "--language", "zh",
         "--format", "wav", "--text-stdin", "--output", str(tmp),
         "--timeout-secs", "30"],
        input=text, capture_output=True, text=True, timeout=SEG_TIMEOUT,
        env={**os.environ, "HOME": str(HOME)}, cwd=HOME)
    if proc.returncode != 0:
        raise RuntimeError(f"tts exit {proc.returncode}")
    audio = tmp.read_bytes()
    if len(audio) < 1000 or audio[:4] != b"RIFF" or audio[8:12] != b"WAVE":
        tmp.unlink(missing_ok=True)
        raise RuntimeError("tts returned a non-WAVE or tiny file")
    voice = ""
    try:
        voice = str(json.loads(proc.stdout).get("voice", ""))
    except ValueError:
        pass
    if voice and voice != tone["voice"]:
        tmp.unlink(missing_ok=True)
        raise RuntimeError(f"tts substituted voice {voice}")
    os.replace(tmp, out_path)
    return {"bytes": len(audio), "tag": ""}


class Manifest:
    """turn-<id>.json：開波即寫、每句完成即更新，頁面 poll 呢個
    知道邊句好、邊句 error、同每段用咗幾耐。"""

    def __init__(self, turn: int, emotion: str, total: int,
                 queued_at_ms: float | None) -> None:
        self.path = OUT / f"turn-{turn}.json"
        self.lock = threading.Lock()
        self.started_ms = time.time() * 1000
        self.body = {
            "state": "synthesizing",
            "engine": "",
            "emotion": emotion,
            "total": total,
            "startedAtMs": round(self.started_ms),
            "relayMs": (round(self.started_ms - queued_at_ms)
                        if queued_at_ms else None),
            "segments": [{"index": i, "state": "pending", "engine": "",
                          "synthMs": None, "bytes": 0}
                         for i in range(total)],
            "at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        }
        self.flush()

    def flush(self) -> None:
        OUT.mkdir(parents=True, exist_ok=True)
        self.body["at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        write_atomic(self.path,
                     json.dumps(self.body, ensure_ascii=False).encode())

    def segment_done(self, index: int, state: str, engine: str,
                     synth_ms: int, size: int) -> None:
        with self.lock:
            seg = self.body["segments"][index]
            seg.update({"state": state, "engine": engine,
                        "synthMs": synth_ms, "bytes": size})
            if index == 0 and engine:
                self.body["engine"] = engine
            states = [s["state"] for s in self.body["segments"]]
            if all(s == "error" for s in states):
                self.body["state"] = "error"
            elif all(s != "pending" for s in states):
                self.body["state"] = "ready"
            self.flush()


def synth_segment(turn: int, emotion: str, index: int, text: str,
                  manifest: Manifest) -> dict:
    began = time.monotonic()
    out_path = OUT / f"turn-{turn}-s{index}.wav"
    errors = []
    for engine, synth in (("fish-audio", synth_fish),
                          ("muse-tts", synth_muse)):
        try:
            report = synth(emotion, text, out_path)
        except Exception as exc:
            errors.append(f"{engine}: {type(exc).__name__}: {exc}"[:300])
            continue
        synth_ms = round((time.monotonic() - began) * 1000)
        manifest.segment_done(index, "ready", engine, synth_ms,
                              report["bytes"])
        return {"index": index, "ok": True, "engine": engine,
                "synthMs": synth_ms, "bytes": report["bytes"],
                "errors": errors}
    synth_ms = round((time.monotonic() - began) * 1000)
    manifest.segment_done(index, "error", "", synth_ms, 0)
    return {"index": index, "ok": False, "engine": "",
            "synthMs": synth_ms, "bytes": 0, "errors": errors}


def run(payload: dict) -> int:
    turn = int(payload["turn"])
    emotion = str(payload.get("emotion") or "neutral")
    if emotion not in FISH_TONES:
        emotion = "neutral"
    raw_segments = payload.get("segments") or []
    segments = []
    for piece in raw_segments:
        # 清走 LLM 自己寫嘅 [..] 標籤，免讀出標籤文字。
        cleaned = re.sub(r"\[[A-Za-z][A-Za-z ]*\]", "", str(piece)).strip()
        if cleaned:
            segments.append(cleaned)
    if not segments:
        sys.exit("segments 空")
    queued_at_ms = payload.get("queuedAtMs")
    OUT.mkdir(parents=True, exist_ok=True)
    began = time.monotonic()
    manifest = Manifest(turn, emotion, len(segments),
                        float(queued_at_ms) if queued_at_ms else None)
    with ThreadPoolExecutor(max_workers=min(MAX_PARALLEL,
                                            len(segments))) as pool:
        results = list(pool.map(
            lambda pair: synth_segment(turn, emotion, pair[0], pair[1],
                                       manifest),
            enumerate(segments)))
    ok = any(r["ok"] for r in results)
    print(json.dumps({
        "ok": ok, "turn": turn, "emotion": emotion,
        "relayMs": manifest.body["relayMs"],
        "segments": results,
        "totalSec": round(time.monotonic() - began, 2),
    }, ensure_ascii=False))
    remove_old()
    return 0 if ok else 1


def ensure_scene_watcher() -> None:
    """順手確保情景圖 watcher 在生（同 Open LLM VTuber fast-reply
    一樣）：每則回覆都叫一次，界王撳「生成情景」嗰陣 watcher
    通常已經行緊，撳掣完全唔消耗 agent turn／Muse 額度。
    Fire-and-forget，失敗唔影響把聲。"""
    try:
        subprocess.Popen(
            [sys.executable,
             str(Path(__file__).resolve().parent / "scene-gen.py"),
             "--ensure-watcher"],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            stdin=subprocess.DEVNULL, start_new_session=True)
    except Exception:
        pass


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--setup", action="store_true",
                        help="只檢查 Fish helper 同 Muse tts，唔合成")
    parser.add_argument("--stdin-json", action="store_true")
    parser.add_argument("--payload-b64", default="")
    parser.add_argument("--turn", type=int)
    parser.add_argument("--emotion", default="neutral",
                        choices=sorted(FISH_TONES))
    parser.add_argument("--text", default="")
    args = parser.parse_args()
    os.umask(0o022)
    if not args.setup:
        ensure_scene_watcher()

    if args.setup:
        ok = FISH_HELPER.exists() and TTS.exists()
        print(json.dumps({"ok": ok, "referenceId": REFERENCE_ID,
                          "model": MODEL, "fishHelper": FISH_HELPER.exists(),
                          "museTts": TTS.exists(),
                          "tags": {k: v["tags"]
                                   for k, v in FISH_TONES.items()}},
                         ensure_ascii=False))
        return 0 if ok else 1
    if args.stdin_json:
        return run(json.loads(sys.stdin.read()))
    if args.payload_b64:
        return run(json.loads(base64.b64decode(args.payload_b64)))
    if args.turn is None or not args.text.strip():
        sys.exit("--turn 同 --text 要指定（或者 --stdin-json／--payload-b64）")
    return run({"turn": args.turn, "emotion": args.emotion,
                "segments": split_segments(args.text),
                "queuedAtMs": time.time() * 1000})


if __name__ == "__main__":
    sys.exit(main())
