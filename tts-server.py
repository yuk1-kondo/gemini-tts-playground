#!/usr/bin/env python3
"""こえノート（Gemini TTS プレイグラウンド）用の簡易サーバー。

- 静的ファイル（index.html など）を配信する
- POST /api/tts {text, voice, model, style} を受けて Gemini TTS API を呼び、
  24kHz モノラル WAV を返す
- POST /api/voices/replicate で Voice Replication（声の複製）
- POST /api/voices/design で声のデザイン（説明文から声を作成）
- GET /api/voices で作成した声（replicated / prompted）の一覧
- GET /api/library で拡張ボイスライブラリ（type=prebuilt の全件、キャッシュつき）
- API キーはこのフォルダの .env（GEMINI_API_KEY=...）か環境変数から読む。
  リクエストのたびに読み直すので、.env を作れば再起動なしで反映される。
"""
import base64
import json
import os
import struct
import sys
import threading
import urllib.parse
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
HOST = "generativelanguage.googleapis.com"
_library_lock = threading.Lock()
_library_cache = {"voices": None}


def read_api_key():
    key = os.environ.get("GEMINI_API_KEY", "").strip()
    if key:
        return key
    env_path = os.path.join(HERE, ".env")
    if os.path.exists(env_path):
        for line in open(env_path, encoding="utf-8"):
            line = line.strip()
            if line.startswith("GEMINI_API_KEY="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def wav_header(data_len: int, rate: int = 24000) -> bytes:
    return struct.pack(
        "<4sI4s4s4sIHHIIHH4sI",
        b"RIFF", 36 + data_len, b"WAVE", b"fmt ", 16, 1, 1,
        rate, rate * 2, 2, 16, b"data", data_len,
    )


def synthesize(text: str, voice: str, model: str, style: str) -> bytes:
    api_key = read_api_key()
    if not api_key:
        raise RuntimeError("APIキーが未設定です。~/gemini-tts-playground/.env に GEMINI_API_KEY=... を書いてください。")
    # Gemini 3.8 TTS は Interactions API で呼ぶ。台本はそのまま渡し、
    # 話し方は speech_metadata の style に分けて渡す（本文に混ぜない）。
    content = {"type": "text", "text": text}
    if style:
        content["annotations"] = [{"type": "speech_metadata", "style": style}]
    body = {
        "model": model,
        "input": [{"type": "user_input", "content": [content]}],
        "response_format": {"type": "audio"},
        "generation_config": {"speech_config": [{"voice": voice}]},
    }
    request = urllib.request.Request(
        f"https://{HOST}/v1beta/interactions",
        data=json.dumps(body).encode("utf-8"),
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=120) as resp:
        payload = json.loads(resp.read().decode("utf-8"))
    audio = [
        part
        for step in payload.get("steps", [])
        if step.get("type", "model_output") == "model_output"
        for part in (step.get("content") or [])
        if part.get("type") == "audio"
    ]
    if not audio:
        raise RuntimeError("音声が返ってきませんでした: " + json.dumps(payload, ensure_ascii=False)[:300])
    data = base64.b64decode(audio[-1]["data"])
    # 3.8 は通常 RIFF ヘッダ付き WAV を返す。無い場合だけ PCM としてヘッダを付ける。
    if data[:4] == b"RIFF":
        return data
    return wav_header(len(data)) + data


def api_request(method: str, path: str, body=None) -> dict:
    api_key = read_api_key()
    if not api_key:
        raise RuntimeError("APIキーが未設定です。~/gemini-tts-playground/.env に GEMINI_API_KEY=... を書いてください。")
    request = urllib.request.Request(
        f"https://{HOST}{path}",
        data=json.dumps(body).encode("utf-8") if body is not None else None,
        headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
        method=method,
    )
    with urllib.request.urlopen(request, timeout=180) as resp:
        return json.loads(resp.read().decode("utf-8"))


def list_voices_by_type(voice_type: str) -> list:
    voices = []
    token = None
    for _ in range(20):
        path = f"/v1beta/voices?type={voice_type}&page_size=100"
        if token:
            path += "&page_token=" + urllib.parse.quote(token)
        payload = api_request("GET", path)
        voices.extend(payload.get("voices", []))
        token = payload.get("next_page_token")
        if not token:
            break
    return voices


def create_replicated_voice(display_name: str, source_b64: str, consent_b64: str) -> dict:
    result = api_request("POST", "/v1beta/voices", {
        "store": True,
        "voice": {
            "model": "gemini-3.8-flash-tts",
            "type": "replicated",
            "display_name": display_name or "My replicated voice",
            "replicated": {
                "source_audio": {"mime_type": "audio/wav", "data": source_b64},
                "consent_audio": {"mime_type": "audio/wav", "data": consent_b64},
            },
        },
    })
    return result


def create_designed_voice(display_name: str, description: str) -> dict:
    # 声のデザイン（type=prompted）。store=True のとき model を入れると
    # INVALID_ARGUMENT になるため、model フィールドは送らない。
    result = api_request("POST", "/v1beta/voices", {
        "store": True,
        "voice": {
            "type": "prompted",
            "display_name": display_name or "Designed voice",
            "prompted": {"input": description},
        },
    })
    return result


def list_my_voices() -> dict:
    """自分で作成した声（replicated / prompted）を種別つきで返す。"""
    voices = []
    for voice_type in ("replicated", "prompted"):
        voices.extend(list_voices_by_type(voice_type))
    return {"voices": voices}


def list_library(lang: str) -> dict:
    """拡張ボイスライブラリ（type=prebuilt 全件）を言語で絞って返す。

    初回だけ全ページを取得してメモリにキャッシュする（2100件規模）。
    """
    with _library_lock:
        if _library_cache["voices"] is None:
            raw = list_voices_by_type("prebuilt")
            fields = ("id", "display_name", "language_code", "region_code",
                      "accent", "persona", "context", "gender", "pitch", "description")
            _library_cache["voices"] = [
                {key: voice.get(key) for key in fields} for voice in raw
            ]
        voices = _library_cache["voices"]
    languages = sorted({v.get("language_code") or "" for v in voices} - {""})
    if lang:
        voices = [v for v in voices if (v.get("language_code") or "").lower().startswith(lang.lower())]
    return {"voices": voices, "total": len(voices), "languages": languages}


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=HERE, **kwargs)

    def send_json(self, status: int, payload: dict):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def fail(self, error: Exception):
        # エラー内容を画面に出して切り分けられるようにする
        detail = str(error)
        if hasattr(error, "read"):
            try:
                detail = error.read().decode("utf-8")[:800]
            except Exception:
                pass
        self.send_json(500, {"error": detail})

    def do_GET(self):
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path == "/api/voices":
            try:
                self.send_json(200, list_my_voices())
            except Exception as error:
                self.fail(error)
            return
        if parsed.path == "/api/library":
            try:
                query = urllib.parse.parse_qs(parsed.query)
                lang = (query.get("lang") or [""])[0]
                self.send_json(200, list_library(lang))
            except Exception as error:
                self.fail(error)
            return
        super().do_GET()

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
            if self.path == "/api/tts":
                text = (data.get("text") or "").strip()
                if not text:
                    raise ValueError("テキストが空です。")
                wav = synthesize(
                    text,
                    (data.get("voice_id") or data.get("voice") or "Kore").strip(),
                    (data.get("model") or "gemini-3.8-flash-tts").strip(),
                    (data.get("style") or "").strip(),
                )
                self.send_response(200)
                self.send_header("Content-Type", "audio/wav")
                self.send_header("Content-Length", str(len(wav)))
                self.end_headers()
                self.wfile.write(wav)
            elif self.path == "/api/voices/replicate":
                source_b64 = (data.get("source_wav_b64") or "").strip()
                consent_b64 = (data.get("consent_wav_b64") or "").strip()
                if not source_b64 or not consent_b64:
                    raise ValueError("参照音声と同意音声の両方が必要です。")
                result = create_replicated_voice(
                    (data.get("display_name") or "").strip(), source_b64, consent_b64
                )
                self.send_json(200, result)
            elif self.path == "/api/voices/design":
                description = (data.get("description") or "").strip()
                if not description:
                    raise ValueError("声の説明文が空です。")
                result = create_designed_voice(
                    (data.get("display_name") or "").strip(), description
                )
                self.send_json(200, result)
            else:
                self.send_error(404)
        except Exception as error:
            self.fail(error)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8770
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
