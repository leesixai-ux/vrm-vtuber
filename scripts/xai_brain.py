#!/usr/bin/env python3
"""xAI（SuperGrok OAuth）chat 客戶端，係 muse-talk space 嘅個腦。

用戶喺 2026-12-24 批准用 xAI OAuth（「用 xAI OAuth 做 space 個腦」）：
回覆而家嚟自佢 SuperGrok 訂閱入面嘅 grok-4.20-0309-non-reasoning
（實測約 0.85 秒；grok-4.3 要約 5.4 秒），由 scripts/fast-reply.py
直接叫（scripts/scene-gen.py 寫情景圖 prompt 都係）——唔經 Muse
agent turn，亦唔消耗 Muse 額度。Experiential Labs
glm-5.3-flash-uncensored 保留做 xAI 失敗或者拒絕時嘅後備；
後備邏輯喺呼叫方，唔喺呢度。

Token 存喺 $XAI_TOKEN_FILE（預設 ~/.xai-oauth/tokens.json，mode 600，
由 OAuth device-code 批准流程寫入）。數值永遠唔入呢份 code、任何 log
或者錯誤訊息：錯誤只帶種類同 HTTP 狀態碼。Access token 有效期 6 小時
（expires_in 21600）；就嚟到期（或者呼叫收到 401）嗰陣，refresh token
會去 https://auth.x.ai/oauth2/token 換新——refresh token 每次用都會
輪換，所以換 token 嗰陣要攞獨佔檔案鎖，入鎖之後再重讀一次
（fast-reply 同情景 watcher 可能撞埋一齊），新 token 組合用原子方式
寫返去（同目錄臨時檔、mode 600、os.replace），並保留 refresh 回應
冇畀嘅欄位。

VM 出街經環境入面嘅 proxy；有 $SSL_CERT_FILE 嗰陣，TLS 信任嗰個
egress CA bundle。Proxy 數值永遠唔寫 log（urllib 錯誤可能夾帶埋，
所以會包做 XaiError，只留例外類型名）。

只用 Python 標準庫。
"""
import fcntl
import json
import os
import ssl
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

HOME = os.path.expanduser("~")
TOKEN_FILE = Path(os.environ.get(
    "XAI_TOKEN_FILE", f"{HOME}/.xai-oauth/tokens.json"))
# SuperGrok device-code 流程嘅公開 OAuth client id（唔係秘密；
# TOKEN_FILE 入面嘅 token 先係秘密，除咗做 Authorization header／
# refresh 表單欄位之外，永遠唔離開嗰個檔）。
CLIENT_ID = os.environ.get("XAI_OAUTH_CLIENT_ID", "")
CHAT_URL = "https://api.x.ai/v1/chat/completions"
TOKEN_URL = "https://auth.x.ai/oauth2/token"
MODEL = "grok-4.20-0309-non-reasoning"
CA_BUNDLE = os.environ.get("SSL_CERT_FILE", "")
# 到期前少少就 refresh，等呼叫唔會用住就死嘅 token 開始。
EXPIRY_MARGIN = 120  # 秒


class XaiError(Exception):
    """xAI 呼叫失敗；str() 只係種類／狀態碼，永遠唔係憑證。"""


def _opener() -> urllib.request.OpenerDirector:
    if os.path.exists(CA_BUNDLE):
        context = ssl.create_default_context(cafile=CA_BUNDLE)
    else:
        context = ssl.create_default_context()
    return urllib.request.build_opener(
        urllib.request.ProxyHandler(urllib.request.getproxies()),
        urllib.request.HTTPSHandler(context=context),
    )


def _post(url: str, body: bytes, headers: dict, timeout: float) -> dict:
    request = urllib.request.Request(url, data=body, headers=headers, method="POST")
    try:
        with _opener().open(request, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # 只留狀態碼：回應 body 永遠唔拋出嚟（可能回顯請求資料）。
        raise XaiError(f"http_{exc.code}") from None
    except Exception as exc:  # URLError 等可能夾帶 proxy URL
        raise XaiError(f"network_{type(exc).__name__}") from None


def _load_tokens() -> dict:
    try:
        tokens = json.loads(TOKEN_FILE.read_text(encoding="utf-8"))
    except Exception:
        raise XaiError("token_file_unreadable") from None
    if not isinstance(tokens, dict) or not tokens.get("access_token"):
        raise XaiError("token_file_unreadable")
    return tokens


def _expiring(tokens: dict) -> bool:
    obtained = tokens.get("obtained_at")
    expires_in = tokens.get("expires_in")
    if not isinstance(obtained, (int, float)) or not isinstance(expires_in, (int, float)):
        return True  # 唔知幾耐：refresh 好過估
    return time.time() >= obtained + expires_in - EXPIRY_MARGIN


def _save_tokens(tokens: dict) -> None:
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(TOKEN_FILE.parent), prefix=".tokens-", suffix=".tmp")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(tokens, fh)
            fh.write("\n")
        os.replace(tmp, TOKEN_FILE)
        os.chmod(TOKEN_FILE, 0o600)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise XaiError("token_save_failed") from None


def _refresh_locked(force: bool, timeout: float, seen_access: object = None) -> str:
    """喺鎖入面有需要先 refresh；回傳一個用得嘅 access token。

    Token 檔會喺鎖入面重讀：等鎖嗰陣可能已經有另一個 process
    refresh 咗（兼輪換咗 refresh token），咁就用佢個新 access
    token，唔好再換第二次、燒咗已輪換嘅 refresh token。用 force
    （啱啱收到 401）嗰陣，就算存住嘅 token 睇落未到期都要 refresh
    ——除非存住嘅 access token 已經唔同咗呼叫方讀到嗰個，呼叫方
    只會為佢實際用過嗰個 token 傳 force 嚟示意……重讀一樣處理到：
    已變更又未到期嘅 token 會原樣回傳。
    """
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    lock_path = TOKEN_FILE.parent / "tokens.lock"
    with open(lock_path, "a+", encoding="utf-8") as lock:
        os.chmod(lock_path, 0o600)
        fcntl.flock(lock, fcntl.LOCK_EX)
        tokens = _load_tokens()
        if not force and not _expiring(tokens):
            return str(tokens["access_token"])
        if force and not _expiring(tokens) and seen_access != tokens.get("access_token"):
            # 已經有人 refresh 過咗收到 401 嗰個 token。
            return str(tokens["access_token"])
        refresh_token = tokens.get("refresh_token")
        if not refresh_token:
            raise XaiError("no_refresh_token")
        form = urllib.parse.urlencode({
            "grant_type": "refresh_token",
            "client_id": CLIENT_ID,
            "refresh_token": refresh_token,
        }).encode("utf-8")
        fresh = _post(TOKEN_URL, form,
                      {"Content-Type": "application/x-www-form-urlencoded"}, timeout)
        if not isinstance(fresh, dict) or not fresh.get("access_token"):
            raise XaiError("refresh_no_access_token")
        merged = dict(tokens)
        merged.update(fresh)
        merged["obtained_at"] = int(time.time())
        _save_tokens(merged)
        return str(merged["access_token"])



def _access_token(force_refresh: bool = False, timeout: float = 20.0) -> str:
    tokens = _load_tokens()
    if not force_refresh and not _expiring(tokens):
        return str(tokens["access_token"])
    return _refresh_locked(force_refresh, timeout, tokens.get("access_token"))


def chat(messages: list[dict], max_tokens: int = 1000, temperature: float = 0.8,
         timeout: float = 20.0, model: str = MODEL) -> str:
    """一次 chat completion；回傳回覆內容，失敗就拋 XaiError。

    401（token 喺 server 嗰邊被撤銷／到期）會觸發一次強制 refresh
    同一次重試；其他失敗一律拋出，等呼叫方後備去 Experiential Labs。
    """
    payload = json.dumps({
        "model": model,
        "messages": messages,
        "max_tokens": max_tokens,
        "temperature": temperature,
    }, ensure_ascii=False).encode("utf-8")
    for attempt in (0, 1):
        token = _access_token(force_refresh=attempt == 1, timeout=timeout)
        try:
            result = _post(CHAT_URL, payload, {
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            }, timeout)
            break
        except XaiError as exc:
            if str(exc) == "http_401" and attempt == 0:
                continue
            raise
    try:
        content = result["choices"][0]["message"]["content"]
    except Exception:
        raise XaiError("bad_response_shape") from None
    if not isinstance(content, str) or not content.strip():
        raise XaiError("empty_content")
    return content
