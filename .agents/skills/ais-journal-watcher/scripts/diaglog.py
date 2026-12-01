"""A diagnostic log kept on this computer only: what happened to the PDFs and the library, and every error, so a problem can be traced afterwards.

    diaglog.event(kind, **fields)   one line: {"t", "kind", fields…}
    diaglog.error(where, exc, **f)  an error with the end of its traceback
    diaglog.text()                  what Settings → About & updates → "Copy diagnostics" gives you to paste: a header (version, data folder, this computer) and the log

Nothing is sent anywhere: the file is in this computer's own folder (paths.LOCAL). In the Mac app that is ~/Library/Application Support/Journal Watcher/local/…,
outside the data folder, so Dropbox does not carry it; a copy run from the project folder keeps it in state/ (paths.py), as it keeps everything else. It holds file names and paper titles, sizes and error messages; never notes, highlights, summaries or API keys (a value that looks like a key is masked). It is
cut at MAX bytes: the older half goes to diagnostics.log.1, and the one before that is dropped. Writing it never raises: a full disk or a locked file only means
the line is not written.

Why it exists: on 2026-11-26 76 papers were added on one computer whose library rows reached the other computer while their PDFs did not, and there was no
record of what had happened to the PDFs. Each row the library writes now says whether its PDF was on disk at that moment (index.row, nopdf=true when it was not),
each PDF the app writes, moves or removes is noted, and at start-up the library is checked for rows whose PDF is not on this computer (library.check).
"""
import json
import os
import platform
import re
import sys
import threading
import time
import traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import paths  # noqa: E402

MAX = 2_000_000
_lock = threading.Lock()
KEYISH = re.compile(r"\b(sk-[A-Za-z0-9_\-]{8,}|sk-ant-[A-Za-z0-9_\-]{8,}|AIza[0-9A-Za-z_\-]{20,}|gh[pousr]_[A-Za-z0-9]{20,})")


def path():
    return os.path.join(paths.LOCAL, "diagnostics.log")


# ---------------------------------------------------------------- the shared log: Logs/<computer>/<YYYY-MM>.jsonl in the data folder
# Every line of the log above is also written into the data folder, so that what each computer did can be read from any of them (the library is shared through
# Dropbox). Each computer writes only its own files (one per month), so two computers never write the same file and Dropbox never makes a conflicted copy.
# Each line names the computer and the version. JW_SHARED_LOG=0 turns it off (a test that does not want it).
SHARED_DIR = "Logs"
SHARED_PART = 20_000_000             # a month's file past this size goes on in "<YYYY-MM>.2.jsonl", then .3 …
_who = {}
README = """What Journal Watcher did, on each computer that uses this library.

One folder per computer (its name, then the start of its id), one file per month. Each line is one event, as JSON:
  t            when, on that computer's clock (local time)
  kind         what happened: start, stop, request (a page asked the app for something: method, path, status, ms, the paper; a search or a question only by its length),
               import.pdf, index.row, bin.delete, folder.pruned, scan.start, scan.end, ai.job (with its cost), library.check, error (with a trace) …
  computer     the computer's name (Settings) and computer_id, its id; version, the app's version

Only the computer named in a folder writes into it, so Dropbox never makes conflicted copies here.
The same lines are also kept on each computer (Settings > About & updates > Copy diagnostics).
Nothing in these files is sent anywhere by the app. API keys are never written (a value that looks like one is masked).
"""


def _whoami():
    if not _who:
        try:
            import syncinfo
            me = syncinfo.me()
        except Exception:  # noqa: BLE001
            me = {"id": "", "name": platform.node().split(".")[0] or "This computer"}
        try:
            import updater
            version = updater.version()
        except Exception:  # noqa: BLE001
            version = "?"
        name = re.sub(r"[^\w .()&'+-]+", "", str(me.get("name") or "")).strip().lstrip(".").strip()[:40] or "This computer"     # (a folder name: no path, no "." or "..")
        _who.update(name=name, id=str(me.get("id") or "")[:8], version=version,
                    folder="%s (%s)" % (name, str(me.get("id") or "")[:6]) if me.get("id") else name)
    return _who


def shared_dir():
    """This computer's folder of the shared log (it may not exist yet)."""
    return os.path.join(paths.ROOT, SHARED_DIR, _whoami()["folder"])


def _shared_file():
    d = shared_dir()
    base = os.path.join(d, time.strftime("%Y-%m"))
    p, n = base + ".jsonl", 1
    while True:
        try:
            if os.path.getsize(p) <= SHARED_PART:
                return p
        except OSError:
            return p
        n += 1
        p = "%s.%d.jsonl" % (base, n)


def _write_shared(rec):
    if os.environ.get("JW_SHARED_LOG", "1") == "0":
        return
    try:
        w = _whoami()
        line = json.dumps({**rec, "computer": w["name"], "computer_id": w["id"], "version": w["version"]}, ensure_ascii=False)
        p = _shared_file()
        if not os.path.isdir(os.path.dirname(p)):
            os.makedirs(os.path.dirname(p), exist_ok=True)
            readme = os.path.join(paths.ROOT, SHARED_DIR, "README.txt")
            if not os.path.exists(readme):
                with open(readme, "w", encoding="utf-8") as f:
                    f.write(README)
        with open(p, "a", encoding="utf-8") as f:
            f.write(line + "\n")
    except Exception:  # noqa: BLE001
        pass


def _clean(v):
    if isinstance(v, (int, float, bool)) or v is None:
        return v
    if isinstance(v, (list, tuple)):
        return [_clean(x) for x in list(v)[:50]]
    if isinstance(v, dict):
        return {str(k)[:40]: _clean(x) for k, x in list(v.items())[:30]}
    return KEYISH.sub("[a key, not logged]", str(v))[:2000]


def event(what, **fields):
    """Write one line: {"t", "kind": what, fields…} (a field may not be called t or kind). Never raises."""
    try:
        rec = {"t": time.strftime("%Y-%m-%d %H:%M:%S"), "kind": str(what)[:60], **{str(k)[:40]: _clean(v) for k, v in fields.items() if k not in ("t", "kind")}}
        line = json.dumps(rec, ensure_ascii=False)
        p = path()
        with _lock:
            os.makedirs(os.path.dirname(p), exist_ok=True)
            with open(p + ".lock", "a") as lk:
                try:
                    import fcntl                       # (another process of this app, a scheduled run, writes here too: cut and append one at a time)
                    fcntl.flock(lk, fcntl.LOCK_EX)
                except (ImportError, OSError):
                    pass
                try:
                    if os.path.getsize(p) > MAX:
                        os.replace(p, p + ".1")
                except OSError:
                    pass
                with open(p, "a", encoding="utf-8") as f:
                    f.write(line + "\n")
                _write_shared(rec)                     # (under the same lock: this computer's processes append one line at a time)
    except Exception:  # noqa: BLE001
        pass


def error(where, exc=None, **fields):
    """An error, with the end of the traceback of the exception being handled (if any)."""
    tb = traceback.format_exc() if exc is not None else ""
    event("error", where=where, error=("%s: %s" % (exc.__class__.__name__, exc)) if exc is not None else "", trace=tb[-1500:] if tb and tb != "NoneType: None\n" else "", **fields)


def _tail(p, limit):
    try:
        with open(p, "rb") as f:
            f.seek(0, os.SEEK_END)
            size = f.tell()
            f.seek(max(0, size - limit))
            data = f.read().decode("utf-8", "replace")
        return data if size <= limit else data.split("\n", 1)[-1]
    except OSError:
        return ""


def text(limit=600_000):
    """The header and the newest `limit` characters of the log (the older file first when the newest alone is short)."""
    try:
        import updater
        version = updater.version()
    except Exception:  # noqa: BLE001
        version = "?"
    head = ["Journal Watcher diagnostics (made on this computer; nothing in it was sent anywhere; the same lines are in the data folder's %s/ folder)" % SHARED_DIR,
            "version: %s" % version,
            "data folder: %s" % paths.ROOT,
            "this computer's folder: %s" % paths.LOCAL,
            "system: %s %s, Python %s" % (platform.system(), platform.release(), platform.python_version()),
            "now: %s" % time.strftime("%Y-%m-%d %H:%M:%S %z"), ""]
    p = path()
    body = _tail(p, limit)
    if len(body) < limit:
        body = _tail(p + ".1", limit - len(body)) + body
    return "\n".join(head) + (body or "(the log is empty)\n")


def check_library():
    """Note the library rows whose PDF is not on this computer (a sync that has not arrived, or a file that went missing). Run once after start-up, in the
    background."""
    try:
        import pipeline as pl
        rows = [r for r in pl.library() if r.get("file")]
        gone = [r["file"] for r in rows if not os.path.isfile(os.path.join(paths.ROOT, r["file"]))]
        by_dir = {}
        for f in gone:
            d = os.path.dirname(f)
            by_dir[d] = by_dir.get(d, 0) + 1
        event("library.check", rows=len(rows), missing=len(gone), folders=dict(sorted(by_dir.items(), key=lambda x: -x[1])[:15]), examples=gone[:10])
    except Exception as e:  # noqa: BLE001
        error("library.check", e)
