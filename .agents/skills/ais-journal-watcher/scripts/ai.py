"""Provider-agnostic GenAI layer. Every AI feature calls chat()/stream() with a *feature name* ("ask", "explain", ...); which
provider and model answers is a setting in ai.json (features), not code, so Claude, OpenAI, Gemini, OpenRouter or a local
Ollama model can be swapped per feature.

    import ai
    r = ai.chat("ask", [{"role": "user", "content": "..."}], system="...")        # -> Result(.text .usage .cost .sources ...)
    for kind, v in ai.stream("explain", messages, system="...", cache=True):       # ("text", delta) ... ("done", Result)
        ...
    vecs = ai.embed(["a passage", ...])                 # float32 (n, d), L2-normalised; kind="query" for questions
    ai.config()  ai.save_config({...})  ai.usage_summary()  ai.usage_log()  ai.test("openai", "gpt-...")

A message's content is a string or a list of parts: {"type":"text","text"}, {"type":"image","media_type","data"(base64)},
{"type":"pdf","path"} (sent natively to Claude; for other providers the paper's extracted text is sent instead).
A text part may also carry "cache": True: a long text that is the same from one request to the next and comes first (the paper in whole-paper Ask). With
ai.json -> ask.keep_paper on, Claude is asked to keep everything up to and including it for five minutes (a prompt-cache breakpoint: writing it costs 1.25 x
the input price, reading it back about 0.1 x); every other provider gets it as plain text, and with the setting off Claude does too.
Options: web_search=True (the provider searches the web; sources come back in Result.sources), cache=True (identical
requests are answered from state/ai_cache/ and cost nothing; a PDF counts by its content, so the same paper in another place is the same request; fresh=True skips the cache), override={"provider","model"}.

Two adapters: `anthropic` (the SDK, same call style as pipeline.py) and `openai_compat` (plain HTTPS with urllib, so no
extra dependency). Every call is appended to state/ai_usage.jsonl (a paid embedding call too, as feature "embed"). Keys come from .env (never from ai.json).
Settings that guard spending and privacy: ai.json -> budget.monthly_usd (a new paid call is refused once the month's spend reaches it; an answer already saved
and a free model on this computer are not; budget_check() compares a large job's estimate with what is left), privacy.local_only.
"""
import base64
import hashlib
import json
import os
import re
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import activity as act  # noqa: E402
import download as dl  # noqa: E402
import keychain  # noqa: E402
import prices as pricing  # noqa: E402

BASE, STATE = dl.BASE, dl.STATE
CONFIG = os.path.join(BASE, "ai.json")
LEDGER = os.path.join(STATE, "ai_usage.jsonl")
MODELS = os.path.join(dl.LOCAL, "models")       # local embedding models are cached here (survives reboots)
CACHE = os.path.join(dl.STATE, "ai_cache")      # answers to identical requests (regenerable; shared with the other computers that use the data folder, so an answer paid for once is free on all of them)
FULL_TEXT_LIMIT = 450_000                    # characters of a paper sent as text to providers without native PDF input
# What a PDF counts as when only the size of its file is known, as (low, likely, high). These are reasoned from how PDFs are usually made, not measured on a
# collection of real papers: a file's size says only roughly how many pages it has, which is why the estimate that rests on them is shown as a range.
PDF_PAGE_BYTES = (120_000, 45_000, 15_000)   # bytes of file per page: a scan or a paper full of figures, a typical publisher's PDF, a plainly typeset preprint
PDF_PAGE_TEXT = (2_500, 4_000, 5_500)        # characters of text on a page
PDF_PAGE_IMAGE = 5_000                       # a provider that is sent the PDF itself (Claude) also reads each page as an image: about 1,500 tokens, in characters
PDF_MIN_CHARS = 30_000                       # the likely and the high figure are never below this (the floor the summaries estimate always had)

_lock = threading.Lock()
_clients = {}
_local = {}


class AIError(Exception):
    """A problem the user can act on (missing key, provider down...): shown as-is in the UI. `status` is the provider's HTTP status when it answered with one (None otherwise)."""

    def __init__(self, message="", status=None):
        super().__init__(message)
        self.status = status


# HTTP answers that asking again cannot change: the request itself, the key, the account's credit or the model was refused (400 bad request, 401/403 key, 402 no credit,
# 404 no such model or no endpoint for these parameters, 405, 413 too large, 415, 422 not processable). 408, 409, 425, 429 and every 5xx are worth asking again.
NOT_RETRYABLE = frozenset({400, 401, 402, 403, 404, 405, 413, 415, 422})


def retryable(e):
    """Whether asking again later in the same job can help: not for Blocked (nothing was sent), Declined (a refusal is final) or an answer in NOT_RETRYABLE."""
    return not isinstance(e, (Blocked, Declined)) and getattr(e, "status", None) not in NOT_RETRYABLE


_NO_STRUCTURE = re.compile(r"response_format|structured[ _-]?outputs?|json[ _]schema|output_config\.format|handle the requested parameters", re.I)


def cannot_structure(e):
    """Whether the provider refused the request because this model cannot answer in a JSON schema (what screening asks for): a 400, 404 or 422 whose words say so
    (OpenRouter: "response_format is not supported", "No endpoints found that can handle the requested parameters"). A refused key, credit, the budget, a request
    that is too long or any other error is not this."""
    return isinstance(e, AIError) and not isinstance(e, (Blocked, Declined)) and getattr(e, "status", None) in (400, 404, 422) and bool(_NO_STRUCTURE.search(str(e)))


class Blocked(AIError):
    """The call was not made, and trying again now cannot help: this month's budget is used up, local-only mode forbids the provider, no key or no provider is set.
    A job that makes many calls (screening) stops on it instead of retrying and instead of marking every paper as failed."""


class Declined(AIError):
    """The model refused to answer this request. Asking again would pay again for the same refusal. `result` carries what the refusal cost (a Result with the usage the provider reported), if known."""

    def __init__(self, message, result=None):
        super().__init__(message)
        self.result = result


class Cancelled(AIError):
    """The user pressed Cancel in the activity tray: the call stops between two pieces of the answer (what was already generated is still billed)."""


class CutOff(AIError):
    """The answer stopped at the model's length limit and was not kept. `result` is the Result (already logged and billed); `text` is what the page may still show."""

    def __init__(self, message, result=None, text=""):
        super().__init__(message)
        self.result, self.text = result, text


CUT_OFF_STOPS = frozenset({"max_tokens", "model_context_window_exceeded", "length"})      # how an answer that hit a length limit ends: Anthropic's stop_reason (the first two), the finish_reason of OpenAI-style providers (OpenAI, Gemini, OpenRouter, Ollama)


# ---------------------------------------------------------------- config

SCREEN_FEATURE = {"provider": "anthropic", "model": "claude-sonnet-5-5", "effort": "low"}      # the screening of new papers (pipeline.screen): what it used before it had a setting of its own

KEEP_PAPER_DEFAULT = False      # "Whole-paper questions: keep the paper ready between questions (Claude)" in Settings → AI, for an ai.json that does not say (True: on unless switched off)

DEFAULT = {
    "providers": {"anthropic": {"type": "anthropic", "key_env": "ANTHROPIC_API_KEY", "models": ["claude-sonnet-5-5"]}},
    "features": {"ask": {"provider": "anthropic", "model": "claude-sonnet-5-5", "effort": "low"}, "screen": dict(SCREEN_FEATURE)},
    "embeddings": {"provider": "local", "model": "BAAI/bge-small-en-v1.5"},
    "prices": {},
    "privacy": {"local_only": False},
    "budget": {"monthly_usd": None},
    "ask": {"keep_paper": KEEP_PAPER_DEFAULT},
    "screening": {"reuse_days": 90},      # an earlier screening verdict is believed for this many days (0 = always ask again): pipeline.reuse_days
}


def config_data():
    c = dl.load_json(CONFIG, None) or json.loads(json.dumps(DEFAULT))
    c.setdefault("privacy", {"local_only": False})
    c.setdefault("budget", {"monthly_usd": None})
    c.setdefault("screening", {"reuse_days": 90})
    if not isinstance(c.get("ask"), dict) or not isinstance(c["ask"].get("keep_paper"), bool):
        c["ask"] = {"keep_paper": KEEP_PAPER_DEFAULT}
    feats = c.setdefault("features", {})
    if "screen" not in feats:           # an ai.json from before screening had a setting: screening keeps Claude (it does not follow the Ask setting, which may be another provider), unless that provider is not there at all
        feats["screen"] = dict(SCREEN_FEATURE) if SCREEN_FEATURE["provider"] in (c.get("providers") or {}) else dict(feats.get("ask") or SCREEN_FEATURE)
    return c


def _key(name):
    """API key from the environment, this Mac's Keychain or .env (re-read, so adding a key doesn't need a restart); '' if none."""
    if not name:
        return ""
    return os.environ.get(name) or dl.load_env().get(name, "")


_INVISIBLE = {ord(c): None for c in "\u200b\u200c\u200d\u2060\ufeff\u00a0"}          # zero-width characters, the byte-order mark and the no-break space come along with a copied key
KEY_START = {"anthropic": "sk-ant-", "openrouter": "sk-or-", "openai": "sk-"}                  # how a provider's keys usually begin (a hint only: formats change)


def clean_key(raw):
    """(key, what_was_removed) for what was pasted into a key box. Removes what comes along when a key is copied: invisible characters, a surrounding pair of quotes,
    a leading "Bearer ", and the NAME= of a whole .env line (pasting OPENROUTER_API_KEY=sk-or-… saved the name as part of the key, and the provider answered 401)."""
    k, out = str(raw or "").translate(_INVISIBLE).strip(), []
    if k != str(raw or "").strip():
        out.append("invisible characters")
    m = re.match(r"^(?:export\s+)?[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET)\s*=\s*(.+)$", k, re.S)
    if m:
        k = m.group(1).strip(); out.append("the name before the = sign")
    if k[:7].lower() == "bearer ":
        k = k[7:].strip(); out.append("“Bearer”")
    if len(k) >= 2 and k[0] in "\"'“‘`" and k[-1] in "\"'”’`":
        k = k[1:-1].strip(); out.append("the quotes")
    return k, out


def set_key(provider, key):
    """Save a provider's API key in the .env file of the data home (readable by you only); it is never sent back to the page.
    Returns the fresh config (with "key_note" when something was tidied or the key does not look like this provider's). Raises ValueError for an unknown provider or a key that cannot be one."""
    p = (config_data().get("providers") or {}).get(provider)
    name = (p or {}).get("key_env")
    if not name:
        raise ValueError("%s needs no key" % provider)
    key, removed = clean_key(key)
    if not key or len(key) > 400 or not re.fullmatch(r"[\x21-\x7e]+", key) or re.search(r"[\"'\\]", key):
        raise ValueError("That doesn’t look like an API key: paste just the key (no spaces or quotes, and only plain letters, digits and - _ . : / + =).")
    where = ".env file"
    if keychain.available():                     # on a Mac the key goes to the Keychain of THIS computer, not into a file in a folder that may be synced to other computers
        try:
            keychain.set(name, key)
            _drop_from_env_file(name)
            where = "Keychain"
        except ValueError:
            where = ".env file"                  # (a key with characters the Keychain helper cannot take safely: the file, as before)
    if where == ".env file":
        _write_env_file(name, key)
    os.environ[name] = key
    with _lock:
        _clients.clear()                  # a client made with the old key would go on using it: "no restart is needed" has to be true
    cfg = config()
    notes = []
    if where == "Keychain":
        notes.append("Saved in this Mac's Keychain (not in your data folder).")
    if removed:
        notes.append("Tidied the pasted key: removed %s." % ", ".join(removed))
    start = KEY_START.get(provider)
    if start and not key.startswith(start):
        notes.append("%s keys usually start with “%s”: check that this is a %s key." % (provider.capitalize(), start, provider.capitalize()))
    if notes:
        cfg["key_note"] = " ".join(notes)
    return cfg


def remove_key(provider):
    """Remove a provider's API key from this computer: this Mac's Keychain and the data folder's .env file. Returns the fresh config; "key_note" says what was
    removed, or that the key is still set where the app cannot change it (the environment it was started with)."""
    p = (config_data().get("providers") or {}).get(provider)
    name = (p or {}).get("key_env")
    if not name:
        raise ValueError("%s needs no key" % provider)
    where = []
    if keychain.available() and keychain.get(name):
        keychain.delete(name)
        where.append("this Mac's Keychain")
    if _drop_from_env_file(name):
        where.append("the .env file of your data folder")
    os.environ.pop(name, None)
    with _lock:
        _clients.clear()                  # a client made with the removed key must not go on using it
    cfg = config()
    left = _key(name)
    cfg["key_note"] = ("Removed from %s." % " and ".join(where) if where else "There was no saved key to remove.") + (
        " A key is still set outside the app (in the environment it was started with), so this provider still has one." if left else "")
    return cfg


def _env_path():
    return os.path.join(dl.ROOT, ".env")


def _write_env_file(name, key):
    path = _env_path()
    lines = open(path, encoding="utf-8").read().splitlines() if os.path.exists(path) else []
    lines = [l for l in lines if not re.match(r"\s*%s\s*=" % re.escape(name), l)] + ["%s=%s" % (name, key)]
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    os.replace(tmp, path)


def _drop_from_env_file(name):
    """Remove the line for `name` from every .env file the app reads (the data home's, and the settings folder's of the older layout; both are inside the
    synced data folder): a key now lives in the Keychain. Other lines stay as they are. True if a line was removed."""
    removed = False
    for path in dict.fromkeys(os.path.abspath(p) for p in dl.env_files()):
        if not os.path.exists(path):
            continue
        lines = open(path, encoding="utf-8").read().splitlines()
        kept = [l for l in lines if not re.match(r"\s*(export\s+)?%s\s*=" % re.escape(name), l)]
        if len(kept) == len(lines):
            continue
        tmp = path + ".tmp"
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write("\n".join(kept) + ("\n" if kept else ""))
        os.replace(tmp, path)
        removed = True
    return removed


def key_where(name):
    """Where a provider's key is kept: ".env file" (also when the Keychain has it too: the line is still in the synced folder, and moving it removes it),
    "Keychain", "environment" (set outside the app) or ""."""
    if not name:
        return ""
    if dl.read_dotenv().get(name):
        return ".env file"
    if keychain.values([name]).get(name):
        return "Keychain"
    return "environment" if os.environ.get(name) else ""


def move_keys_to_keychain():
    """Copy every API key that is in the .env file into this Mac's Keychain, check each one reads back, and only then remove its line from the file.
    Returns {"moved": [names], "kept": {name: why}} (a key that could not be moved stays in the file). Raises ValueError where there is no Keychain."""
    if not keychain.available():
        raise ValueError("This computer has no Keychain the app can use.")
    names = set(dl.key_names())
    env = dl.read_dotenv()
    moved, kept = [], {}
    for name in sorted(names):
        val = env.get(name)
        if not val:
            continue
        if keychain.get(name):                 # the Keychain has one already (it is the key in use: it wins over a line): only the old line goes
            _drop_from_env_file(name)
            moved.append(name)
            continue
        try:
            keychain.set(name, val)
            if keychain.get(name) != val:
                raise ValueError("it did not read back the same")
        except ValueError as e:
            kept[name] = str(e)[:120]
            continue
        _drop_from_env_file(name)
        moved.append(name)
    return {"moved": moved, "kept": kept}


def is_local(p):
    host = urllib.parse.urlsplit(p.get("base_url", "")).hostname or ""
    return bool(p.get("local")) or host in ("localhost", "127.0.0.1", "::1")


def can_search_web(p):
    return p.get("type") == "anthropic" or bool(p.get("web_body"))


def feature_model(feature):
    """(provider, model) that answers a feature; features without their own setting use the Ask one."""
    c = config_data()
    f = c["features"].get(feature) or c["features"].get("ask") or {}
    return f.get("provider"), f.get("model")


def estimate(feature, in_chars, out_tokens, searches=0):
    """Rough USD for one call before it is made (about 3.3 characters per token, as measured on real papers); None when the model has no price."""
    prov, model = feature_model(feature)
    if not model:
        return None
    return cost_of(model, {"in": int(in_chars / 3.3), "out": int(out_tokens)}, searches, prov)


def config():
    """What the UI needs: providers (and whether a key is set), feature routing, embeddings, privacy, budget. Never any key."""
    c = config_data()
    provs = {n: {"type": p.get("type"), "base_url": p.get("base_url", ""), "models": p.get("models", []), "key_env": p.get("key_env", ""),
                 "configured": not p.get("key_env") or bool(_key(p["key_env"])), "key_where": key_where(p.get("key_env")), "local": is_local(p),
                 "web_search": can_search_web(p)} for n, p in c["providers"].items()}
    in_env = [n for n in dl.key_names() if key_where(n) == ".env file"]          # every key still in the synced .env file: the AI providers' and the paper sources'
    return {"providers": provs, "keychain": keychain.available(), "keys_in_env": in_env, "features": c["features"], "embeddings": c["embeddings"], "prices": c.get("prices", {}),
            "price_auto": price_auto(c), "privacy": c["privacy"], "budget": c["budget"], "screening": c["screening"], "ask": c["ask"]}


def price_auto(c=None):
    """For each model a feature or the embeddings use: the price the app finds without one you typed ({in, out, cache_write, cache_read, source, checked, stale,
    name}, or {"source": None} when none is known), so that Settings can show it and where it comes from."""
    c = c or config_data()
    pairs = [(f.get("provider"), f.get("model")) for f in c["features"].values() if isinstance(f, dict)]
    if c["embeddings"].get("provider") != "local":
        pairs.append((c["embeddings"].get("provider"), c["embeddings"].get("model")))
    out = {}
    for prov, model in pairs:
        if not model or model in out:
            continue
        e = pricing.lookup(prov, model, c, yours=False)
        out[model] = {**e, "stale": pricing.stale(e), "name": pricing.name(prov, model), "provider": prov} if e else {"source": None, "name": pricing.name(prov, model), "provider": prov}
    return out


def save_config(patch):
    """Merge into ai.json after validating: features, embeddings, privacy, budget, provider model lists, prices."""
    c = config_data()
    for name, f in (patch.get("features") or {}).items():
        if not re.fullmatch(r"[a-z_]{1,24}", name) or f.get("provider") not in c["providers"]:
            raise ValueError("unknown provider for %s" % name)
        model = str(f.get("model") or "").strip()
        if not model or len(model) > 120:
            raise ValueError("model name required")
        new = {**c["features"].get(name, {}), "provider": f["provider"], "model": model}
        if f.get("effort") in ("low", "medium", "high"):
            new["effort"] = f["effort"]
        c["features"][name] = new
    e = patch.get("embeddings")
    if e:
        if e.get("provider") != "local" and e.get("provider") not in c["providers"]:
            raise ValueError("unknown embedding provider")
        c["embeddings"] = {"provider": e["provider"], "model": str(e.get("model") or "").strip()[:120]}
    if "privacy" in patch:
        c["privacy"] = {"local_only": bool((patch["privacy"] or {}).get("local_only"))}
    if "budget" in patch:
        v = (patch["budget"] or {}).get("monthly_usd")
        c["budget"] = {"monthly_usd": float(v) if v not in (None, "") and float(v) > 0 else None}      # (0, nothing or less than 0 all mean "no limit", and are stored as that: the Settings field then shows "no limit", never a 0 that reads as "no paid calls")
    if "ask" in patch:
        c["ask"] = {"keep_paper": bool((patch["ask"] or {}).get("keep_paper"))}
    if "screening" in patch:
        try:
            days = int((patch["screening"] or {}).get("reuse_days", 90))
        except (TypeError, ValueError):
            raise ValueError("The number of days must be a whole number (0 = always ask again).")
        if not 0 <= days <= 3650:
            raise ValueError("The number of days must be between 0 and 3650.")
        c["screening"] = {"reuse_days": days}
    for pname, models in (patch.get("provider_models") or {}).items():
        if pname not in c["providers"] or not isinstance(models, list):
            raise ValueError("unknown provider %s" % pname)
        c["providers"][pname]["models"] = [str(m).strip()[:120] for m in models if str(m).strip()][:40]
    for model, pr in (patch.get("prices") or {}).items():
        if pr is None:
            c["prices"].pop(model, None)
        else:
            c["prices"][str(model)[:120]] = {k: max(0.0, float(pr.get(k) or 0)) for k in ("in", "out", "cache_write", "cache_read")}
    tmp = CONFIG + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(c, f, ensure_ascii=False, indent=2)
    os.replace(tmp, CONFIG)
    pricing.refresh_soon()               # (an OpenRouter model just chosen: its price is read now, not tomorrow)
    return config()


# ---------------------------------------------------------------- result + ledger

class Result:
    def __init__(self, text, usage, provider, model, cost=None, stop=None, sources=None, searches=0, cached=False):
        self.text, self.provider, self.model, self.stop = text, provider, model, stop
        self.usage = {"in": 0, "out": 0, "cache_write": 0, "cache_read": 0, **(usage or {})}
        self.sources, self.searches, self.cached = sources or [], searches, cached
        self.cost = cost if cost is not None else cost_of(model, self.usage, searches, provider)

    @property
    def cut_off(self):
        """True when the answer stopped at a length limit and not because it was finished: its end is missing, so it is never cached and never saved as if complete."""
        return str(self.stop or "").lower() in CUT_OFF_STOPS


def cost_of(model, usage, searches=0, provider=None):
    """USD for these tokens of `model` at `provider` (prices.lookup: your price, OpenRouter's list, the built-in table, free on this computer), plus web searches
    (the model's own price per search when its list has one, else ai.json "_web_search"); None when the price is not known, never a silent 0."""
    p = pricing.lookup(provider, model)
    if not p:
        return None
    per_search = p["web_search"] if p.get("web_search") is not None else (config_data().get("prices", {}).get("_web_search") or {}).get("per_search", 0.01)
    rate = pricing.rates(p)              # (a price typed without the two cache figures: kept and re-read text is not counted as free)
    return sum(usage.get(k, 0) * rate[k] for k in rate) / 1e6 + searches * per_search


def pdf_chars(path, native, saved=False):
    """(low, likely, high) characters a PDF counts as for the provider that is sent it. native: the PDF itself goes (Anthropic: the text of every page and the page
    as an image); otherwise its extracted text (_pdf_text, cut at FULL_TEXT_LIMIT). From the size of the file alone: the file is never opened here, so one that
    Dropbox keeps online only is not downloaded to be measured. saved=True (a call that has just been cancelled) uses the text and the pages saved in the index
    instead when this very file was hashed last (the call itself did that when it sent the text), and the three numbers are then the same."""
    try:
        size = os.path.getsize(path)
    except (OSError, TypeError):
        return (PDF_MIN_CHARS,) * 3
    if saved:
        try:
            import blocks as bl
            import notes_store as ns
            sha = ns.sha1_known(path)
            d = dl.load_json(os.path.join(bl.INDEX, sha + ".blocks.json"), None) if sha else None
            bs = d.get("blocks") if isinstance(d, dict) and d.get("v") == bl.VERSION else None
            if bs:
                n = (sum(len(b["text"]) for b in bs) + (max(b["page"] for b in bs) + 1) * PDF_PAGE_IMAGE if native
                     else min(FULL_TEXT_LIMIT, sum(len(b["text"]) for b in bs if b.get("kind", "body") != "ref")))
                return (n,) * 3
        except Exception:  # noqa: BLE001      (bookkeeping: the size will do)
            pass
    out = []
    for per_page, text in zip(PDF_PAGE_BYTES, PDF_PAGE_TEXT):
        pages = max(1.0, size / per_page)
        out.append(int(pages * (text + PDF_PAGE_IMAGE)) if native else int(min(FULL_TEXT_LIMIT, pages * text)))
    return out[0], max(PDF_MIN_CHARS, out[1]), max(PDF_MIN_CHARS, out[2])


def _sent(messages, system, native=None):
    """(characters, preview) of what is being sent, for the 'what was sent' log (images and PDFs are counted, not stored). An image or a PDF counts as 2,000
    there. For the row of a cancelled call, whose tokens are worked out from this count, native says how the provider is sent a PDF (True: the PDF itself,
    False: its text), and a PDF then counts as what the provider read of it (pdf_chars)."""
    n, last = len(system or ""), ""
    for m in messages:
        c = m.get("content")
        parts = [{"type": "text", "text": c}] if isinstance(c, str) else (c or [])
        text = " ".join(x.get("text", "") for x in parts if x.get("type") == "text")
        n += len(text) + sum(2000 if native is None or x["type"] == "image" else pdf_chars(x.get("path"), native, saved=True)[1] for x in parts if x.get("type") in ("image", "pdf"))
        if m.get("role") == "user":
            last = text
    return n, re.sub(r"\s+", " ", last)[:180]


def _log(feature, r, sent=None, extra=None):
    row = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"), "feature": feature, "provider": r.provider,
           "model": r.model, **r.usage, "cost": 0.0 if r.cached else r.cost}
    act.add_cost(row["cost"])           # the activity tray shows what the running job has cost so far
    if r.searches:
        row["searches"] = r.searches
    if r.cached:
        row["cached"] = True
    if sent:
        row["chars"], row["preview"] = sent
    if extra:
        row.update({k: v for k, v in extra.items() if k not in row})      # the caller's own facts about the call (screening: how many papers it carried); never over a field of the ledger
    _append(row)


def _log_cancelled(feature, provider, f, sent, text):
    """A call the user cancelled was still billed for what it had read and written by then. The provider reports exact usage only at the end of an answer, so the
    ledger gets an estimate (about 3.3 characters per token; a PDF by what the provider read of it: pdf_chars) marked as such: better a slight over-count than money
    that vanishes from the totals."""
    try:
        usage = {"in": int((sent[0] if sent else 0) / 3.3), "out": int(len(text) / 3.3)}
        r = Result(text, usage, provider, f["model"])
        row = {"ts": datetime.now(timezone.utc).isoformat(timespec="seconds"), "feature": feature, "provider": r.provider, "model": r.model, **r.usage, "cost": r.cost, "cancelled": True, "estimated": True}
        if sent:
            row["chars"], row["preview"] = sent
        act.add_cost(r.cost)
        _append(row)
    except Exception:  # noqa: BLE001      (never let bookkeeping hide the cancel)
        pass


def _append(row):
    """One row at the end of the ledger. The month's total kept in memory follows it without reading the file again, but only when nobody else wrote in between."""
    line = (json.dumps(row, ensure_ascii=False) + "\n").encode("utf-8")
    with _lock:
        os.makedirs(STATE, exist_ok=True)
        before = _ledger_stat()
        with open(LEDGER, "ab") as f:
            f.write(line)
        after = _ledger_stat()
        if _month["key"] == (LEDGER, row["ts"][:7], before) and after and after[0] == (before[0] if before else 0) + len(line):
            _month_add(row)
            _month["key"] = (LEDGER, row["ts"][:7], after)
        # (otherwise the key no longer matches the file, and the next _month_state() reads it again)


def _rows():
    if not os.path.exists(LEDGER):
        return
    with open(LEDGER, encoding="utf-8") as f:
        for line in f:
            try:
                yield json.loads(line)
            except ValueError:
                continue


_month = {"key": None, "cost": 0.0, "calls": 0, "unpriced": 0}      # this month's rows of the ledger, added up once (see _month_state)


def _ledger_stat():
    try:
        st = os.stat(LEDGER)
        return (st.st_size, st.st_mtime_ns, st.st_ino)
    except OSError:
        return None


def _month_add(r):
    c = r.get("cost")
    _month["calls"] += 1
    if isinstance(c, (int, float)):
        _month["cost"] += c
    else:
        _month["unpriced"] += 1          # (a call whose model had no price: not in the total, but counted, so that the budget can say the total is too low)


def _month_state():
    """{cost, calls, unpriced} of this (UTC) month. Kept in memory: the ledger is read again only when its size, time or identity changed (another process or
    another computer appended to it, a sync client replaced it, the two-computer merge rewrote it), when the month turned, or when LEDGER points elsewhere."""
    ym = datetime.now(timezone.utc).strftime("%Y-%m")
    with _lock:
        key = (LEDGER, ym, _ledger_stat())           # (taken BEFORE reading: a line appended while we read makes the next call read again)
        if _month["key"] != key:
            _month.update(key=None, cost=0.0, calls=0, unpriced=0)
            for r in _rows():
                if str(r.get("ts", "")).startswith(ym):
                    _month_add(r)
            _month["key"] = key
        return {"cost": _month["cost"], "calls": _month["calls"], "unpriced": _month["unpriced"]}


def month_spend():
    """USD of this month's calls with a known price (kept in memory, see _month_state)."""
    return _month_state()["cost"]


def usage_summary():
    """{calls, cost, unpriced, cached, month:{cost,calls,unpriced}, budget, left, warn, by_feature, by_provider, by_day} from the ledger
    (cost = known prices only; month.unpriced = this month's calls without a known price, which the budget cannot count; left = what remains of the budget, None without one)."""
    ym = datetime.now(timezone.utc).strftime("%Y-%m")
    out = {"calls": 0, "cost": 0.0, "unpriced": 0, "cached": 0, "month": {"cost": 0.0, "calls": 0, "unpriced": 0}, "by_feature": {}, "by_provider": {}, "by_day": {}}
    for r in _rows():
        b = out["by_feature"].setdefault(r.get("feature", "?"), {"calls": 0, "cost": 0.0, "in": 0, "out": 0})
        pv = out["by_provider"].setdefault(r.get("provider", "?"), {"calls": 0, "cost": 0.0})
        b["calls"] += 1; b["in"] += r.get("in", 0); b["out"] += r.get("out", 0); pv["calls"] += 1
        out["calls"] += 1
        out["cached"] += 1 if r.get("cached") else 0
        c = r.get("cost")
        if c is None:
            out["unpriced"] += 1
        else:
            b["cost"] += c; pv["cost"] += c; out["cost"] += c
            day = out["by_day"].setdefault(r.get("ts", "")[:10], 0.0)
            out["by_day"][r.get("ts", "")[:10]] = day + c
        if r.get("ts", "").startswith(ym):
            out["month"]["calls"] += 1; out["month"]["cost"] += c or 0; out["month"]["unpriced"] += 1 if c is None else 0
    bud = config_data()["budget"].get("monthly_usd")
    out["budget"] = bud
    out["warn"] = bool(bud) and out["month"]["cost"] >= 0.8 * bud
    out["left"] = max(0.0, bud - out["month"]["cost"]) if bud else None
    out["by_day"] = dict(sorted(out["by_day"].items())[-30:])
    return out


def usage_log(limit=40):
    """The most recent calls, newest first, with a short preview of what was sent."""
    rows = list(_rows())
    return rows[-limit:][::-1]


# ---------------------------------------------------------------- routing, privacy, budget

def _route(feature, override=None, web=False):
    c = config_data()
    f = dict(c["features"].get(feature) or c["features"].get("ask"))
    if override:
        f.update({k: v for k, v in override.items() if k in ("provider", "model", "effort") and v})
    p = c["providers"].get(f["provider"])
    if not p:
        raise Blocked("No provider is set for “%s”. Choose one in Settings → AI." % feature)
    if c["privacy"].get("local_only") and not is_local(p):
        raise Blocked("Local-only mode is on, so “%s” can’t use %s. Choose Ollama for this feature or turn local-only off in Settings → AI." % (feature, f["provider"]))
    if p.get("key_env") and not _key(p["key_env"]):
        raise Blocked("%s isn’t set up: add %s=… to the .env file in the project folder (no restart needed), "
                      "or pick another provider in Settings → AI." % (f["provider"], p["key_env"]))
    if web and not can_search_web(p):
        raise AIError("%s can’t search the web. Pick Claude, OpenRouter or OpenAI for this feature in Settings → AI." % f["provider"])
    return f["provider"], p, f


def is_free(provider, model, cfg=None):
    """A model on this computer that needs no key (prices.lookup says "free": Ollama, LM Studio). It cannot add to the month's spend, so the budget never stops it."""
    return ((pricing.lookup(provider, model, cfg) or {}).get("source")) == "free"


def unpriced_note(n):
    """The words for this month's calls without a known price ("" when there are none): the budget cannot count them, and says so."""
    return "%d call%s this month had no known price, so the real total is higher" % (n, "" if n == 1 else "s") if n else ""


def _budget_gate(provider, model, cfg=None):
    """Raise Blocked when this month's budget is used up. Called only when a new call is about to be sent (after the saved answers were looked at), and never for a
    free model on this computer."""
    cfg = cfg or config_data()
    bud = cfg["budget"].get("monthly_usd")
    if not bud or is_free(provider, model, cfg):
        return
    if month_spend() >= bud:
        note = unpriced_note(_month_state()["unpriced"])
        raise Blocked("This month’s AI budget ($%.2f) is used up%s. Raise it in Settings → AI, or wait until next month. Answers already saved and free models on this computer still work."
                      % (bud, " (%s)" % note if note else ""))


def budget_check(cost=None):
    """Before a job that makes many calls: its estimate (USD, None when not known) against what is left of this month's budget.
    {budget, spent, left (None without a budget), unpriced (this month's calls without a known price), note (the same in words), cost, over (the estimate is more than what is left)}"""
    bud = config_data()["budget"].get("monthly_usd")
    m = _month_state()
    left = max(0.0, bud - m["cost"]) if bud else None
    return {"budget": bud or None, "spent": m["cost"], "left": left, "unpriced": m["unpriced"], "note": unpriced_note(m["unpriced"]), "cost": cost,
            "over": bool(bud) and cost is not None and cost > left + 1e-9}


# ---------------------------------------------------------------- message parts (text / image / pdf)

def _parts(content):
    return [{"type": "text", "text": content}] if isinstance(content, str) else list(content or [])


def _pdf_text(path):
    import blocks as bl
    bs = [b for b in bl.extract(path) if b.get("kind", "body") != "ref"]
    text, n = [], 0
    for b in bs:
        n += len(b["text"])
        if n > FULL_TEXT_LIMIT:
            text.append("[…the rest of the paper is omitted for length…]")
            break
        text.append(b["text"])
    return "Full text of the paper (extracted from the PDF):\n\n" + "\n\n".join(text)


def keep_paper():
    """Whether Claude is asked to keep the paper of a whole-paper question ready for the next one (Settings → AI; ai.json -> ask.keep_paper)."""
    return config_data()["ask"]["keep_paper"]


def _to_anthropic(messages, keep=False):
    """keep: a text part marked "cache" gets the prompt-cache breakpoint (Claude keeps the request up to and including it for five minutes)."""
    out = []
    for m in messages:
        if isinstance(m.get("content"), str):
            out.append(m); continue
        parts = []
        for x in _parts(m.get("content")):
            if x["type"] == "image":
                parts.append({"type": "image", "source": {"type": "base64", "media_type": x.get("media_type", "image/png"), "data": x["data"]}})
            elif x["type"] == "pdf":
                with open(x["path"], "rb") as fh:
                    parts.append({"type": "document", "source": {"type": "base64", "media_type": "application/pdf", "data": base64.standard_b64encode(fh.read()).decode()}})
            else:
                parts.append({"type": "text", "text": x.get("text", ""), **({"cache_control": {"type": "ephemeral"}} if keep and x.get("cache") else {})})
        out.append({**m, "content": parts})
    return out


def _to_compat(messages):
    out = []
    for m in messages:
        if isinstance(m.get("content"), str):
            out.append(m); continue
        parts = []
        for x in _parts(m.get("content")):
            if x["type"] == "image":
                parts.append({"type": "image_url", "image_url": {"url": "data:%s;base64,%s" % (x.get("media_type", "image/png"), x["data"])}})
            elif x["type"] == "pdf":
                parts.append({"type": "text", "text": _pdf_text(x["path"])})
            else:
                parts.append({"type": "text", "text": x.get("text", "")})
        if any(x.get("cache") for x in _parts(m.get("content"))) and all(x["type"] == "text" for x in parts):
            out.append({**m, "content": "\n\n".join(x["text"] for x in parts)})      # (a message with a marked text and nothing but text goes as one plain string: the mark is never sent, and servers that take only a string still work)
        else:
            out.append({**m, "content": parts})
    return out


# ---------------------------------------------------------------- the cache (identical request -> stored answer, no cost)

def _cache_key(name, f, messages, system, schema, max_tokens, web):
    def norm(m):
        parts = []
        for x in _parts(m.get("content")):
            if x["type"] == "image":
                parts.append(["image", hashlib.sha1(x["data"].encode()).hexdigest()])
            elif x["type"] == "pdf":
                try:
                    import notes_store as ns
                    parts.append(["pdf", ns.sha1_of(x["path"])])      # the file's content, not where it is or when it was written: the same paper on another computer is the same request
                except (OSError, TypeError):
                    parts.append(["pdf", x["path"]])
            else:
                parts.append(["text", x.get("text", "")])
        return [m.get("role"), parts]
    blob = json.dumps([name, f.get("model"), f.get("effort"), system, schema, max_tokens, web, [norm(m) for m in messages]], ensure_ascii=False, sort_keys=True)
    return hashlib.sha256(blob.encode()).hexdigest()


def _written_since(hit, t):
    """Whether a saved answer was written at or after time t (seconds since 1970; the answer's time is to the second)."""
    try:
        return datetime.fromisoformat(hit["ts"]).timestamp() >= int(t)
    except (KeyError, TypeError, ValueError):
        return False


def cache_clear():
    n = 0
    if os.path.isdir(CACHE):
        for fn in os.listdir(CACHE):
            os.remove(os.path.join(CACHE, fn)); n += 1
    return n


def cache_stats():
    fs = [os.path.join(CACHE, x) for x in os.listdir(CACHE)] if os.path.isdir(CACHE) else []
    return {"entries": len(fs), "bytes": sum(os.path.getsize(x) for x in fs)}


# ---------------------------------------------------------------- chat

def stream(feature, messages, system=None, schema=None, max_tokens=4000, web_search=False, cache=False, fresh=False, override=None, cache_if=None, log=None):
    """Yield ("text", delta) as the answer arrives, then ("done", Result). `schema` asks for JSON matching it.
    cache_if(text) -> bool lets the caller keep a bad answer (cut-off JSON, say) out of the cache, so asking again really asks again.
    An answer that stopped at the length limit (Result.cut_off) is still returned, never raised (the connection test and the references importer use such answers), but it is never cached.
    log: extra fields for this call's row in the usage ledger (screening writes {"papers": n}: how many papers the request carried)."""
    if act.is_cancelled():
        raise Cancelled("Cancelled.")
    name, p, f = _route(feature, override, web_search)
    sent = _sent(messages, system)
    key = _cache_key(name, f, messages, system, schema, max_tokens, web_search) if cache else None
    since = getattr(act.current(), "fresh_since", None) if fresh else None      # a job started again after the app quit: what it was given new before is kept
    if key and (not fresh or since):
        hit = dl.load_json(os.path.join(CACHE, key + ".json"), None) if os.path.exists(os.path.join(CACHE, key + ".json")) else None
        if hit and fresh and not _written_since(hit, since):
            hit = None
        if hit and "stop" not in hit and type((hit.get("usage") or {}).get("out")) is int and hit["usage"]["out"] >= max_tokens:
            hit = None                                     # saved before cut-off answers were kept out (no stop reason on it) and as long as the limit it was asked with: taken as cut off, so it is asked again
        if hit:
            r = Result(hit["text"], hit.get("usage"), name, f["model"], cost=0.0, sources=hit.get("sources"), cached=True)
            yield "text", r.text
            _log(feature, r, sent, log)
            yield "done", r
            return
    _budget_gate(name, f.get("model"))                     # (after the saved answers: one already paid for is given even when the budget is used up)
    run = _anthropic if p.get("type") == "anthropic" else _compat
    got = []
    try:
        for kind, v in run(name, p, f, messages, system, schema, max_tokens, web_search):
            if kind == "text":
                got.append(v)
            if act.is_cancelled() and kind != "done":      # stop between two pieces of the answer (a finished answer is kept and logged)
                _log_cancelled(feature, name, f, _sent(messages, system, p.get("type") == "anthropic"), "".join(got))      # (a PDF at what was read of it, not the 2,000 of the 'what was sent' log)
                raise Cancelled("Cancelled.")
            if kind == "done":
                _log(feature, v, sent, log)
                if key and not v.cut_off and (cache_if is None or cache_if(v.text)):
                    os.makedirs(CACHE, exist_ok=True)
                    tmp = dl.tmp_path(os.path.join(CACHE, key + ".json"))
                    with open(tmp, "w", encoding="utf-8") as fh:
                        json.dump({"text": v.text, "usage": v.usage, "sources": v.sources, "model": v.model, "stop": v.stop, "ts": datetime.now(timezone.utc).isoformat(timespec="seconds")}, fh, ensure_ascii=False)
                    os.replace(tmp, os.path.join(CACHE, key + ".json"))
            yield kind, v
    except Declined as e:
        if e.result is not None:                           # a refusal is billed like any answer: it counts in the ledger, the budget and Settings → Usage
            _log(feature, e.result, sent, log)
        raise


def chat(feature, messages, system=None, schema=None, max_tokens=4000, **kw):
    res = None
    for kind, v in stream(feature, messages, system, schema, max_tokens, **kw):
        if kind == "done":
            res = v
    return res


def test(provider, model):
    """One tiny real call to check a provider, key and model work: {ok, ms, text|error}."""
    import time
    t = time.time()
    try:
        r = chat("ask", [{"role": "user", "content": "Reply with the single word OK."}], max_tokens=20, override={"provider": provider, "model": model})
        return {"ok": True, "ms": int((time.time() - t) * 1000), "text": r.text.strip()[:60], "cost": r.cost}
    except AIError as e:
        return {"ok": False, "error": str(e)}


def _anthropic(name, p, f, messages, system, schema, max_tokens, web=False):
    try:
        import anthropic                  # (outside _lock: the first import takes most of a second)
    except ImportError as e:              # nothing else stops the app from starting without the SDK any more (pipeline.py loads it only when needed)
        raise AIError("Claude can’t be used: %s — run: pip install -r requirements.txt" % e)
    with _lock:                           # get or make the client in one step, and keep our own reference: saving a key clears the cache (set_key) and must not break a request already preparing
        client = _clients.get("a")
        if client is None:
            client = _clients["a"] = anthropic.Anthropic(api_key=_key(p["key_env"]))
    oc = {"effort": f.get("effort", "low")}
    if schema:
        oc["format"] = {"type": "json_schema", "schema": schema}
    kw = {"model": f["model"], "max_tokens": max_tokens, "messages": _to_anthropic(messages, keep_paper()), "output_config": oc}
    for k in ("betas", "fallbacks", "thinking"):       # Sonnet 5.5 settings, as in pipeline.py (no temperature / forced tool_choice)
        if p.get(k):
            kw[k] = p[k]
    if system:
        kw["system"] = [{"type": "text", "text": system, "cache_control": {"type": "ephemeral"}}]
    if web:
        kw["tools"] = [{"type": "web_search_20260318", "name": "web_search", "max_uses": int(p.get("web_max_uses", 5))}]
    try:
        with client.beta.messages.stream(**kw) as s:
            for t in s.text_stream:
                yield "text", t
            msg = s.get_final_message()
    except anthropic.APIStatusError as e:
        raise AIError("Anthropic: %s" % str(e)[:300], status=getattr(e, "status_code", None))
    except anthropic.APIConnectionError as e:
        raise AIError("Can’t reach Anthropic (%s)." % str(e)[:120])
    u = msg.usage
    usage = {"in": u.input_tokens or 0, "out": u.output_tokens or 0, "cache_write": u.cache_creation_input_tokens or 0, "cache_read": u.cache_read_input_tokens or 0}
    if msg.stop_reason == "refusal":
        raise Declined("The model declined to answer this.", Result("", usage, name, f["model"], stop="refusal"))
    sources, seen = [], set()
    for b in msg.content:
        if b.type == "web_search_tool_result" and isinstance(getattr(b, "content", None), list):
            for r in b.content:
                if getattr(r, "url", None) and r.url not in seen:
                    seen.add(r.url); sources.append({"url": r.url, "title": getattr(r, "title", "") or r.url, "date": getattr(r, "page_age", None)})
    searches = getattr(getattr(u, "server_tool_use", None), "web_search_requests", 0) or 0
    yield "done", Result("".join(b.text for b in msg.content if b.type == "text"), usage,
                         name, f["model"], stop=msg.stop_reason, sources=sources, searches=searches)


def _headers(p):
    h = {"Content-Type": "application/json"}
    key = _key(p.get("key_env"))
    if key:
        h["Authorization"] = "Bearer " + key
    if "openrouter" in p.get("base_url", ""):
        h["X-Title"] = "Journal Watcher"
    return h


def _http_error(name, e, raw=None):
    raw = raw if raw is not None else e.read().decode("utf-8", "replace")
    try:
        body = json.loads(raw)
        msg = body["error"].get("message") if isinstance(body.get("error"), dict) else body.get("error") or body
    except Exception:
        msg = raw[:200] or e.reason
    hint = ". The provider did not accept the key: press Change on its row in Settings → AI & privacy and paste the key again (a wrong, revoked or another provider’s key looks like this)." if e.code in (401, 403) else ""
    return AIError("%s: %s (HTTP %s)%s" % (name, str(msg)[:300], e.code, hint), status=e.code)


def _compat(name, p, f, messages, system, schema, max_tokens, web=False):
    body = {"model": f["model"], "stream": True, "stream_options": {"include_usage": True},
            "messages": ([{"role": "system", "content": system}] if system else []) + _to_compat(messages),
            p.get("max_tokens_param", "max_tokens"): max_tokens}
    if schema:
        body["response_format"] = {"type": "json_schema", "json_schema": {"name": "result", "schema": schema, "strict": True}}
    if web:
        body.update(p["web_body"])           # e.g. OpenRouter: {"plugins": [{"id": "web"}]}
    url = p["base_url"].rstrip("/") + "/chat/completions"
    resp = None
    for attempt in range(2):
        req = urllib.request.Request(url, json.dumps(body).encode(), _headers(p))
        try:
            resp = urllib.request.urlopen(req, timeout=300)
            break
        except urllib.error.HTTPError as e:
            raw = e.read().decode("utf-8", "replace")
            if e.code == 400 and attempt == 0 and "stream_options" in body and "stream_options" in raw:
                body.pop("stream_options")      # a server without usage-in-stream: ask again without it
                continue
            raise _http_error(name, e, raw)
        except urllib.error.URLError as e:
            raise AIError("Can’t reach %s at %s (%s)%s" % (name, p["base_url"], e.reason, " — is Ollama running?" if name == "ollama" else ""))
    text, usage, sources, seen, refusal, filtered, finish = "", {}, [], set(), "", False, None
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line.startswith("data:"):
                continue
            data = line[5:].strip()
            if data == "[DONE]":
                break
            try:
                ev = json.loads(data)
            except ValueError:
                continue
            if isinstance(ev, dict) and ev.get("error"):
                code = ev["error"].get("code") if isinstance(ev["error"], dict) else None          # (OpenRouter puts the HTTP-style code of a failure that came mid-answer here)
                raise AIError("%s: %s" % (name, str(ev["error"])[:300]), status=code if isinstance(code, int) else None)
            for ch in ev.get("choices") or []:
                d = ch.get("delta") or {}
                if d.get("content"):
                    text += d["content"]
                    yield "text", d["content"]
                if d.get("refusal"):                        # OpenAI's structured outputs answer a refusal in this field instead of the JSON
                    refusal += d["refusal"]
                if ch.get("finish_reason"):
                    finish = ch["finish_reason"]            # how the answer ended: "stop", "length" (it hit the length limit), "content_filter", ...
                if ch.get("finish_reason") == "content_filter":
                    filtered = True
                for a in d.get("annotations") or []:        # OpenRouter / OpenAI web citations
                    u = a.get("url_citation") or {}
                    if u.get("url") and u["url"] not in seen:
                        seen.add(u["url"]); sources.append({"url": u["url"], "title": u.get("title") or u["url"], "date": None})
            if ev.get("usage"):
                usage = ev["usage"]
    cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens", 0) or 0
    res = Result(text, {"in": max(0, usage.get("prompt_tokens", 0) - cached), "out": usage.get("completion_tokens", 0),
                        "cache_read": cached}, name, f["model"], cost=usage.get("cost"), sources=sources, stop=finish)
    if (refusal or filtered) and not text.strip():
        res.stop = "refusal"
        raise Declined("The model declined to answer this." + (" (%s)" % refusal.strip()[:160] if refusal.strip() else ""), res)
    yield "done", res


# ---------------------------------------------------------------- embeddings

EMBED_PIECE = 16          # passages handed to one worker at a time (small pieces keep every core busy and make Cancel quick)
_LOCAL_LOCK = threading.Lock()


def embed_workers():
    """How many pieces of text the local model embeds at the same time: one per core (at most 12), so indexing uses the whole computer. JW_EMBED_WORKERS=n overrides it (1 = one at a time).
    Measured on 4 cores with the same 128 passages: one call using all cores' threads 4.8 passages/s and 1.8 cores busy; four pieces at once with one thread each 17.4 passages/s and 3.8
    cores busy, and exactly the same vectors (a small model does not spread over many threads; many small jobs do)."""
    try:
        n = int(os.environ.get("JW_EMBED_WORKERS") or 0)
    except ValueError:
        n = 0
    return min(n, 32) if n > 0 else max(1, min(os.cpu_count() or 1, 12))


def _local_model(name):
    with _LOCAL_LOCK:                                       # (two threads asking at once must not load the model twice)
        if name not in _local:
            from fastembed import TextEmbedding
            os.makedirs(MODELS, exist_ok=True)
            _local[name] = TextEmbedding(model_name=name, cache_dir=MODELS, threads=1)       # one thread per piece: the parallelism is across pieces
        return _local[name]


def _embed_local(texts, kind, name, progress=None):
    import numpy as np
    from concurrent.futures import ThreadPoolExecutor, as_completed
    m = _local_model(name)
    fn = m.query_embed if kind == "query" else m.passage_embed

    def one(piece):
        return np.array(list(fn(piece)), dtype="float32")

    pieces = [texts[i:i + EMBED_PIECE] for i in range(0, len(texts), EMBED_PIECE)]
    if not pieces:
        return np.zeros((0, 1), dtype="float32")
    workers = min(embed_workers(), len(pieces))
    parts = [None] * len(pieces)

    def sequential():
        done = 0
        for i, pc in enumerate(pieces):
            parts[i] = one(pc); done += len(pc)
            if progress:
                progress(done, len(texts))

    if workers <= 1:
        sequential()
    else:
        ex = ThreadPoolExecutor(workers)
        try:
            futs = {ex.submit(one, pc): i for i, pc in enumerate(pieces)}
            done = 0
            for f in as_completed(futs):
                parts[futs[f]] = f.result()
                done += len(pieces[futs[f]])
                if progress:
                    progress(done, len(texts))            # (it may raise Cancelled: the pieces not started yet are dropped below)
        except AIError:
            raise
        except Exception:  # noqa: BLE001      (the model or its tokenizer did not like being used from several threads: do it one piece at a time instead, slower but the same result)
            parts = [None] * len(pieces)
            ex.shutdown(wait=True, cancel_futures=True)
            sequential()
        finally:
            ex.shutdown(wait=True, cancel_futures=True)
    return np.concatenate(parts)


def embed(texts, kind="passage", progress=None):
    """float32 array (n, d) of L2-normalised vectors. kind="query" for a question, "passage" for document text. progress(done, total) is called as pieces finish and may raise Cancelled.
    Default is a local ONNX model (fastembed): free, offline; first use downloads it into state/models/. Pieces are embedded several at a time (embed_workers())."""
    import numpy as np
    cfg = config_data()
    c = cfg["embeddings"]
    if c["provider"] == "local":
        arr = _embed_local(texts, kind, c["model"], progress)
    else:
        p = cfg["providers"][c["provider"]]
        if cfg["privacy"].get("local_only") and not is_local(p):
            raise AIError("Local-only mode is on: choose the local embedding model in Settings → AI.")
        if p.get("key_env") and not _key(p["key_env"]):
            raise AIError("%s isn’t set up: add %s=… to .env." % (c["provider"], p["key_env"]))
        if kind != "query":                                   # a paid embedding of passages counts under the monthly budget like any other call. A question's own
            _budget_gate(c["provider"], c["model"], cfg)      # vector does not stop there: it is a few words, it is what finds an answer already saved or the passages for a free model on this computer, and it is still written to the usage record below
        rows, tokens, chars, exact = [], 0, 0, True
        try:
            for i in range(0, len(texts), 64):
                part = texts[i:i + 64]
                req = urllib.request.Request(p["base_url"].rstrip("/") + "/embeddings",
                                             json.dumps({"model": c["model"], "input": part}).encode(), _headers(p))
                try:
                    with urllib.request.urlopen(req, timeout=120) as r:
                        body = json.load(r)
                except urllib.error.HTTPError as e:
                    raise _http_error(c["provider"], e)
                except urllib.error.URLError as e:
                    raise AIError("Can’t reach %s (%s)." % (c["provider"], e.reason))
                rows += [d["embedding"] for d in sorted(body["data"], key=lambda d: d["index"])]
                n = sum(len(t) for t in part)
                u = body.get("usage") if isinstance(body.get("usage"), dict) else {}
                said = u.get("prompt_tokens") or u.get("total_tokens")
                chars += n; tokens += int(said or n / 3.3); exact = exact and bool(said)      # (the provider did not say: about 3.3 characters per token, marked as an estimate)
                if progress:
                    progress(min(i + 64, len(texts)), len(texts))
        finally:
            if chars:                                         # what was sent is billed even when a later piece fails or the job is cancelled; the passages themselves are not stored
                _log("embed", Result("", {"in": tokens}, c["provider"], c["model"]), (chars, ""), None if exact else {"estimated": True})
        arr = np.array(rows, dtype="float32")
    arr /= np.maximum(np.linalg.norm(arr, axis=1, keepdims=True), 1e-9)
    return arr
