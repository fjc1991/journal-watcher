"""Add papers yourself: a PDF you drop onto the Library, or a DOI. They are filed exactly where the pipeline files its
downloads (Papers/YYYY-MM/<Journal>/<ym>_<ABBR>_<doi>_<slug>.pdf) and get a row in _index.csv, so the Library, the reader and
the summaries treat them like any other paper.

    importer.add_pdf(data, filename)  -> {"file", "title", "existing": bool, "note"}
    importer.add_doi("10.1287/isre.2024.0984")                       (needs a free copy: Unpaywall, arXiv, SSRN, ...)
    importer.analyse_pdf(data, filename) -> what the PDF is, by its own DOI and title: records from Crossref, each checked against the PDF (nothing is filed;
                                            the PDF waits in state/staging/ under a token)
    importer.confirm(token, fields)      -> files the staged PDF with the details you confirmed or edited ({"file", "title", "existing", "note"})
    importer.discard(tokens)             -> forgets staged PDFs
Raises ValueError with a message meant for the user.
"""
import json
import os
import re
import sys
import threading
import time
import urllib.parse
import uuid
from datetime import datetime

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import download as dl  # noqa: E402
import kinds  # noqa: E402
import pdfmeta  # noqa: E402
import prefs  # noqa: E402
import fetch_new as fx  # noqa: E402
import identity  # noqa: E402

DOI_RE = re.compile(r"\b(10\.\d{4,9}/[^\s\"<>]+)")


def clean_doi(s):
    s = urllib.parse.unquote(str(s or "")).strip()
    s = re.sub(r"^(https?://(dx\.)?doi\.org/|doi:\s*)", "", s, flags=re.I)
    m = DOI_RE.search(s)
    return m.group(1).rstrip(".,;)]") if m else ""


def crossref_meta(doi):
    """Full bibliographic record from Crossref, or None."""
    if os.environ.get("JW_OFFLINE"):          # tests and offline work: no scholarly-database lookups
        return None
    try:
        raw, _ = dl.http_get("https://api.crossref.org/works/" + urllib.parse.quote(doi, safe="/"), timeout=30,
                             headers={"Accept": "application/json"})
        it = json.loads(raw.decode("utf-8", "replace")).get("message")
    except Exception:
        return None
    return _meta_from_item(it, doi)


def _meta_from_item(it, doi=""):
    """The fields we keep of a Crossref record, or None for one without a title."""
    if not isinstance(it, dict) or not it.get("title"):
        return None
    authors = [" ".join(x for x in [a.get("given"), a.get("family")] if x) or a.get("name", "") for a in it.get("author", [])]
    return {"title": re.sub(r"\s+", " ", fx.strip_html(it["title"][0])).strip(), "authors": [a for a in authors if a],
            "container": dl.plain((it.get("container-title") or [""])[0]), "issn": it.get("ISSN") or [], "doi": it.get("DOI", doi),
            "pub_date": fx.fmt_date_parts((it.get("published") or it.get("issued") or {}).get("date-parts")),
            "url": it.get("URL") or "https://doi.org/" + (it.get("DOI") or doi), "volume": it.get("volume", ""), "issue": it.get("issue", ""),
            "pages": it.get("page", ""), "publisher": it.get("publisher", ""), "type": it.get("type", ""), "subtype": it.get("subtype", ""),
            "group_title": dl.plain(it.get("group-title") or ""), "institution": dl.plain(((it.get("institution") or [{}])[0] or {}).get("name", "") if isinstance(it.get("institution"), list) else ""),
            "event": dl.plain((it.get("event") or {}).get("name", "") if isinstance(it.get("event"), dict) else ""),
            "abstract": fx.cr_strip_jats(it.get("abstract")), "keywords": it.get("subject") or []}


def crossref_search(title, rows=4, strict=False):
    """The records Crossref finds for a title (best first), as crossref_meta gives them; [] when nothing is found or it cannot be reached (strict: an answer that
    did not come raises OSError instead, so "not found" and "not asked" can be told apart). Only the title is sent."""
    if os.environ.get("JW_OFFLINE") or len(str(title or "").strip()) < 8:
        return []
    try:
        raw, _ = dl.http_get("https://api.crossref.org/works?query.bibliographic=%s&rows=%d" % (urllib.parse.quote(str(title)[:250]), rows), timeout=30,
                             headers={"Accept": "application/json"})
        items = json.loads(raw.decode("utf-8", "replace")).get("message", {}).get("items") or []
    except Exception as e:
        if strict:
            raise OSError("Crossref did not answer (%s)" % str(e)[:80])
        return []
    return [m for m in (_meta_from_item(it) for it in items) if m and m.get("doi")]


def _watched():
    """The watched journals, and SSRN (pipeline.journals adds it the same way: archive searches file SSRN papers as journal "SSRN", abbr "SSRN")."""
    js = dl.load_json(os.path.join(dl.BASE, "journals.json"), {"journals": []})["journals"]
    if not any(j.get("abbr") == "SSRN" for j in js):
        js = js + [{"name": "SSRN", "abbr": "SSRN", "doi_prefix": fx.SSRN_PREFIX, "crossref_type": "posted-content"}]
    return js


def _is_series(j):
    """A watched entry that is a preprint or working-paper series (NBER, SSRN), not a journal."""
    return j.get("doi_prefix") in kinds.PREPRINT_SERIES or j.get("crossref_type") == "posted-content"


def journal_for(meta, kind="journal"):
    """(name, abbr) where a paper of this kind is filed. In order: a watched journal by ISSN, or by its exact name (for any kind: it really is that journal); by its
    abbreviation, or a DOI prefix that belongs to ONE watched entry when no venue is known (only for a journal article, or for a preprint when the entry is a preprint
    series such as NBER); the spelling of a venue already in your library (same name, any case: the same folder and abbreviation); else the venue's own name (made safe
    as a folder name) with a new abbreviation that no other venue uses. A preprint with no venue is named by its DOI's series (SSRN, arXiv…)."""
    kind = kind if kind in kinds.PAPER_KINDS else "journal"
    js = _watched()
    issns = {str(x).strip() for x in (meta.get("issn") or [])}
    cont = re.sub(r"\s+", " ", dl.plain(meta.get("container") or "")).strip()
    for j in js:
        if j.get("issn") and j["issn"] in issns:
            return j["name"], j["abbr"]
    for j in js:
        if cont and cont.lower() == j["name"].lower():
            return j["name"], j["abbr"]
    for j in js:
        if cont and cont.lower() == j["abbr"].lower() and (kind == "journal" or (kind == "preprint" and _is_series(j))):
            return j["name"], j["abbr"]
    if not cont:
        hits = [j for j in js if j.get("doi_prefix") and (meta.get("doi") or "").startswith(j["doi_prefix"] + "/") and (kind == "journal" or (kind == "preprint" and _is_series(j)))]
        if len(hits) == 1:
            return hits[0]["name"], hits[0]["abbr"]
        if kind == "preprint":
            cont = kinds.series_of(meta.get("doi"))
    rows = library_rows()
    watched = {j["abbr"].upper() for j in js}
    if cont:
        same = next((r for r in rows if (r.get("journal") or "").strip().lower() == cont.lower() and r.get("journal") != "Books"), None)
        if same:
            return same["journal"], same.get("abbr") or kinds.venue_abbr(same["journal"], kind, watched)
    name = kinds.clean_venue(cont, kind) if kind != "journal" or cont else "Other"
    if name == "Other":
        return "Other", "OTH"
    same = next((r for r in rows if (r.get("journal") or "").strip().lower() == name.lower()), None)
    if same:
        return same["journal"], same.get("abbr") or "OTH"
    taken = watched | {(r.get("abbr") or "").upper() for r in rows if (r.get("journal") or "").strip().lower() != name.lower()}
    return name, kinds.venue_abbr(name, kind, taken)


TITLE_FIT = 0.8            # share of content words two titles must have in common (of all the words in either) to be the same title


def _paper(meta, kind="journal"):
    name, abbr = journal_for(meta, kind)
    pd = meta.get("pub_date") or ""
    if re.fullmatch(r"\d{4}", pd):
        pd += "-01"
    return {"title": meta["title"], "authors": meta.get("authors", []), "doi": meta["doi"], "url": meta.get("url", ""),
            "journal": name, "abbr": abbr, "pub_date": pd or datetime.now().strftime("%Y-%m-%d"), "topics": []}


def _same(row, p):
    """Is this index row the paper p? Two DOIs decide when both are known (different DOIs are different papers); otherwise the normalised title does
    (a paper filed without a DOI is still recognised once Crossref supplies one, and the other way round)."""
    d1, d2 = (row.get("doi") or "").strip().lower(), (p.get("doi") or "").strip().lower()
    if d1 and d2:
        return d1 == d2
    t1, t2 = fx.norm_title(dl.plain(row.get("title"))), fx.norm_title(dl.plain(p.get("title")))      # ("&amp;" and "&" are the same title)
    return bool(t1) and t1 == t2


def _existing(p):
    """Relative file path if this paper is already in the library."""
    idx = os.path.join(dl.PAPERS, "_index.csv")
    if os.path.exists(idx):
        import csv
        with open(idx, newline="") as f:
            for r in csv.DictReader(f):
                if r["status"] == "ok" and r["file"] and _same(r, p) and os.path.exists(os.path.join(dl.ROOT, r["file"])):
                    return r["file"]
    try:                                               # a title or DOI you corrected (details.py keeps it beside the PDF, not in the index): the library's rows carry it
        import pipeline as pl
        if os.path.realpath(pl.PAPERS) == os.path.realpath(dl.PAPERS):
            for r in pl.library():
                if r.get("file") and r.get("journal") != "Books" and _same({"doi": r.get("doi"), "title": r.get("title")}, p) and os.path.exists(os.path.join(dl.ROOT, r["file"])):
                    return r["file"]                   # (as above: a row whose PDF is gone is not a copy you have, so a drop files the PDF again in its place)
    except Exception:  # noqa: BLE001
        pass
    return None


def _missing(p):
    """Relative file path of this paper's library row when its PDF is not on disk (it never arrived through Dropbox, or went missing), else None. A PDF dropped for
    such a paper is put back at that path (_replace), so its notes, highlights, summary, folders and reading status are with it again."""
    import csv
    idx = os.path.join(dl.PAPERS, "_index.csv")
    rows = []
    if os.path.exists(idx):
        with open(idx, newline="", encoding="utf-8") as f:
            rows = [r for r in csv.DictReader(f) if r.get("status") == "ok" and r.get("file")]
    try:
        import pipeline as pl
        if os.path.realpath(pl.PAPERS) == os.path.realpath(dl.PAPERS):
            rows += [r for r in pl.library() if r.get("file") and r.get("journal") != "Books"]
    except Exception:  # noqa: BLE001
        pass
    for r in rows:
        if _same({"doi": r.get("doi"), "title": r.get("title")}, p) and not os.path.exists(os.path.join(dl.ROOT, r["file"])) and r["file"].lower().endswith(".pdf"):
            return r["file"]
    return None


def check_existing(doi, title):
    """Path of the paper in your library with this DOI / title, or "" (the review dialog asks again when you pick another record or edit the boxes)."""
    return _existing({"doi": clean_doi(doi) if str(doi or "").strip() else "", "title": title}) or ""


_LOCK = threading.RLock()      # one filing at a time (re-entrant: books.confirm holds it around its own checks and then files): the check for a duplicate, the free file name and the index row belong together


def library_rows():
    """The rows of Papers/_index.csv that are in the library (status ok)."""
    import csv
    idx = os.path.join(dl.PAPERS, "_index.csv")
    if not os.path.exists(idx):
        return []
    with open(idx, newline="", encoding="utf-8") as f:
        return [r for r in csv.DictReader(f) if r.get("status") == "ok" and r.get("file")]


def _file(p, data, note, after=None):
    """File a PDF like the pipeline does. after(dest): called once the PDF is written and before the index row (books write their files beside it there)."""
    with _LOCK:
        ex = _existing(p)
        if ex:
            return {"file": ex, "title": p["title"], "existing": True, "note": "already in your library"}
        dest = dl.out_path(p)
        if os.path.exists(dest):                       # another paper with the same month, journal and first title words (no DOI to tell them apart): never overwrite it
            stem, ext = os.path.splitext(dest)
            n = 2
            while os.path.exists("%s-%d%s" % (stem, n, ext)):
                n += 1
            dest = "%s-%d%s" % (stem, n, ext)
        tmp = dest + ".tmp"
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, dest)
        rel = os.path.relpath(dest, dl.ROOT)
        try:
            import diaglog
            diaglog.event("import.pdf", file=rel, bytes=len(data), on_disk=os.path.getsize(dest) if os.path.exists(dest) else None, title=(p.get("title") or "")[:120])
        except Exception:  # noqa: BLE001
            pass
        if after:
            after(dest)
        dl.save_index(p, rel, "ok", note)
        return {"file": rel, "title": p["title"], "existing": False, "note": note}


def _sniff(data):
    """(doi, title) guessed from the PDF itself: first pages' text for a DOI, document info / largest type for the title."""
    import pymupdf
    doi = title = ""
    with pymupdf.open(stream=data, filetype="pdf") as doc:
        text = "".join(doc[i].get_text() for i in range(min(2, len(doc))))
        m = DOI_RE.search(text)
        doi = m.group(1).rstrip(".,;)]") if m else ""
        title = (doc.metadata or {}).get("title") or ""
        if len(title.strip()) < 8 or title.lower().endswith((".pdf", ".docx", ".tex")):
            best = (0, "")
            for b in doc[0].get_text("dict")["blocks"]:
                for ln in b.get("lines", []):
                    for sp in ln["spans"]:
                        if sp["size"] > best[0] and len(sp["text"].strip()) > 6:
                            best = (sp["size"], sp["text"].strip())
            title = best[1]
    return doi, re.sub(r"\s+", " ", title).strip()


def add_pdf(data, filename="paper.pdf", doi=""):
    if not dl.is_pdf(data):
        raise ValueError("That doesn’t look like a complete PDF.")
    sniffed, title = _sniff(data)
    doi = clean_doi(doi) or sniffed
    meta = crossref_meta(doi) if doi else None
    if meta:
        kind, venue, label = kinds.from_crossref(meta)
        meta = dict(meta, container=venue or meta.get("container"))          # (as the review dialog does: an SSRN record's "SSRN Electronic Journal" is the series SSRN)
        p, note = _paper(meta, kind), "added by you (metadata from Crossref)"
        return _file(p, data, note, after=lambda dest: kinds.write_sidecar(dest, kind, p["journal"], label, dl.index_key(p), meta.get("type") or ""))
    else:
        got = pdfmeta.read(data)                           # no record anywhere: what the first page itself prints
        if pdfmeta.needs_ai(got) and prefs.get_settings().get("details_ai"):      # the rules are not sure: the AI reads the page too, as in the review dialog (same switch, same budget)
            try:
                got, _ = pdfmeta.with_ai(data, got)
            except ImportError:
                pass
        title = title or got["title"] or re.sub(r"[_-]+", " ", os.path.splitext(os.path.basename(filename))[0]).strip() or "Untitled paper"
        names = [a["name"] for a in got["authors"]] if got["sure"] == "high" else []      # (nobody checks this add in a dialog: only a reading that is sure is filed)
        kind = got["kind"] or "journal"
        p = _paper({"title": title, "authors": names, "doi": doi, "url": "https://doi.org/" + doi if doi else "", "container": got["venue"], "issn": [], "pub_date": got["year"]}, kind)
        note = "added by you (details read from the PDF’s first page: please check)" if names else "added by you (no metadata found: check the title)"
        det = pdfmeta.clean(dict(got, authors=got["authors"] if names else []))
        return _file(p, data, note, after=lambda dest: kinds.write_sidecar(dest, kind, p["journal"], "", dl.index_key(p), "", det))


def add_doi(doi):
    doi = clean_doi(doi)
    if not doi:
        raise ValueError("Paste a DOI such as 10.1287/isre.2024.0984 or a doi.org link.")
    meta = crossref_meta(doi)
    if not meta:
        raise ValueError("Crossref doesn’t know that DOI (or can’t be reached).")
    kind, venue, label = kinds.from_crossref(meta)
    meta = dict(meta, container=venue or meta.get("container"))
    p = _paper(meta, kind)
    ex = _existing(p)
    if ex:
        return {"file": ex, "title": p["title"], "existing": True, "note": "already in your library"}
    data, note, refused = None, "", ""
    url = dl.try_unpaywall(doi, dl.load_env().get("UNPAYWALL_EMAIL"))
    if url:
        try:
            raw, _ = dl.http_get(url, timeout=60)
            if dl.is_pdf(raw):
                verdict, why, _ = identity.check(p, raw)
                if verdict != "mismatch":
                    data, note = raw, "added by DOI (open access, Unpaywall)"
                else:
                    refused = "wrong paper via Unpaywall: %s" % why
        except Exception:
            pass
    if not data:
        import open_copies
        raw, label = open_copies.find_open_copy(doi, p["title"], dl.http_get, authors=p.get("authors"))
        if raw:
            data, note = raw, "added by DOI (%s)" % label
        elif label.startswith("wrong paper"):
            refused = refused or label
    if not data:
        raise ValueError("No free copy of “%s” was found%s. Download the PDF through your library and drop it onto the Library page — "
                         "the DOI will be recognised." % (p["title"][:80], " (a PDF came back, but it is not this paper: %s)" % refused.split(": ", 1)[-1] if refused else ""))
    return _file(p, data, note, after=lambda dest: kinds.write_sidecar(dest, kind, p["journal"], label, dl.index_key(p), meta.get("type") or ""))


# ---------------------------------------------------------------- review before filing: analyse, then confirm
# A dropped PDF is first ANALYSED: what the PDF says about itself (the DOIs printed in its text and metadata, its title), the records Crossref has for those DOIs and for that
# title, and each record checked against the PDF (identity.check by title and authors, never by the DOI the record was found with: that DOI came from the PDF itself and
# would prove nothing). Nothing is filed. The PDF waits in state/staging/ under a random token; you check or correct the details, and CONFIRM files it.
STAGING = os.path.join(dl.LOCAL, "staging")
STAGE_HOURS = 24
TOKEN_RE = re.compile(r"[0-9a-f]{32}")


def _staged_path(token):
    return os.path.join(STAGING, token + ".pdf") if isinstance(token, str) and TOKEN_RE.fullmatch(token) else None


def sweep():
    """Forget staged PDFs nobody confirmed or cancelled within STAGE_HOURS (the server does this when it starts and at every import call). Returns how many."""
    n = 0
    if not os.path.isdir(STAGING):
        return 0
    cut = time.time() - STAGE_HOURS * 3600
    for name in os.listdir(STAGING):
        p = os.path.join(STAGING, name)
        try:
            if os.path.getmtime(p) < cut:
                os.remove(p); n += 1
        except OSError:
            pass
    return n


def _waiting(token):
    """Path of the staged PDF for this token if it is still waiting (it exists and is not older than STAGE_HOURS), else None."""
    path = _staged_path(token)
    try:
        if path and os.path.getmtime(path) >= time.time() - STAGE_HOURS * 3600:
            return path
    except OSError:
        pass
    return None


def _stage(data, bind=None):
    """Keep a PDF until you say what to do with it; returns its token. bind: what it is waiting for (a paper of a run, {"run", "id"}): only that may take it."""
    os.makedirs(STAGING, exist_ok=True)
    sweep()
    token = uuid.uuid4().hex
    if bind is not None:
        with open(os.path.join(STAGING, token + ".attach.json"), "w", encoding="utf-8") as f:
            json.dump(bind, f)
    tmp = os.path.join(STAGING, token + ".tmp")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, _staged_path(token))
    return token


def take_staged(token, fn, expect):
    """Hand a staged PDF to fn(data) once: the token is claimed first (of two requests for it only one gets the PDF), it must be waiting for `expect` (the paper it was
    checked against: a PDF staged for another paper, or by the Library's import, is refused), and if fn fails the PDF waits again. Returns fn's answer."""
    path = _waiting(token)
    gone = ValueError("That PDF is no longer waiting to be added: drop it again.")
    if not path:
        raise gone
    try:
        with open(path[:-4] + ".attach.json", encoding="utf-8") as f:
            bound = json.load(f)
    except (OSError, ValueError):
        bound = None
    if bound != expect:
        raise ValueError("That PDF was not checked against this paper: drop it on the paper's card again.")
    claimed = path + ".claimed"
    try:
        os.replace(path, claimed)
    except OSError:
        raise gone
    try:
        with open(claimed, "rb") as fh:
            data = fh.read()
        res = fn(data)
    except Exception:
        try:
            os.replace(claimed, path)
        except OSError:
            pass
        raise
    for extra in (claimed, path[:-4] + ".attach.json"):
        try:
            os.remove(extra)
        except OSError:
            pass
    return res


def discard(tokens):
    """Forget staged PDFs (Cancel, or papers you unticked). Returns how many were removed."""
    n = 0
    for t in tokens or []:
        p = _staged_path(t)
        if p:
            for extra in (p + ".conv", p[:-4] + ".conv", p + ".claimed", p[:-4] + ".attach.json"):          # (a book staged with its converted copy; a PDF staged for a paper of a run)
                try:
                    os.remove(extra)
                except OSError:
                    pass
        if p and os.path.exists(p):
            try:
                os.remove(p); n += 1
            except OSError:
                pass
    return n


def _read(data):
    """What a PDF says about itself: {"dois": [...], "title": str, "pages": n, "scan": bool}. The DOIs come from the text before its reference list (a paper cites other papers'
    DOIs) and from its metadata, in the order they appear."""
    r = identity.read_pdf(data)
    seen, dois = set(), []
    for src in (r["text"], r["meta"]):
        for m in DOI_RE.finditer(src):
            d = m.group(1).rstrip(".,;)]")
            if d.lower() not in seen:
                seen.add(d.lower()); dois.append(d)
    meta_title = r["meta_title"] if len(r["meta_title"]) >= 8 and not r["meta_title"].lower().endswith((".pdf", ".docx", ".tex", ".doc")) else ""
    first = ""
    try:
        import pymupdf
        with pymupdf.open(stream=data, filetype="pdf") as doc:
            first = doc[0].get_text() if len(doc) else ""
    except Exception:  # noqa: BLE001
        pass
    kind, venue, label = kinds.from_text(first) if first else (None, "", "")
    if kind is None and kinds.thesis_in(r["text"][:6000]):
        kind, label = "other", "Thesis"
    got = pdfmeta.read(data)                        # what the first page prints: the authors with their affiliations, the conference in the footer…
    if kind is None and got["kind"]:
        kind, venue = got["kind"], got["venue"]
    title = _pick_title(meta_title, got["title"], r["headline"], first)
    return {"dois": dois[:4], "title": re.sub(r"\s+", " ", title or "").strip(), "pages": r["pages_read"], "scan": bool(r["pages_read"] and r["scans"] * 2 >= r["pages_read"] and r["words"] < 60),
            "kind": kind, "venue": venue, "label": label, "got": got, "text": r["text"][:30000]}


def _pick_title(meta_title, layout_title, headline, first_page):
    """The PDF's title. The title embedded in the file's metadata is used only when the first page prints it: it is often something else ("Microsoft Word -
    draft3", or LaTeX spacing such as "12plus3minus7…" that hyperref copied in front of the title). Otherwise the page's largest text, then the title read from the
    page's layout (pdfmeta); the metadata title only when the page gives nothing (a scan)."""
    if meta_title and first_page and identity.title_score(meta_title, first_page) >= identity.TITLE_FULL:
        return meta_title
    return headline or layout_title or meta_title


def title_fits(record_title, pdf_title):
    """Is record_title the title the PDF prints, not merely a title whose words are in it? The same content words, or the same main title (long enough
    to identify a paper) with or without a subtitle. "Epistemic Warrant" (a book chapter) is in "Epistemic Warrant for LLM Recommendations" but is not its title. True when
    either title is unknown: there is nothing to tell them apart."""
    a, b = set(identity.content_words(pdf_title or "")), set(identity.content_words(record_title or ""))
    if not a or not b or a == b:
        return True
    for x, y in ((pdf_title, record_title), (record_title, pdf_title)):
        main = identity.main_title(x)
        if main != x and identity.squash(main) == identity.squash(identity.main_title(y)) and not identity.is_short(main):
            return True                                # (one without its subtitle, or both with the same main title and another subtitle: a version of the same work)
    return len(a & b) / len(a | b) >= TITLE_FIT


def page_details(got, note=""):
    """What the review dialog is told of a first page's reading (pdfmeta.read / with_ai): the names for the authors box, the people with what stands under each name,
    and how it was read. The page's text itself is not sent."""
    return {"authors": [a["name"] for a in got.get("authors") or []], "people": got.get("authors") or [], "abstract": got.get("abstract") or "", "keywords": got.get("keywords") or [],
            "conference": got.get("conference") or "", "year": got.get("year") or "", "paper_type": got.get("paper_type") or "", "sure": got.get("sure") or "", "by": got.get("by") or "",
            "ai": got.get("ai") or None, "ai_note": note}


def _candidate(meta, source, data, printed):
    """One record, with what the PDF says about it."""
    verdict, reason, ev = identity.check({"title": meta["title"], "doi": "", "authors": meta.get("authors") or []}, data)
    pd = meta.get("pub_date") or ""
    au = ev.get("authors")
    kind, venue, label = kinds.from_crossref(meta)
    return {"title": meta["title"], "authors": meta.get("authors") or [], "journal": venue or "", "pub_date": pd, "year": pd[:4], "doi": meta.get("doi") or "",
            "url": meta.get("url") or "", "source": source, "doi_printed": printed, "verdict": verdict, "reason": reason, "title_score": ev.get("title") or 0.0,
            "authors_found": au is not None and au >= identity.AUTHORS_MIN, "type": meta.get("type") or "", "kind": kind, "label": label, "issn": list(meta.get("issn") or [])}


def _strong(c):
    """A record the PDF backs up independently: its title is on the PDF AND its authors are (or the PDF itself prints the record's DOI). A title alone is not enough to call it confirmed."""
    return c["verdict"] == "match" and (c["authors_found"] or c["doi_printed"])


def analyse_pdf(data, filename="paper.pdf", use_ai=None):
    """Look at a PDF and stage it; files nothing. Returns {"token", "name", "pdf": {title, dois, pages, scan}, "candidates": [up to 3 records, best first], "pick": index of the
    best one or -1, "confidence": "high" (the title, and the authors if known, are on the PDF's first pages) | "check" | "none", "existing": path of the paper if you already have it}."""
    if not dl.is_pdf(data):
        raise ValueError("That doesn’t look like a complete PDF.")
    info = _read(data)
    guess = info["title"] or re.sub(r"\s*\(\d+\)$", "", re.sub(r"\s+", " ", re.sub(r"[_-]+", " ", os.path.splitext(os.path.basename(filename))[0])).strip())      # (the "(3)" a browser adds to a second download is not part of the title)
    guess_from_pdf = bool(info["title"])
    cands, seen = [], set()

    def add(meta, source):
        key = (meta.get("doi") or "").lower() or fx.norm_title(meta["title"])
        if not key or key in seen:
            return
        seen.add(key)
        cands.append(_candidate(meta, source, data, (meta.get("doi") or "").lower() in {d.lower() for d in info["dois"]}))
    for d in info["dois"][:3]:
        m = crossref_meta(d)
        if m:
            add(m, "doi")
    if not any(_strong(c) for c in cands):                      # no printed DOI led to a record the PDF backs up: search by the title
        for m in crossref_search(guess):
            add(m, "title")
    cands.sort(key=lambda c: (c["verdict"] == "match", c["verdict"] != "mismatch", c["doi_printed"], c["title_score"]), reverse=True)
    cands = cands[:3]
    got, ai_note = info["got"], ""
    if use_ai is None:
        use_ai = bool(prefs.get_settings().get("details_ai"))
    if use_ai and not any(_strong(c) for c in cands) and pdfmeta.needs_ai(got):      # no record the PDF backs up, and the rules are not sure who wrote it: the AI reads the first page
        try:
            got, ai_note = pdfmeta.with_ai(data, got)
        except ImportError:
            ai_note = "The AI backend isn’t installed."
        if info["kind"] is None and got.get("kind"):
            info["kind"], info["venue"] = got["kind"], got["venue"]
        if not guess_from_pdf and got.get("title"):
            guess = got["title"]
    for c in cands:
        c["title_fits"] = not guess_from_pdf or title_fits(c["title"], guess) or (c["doi_printed"] and identity.title_score(c["title"], info["text"]) >= identity.TITLE_FULL)
        # (a record found by a DOI the PDF prints: its title is the PDF's, or is printed in full on its first pages; a long title cut off in the headline, or set in
        #  small capitals ("R EVIEW M ODERATION"), still counts; a stale record whose title is not on the PDF does not)
    pick = 0 if cands and cands[0]["verdict"] != "mismatch" and cands[0]["title_fits"] else -1
    hint = ""
    if pick < 0 and cands and cands[0]["verdict"] != "mismatch":
        # the record's title is on the PDF but is not the PDF's title: a shorter or another paper sharing words with it (it stays in the list to choose by hand)
        hint = "Crossref's closest record is titled “%s”, which is not this PDF's title: check before using it." % cands[0]["title"][:120]
    if pick == 0 and info["kind"] == "preprint" and cands[0]["kind"] == "journal" and cands[0]["source"] == "title" and not cands[0]["doi_printed"]:
        # the PDF is stamped as a preprint (arXiv, NBER, SSRN) and the record was found only by its title: that is the published version, not this PDF
        hint = "Crossref has a published version in %s; this PDF looks like the %s preprint." % (cands[0]["journal"] or "a journal", info["venue"] or "")
        pick = -1
    top = cands[pick] if pick >= 0 else {"doi": "", "title": guess}
    kind = top.get("kind") if pick >= 0 else (info["kind"] or "journal")
    if not hint:
        if pick >= 0 and top.get("kind") != "journal":
            hint = "Crossref lists this as %s." % {"preprint": "a preprint", "conference": "a conference paper"}.get(top["kind"], ("a " + top["label"].lower()) if top.get("label") else "something other than a journal article")
            if top.get("type") in ("book", "monograph", "edited-book"):
                hint = "Crossref lists this as a whole book: choose Book to add it with its chapters."
        elif pick < 0 and info["kind"]:
            hint = "The PDF says it is %s." % ("an %s preprint" % info["venue"] if info["kind"] == "preprint" and info["venue"] in ("arXiv",) else "a %s working paper" % info["venue"].replace(" Working Papers", "") if info["kind"] == "preprint" and info["venue"] else
                                             "a preprint" if info["kind"] == "preprint" else "a conference paper" if info["kind"] == "conference" else "a " + (info["label"] or "report").lower())
    ex = _existing({"doi": top.get("doi"), "title": top.get("title")})
    gone = "" if ex else (_missing({"doi": top.get("doi"), "title": top.get("title")}) or "")
    if gone:                                             # (said first: it decides where the PDF goes)
        hint = ("Your library lists this paper but its PDF is missing: this PDF will be put back in its place, with its notes and folders." + (" " + hint if hint else ""))
    return {"token": _stage(data), "name": filename, "pdf": {"title": guess, "dois": info["dois"], "pages": info["pages"], "scan": info["scan"], "kind": info["kind"], "venue": info["venue"], "label": info["label"],
                                                             "details": page_details(got, ai_note)},
            "candidates": cands, "pick": pick, "kind": kind or "journal", "kind_hint": hint,
            "confidence": "none" if not cands else "high" if pick == 0 and _strong(cands[0]) and cands[0]["title_fits"] else "check", "existing": ex or "", "missing": gone}


def _replace(ex, data, title, authors, det, f):
    """Replace the PDF of the paper at `ex` (a library path) with `data`, keeping its notes, highlights, summary, folders and reading status; the dialog's
    details (title, authors with what stands under them, abstract, keywords, session…) are kept as corrections beside it (details.py)."""
    import deletion
    import details
    r = deletion.replace_pdf(ex, data)
    fields = dict(det, title=title)
    if det.get("authors") or authors:
        fields["authors"] = det.get("authors") or [{"name": a} for a in authors]
    note = ""
    try:
        details.save(ex, fields)
    except ValueError as e:                               # (the PDF is replaced all the same; the details could not be kept)
        note = str(e)
    return {"file": ex, "title": title, "existing": True, "replaced": True, "undo": r["undo"],
            "note": ("the PDF was replaced" if r["undo"] else "its missing PDF is back") + (" (" + note + ")" if note else "")}


def _clean_text(v, limit):
    return re.sub(r"\s+", " ", str(v or "")).strip()[:limit]


def date_ok(s):
    """A real calendar date written as YYYY, YYYY-MM or YYYY-MM-DD (not 2024-13, not 2024-02-31, nothing after it)."""
    s = str(s or "")
    if not re.fullmatch(r"\d{4}(-\d{2}(-\d{2})?)?", s):
        return False
    try:
        datetime.strptime(s, {4: "%Y", 7: "%Y-%m", 10: "%Y-%m-%d"}[len(s)])
    except ValueError:
        return False
    return int(s[:4]) >= 1000


def confirm(token, fields):
    """File a staged PDF with the details you confirmed or corrected. fields: title (required), authors (a list or "A; B"), journal, pub_date (YYYY, YYYY-MM or YYYY-MM-DD, or empty),
    doi, source ("crossref" = a record taken as it is, "edited" = a record you changed, "hand" = typed by you). Raises ValueError with a message for the user; a PDF refused for its
    details stays staged so you can correct them. The token is claimed before filing, so two requests for it cannot both file the PDF."""
    f = fields if isinstance(fields, dict) else {}
    if f.get("kind") == "book":                         # a book (PDF or EPUB): books.py files it
        import books
        return books.confirm(token, f)
    path = _waiting(token)
    if not path:
        raise ValueError("That PDF is no longer waiting to be added: drop it again.")
    title = _clean_text(f.get("title"), 500)
    if not title:
        raise ValueError("The title is empty: give the paper a title.")
    date = re.sub(r"\s+", " ", str(f.get("pub_date") or "")).strip()
    if date and not date_ok(date):
        raise ValueError("The date must be a year (2024), a month (2024-05) or a day (2024-05-17), or empty.")
    authors = f.get("authors")
    authors = re.split(r"\s*;\s*", str(authors or "")) if not isinstance(authors, list) else authors
    authors = [a for a in (_clean_text(x, 120) for x in authors[:100]) if a]
    doi = clean_doi(f.get("doi")) if str(f.get("doi") or "").strip() else ""
    kind = f.get("kind") if f.get("kind") in kinds.PAPER_KINDS else "journal"          # (missing, "paper" or anything else: a journal article, as before)
    issn = [str(x)[:12] for x in (f.get("issn") or []) if isinstance(x, str)][:4] if isinstance(f.get("issn"), list) else []
    meta = {"title": title, "authors": authors, "doi": doi, "url": "https://doi.org/" + doi if doi else "", "container": _clean_text(f.get("journal"), 120), "issn": issn, "pub_date": date}
    label = f.get("label") if f.get("label") in kinds.LABELS and kind == "other" else ""
    det = pdfmeta.clean(f.get("details"))               # affiliations and e-mails, abstract, keywords, the conference in full, your note (kept beside the PDF)
    note = {"crossref": "added by you (metadata from Crossref, confirmed by you)", "edited": "added by you (metadata from Crossref, edited by you)"}.get(f.get("source"), "added by you (details typed by you)")
    claimed = path + ".claimed"
    try:
        os.replace(path, claimed)                        # atomic: of two requests for this token only one gets here
    except OSError:
        raise ValueError("That PDF is no longer waiting to be added: drop it again.")
    try:
        with open(claimed, "rb") as fh:
            data = fh.read()
        p = _paper(meta, kind)
        ex = _existing(p) if f.get("replace") else None
        if not ex:
            ex = _missing(p)                             # your library has this paper but not its PDF: the PDF goes back in its place, with its notes and folders
        if ex:
            import books
            if books.is_book(ex):                        # (a book is never replaced from a paper drop: it is "already in your library")
                ex = None
        if ex:                                           # you already have it and chose Replace: the new PDF takes the old one's place, which goes to the bin
            res = _replace(ex, data, title, authors, det, f)
        else:
            res = _file(p, data, note, after=lambda dest: kinds.write_sidecar(dest, kind, p["journal"], label, dl.index_key(p), f.get("type") or "", det))
    except Exception as e:
        try:
            import diaglog
            diaglog.error("import.confirm", e, title=str(title)[:120])
        except Exception:  # noqa: BLE001
            pass
        try:
            os.replace(claimed, path)                    # filing failed: the PDF waits again
        except OSError:
            pass
        raise
    try:
        os.remove(claimed)
    except OSError:
        pass
    return res
