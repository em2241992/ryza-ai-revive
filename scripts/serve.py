#encoding: utf-8
"""Local static server + LLM/TTS proxy.

Browser pages on 127.0.0.1 cannot call Aliyun/Xiaomi APIs (CORS).
POST /_proxy?u=<https url> forwards the JSON body and Authorization header.

  python scripts/serve.py
  # http://127.0.0.1:8765/
"""
from __future__ import annotations

import ipaddress
import json
import os
import socket
import sys
from functools import partial
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import parse_qs, urlparse
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parent.parent
WEB = ROOT / "web"
PROVIDERS = ROOT / "config" / "providers.json"
LOCAL_MODELS_DIR = ROOT / ".local_models"
MODEL_EXTS = {".litertlm", ".task", ".gguf", ".bin", ".json"}
# 8765 is the documented dev port; RYZA_PORT exists so a test can bind a free
# one instead of fighting a dev server that is already running.
PORT = int(os.environ.get("RYZA_PORT") or 8765)
# Cloudflare (opencode.ai etc.) returns 1010 for the default Python-urllib UA.
UA = "RyzaChat/1.2.23"


def is_loopback_host(host: str) -> bool:
    """True for 127.0.0.0/8, ::1 and `localhost` — and nothing else."""
    h = (host or "").strip().strip("[]").lower()
    if not h:
        return False
    if h == "localhost":
        return True
    try:
        return ipaddress.ip_address(h).is_loopback
    except ValueError:
        return False


def proxy_target_allowed(target: str) -> bool:
    """https anywhere, http only on loopback.

    The https rule exists so an API key never crosses the network in clear.
    A loopback target never crosses the network: the operator is running the
    model on their own machine (Ollama on 127.0.0.1:11434, LM Studio,
    llama.cpp), so refusing it only broke the local-first setup this client is
    built around. Everything that is not loopback still has to be https.
    desktop/main.js and android/.../AssetServer.java carry the same rule.
    """
    parts = urlparse(target)
    if parts.scheme == "https":
        return True
    return parts.scheme == "http" and is_loopback_host(parts.hostname)


class Server(ThreadingHTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def _probe_port(port: int, timeout: float = 0.15) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=timeout):
            return True
    except OSError:
        return False


def _sanitize_model_name(raw_name: str) -> str:
    base = os.path.basename(str(raw_name or "").replace("\\", "/")).strip()
    safe = "".join(ch if (ch.isalnum() or ch in "._-") else "_" for ch in base)
    if not safe or safe in (".", ".."):
        safe = "model.litertlm"
    return safe


def _list_local_models() -> list[dict]:
    if not LOCAL_MODELS_DIR.is_dir():
        return []
    items = []
    for entry in sorted(LOCAL_MODELS_DIR.iterdir(), key=lambda p: p.name.lower()):
        if not entry.is_file():
            continue
        if entry.suffix.lower() not in MODEL_EXTS:
            continue
        items.append({
            "id": entry.name,
            "name": entry.name,
            "path": str(entry),
            "size": entry.stat().st_size,
            "source": "uploaded",
            "context_length": 4096,
        })
    return items


class Handler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

    def do_GET(self):
        parsed = urlparse(self.path)
        path = parsed.path
        if path == "/_proxy":
            self._proxy_get(parsed)
            return
        if path == "/_local_llm/status":
            payload = json.dumps({
                "host": "dev",
                "servers": {
                    "geniex": _probe_port(18181),
                    "genie_service": _probe_port(8910),
                    "litertlm_http": _probe_port(8080),
                },
            }).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
            return
        if path == "/_local_llm/models":
            self._send_json(200, {"object": "list", "data": _list_local_models()})
            return
        if path == "/_local_tts/status":
            self._send_json(200, {
                "sherpaSdkPresent": False,
                "androidTtsReady": False,
                "loadedModelDir": "",
                "loadedArch": "",
                "models": [],
            })
            return
        if path == "/_local_tts/models":
            payload = json.dumps([]).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(payload)
            return
        if path == "/config/providers.json" and PROVIDERS.is_file():
            raw = PROVIDERS.read_bytes()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(raw)
            return
        return SimpleHTTPRequestHandler.do_GET(self)

    def _proxy_get(self, parsed):
        """GET /_proxy?u=<https url> — forwards a GET (Qwen TTS returns
        time-limited OSS audio URLs; the page pulls them through here so
        the blob is same-origin for the lip-sync analyser)."""
        target = (parse_qs(parsed.query).get("u") or [""])[0]
        if not proxy_target_allowed(target):
            self.send_error(400, "proxy target must be https (or http on loopback)")
            return
        try:
            headers = {"User-Agent": UA}
            auth = self.headers.get("Authorization")
            if auth:
                headers["Authorization"] = auth
            apikey = self.headers.get("api-key") or self.headers.get("Api-Key")
            if apikey:
                headers["api-key"] = apikey
            model = self.headers.get("model")
            if model:
                headers["model"] = model
            req = Request(target, headers=headers, method="GET")
            with urlopen(req, timeout=120) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.headers.get("Content-Type") or "application/octet-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except HTTPError as e:
            data = e.read() if e.fp else str(e).encode("utf-8")
            self.send_response(e.code)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (URLError, TimeoutError, OSError) as e:
            msg = json.dumps({"error": {"message": str(e)}}).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Authorization, Content-Type, api-key, model")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.end_headers()

    def _send_json(self, status: int, obj: dict):
        payload = json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def _local_upload(self, parsed):
        name = (parse_qs(parsed.query).get("name") or ["model.litertlm"])[0]
        safe = _sanitize_model_name(name)
        LOCAL_MODELS_DIR.mkdir(parents=True, exist_ok=True)
        dest = LOCAL_MODELS_DIR / safe
        total = int(self.headers.get("Content-Length") or 0)
        remaining = total
        written = 0
        with open(dest, "wb") as fh:
            while remaining > 0:
                chunk = self.rfile.read(min(65536, remaining))
                if not chunk:
                    break
                fh.write(chunk)
                written += len(chunk)
                remaining -= len(chunk)
        self._send_json(200, {
            "ok": True,
            "id": safe,
            "name": safe,
            "path": str(dest),
            "size": written,
        })

    def _local_delete(self, body: bytes):
        try:
            req = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            self._send_json(400, {"error": {"message": "invalid json"}})
            return
        raw_name = str(req.get("name") or "").strip()
        if not raw_name:
            self._send_json(400, {"error": {"message": "missing model name"}})
            return
        safe = _sanitize_model_name(raw_name)
        if LOCAL_MODELS_DIR.is_dir():
            target = (LOCAL_MODELS_DIR / safe).resolve()
            root = LOCAL_MODELS_DIR.resolve()
            if target.parent == root and target.is_file():
                target.unlink()
        self._send_json(200, {"ok": True})

    def _local_warmup(self, body: bytes):
        import time
        t0 = time.monotonic()
        try:
            req = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            req = {}
        base_url = str(req.get("baseUrl") or "").strip()
        model_path = str(req.get("modelPath") or "").strip()
        if base_url:
            if not proxy_target_allowed(base_url):
                self._send_json(400, {"error": {"message": "proxy target must be https (or http on loopback)"}})
                return
            endpoint = base_url.rstrip("/") + "/chat/completions"
            prefill = str(req.get("prefillPrompt") or "")
            msgs = [{"role": "system", "content": prefill}, {"role": "user", "content": "ok"}] if prefill else [{"role": "user", "content": "ping"}]
            payload = json.dumps({
                "model": req.get("model") or "local-model",
                "messages": msgs,
                "max_tokens": 1,
                "temperature": 0,
            }).encode("utf-8")
            try:
                up_req = Request(endpoint, data=payload, headers={"Content-Type": "application/json", "User-Agent": UA}, method="POST")
                with urlopen(up_req, timeout=45):
                    pass
                ms = int((time.monotonic() - t0) * 1000)
                self._send_json(200, {"ok": True, "totalMs": ms, "prefilled": bool(prefill)})
                return
            except Exception as e:
                self._send_json(502, {"error": {"message": str(e)}})
                return
        if model_path and os.path.isfile(model_path):
            ms = int((time.monotonic() - t0) * 1000)
            self._send_json(200, {"ok": True, "totalMs": ms, "detail": "model file verified on disk"})
            return
        self._send_json(200, {"ok": True, "totalMs": int((time.monotonic() - t0) * 1000)})

    def _local_validate(self, body: bytes):
        try:
            req = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            req = {}
        raw_path = str(req.get("path") or "").strip()
        if not raw_path:
            self._send_json(200, {"ok": True, "valid": False, "detail": "No bundle path specified"})
            return
        from pathlib import Path as _P
        p = _P(raw_path)
        target_dir = p if p.is_dir() else p.parent
        if not target_dir.is_dir():
            self._send_json(200, {"ok": True, "valid": False, "detail": f"Directory does not exist: {raw_path}"})
            return
        cfg_file = p if (p.is_file() and p.name.lower() == "genie_config.json") else (target_dir / "genie_config.json")
        has_config = False
        if cfg_file.is_file():
            try:
                json.loads(cfg_file.read_text(encoding="utf-8"))
                has_config = True
            except Exception:
                has_config = False
        ctx_count = 0
        has_tok = False
        for item in target_dir.iterdir():
            if not item.is_file():
                continue
            low = item.name.lower()
            if low.endswith((".bin", ".ctx", ".litertlm")):
                ctx_count += 1
            if "tokenizer" in low and low.endswith((".json", ".model")):
                has_tok = True
        valid = bool(has_config and ctx_count > 0)
        detail = f"Ready ({ctx_count} context file(s))" if valid else "Missing genie_config.json or context .bin"
        self._send_json(200, {
            "ok": True,
            "valid": valid,
            "hasConfig": has_config,
            "contextCount": ctx_count,
            "hasTokenizer": has_tok,
            "detail": detail,
        })

    def _local_tts_speak(self, body: bytes):
        try:
            req = json.loads(body.decode("utf-8") or "{}")
        except Exception:
            req = {}
        prov = str(req.get("provider") or "")
        text = str(req.get("text") or "").strip()
        if not text:
            self._send_json(400, {"error": {"message": "Empty TTS text"}})
            return
        if prov != "local_clone":
            self._send_json(503, {"error": {"message": f"{prov or 'local'} TTS requires the Android APK host"}})
            return
        base = str(req.get("baseUrl") or "http://127.0.0.1:8880/v1").strip().rstrip("/")
        if not proxy_target_allowed(base):
            self._send_json(400, {"error": {"message": "Local clone URL must be loopback or https"}})
            return
        fmt = str(req.get("format") or "openai").lower()
        model = str(req.get("model") or "kokoro")
        voice = str(req.get("voice") or "af_bella")
        if fmt == "f5_cosy":
            target = base
            payload = json.dumps({"text": text, "voice": voice, "ref_text": str(req.get("refText") or "")}).encode("utf-8")
        else:
            target = base if base.endswith("/audio/speech") else (base + "/audio/speech")
            payload = json.dumps({"model": model, "input": text, "voice": voice, "response_format": "wav"}).encode("utf-8")
        headers = {"Content-Type": "application/json", "User-Agent": UA}
        key = str(req.get("apiKey") or "").strip()
        if key:
            headers["Authorization"] = "Bearer " + key
        try:
            up_req = Request(target, data=payload, headers=headers, method="POST")
            with urlopen(up_req, timeout=120) as resp:
                data = resp.read()
                self.send_response(resp.status)
                self.send_header("Content-Type", resp.headers.get("Content-Type") or "audio/wav")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except Exception as e:
            self._send_json(502, {"error": {"message": str(e)}})

    def do_POST(self):
        parsed = urlparse(self.path)
        if parsed.path == "/_local_llm/upload":
            self._local_upload(parsed)
            return
        if parsed.path == "/_local_llm/unload":
            self._send_json(200, {"ok": True})
            return
        if parsed.path == "/_local_llm/cancel":
            self._send_json(200, {"ok": True})
            return
        if parsed.path == "/_local_llm/validate":
            n = int(self.headers.get("Content-Length") or 0)
            self._local_validate(self.rfile.read(n) if n else b"{}")
            return
        if parsed.path == "/_local_llm/delete":
            n = int(self.headers.get("Content-Length") or 0)
            self._local_delete(self.rfile.read(n) if n else b"{}")
            return
        if parsed.path == "/_local_llm/warmup":
            n = int(self.headers.get("Content-Length") or 0)
            self._local_warmup(self.rfile.read(n) if n else b"{}")
            return
        if parsed.path == "/_local_tts/unload":
            self._send_json(200, {"ok": True})
            return
        if parsed.path == "/_local_tts/speak":
            n = int(self.headers.get("Content-Length") or 0)
            self._local_tts_speak(self.rfile.read(n) if n else b"{}")
            return
        if parsed.path != "/_proxy":
            self.send_error(404, "use POST /_proxy")
            return
        target = (parse_qs(parsed.query).get("u") or [""])[0]
        if not proxy_target_allowed(target):
            self.send_error(400, "proxy target must be https (or http on loopback)")
            return
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        headers = {
            "Content-Type": self.headers.get("Content-Type") or "application/json",
            "User-Agent": UA,
        }
        auth = self.headers.get("Authorization")
        if auth:
            headers["Authorization"] = auth
        apikey = self.headers.get("api-key") or self.headers.get("Api-Key")
        if apikey:
            headers["api-key"] = apikey
        # The CURRENT Fish Audio API names its engine in a `model` HEADER (the
        # older surface named it in the body). A proxy that forwarded only
        # Authorization dropped it, so Fish fell back to a paid engine and
        # answered 402 "Insufficient API credit" — the whole reason TTS through
        # the packaged hosts could never work on that surface. Forward it.
        model = self.headers.get("model")
        if model:
            headers["model"] = model
        req = Request(target, data=body, headers=headers, method="POST")
        try:
            with urlopen(req, timeout=180) as resp:
                data = resp.read()
                self.send_response(resp.status)
                ctype = resp.headers.get("Content-Type") or "application/json"
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
        except HTTPError as e:
            data = e.read() if e.fp else (str(e).encode("utf-8"))
            self.send_response(e.code)
            self.send_header("Content-Type", e.headers.get("Content-Type") or "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except (URLError, TimeoutError, OSError) as e:
            msg = json.dumps({"error": {"message": str(e)}}).encode("utf-8")
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)


def main():
    os.chdir(WEB)
    httpd = Server(("127.0.0.1", PORT), partial(Handler, directory=str(WEB)))
    print("Ryza chat  http://127.0.0.1:%d/  (static + LLM proxy)" % PORT, flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
        httpd.shutdown()


if __name__ == "__main__":
    main()
