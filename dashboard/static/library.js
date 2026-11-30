// Library front door: search + filters, reading status and stars, virtual folders, "continue reading", adding your own papers,
// exports (BibTeX / RIS / notes / annotated PDF), the highlights hub and the library-wide tag manager.
// index.html calls window.LibraryUI.init({...}) once and delegates the Library's rows and home page here.
import {notifyError, $, $$, esc, api, fileUrl, debounce, toast, COLORS, colorOf, ico, pageHead, md, progress, BOOK_HOW, BOOK_STALE, bookEmpty, aboutCost, aboutRange, exactCost, budgetOk} from "./state.js";
import {editDetails, readMany} from "./details.js";

let ctx = null;
const F = {q: "", status: "", star: false, folder: "", journal: "", year: "", tag: "", kind: "", notes: false, sort: "", list: false, tab: "papers"};
let FOLDERS = [], TAGS = [], SMART = [];
const FILTER_KEYS = ["q", "status", "folder", "journal", "year", "tag", "kind"];
// what kind of work a paper is (kinds.py): the tag on its row and the Type filter
const KINDS = [["journal", "Journal articles", "Journal article"], ["preprint", "Preprints and working papers", "Preprint or working paper"], ["conference", "Conference papers", "Conference paper"], ["other", "Reports, theses and other", "Report, thesis or other"]];
const kindTag = r => r.kind === "preprint" ? "Preprint" : r.kind === "conference" ? "Conference" : r.kind === "other" ? (r.kind_label || "Other") : "";
const SEL = new Set();
const ST = {toread: "To read", reading: "Reading", read: "Read"};
const lib = () => ctx.getLib();
const authors = a => { const xs = Array.isArray(a) ? a : (a ? String(a).split(/;\s*/) : []); return xs.slice(0, 4).join(", ") + (xs.length > 4 ? ` +${xs.length - 4} more` : ""); };
// where a paper is in the list the page holds. The Map is made once per list: index.html replaces the whole array on every reload (LIB = await api(...)) and nothing
// adds to it, removes from it or reorders it in place, so "is it still the same array" is all there is to check. (As findIndex did: the first row with that file, or -1.)
let IDX = null, IDX_OF = null;
const byFile = f => {
  const L = lib();
  if (IDX_OF !== L) { IDX = new Map(); L.forEach((r, i) => { if (!IDX.has(r.file)) IDX.set(r.file, i); }); IDX_OF = L; }
  const i = IDX.get(f); return i === undefined ? -1 : i;
};
const q2s = o => Object.entries(o).filter(([, v]) => v !== "" && v !== false && v != null).map(([k, v]) => k + "=" + encodeURIComponent(v === true ? "1" : v)).join("&");

async function loadFolders() { try { FOLDERS = await api("/api/folders"); } catch (e) { FOLDERS = []; } ctx && ctx.syncNav && ctx.syncNav(); }
async function loadSmart() { try { SMART = (await api("/api/smart")).searches; } catch (e) { SMART = []; } }
async function loadTags() { try { TAGS = (await api("/api/tags")).tags; } catch (e) { TAGS = []; } }
const folderName = id => id === "~none" ? "not in any folder" : (FOLDERS.find(f => f.id === id) || {}).name || id;
// ---- folders inside folders: a folder shows its own papers and those of every folder under it
const folderLabel = f => ((f && f.path) || [f ? f.name : ""]).join(" › ");                      // "WITS26 › Session 1B"
const byName = (a, b) => a.name.localeCompare(b.name, undefined, {numeric: true, sensitivity: "base"});
// a folder, then what is inside it, then the next (walked through the tree itself: sorting the written-out paths would put "WITS26 - posters" between WITS26 and its own folders)
const folderTree = () => { const ids = new Set(FOLDERS.map(f => f.id)), walk = p => FOLDERS.filter(f => ((f.parent && ids.has(f.parent)) ? f.parent : "") === p).sort(byName).flatMap(f => [f, ...walk(f.id)]); return walk(""); };
const folderRoots = () => FOLDERS.filter(f => !f.parent);
const folderKids = id => FOLDERS.filter(f => f.parent === id);
let famMemo = {of: null, by: {}};
function famOf(id) {                                                                            // the folder and every folder under it
  if (famMemo.of !== FOLDERS) famMemo = {of: FOLDERS, by: {}};
  if (famMemo.by[id]) return famMemo.by[id];
  const out = new Set([id]); let grew = true;
  while (grew) { grew = false; for (const f of FOLDERS) if (f.parent && out.has(f.parent) && !out.has(f.id)) { out.add(f.id); grew = true; } }
  return (famMemo.by[id] = out);
}
const inFolder = (r, id) => { const fam = famOf(id); return (r.folders || []).some(x => fam.has(x)); };
const indent = f => "\u00a0\u00a0\u00a0".repeat(f.depth || 0);
const download = url => { const a = document.createElement("a"); a.href = url; a.download = ""; document.body.append(a); a.click(); a.remove(); };

// a paper whose AI summary is written, or a book whose overview of the whole book is (read from its own record)
const summarised = r => !!(r && (r.summary || (r.book && r.book.overview && r.book.overview.text)));
// the key to the green bar on a row: a paper whose AI summary is written, ready to be explored (rows = the papers of the list it explains)
function readyKey(rows) {
  const n = (rows || []).filter(summarised).length;
  return `<span class="readykey" title="A green bar means its AI summary is written (for a book: the overview of the whole book): open it to explore"><i aria-hidden="true"></i>Ready to read <small>${n} of ${(rows || []).length} summarised by AI</small></span>`;
}
// ---------------------------------------------------------------- one paper row (used by every Library list)
function row(r, i, snips) {
  const st = r.state || {}, fl = (r.folders || []).map(id => FOLDERS.find(f => f.id === id)).filter(Boolean);
  const nt = r.notes ? `<span class="tag you" title="Highlights and notes you made in the reader">✎ ${r.notes.highlights} highlight${r.notes.highlights === 1 ? "" : "s"}${r.notes.cards ? ` · ${r.notes.cards} note${r.notes.cards === 1 ? "" : "s"}` : ""}</span>` : "";
  const prog = st.status === "reading" && st.progress ? `<span class="prog-mini" title="Page ${st.page || "?"}"><i style="width:${Math.round(st.progress * 100)}%"></i></span>` : "";
  const sn = (snips || []).map(s => `<div class="snip"><b>${s.kind === "highlight" ? "highlight" + (s.page ? " p." + s.page : "") : s.kind}</b> ${esc(s.text || "")}</div>`).join("");
  return `<div class="card librow${summarised(r) ? " ready" : ""}" data-file="${esc(r.file)}">
    <div class="rowmain">
      <div class="rowhead"><input type="checkbox" class="rsel" data-sel="${esc(r.file)}"${SEL.has(r.file) ? " checked" : ""} aria-label="Select"><div class="ptitle" data-i="${i}">${esc(r.title)}${summarised(r) ? `<span class="sr-only"> (ready to read: summarised by AI)</span>` : ""}</div></div>
      <div class="pauth">${esc(authors(r.authors))}</div>
      <div class="pmeta">${r.book ? esc("Book" + (r.book.publisher ? " · " + r.book.publisher : "") + (r.year ? " · " + r.year : "") + (r.book.pages ? " · " + r.book.pages + " pages" : "") + (r.book.source === "epub" ? " · EPUB" : " · PDF") + ((r.book.toc || []).length ? " · outline of " + r.book.toc.length + " item" + (r.book.toc.length === 1 ? "" : "s") : "")) : `${esc(r.journal)} · ${esc(r.year || "")}${r.matched_topics ? " · " + esc(r.matched_topics) : ""}`}</div>
      ${st.takeaway ? `<div class="take" data-take="${esc(r.file)}" title="Click to edit">“${esc(st.takeaway)}”</div>` : ""}
      <div class="tags">${kindTag(r) ? `<span class="tag kind k-${esc(r.kind)}" title="${esc((KINDS.find(k => k[0] === r.kind) || [, , ""])[2])}: not a journal article">${esc(kindTag(r))}</span>` : ""}${st.status ? `<span class="tag stt st-${esc(st.status)}" title="Reading status">${esc(ST[st.status] || st.status)}</span>` : ""}${nt}${r.card ? `<span class="tag you" data-card="${esc(r.file)}" title="This paper has a card (question, theory, method, findings, limitations…). Click to open it." style="cursor:pointer">📇 card</span>` : ""}${fl.map(f => `<span class="tag fol" data-openfolder="${esc(f.id)}">📁 ${esc(f.name)}</span>`).join("")}${prog}</div>
      ${sn}
    </div>
    <div class="row actions">
      <button class="btn small star${st.star ? " on" : ""}" data-star="${esc(r.file)}" title="${st.star ? "Starred" : "Star this paper"}" aria-label="Star">${st.star ? "★" : "☆"}</button>
      ${r.book ? `<button class="btn small" data-chap="${esc(r.file)}" aria-expanded="false" title="The chapters of this book: open it at one, search inside one, say where printed page 1 is">Chapters</button>` : ""}
      <button class="btn primary small" data-read="${i}">${ico("read", "sm")} Read</button>
      <span class="menuwrap"><button class="btn small" data-more aria-haspopup="true" aria-label="More actions" title="More: status, summary, PDF, folders, takeaway">${ico("more", "sm")}</button>
        <div class="menu card hide rowmenu" role="menu"></div></span>
    </div>${r.book ? `<div class="chaplist hide"></div>` : ""}</div>`;
}
// what is in a row's ⋯ menu. It is made when the menu is opened (openRowMenu), not with the row: it was more than half of what a row costs to draw, and most are never opened
function rowMenu(r, i) {
  const st = r.state || {};
  return `<label class="rm-st"><span>Reading status</span><select class="stsel" data-st="${esc(r.file)}"><option value="">None</option>${Object.entries(ST).map(([k, v]) => `<option value="${k}"${st.status === k ? " selected" : ""}>${v}</option>`).join("")}</select></label>
          ${summarised(r) ? `<button data-i="${i}" role="menuitem">${ico("sum", "sm")} Summary</button>` : ""}
          <a target="_blank" href="${fileUrl(r.file)}" role="menuitem">${ico("papers", "sm")} Open the PDF</a>
          <button data-fold="${esc(r.file)}" role="menuitem">${ico("folders", "sm")} Folders…</button>
          <button data-take="${esc(r.file)}" role="menuitem">${ico("notes", "sm")} One-line takeaway…</button>
          ${r.book ? "" : `<button data-details="${esc(r.file)}" role="menuitem">${ico("papers", "sm")} Edit details…</button>`}
          ${r.book ? "" : `<button data-setkind="${esc(r.file)}" role="menuitem">${ico("papers", "sm")} Type: ${esc((KINDS.find(k => k[0] === (r.kind || "journal")) || KINDS[0])[2])}…</button>`}
          <button data-delitem="${esc(r.file)}" role="menuitem" class="danger">${ico("x", "sm")} Delete this ${r.book ? "book" : "paper"}…</button>`;
}
// fills a row's menu from the paper as it is now, each time it is opened (so it is never out of date), and binds its "Summary" (the other items are handled in wireRows)
function openRowMenu(m) {
  const el = m.closest(".librow"), i = el ? byFile(el.dataset.file) : -1;
  if (i < 0) return false;
  m.innerHTML = rowMenu(lib()[i], i);
  m.querySelectorAll("[data-i]").forEach(b => b.onclick = () => ctx.openLib(lib()[+b.dataset.i]));
  return true;
}
function redrawRow(file) {
  const i = byFile(file), el = document.querySelector(`.librow[data-file="${CSS.escape(file)}"]`);
  if (i < 0 || !el) return;
  el.outerHTML = row(lib()[i], i);
  document.querySelectorAll(`.librow[data-file="${CSS.escape(file)}"] [data-read]`).forEach(b => b.onclick = () => ctx.readPaper(lib()[+b.dataset.read]));
  document.querySelectorAll(`.librow[data-file="${CSS.escape(file)}"] [data-i]`).forEach(b => b.onclick = () => ctx.openLib(lib()[+b.dataset.i]));
}
async function setState(file, patch) {
  const i = byFile(file); if (i < 0) return;
  const r = await api("/api/paper/state", {file, ...patch});
  lib()[i].state = r.state; redrawRow(file); shelf();
}

// ---------------------------------------------------------------- the Library home: tabs, search, filters, shelf, folders
let TOP = null;
function top(el, opts) {
  TOP = {el, opts}; QUEUE = null;
  el.innerHTML = `<div class="libtabs tooltabs" role="tablist">${[["papers", "Papers", "search and browse them"], ["books", "Books", "your books, by chapter"], ["ask", "Ask", "questions across your library"], ["discover", "Discover", "papers your library cites"], ["hl", "Highlights", "everything you marked"], ["review", "Review", "flashcards due today"], ["tags", "Tags", "your papers by tag"], ["bin", "Bin", "deleted, kept 7 days"]].map(([k, t, h]) => `<button data-tab="${k}" data-tool="${k}" role="tab">${ico(k === "bin" ? "trash" : k)}<span class="tn">${t}</span><span class="th">${h}</span></button>`).join("")}</div>
    <div id="lib-papers">
      <div class="card libtools">
        <div class="row lt-top"><input type="search" id="lf-q" placeholder="Search titles, authors, summaries — and your own highlights and notes…" autocomplete="off">
          <button class="btn" id="lf-ft" title="Look for these words inside the PDFs themselves, not only in titles, summaries and your notes (Shift+Enter)">${ico("search")} In the PDFs</button>
          <span class="menuwrap"><button class="btn" id="lf-filters" aria-haspopup="true" title="Filter by status, folder, journal, year, tag, notes">${ico("filter")} Filters <span class="nn" id="lf-nf"></span></button>
            <div class="menu card hide lf-pop" id="lf-pop">
              <label>Status<select id="lf-status"><option value="">Any status</option><option value="toread">To read</option><option value="reading">Reading</option><option value="read">Read</option><option value="none">No status</option></select></label>
              <label>Folder<select id="lf-folder"></select></label><label>Type<select id="lf-kind"><option value="">Any type</option>${KINDS.map(([v, t]) => `<option value="${v}">${t}</option>`).join("")}</select></label><label>Journal or source<select id="lf-journal"></select></label><label>Year<select id="lf-year"></select></label><label>Tag<select id="lf-tag"></select></label>
              <button class="btn small" id="lf-notes" title="Only papers where you made highlights or notes">✎ Only papers with my notes</button></div></span>
          <button class="btn" id="lf-star" title="Only starred papers">☆ Starred</button>
          <select id="lf-sort" aria-label="Sort"><option value="">Sort: best match / newest</option><option value="title">Sort: title</option><option value="journal">Sort: journal</option><option value="opened">Sort: last opened</option><option value="added">Sort: recently added</option><option value="notes">Sort: most highlights</option></select>
          <button class="btn" id="lf-list" title="List every paper instead of browsing by journal">☰ List all</button>
          <button class="btn hide" id="lf-sum" title="Write the AI summary of every downloaded paper that has none yet (you see what it costs first)">${ico("sum")} Summarise…</button>
          <button class="btn primary" id="lf-add">＋ Add paper</button>
          <span class="menuwrap"><button class="btn" id="lf-export">Export ▾</button><div class="menu card hide" id="lf-exportmenu"></div></span></div>
        <div class="lf-chips hide" id="lf-chips"></div>
        <div class="fstrip" id="lf-fstrip"></div>
        <div class="lf-sumbox hide" id="lf-sumbox" role="region" aria-label="Summaries for papers without one" aria-live="polite"></div>
      </div>
      <div id="lib-shelf"></div>
      <div id="lib-upnext"></div>
      <div id="lib-results"></div>
      <div class="papersmore hide" id="lr-more"><button class="btn" id="lr-moremore" type="button">Show more</button></div>
    </div>
    <div id="lib-folders" class="hide"></div><div id="lib-bin" class="hide"></div><div id="lib-books" class="hide"></div><div id="lib-ask" class="hide"></div><div id="lib-discover" class="hide"></div><div id="lib-hl" class="hide"></div><div id="lib-review" class="hide"></div><div id="lib-tags" class="hide"></div><div class="actionbar card hide" id="lib-actionbar"></div>`;
  const bind = (id, ev, fn) => $("#" + id, el).addEventListener(ev, fn);
  const refresh = debounce(() => results(opts), 220);
  bind("lf-q", "input", e => { F.q = e.target.value; refresh(); });
  bind("lf-q", "keydown", e => { if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); fulltext(opts); } });
  bind("lf-ft", "click", () => fulltext(opts));
  [["lf-status", "status"], ["lf-folder", "folder"], ["lf-kind", "kind"], ["lf-journal", "journal"], ["lf-year", "year"], ["lf-tag", "tag"], ["lf-sort", "sort"]]
    .forEach(([id, k]) => bind(id, "change", e => { F[k] = e.target.value; results(opts); }));
  bind("lf-star", "click", () => { F.star = !F.star; results(opts); });
  bind("lf-notes", "click", () => { F.notes = !F.notes; results(opts); });
  bind("lf-list", "click", () => { F.list = !F.list; results(opts); });
  bind("lf-add", "click", () => addDialog());
  bind("lf-sum", "click", () => sumOpen());
  bind("lf-filters", "click", e => { e.stopPropagation(); const m = $("#lf-pop", el), was = m.classList.contains("hide"); $$(".menuwrap .menu").forEach(x => x.classList.add("hide")); m.classList.toggle("hide", !was); });
  $("#lf-chips", el).addEventListener("click", async e => {
    if (e.target.closest("[data-savesearch]")) { const n = prompt("Name this search (it will be kept next to your folders):", F.q || ""); if (!n || !n.trim()) return; try { SMART = (await api("/api/smart", {action: "add", name: n.trim(), filters: pickFilters()})).searches; toast("Saved."); fillControls(el); } catch (er) { notifyError(er); } return; }
    const c = e.target.closest("[data-unf]"); if (!c) return; if (c.dataset.unf === "all") Object.assign(F, {status: "", star: false, folder: "", journal: "", year: "", tag: "", kind: "", notes: false}); else F[c.dataset.unf] = c.dataset.unf === "star" || c.dataset.unf === "notes" ? false : ""; fillControls(el); results(opts); });
  bind("lf-export", "click", e => { e.stopPropagation(); exportMenu($("#lf-exportmenu", el), {}); });
  bind("lr-moremore", "click", () => moreRows());
  if (MORE_IO) MORE_IO.disconnect();                              // (this head is built anew each time the Library is drawn: the old watcher goes with the old one)
  MORE_IO = "IntersectionObserver" in window ? new IntersectionObserver(es => { if (es.some(e => e.isIntersecting)) moreRows(); }, {rootMargin: "800px 0px"}) : null;
  if (MORE_IO) MORE_IO.observe($("#lr-more", el));
  $$(".libtabs button", el).forEach(b => b.onclick = () => { F.tab = b.dataset.tab; tabs(el, opts); });
  if (opts && opts.browse) {                                      // the Library's home: the journal tiles first, then Continue reading and Up next below them
    const sh = document.createElement("div"); sh.id = "lib-shelves";
    opts.browse.append(sh); sh.append($("#lib-shelf", el), $("#lib-upnext", el));
  }
  Promise.all([loadFolders(), loadTags(), loadSmart()]).then(() => { fillControls(el); tabs(el, opts); setTimeout(() => { PENDING_CHAP = ""; }, 0); });
  fillControls(el); tabs(el, opts);
  window.ReviewUI && window.ReviewUI.refreshBadge();
  sumPaint(); clearTimeout(sumTimer); sumTimer = setTimeout(sumPoll, 1500);
}
// ---------------------------------------------------------------- "Summarise N papers…": every downloaded paper without an AI summary (books left out, as always)
// The count on the button comes from the library list the page already has (no request when the Library opens: it is redrawn often). Pressing the button asks
// GET /api/summaries for the exact list, the provider and model, and what it may cost and on what that guess rests; nothing is spent until "Write the summaries".
// The job runs in the background (the AI activity tray shows it and can cancel it); the button follows it through the cheap ?status=1, and the Library is read
// again when it ends.
// The same box serves a folder page ("Summarise N papers…" in its Ready to read line: the folder's papers and those of the folders inside it) and the papers you
// ticked (the selection bar): SUM_SCOPE is then {files, where}, and the estimate and the job cover those papers only.
let SUM = null, SUM_ST = {}, SUM_OPEN = false, sumTimer = 0, SUM_WATCHED = false, SUM_SEEN = null, SUM_DONE = null, SUM_SCOPE = null, SUM_PAGE = "";
const onFolderPage = () => !!$("#libview:not(.hide) #fv-body");
const sumPage = () => onFolderPage() ? "folder:" + FV.id : "library";      // (an open box shows only on the page it was opened on: elsewhere its papers are not the ones on screen)
function sumClose() { SUM_OPEN = false; SUM_SCOPE = null; }
const usd = c => exactCost(c, "unknown");
const needsSum = r => !!(r && r.file && !r.summary && r.journal !== "Books" && !r.book);      // (as summaries.pending: a downloaded paper, not a book, no summary beside it)
const sumCount = () => lib().filter(needsSum).length;
function fvSumPaint() {                                          // a folder page's "Summarise N papers…" (those of it without a summary)
  const b = $("#fv-sum"); if (!b) return;
  const st = SUM_ST, n = fvPending().length;
  b.classList.toggle("hide", !n && !st.running);
  b.disabled = !!st.running;
  b.innerHTML = st.running ? `${ico("sum", "sm")} Writing summaries… ${st.done} of ${st.total}` : `${ico("sum", "sm")} Summarise ${n} paper${n === 1 ? "" : "s"}…`;
}
const fvPending = () => FV.id && $("#fv-sum") ? lib().filter(r => needsSum(r) && inFolder(r, FV.id)).map(r => r.file) : [];
function sumPaint() {
  fvSumPaint();
  const b = $("#lf-sum"); if (!b) { sumBox(); return; }
  const st = SUM_ST, n = SUM && SUM.at_lib === lib() && !SUM.scoped ? SUM.n : sumCount();     // the server's exact count while the list is the one it was counted for (it also checks each PDF is there)
  b.classList.toggle("hide", !n && !st.running);
  b.disabled = !!st.running;
  b.innerHTML = st.running ? `${ico("sum")} Writing summaries… ${st.done} of ${st.total}` : `${ico("sum")} Summarise ${n} paper${n === 1 ? "" : "s"}…`;
  sumBox();
}
async function sumPoll() {                                       // the job's state; again every 4 s while it runs
  clearTimeout(sumTimer);
  try { SUM_ST = (await api("/api/summaries?status=1")).status || {}; } catch (e) { return; }
  if (SUM_ST.running) { SUM_WATCHED = true; sumTimer = setTimeout(sumPoll, 4000); }
  sumPaint();
}
async function sumRefresh() {                                    // the exact list and the estimate (the button was pressed)
  try {
    SUM = SUM_SCOPE ? await api("/api/summaries/estimate", {files: SUM_SCOPE.files}) : await api("/api/summaries");
    SUM.at_lib = lib(); SUM.scoped = !!SUM_SCOPE; SUM_ST = SUM.status || {};
  } catch (e) { notifyError(e); return; }
  sumPaint();
}
// the cost as the box says it: a range while it rests on the sizes of the files (a file's size says only roughly how many pages it has), else one figure
const sumCost = e => e.cost == null ? "unknown" : e.basis === "prices" && e.cost_low != null && e.cost_high != null ? aboutRange(e.cost_low, e.cost_high) : aboutCost(e.cost);
const basisText = e => e.basis === "history" ? `from your ${e.calls} earlier summar${e.calls === 1 ? "y" : "ies"} with this model, ${aboutCost(e.per_paper, "an unknown amount")} each`
  : e.basis === "prices" ? `a guess from the price in Settings → AI and the size of each PDF file${sumCost(e) === aboutCost(e.cost) ? "" : ", most likely " + aboutCost(e.cost)}; it gets more exact after ${e.history_min} summaries with this model`
  : "this model has no price in Settings → AI, and there are too few earlier summaries with it to go by";
function sumBox() {
  const box = $("#lf-sumbox"); if (!box) return;
  if (SUM_OPEN && SUM_PAGE !== sumPage()) sumClose();
  const e = SUM || {n: 0}, st = SUM_ST;
  let html;
  if (st.running) html = `<p><b>Writing summaries: ${st.done} of ${st.total}.</b> ${st.made} written so far${st.failed.length ? `, ${st.failed.length} failed` : ""}. The AI activity tray shows it and can cancel it.</p>`;
  else if (SUM_OPEN && e.n) html = `<p><b>${e.n} paper${e.n === 1 ? "" : "s"} ${SUM_SCOPE ? esc(SUM_SCOPE.where) : "in your library"} ${e.n === 1 ? "has" : "have"} no summary yet.</b> Books are left out.</p>
      <p>${e.n === 1 ? "It goes" : "They go"} to <b>${esc(e.provider)} · ${esc(e.model)}</b> (Settings → AI → Paper summaries), one at a time, with your summary template.
      Cost: <b>${sumCost(e)}</b> (${esc(basisText(e))}). Your monthly budget applies.</p>
      <div class="row" style="gap:8px"><button class="btn primary small" id="lf-sumgo">Write the summaries</button><button class="btn small" id="lf-sumno">Cancel</button></div>`;
  else if (st.ended && SUM_WATCHED && SUM_SEEN !== st.ended) {
    const fl = st.failed || [];
    html = `<p><b>${st.stopped === "cancelled" ? "Stopped" : st.stopped ? "The summaries stopped" : "Summaries finished"}: ${st.made} written${fl.length ? `, ${fl.length} failed` : ""}.</b>${st.stopped && st.stopped !== "cancelled" ? " " + esc(st.stopped) : ""}</p>` +
      (fl.length ? `<ul class="lf-sumfail">${fl.slice(0, 8).map(f => `<li>${esc(f.title)}: <span class="bad">${esc(f.error)}</span></li>`).join("")}${fl.length > 8 ? `<li>…and ${fl.length - 8} more</li>` : ""}</ul>` : "") +
      `<div class="row" style="gap:8px"><button class="btn small" id="lf-sumok">OK</button></div>`;
  } else { box.classList.add("hide"); box.innerHTML = ""; return; }
  box.innerHTML = html; box.classList.remove("hide");
  const go = $("#lf-sumgo", box), no = $("#lf-sumno", box), ok = $("#lf-sumok", box);
  if (go) go.onclick = async () => { if (!(await budgetOk(e.cost, e.basis === "prices" ? e.cost_high : null, e.cost_low))) return; go.disabled = true; try { const r = await api("/api/summaries", {files: e.files}); SUM_ST = r.status || {}; SUM_OPEN = false; SUM_WATCHED = true; toast(`Writing ${e.n} summar${e.n === 1 ? "y" : "ies"} in the background.`); sumPaint(); sumPoll(); } catch (er) { go.disabled = false; notifyError(er); } };
  if (no) no.onclick = () => { sumClose(); sumBox(); };
  if (ok) ok.onclick = () => { SUM_SEEN = st.ended; sumBox(); };
  if (st.ended && SUM_WATCHED && SUM_DONE !== st.ended) { SUM_DONE = st.ended; ctx.reload().then(() => { if (ctx.rerender) ctx.rerender(); else results(TOP && TOP.opts); }).catch(() => {}); }      // the new summaries: green "Ready to read" bars
}
async function sumOpen(scope) {                                  // scope: {files, where} (a folder's papers, or those you ticked); none: the whole library
  SUM_SCOPE = scope || null; SUM_OPEN = true; SUM_PAGE = sumPage(); await sumRefresh();
  if (SUM && !SUM.n) { SUM_OPEN = false; SUM_SCOPE = null; sumBox(); toast(scope ? "These papers all have a summary." : "Every downloaded paper has a summary."); return; }
  const box = $("#lf-sumbox"); if (box && box.scrollIntoView) box.scrollIntoView({block: "nearest"});
}
function fillControls(el) {
  const L = lib(), opt = (v, t, cur) => `<option value="${esc(v)}"${cur === v ? " selected" : ""}>${esc(t)}</option>`;
  const P = L.filter(r => r.journal !== "Books");           // (books have their own tab: they are not a journal to filter papers by)
  const js = [...new Map(P.map(r => [r.abbr, r.journal])).entries()].sort((a, b) => a[1].localeCompare(b[1]));
  const ys = [...new Set(P.map(r => r.year).filter(Boolean))].sort().reverse();
  $("#lf-q", el).value = F.q; $("#lf-status", el).value = F.status; $("#lf-sort", el).value = F.sort;
  $("#lf-folder", el).innerHTML = opt("", "Any folder", F.folder) + opt("~none", "Not in any folder", F.folder) + folderTree().map(f => opt(f.id, "📁 " + folderLabel(f) + " (" + f.count + ")", F.folder)).join("");
  $("#lf-kind", el).value = F.kind || "";
  $("#lf-journal", el).innerHTML = opt("", "Any journal or source", F.journal) + js.map(([a, n]) => opt(a, n, F.journal)).join("");
  $("#lf-year", el).innerHTML = opt("", "Any year", F.year) + ys.map(y => opt(y, y, F.year)).join("");
  $("#lf-tag", el).innerHTML = opt("", "Any tag", F.tag) + TAGS.map(t => opt(t.id, (t.category ? t.category + ": " : "") + t.name, F.tag)).join("");
  $("#lf-star", el).classList.toggle("on", F.star); $("#lf-notes", el).classList.toggle("on", F.notes); $("#lf-list", el).classList.toggle("on", F.list);
  $("#lf-fstrip", el).innerHTML = (FOLDERS.length ? `<span class="chip" data-gotab="folders" title="See all folders as tiles">📂 All folders</span>` : "") + folderRoots().map(f => `<span class="chip fchip" data-openfolder="${esc(f.id)}" data-dropfolder="${esc(f.id)}"${f.children ? ` title="${f.children} folder${f.children === 1 ? "" : "s"} inside"` : ""}>📁 ${esc(f.name)} <small>${f.count}</small></span>`).join("") +
    SMART.map(s => `<span class="chip smart" data-smart="${esc(s.id)}" title="A saved search: ${esc(smartText(s))}">${ico("search", "sm")} ${esc(s.name)} <button class="chipx" data-smartdel="${esc(s.id)}" title="Forget this search" aria-label="Forget this search">✕</button></span>`).join("") +
    `<span class="chip" id="lf-newfolder">＋ New folder</span>`;
  $$("[data-smart]", el).forEach(c => c.onclick = e => { const del = e.target.closest("[data-smartdel]");
    if (del) { e.stopPropagation(); if (confirm("Forget the saved search “" + (SMART.find(s => s.id === del.dataset.smartdel) || {}).name + "”? The papers are not affected.")) api("/api/smart", {action: "delete", id: del.dataset.smartdel}).then(r => { SMART = r.searches; fillControls(el); }).catch(notifyError); return; }
    const s = SMART.find(x => x.id === c.dataset.smart); if (!s) return; Object.assign(F, {q: "", status: "", star: false, folder: "", journal: "", year: "", tag: "", kind: "", notes: false, list: false}, s.filters); F.tab = "papers"; tabs(el, TOP && TOP.opts); fillControls(el); results(TOP && TOP.opts); });
  $("#lf-newfolder", el).onclick = () => newFolder();
  const gt = $('[data-gotab="folders"]', el); if (gt) gt.onclick = () => openTab("folders");
}
function tabs(el, opts) {
  if (F.tab !== "folders" && !["papers", "books", "ask", "discover", "hl", "review", "tags", "bin"].includes(F.tab)) F.tab = "papers";
  $$(".libtabs button", el).forEach(b => b.classList.toggle("on", b.dataset.tab === F.tab));
  $(".libtabs", el).classList.toggle("hide", F.tab === "folders"); $("#lib-head")?.classList.toggle("hide", F.tab === "folders");
  ctx.tabChanged && ctx.tabChanged();
  $("#lib-papers", el).classList.toggle("hide", F.tab !== "papers"); $("#lib-hl", el).classList.toggle("hide", F.tab !== "hl"); $("#lib-tags", el).classList.toggle("hide", F.tab !== "tags"); $("#lib-review", el).classList.toggle("hide", F.tab !== "review"); $("#lib-ask", el).classList.toggle("hide", F.tab !== "ask"); $("#lib-discover", el).classList.toggle("hide", F.tab !== "discover"); $("#lib-folders", el).classList.toggle("hide", F.tab !== "folders");
  if (opts && opts.browse) opts.browse.classList.toggle("hide", F.tab !== "papers" || active());
  $("#lib-books", el).classList.toggle("hide", F.tab !== "books"); $("#lib-bin", el).classList.toggle("hide", F.tab !== "bin");
  if (F.tab === "bin") binTab();
  else if (F.tab === "papers") results(opts); else if (F.tab === "books") booksTab(); else if (F.tab === "hl") highlightsHub(); else if (F.tab === "tags") tagManager();
  else if (F.tab === "folders" && window.FoldersUI) window.FoldersUI.mount($("#lib-folders", el));
  else if (F.tab === "review" && window.ReviewUI) window.ReviewUI.mount($("#lib-review", el));
  else if (F.tab === "discover" && window.DiscoverUI) { const box = $("#lib-discover", el); if (!box.dataset.mounted) { window.DiscoverUI.mount(box, {folder: null}); box.dataset.mounted = "1"; } }
  else if (F.tab === "ask" && window.AskUI) { const box = $("#lib-ask", el); if (!box.dataset.mounted) { window.AskUI.init(ctx); window.AskUI.mount(box, {folder: null}); box.dataset.mounted = "1"; } }
}
const money = c => aboutCost(c, "unknown (its price is not in Settings → AI)");
const sumHtml = s => `<div class="of-md">${md(s.text)}</div><small class="pmeta">Written by ${esc(s.model || "the AI")}${s.cost ? " · " + esc(exactCost(s.cost)) : ""}${s.left_out ? " · the middle of this long chapter was left out" : ""} · <button class="linkbtn" data-chap-redo>Write it again</button></small>`;
async function lines(url, body, onMsg) {                 // a streamed answer: one JSON object per line
  const r = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)});
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
  const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
  for (;;) { const {value, done} = await rd.read(); if (done) break; buf += dec.decode(value, {stream: true}); let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (l) onMsg(JSON.parse(l)); } }
}
async function chapterSummary(card, box, i, fresh) {         // the estimate first, then (only if you press the button) the AI call
  const file = card.dataset.file, c = box._R.chapters[i], out = $(`[data-sumbox="${i}"]`, box); out.classList.remove("hide");
  out.innerHTML = `<div class="pmeta">Working out what it would cost…</div>`;
  let e; try { e = await api("/api/book/summary/estimate", {file, chapter: i}); } catch (er) { out.innerHTML = `<div class="pmeta bad">${esc(er.message)}</div>`; return; }
  out.innerHTML = `<div class="sum-est"><p>This sends about <b>${e.pages} page${e.pages === 1 ? "" : "s"}</b> of “${esc(c.title)}” (${Math.round(e.chars / 1000)} thousand characters) to <b>${esc(e.provider)} · ${esc(e.model)}</b>. Cost: <b>${esc(money(e.cost))}</b>.${e.left_out ? " This chapter is long: the middle part is left out, and the summary says so." : ""}</p>
    <div class="row" style="gap:8px"><button class="btn primary small" data-sum-go>${fresh ? "Write it again" : "Write the summary"}</button><button class="btn small" data-sum-no>Cancel</button></div></div>`;
  $("[data-sum-no]", out).onclick = () => { out.innerHTML = c.summary ? sumHtml(c.summary) : ""; if (!c.summary) out.classList.add("hide"); };
  $("[data-sum-go]", out).onclick = async () => {
    out.innerHTML = `<div class="pmeta" role="status">Writing the summary…</div><div class="of-md" data-live></div>`; let text = "", fin = null, cut = null;
    try {
      await lines("/api/ai/chapter", {file, chapter: i, fresh: !!fresh}, m => {
        if (m.type === "text") { text += m.delta; $("[data-live]", out).innerHTML = md(text); } else if (m.type === "final") { fin = m.text; } else if (m.type === "error") throw new Error(m.error);
        else if (m.type === "done") { if (m.cut_off) cut = fin || text; else c.summary = {text: fin || text, model: m.model, cost: m.cost, left_out: m.left_out}; }
      });
      if (cut != null) { out.innerHTML = `<div class="of-md">${md(cut)}</div><div class="pmeta bad" role="alert">This summary was cut off at the model’s length limit; the end is missing, so it was not saved with the book. <button class="linkbtn" data-chap-redo>Write it again</button></div>`; return; }       // (a complete summary saved earlier is still the book’s)
      out.innerHTML = sumHtml(c.summary); const b = $(`[data-chap-sum="${i}"]`, box); if (b) b.textContent = "Summary";
    } catch (er) { out.innerHTML = `<div class="pmeta bad" role="alert">${esc(er.message)}</div>`; }
  };
}

// ---------------------------------------------------------------- a book's chapters: its outline as page ranges; open the book at one, search inside one, say where printed page 1 is
const BSCOPE = {file: "", from: 0, to: 0, title: "", book: ""};                    // set by "Search in it": the words are then looked for only inside that chapter
const placeOf = (R, p) => R.source === "epub" ? "location " + p : R.offset ? (p > R.offset ? "p. " + (p - R.offset) : "front matter") : "file page " + p;
function drawChapters(box, file, R) {
  box._R = R;
  const allDone = R.chapters.length && R.chapters.every(c => c.summary || c.empty) && R.overview && !R.overview_stale;
  box.innerHTML = `<div class="chap-h"><b>Chapters and sections</b> <small>${R.source === "epub" ? "an EPUB has no printed pages: a place is “location N” in the reading copy" : R.offset ? `printed page = file page − ${R.offset}` : "file pages (set where printed page 1 is below to cite printed pages)"}</small>
      ${R.chapters.length ? ` <button class="btn small${allDone ? "" : " primary"}" data-chap-whole title="${allDone ? "Every chapter and section has its summary, and the overview of the book is written" : "Summarise every chapter and section that has no summary yet, then write an overview of the whole book from those summaries (you see what it costs first)"}">${allDone ? "Book summary" : "Summarise the whole book…"}</button>` : ""}</div>
    <div class="whole-box hide" data-whole></div>
    <div class="chap-overview${R.overview && R.overview.text ? "" : " hide"}" data-overview>${R.overview && R.overview.text ? overviewHtml(R) : ""}</div>
    ${R.chapters.length ? `<ol class="chap-ol">${R.chapters.map(c => `<li style="margin-left:${(c.level - 1) * 18}px"><span class="chap-t">${esc(c.title)}</span> <small>${esc(placeOf(R, c.start))}${c.end > c.start ? " – " + esc(placeOf(R, c.end)) : ""}</small>
      <button class="btn small" data-chap-open="${c.start}">Open</button>${F.tab === "books" ? ` <button class="btn small" data-chap-find="${c.i}" title="Look for words only inside this part (type them in the search box above)">Search in it</button>` : ""}
      <button class="btn small" data-chap-ask="${c.i}" title="Open the book's Ask tab limited to this part: the AI reads only these pages">Ask about it</button>
      <button class="btn small" data-chap-sum="${c.i}" title="${c.summary ? "Show the summary you asked for" : "A summary of this part, written by the AI when you ask (you see what it costs first)"}">${c.summary ? "Summary" : "Summarise…"}</button>
      <div class="chap-sum${c.summary ? "" : " hide"}" data-sumbox="${c.i}">${c.summary ? sumHtml(c.summary) : ""}</div></li>`).join("")}</ol>` : `<p class="pmeta">This book has no outline: the file carries no chapter list.</p>`}
    ${R.source === "epub" ? "" : `<div class="row chap-off"><label>Printed page 1 is file page <input type="number" min="1" max="${R.pages}" value="${R.offset + 1}" data-chap-offv aria-label="File page where printed page 1 is" style="width:5.5em"></label> <button class="btn small" data-chap-off>Save</button> <span class="st-msg" role="status"></span></div>`}`;
}
// a book's page (the drawer): its overview, or what to do to get one
function bookSummaryHtml(R) {
  if (R && R.overview && R.overview.text) return `<div class="chap-overview">${overviewHtml(R, true)}</div>`;
  const [say, how] = bookEmpty(R);
  return `<p class="pmeta">${esc(say)}</p>${how ? `<p class="pmeta">${esc(BOOK_HOW)}</p>` : ""}`;
}
let PENDING_CHAP = "";              // a book whose Chapters panel is to be opened once the Books tab is drawn (from its page's Chapters button)
function showChapters(file) {
  const r = lib()[byFile(file)]; if (!r) return;
  BQ = r.title || ""; BSCOPE.file = ""; F.tab = "books"; PENDING_CHAP = file;
  ctx.go({view: "lib", j: null, tab: "books"});
}
function openPendingChap(box) {     // (the Library draws its tab again once its folders have loaded: the panel is opened each time until then)
  if (!PENDING_CHAP) return;
  const b = $(`.librow[data-file="${CSS.escape(PENDING_CHAP)}"] [data-chap]`, box);
  if (b && b.getAttribute("aria-expanded") !== "true") b.click();
}
const overviewHtml = (R, far) => `<div class="chap-h"><b>The whole book</b> <small>an overview written from the summaries of its chapters and sections${R.overview.cut ? " (the book is long: " + (R.overview.cut === "sections" ? "the sections' summaries were left out" : "each summary was shortened") + ")" : ""}</small></div>
  ${R.overview_stale ? `<p class="pmeta warn">${far ? esc(BOOK_STALE) : "A chapter's summary has changed since this overview was written: “Summarise the whole book…” writes it again."}</p>` : ""}
  <div class="of-md">${md(R.overview.text)}</div><small class="pmeta">Written by ${esc(R.overview.model || "the AI")}${R.overview.cost ? " · " + esc(exactCost(R.overview.cost)) : ""}</small>`;
async function wholeBook(card, box, b) {                        // the estimate first; only "Summarise" starts the job (in the background, in the activity tray)
  const file = card.dataset.file, out = $("[data-whole]", box), title = (lib()[byFile(file)] || {}).title || "";
  if (!out.classList.contains("hide") && !out.dataset.running) { out.classList.add("hide"); return; }
  out.classList.remove("hide"); out.innerHTML = `<div class="pmeta">Working out what it would cost…</div>`;
  let e; try { e = await api("/api/book/whole?file=" + encodeURIComponent(file)); } catch (er) { out.innerHTML = `<div class="pmeta bad">${esc(er.message)}</div>`; return; }
  if (e.status && e.status.running) {
    if (e.status.file === file) follow(card, box, out, file, e.status);
    else out.innerHTML = `<p class="pmeta">Another book (“${esc(e.status.title || e.status.file)}”) is being summarised. Press this again when it has finished.</p>`;
    return;
  }
  if (!e.todo && !e.overview) { out.innerHTML = `<p class="pmeta ok">✓ Every chapter and section (${e.parts}) has its summary, and the overview is up to date. “Write it again” on a chapter changes it.</p>`; return; }
  out.innerHTML = `<div class="sum-est whole-est"><p>${e.todo ? `This summarises the <b>${e.todo} part${e.todo === 1 ? "" : "s"}</b> of the book that have no summary yet (${e.done} of ${e.parts} already have one: they are not asked again)` : `Every part has its summary`}${e.overview ? `, then writes <b>one overview</b> of the whole book from those summaries` : ""}, with <b>${esc(e.provider)} · ${esc(e.model)}</b>.
      ${e.nested && e.todo ? " Sections are summarised as well as the chapters that hold them, so their pages are sent twice." : ""}${e.left_out ? ` ${e.left_out} long part${e.left_out === 1 ? " is" : "s are"} read from the start and the end only.` : ""}${e.empty ? ` ${e.empty} part${e.empty === 1 ? " has" : "s have"} no text to summarise (a bibliography or an index, say): left out, nothing is sent for ${e.empty === 1 ? "it" : "them"}.` : ""}</p>
    <p>Cost: <b>${esc(money(e.cost))}</b>${e.cost != null && e.todo && e.overview ? ` (${esc(money(e.parts_cost))} for the parts, ${esc(money(e.overview_cost))} for the overview)` : ""}. It runs in the background (the AI activity tray can cancel it), one part at a time, and your monthly budget applies.</p>
    <div class="row" style="gap:8px"><button class="btn primary small" data-whole-go>Summarise</button><button class="btn small" data-whole-no>Cancel</button></div></div>`;
  $("[data-whole-no]", out).onclick = () => { out.innerHTML = ""; out.classList.add("hide"); };
  $("[data-whole-go]", out).onclick = async () => {
    if (!(await budgetOk(e.cost))) return;
    try { const r = await api("/api/book/whole", {file, title}); follow(card, box, out, file, r.status); } catch (er) { out.innerHTML = `<div class="pmeta bad" role="alert">${esc(er.message)}</div>`; }     // (409 while another book's job runs: its words say so)
  };
}
function follow(card, box, out, file, st) {                    // the job's progress, every 3 s, until it ends; then the chapters again, with what it did
  out.dataset.running = "1";
  const show = s => { out.innerHTML = `<div class="pmeta" role="status">Summarising the book: ${s.done} of ${s.total}${s.failed.length ? ` · ${s.failed.length} failed` : ""}…</div>`; };
  show(st);
  const tick = async () => {
    let s; try { s = (await api("/api/book/whole?file=" + encodeURIComponent(file) + "&status=1")).status; } catch (er) { setTimeout(tick, 3000); return; }
    if (s.file !== file) { delete out.dataset.running; out.innerHTML = `<p class="pmeta">Another book is being summarised now.</p>`; return; }
    if (s.running) { show(s); setTimeout(tick, 3000); return; }
    delete out.dataset.running;
    let R; try { R = await api("/api/book?file=" + encodeURIComponent(file)); } catch (er) { out.innerHTML = `<div class="pmeta bad">${esc(er.message)}</div>`; return; }
    drawChapters(box, file, R);
    const r0 = lib()[byFile(file)];
    if (r0 && r0.book) {                                         // (the green bar, and the row's words for a screen reader, without a reload)
      r0.book.overview = R.overview || undefined; card.classList.toggle("ready", summarised(r0));
      const t = $(".ptitle", card); if (t && summarised(r0) && !$(".sr-only", t)) t.insertAdjacentHTML("beforeend", `<span class="sr-only"> (ready to read: summarised by AI)</span>`);
    }
    const o = $("[data-whole]", box); o.classList.remove("hide");
    o.innerHTML = s.stopped === "cancelled" ? `<p class="pmeta">Cancelled: ${s.made} part${s.made === 1 ? "" : "s"} summarised before that are kept.</p>`
      : `<p class="pmeta ${s.stopped || s.failed.length ? "bad" : "ok"}" role="status">${s.stopped ? "Stopped: " + esc(s.stopped) + ". " : ""}${s.made} part${s.made === 1 ? "" : "s"} summarised${s.skipped ? ` (${s.skipped} with no text left out)` : ""}${s.overview ? " and the overview written" : ""}${s.cost ? " (" + esc(exactCost(s.cost)) + ")" : ""}.${s.failed.length ? " Not summarised: " + s.failed.map(f => "“" + esc(f.title) + "” (" + esc(f.error) + ")").join("; ") + ". Press the button again to do only what is missing." : s.overview ? " Finished." : ""}</p>`;
  };
  setTimeout(tick, 1500);
}
async function chapClick(e) {
  if (e._chapDone) return; e._chapDone = true;            // (this handler can be registered more than once: a toggle must run once per click)
  const b = e.target.closest("[data-chap], [data-chap-open], [data-chap-find], [data-chap-off], [data-chap-ask], [data-chap-sum], [data-chap-redo], [data-chap-whole]"); if (!b) return;
  const card = b.closest(".librow"), file = card && card.dataset.file, box = card && $(".chaplist", card); if (!file || !box) return;
  const row0 = lib()[byFile(file)];
  if (b.dataset.chap !== undefined) {
    if (!box.classList.contains("hide")) { box.classList.add("hide"); b.setAttribute("aria-expanded", "false"); return; }
    box.classList.remove("hide"); b.setAttribute("aria-expanded", "true"); box.innerHTML = `<div class="pmeta">Reading the outline…</div>`;
    try {
      drawChapters(box, file, await api("/api/book?file=" + encodeURIComponent(file)));
      const st = (await api("/api/book/whole?file=" + encodeURIComponent(file) + "&status=1").catch(() => ({}))).status;       // a job already running for this book: show it again
      if (st && st.running && st.file === file) { const o = $("[data-whole]", box); o.classList.remove("hide"); follow(card, box, o, file, st); }
    } catch (er) { box.innerHTML = `<div class="pmeta">${esc(er.message)}</div>`; }
  } else if (b.dataset.chapWhole !== undefined) { wholeBook(card, box, b); }
  else if (b.dataset.chapOpen !== undefined) { if (row0) ctx.readPaper(row0, {goto: {page: +b.dataset.chapOpen}}); }
  else if (b.dataset.chapAsk !== undefined) { const c = box._R.chapters[+b.dataset.chapAsk]; window.__askChapter = {file, i: c.i}; if (row0) ctx.readPaper(row0, {goto: {page: c.start}, tab: "ask"}); }
  else if (b.dataset.chapSum !== undefined) {
    const i = +b.dataset.chapSum, c = box._R.chapters[i], out = $(`[data-sumbox="${i}"]`, box);
    if (c.summary) out.classList.toggle("hide"); else chapterSummary(card, box, i, false);
  } else if (b.dataset.chapRedo !== undefined) { const i = +b.closest("[data-sumbox]").dataset.sumbox; chapterSummary(card, box, i, true); }
  else if (b.dataset.chapFind !== undefined) {
    const c = box._R.chapters[+b.dataset.chapFind]; Object.assign(BSCOPE, {file, from: c.start, to: c.end, title: c.title, book: row0 ? row0.title : ""});
    booksScope(); const q = $("#bk-q"); q && q.focus(); toast("Type the words, then press “In the books”: they are looked for only in “" + c.title + "”.");
  } else if (b.dataset.chapOff !== undefined) {
    const inp = $("[data-chap-offv]", box), msg = $(".st-msg", box); let v = parseInt(inp.value, 10);
    try { const r = await api("/api/book", {file, offset: Number.isFinite(v) ? v - 1 : v}); box._R.offset = r.offset; if (row0 && row0.book) row0.book.offset = r.offset; drawChapters(box, file, box._R); const m2 = $(".st-msg", box); m2.textContent = "Saved."; }
    catch (er) { msg.textContent = er.message; msg.classList.add("bad"); }
  }
}
function booksScope() {                                         // the chip that says a search is limited to one chapter
  const el = $("#bk-scope"); if (!el) return;
  el.classList.toggle("hide", !BSCOPE.file);
  el.innerHTML = BSCOPE.file ? `<span class="chip">In “${esc(BSCOPE.title)}” of “${esc(BSCOPE.book)}” <button class="linkbtn" id="bk-scope-x" aria-label="Search all the books again">✕ all books</button></span>` : "";
  const x = $("#bk-scope-x"); if (x) x.onclick = () => { BSCOPE.file = ""; booksScope(); drawBooks && drawBooks(); };
}

// ---------------------------------------------------------------- the Books tab: your PDF and EPUB books (books.py). They are library rows under the journal "Books", read in the same reader, and searched and asked about with your papers
let BQ = "", BSORT = "title", BFT = false, drawBooks = null;
const BOOK_SORTS = {title: ["Sort: title", (a, b) => a[0].title.localeCompare(b[0].title)], newest: ["Sort: newest", (a, b) => (b[0].year || "").localeCompare(a[0].year || "") || a[0].title.localeCompare(b[0].title)],
  opened: ["Sort: last opened", (a, b) => ((b[0].state || {}).opened || "").localeCompare((a[0].state || {}).opened || "")], author: ["Sort: author", (a, b) => authors(a[0].authors).localeCompare(authors(b[0].authors))]};
function booksTab() {
  const box = $("#lib-books"); if (!box) return;
  box.innerHTML = `<div class="card libtools"><div class="row lt-top"><input type="search" id="bk-q" placeholder="Search your books by title, author, publisher, ISBN…" autocomplete="off" value="${esc(BQ)}" aria-label="Search your books">
      <button class="btn" id="bk-ft" title="Look for these words inside the books themselves (Shift+Enter)">${ico("search")} In the books</button>
      <select id="bk-sort" aria-label="Sort">${Object.entries(BOOK_SORTS).map(([k, [t]]) => `<option value="${k}"${BSORT === k ? " selected" : ""}>${t}</option>`).join("")}</select>
      <button class="btn primary" id="bk-add">＋ Add a book</button></div>
    <p class="pmeta" style="margin:8px 0 0">PDF and EPUB. Press Add a book, or drop the files here: you check the details before anything is filed. An EPUB is turned into pages that the reader shows (the file itself is kept). Books are searched, highlighted and asked about like your papers.</p></div>
    <div class="lf-chips hide" id="bk-scope"></div><div id="bk-out"></div><div id="bk-list"></div>`;
  const draw = () => {
    const q = BQ.trim().toLowerCase(), all = lib().map((r, i) => [r, i]).filter(([r]) => r.journal === "Books");
    const hit = all.filter(([r]) => !q || [r.title, authors(r.authors), (r.book || {}).publisher, (r.book || {}).isbn, r.year].join(" ").toLowerCase().includes(q)).sort(BOOK_SORTS[BSORT][1]);
    $("#bk-list", box).innerHTML = (all.length ? `<div class="reshead">${hit.length} book${hit.length === 1 ? "" : "s"}${q ? ` matching “${esc(BQ.trim())}”` : ` in your library`}</div>` : "") +
      (hit.map(([r, i]) => row(r, i)).join("") || (all.length ? `<div class="card empty"><h2>No book matches</h2>Try other words.</div>` : `<div class="card empty"><h2>No books yet</h2>Press <b>＋ Add a book</b> or drop PDF and EPUB files onto this page. Nothing is filed until you have checked the details.</div>`));
    bindRows($("#bk-list", box));
    openPendingChap($("#bk-list", box));
  };
  drawBooks = draw;
  $("#bk-q", box).oninput = e => { BQ = e.target.value; BFT = false; $("#bk-out", box).innerHTML = ""; if (!BSCOPE.file) draw(); };         // (limited to a chapter, the words are for the search inside it: the list of books stays as it is)
  $("#bk-q", box).onkeydown = e => { if (e.key === "Enter" && e.shiftKey) { e.preventDefault(); inBooks(box); } };
  $("#bk-sort", box).onchange = e => { BSORT = e.target.value; draw(); };
  $("#bk-ft", box).onclick = () => inBooks(box);
  $("#bk-add", box).onclick = () => window.DropImport && window.DropImport.chooseBooks();
  booksScope(); draw();
}
async function inBooks(box) {                       // the words inside the books: the same search as "In the PDFs", limited to the Books journal
  const q = BQ.trim(), out = $("#bk-out", box); if (!q) return toast("Type the words to look for first.");
  out.innerHTML = `<div class="reshead">Looking inside the books…</div>`; let res = null;
  try {
    const r = await fetch("/api/library/fulltext", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({q, scope: {journal: "BOOK"}, ...(BSCOPE.file ? {pages: {file: BSCOPE.file, from: BSCOPE.from, to: BSCOPE.to}} : {})})});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) { const {value, done} = await rd.read(); if (done) break; buf += dec.decode(value, {stream: true}); let i;
      while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.type === "status") { if (!$(".reshead.jw-st", out)) out.innerHTML = `<div class="reshead jw-st"></div>`; progress($(".reshead.jw-st", out), m); } else if (m.type === "results") res = m; else if (m.type === "error") throw new Error(m.error); } }
  } catch (e) { out.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
  const keys = [...res.phrases, ...res.words].filter(Boolean).map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), re = keys.length ? new RegExp("(" + keys.join("|") + ")", "gi") : null;
  const hl = t => re ? t.split(re).map((p, i) => i % 2 ? `<mark>${esc(p)}</mark>` : esc(p)).join("") : esc(t);
  out.innerHTML = `<div class="reshead">${res.n} passage${res.n === 1 ? "" : "s"} in ${BSCOPE.file ? `“${esc(BSCOPE.title)}”` : `${res.papers} book${res.papers === 1 ? "" : "s"} (of ${res.searched} read)`} for “${esc(q)}” <button class="linkbtn" id="bk-ftx">close</button></div>` +
    (res.items.map((it, i) => `<div class="card ft-i" data-ft="${i}" tabindex="0" role="button"><div class="ft-h"><b>${esc(it.cite)}</b> · ${esc(it.title)} · ${esc(it.where || "file page " + it.page)}</div><div class="ft-s">${hl(it.snippet)}</div></div>`).join("") || `<div class="card empty"><h2>Not found in the books</h2>All the words have to be in one paragraph. Try fewer words, or put an exact phrase in “quotes”.</div>`);
  $("#bk-ftx", out).onclick = () => { out.innerHTML = ""; };
  const open = i => { const it = res.items[i], r2 = lib()[byFile(it.file)]; if (r2) ctx.readPaper(r2, {goto: {page: it.page, quote: it.quote}}); };
  out.querySelectorAll("[data-ft]").forEach(c => { c.onclick = () => open(+c.dataset.ft); c.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(+c.dataset.ft); } }; });
}

// ---------------------------------------------------------------- the words inside the PDFs (fulltext.py)
let FT = null, FT_BUSY = false;                        // the words being searched for inside the PDFs; while they are the search box's text, a filter or a late keystroke repeats that search instead of the title search
async function fulltext(opts) {
  const q = F.q.trim(), box = $("#lib-results"); if (!box) return; if (!q) return toast("Type the words to look for first.");
  if (FT_BUSY) return; FT = F.q; FT_BUSY = true; ++seq; RES = null; drawMoreBtn(); if (opts && opts.browse) opts.browse.classList.add("hide"); $("#lib-shelf").classList.add("hide"); $("#lib-upnext").classList.add("hide");
  box.innerHTML = `<div class="reshead">Looking inside the PDFs…</div>`; let res = null;
  try {
    const r = await fetch("/api/library/fulltext", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({q, scope: {folder: F.folder, journal: F.journal, year: F.year, tag: F.tag, status: F.status}})});
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || r.statusText);
    const rd = r.body.getReader(), dec = new TextDecoder(); let buf = "";
    for (;;) { const {value, done} = await rd.read(); if (done) break; buf += dec.decode(value, {stream: true}); let i;
      while ((i = buf.indexOf("\n")) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); if (m.type === "status") { if (!$(".reshead.jw-st", box)) box.innerHTML = `<div class="reshead jw-st"></div>`; progress($(".reshead.jw-st", box), m); } else if (m.type === "results") res = m; else if (m.type === "error") throw new Error(m.error); } }
  } catch (e) { FT_BUSY = false; box.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
  FT_BUSY = false;
  const keys = [...res.phrases, ...res.words].filter(Boolean).map(k => k.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), re = keys.length ? new RegExp("(" + keys.join("|") + ")", "gi") : null;
  const hl = t => re ? t.split(re).map((p, i) => i % 2 ? `<mark>${esc(p)}</mark>` : esc(p)).join("") : esc(t);
  box.innerHTML = `<div class="reshead">${res.n} passage${res.n === 1 ? "" : "s"} in ${res.papers} paper${res.papers === 1 ? "" : "s"} (of ${res.searched} read) for “${esc(q)}” <button class="linkbtn" id="ft-back">back to the normal results</button></div>` +
    (res.items.map((it, i) => `<div class="card ft-i" data-ft="${i}" tabindex="0" role="button"><div class="ft-h"><b>${esc(it.cite)}</b> · ${esc(it.title)} · ${esc(it.where || "p. " + it.page)}</div><div class="ft-s">${hl(it.snippet)}</div></div>`).join("") || `<div class="card empty"><h2>Not found in the PDFs</h2>All the words have to be in one paragraph. Try fewer words, or put an exact phrase in “quotes”.</div>`);
  $("#ft-back", box).onclick = () => { FT = null; results(opts); };
  const open = i => { const it = res.items[i], row = lib()[byFile(it.file)]; if (row) ctx.readPaper(row, {goto: {page: it.page, quote: it.quote}}); };
  box.querySelectorAll("[data-ft]").forEach(c => { c.onclick = () => open(+c.dataset.ft); c.onkeydown = e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(+c.dataset.ft); } }; });
}
const active = () => !!(F.q || F.status || F.star || F.folder || F.journal || F.year || F.tag || F.kind || F.notes || F.list);
let seq = 0;
// The list draws the papers that match RES_STEP at a time (a library can have thousands): more come as you scroll near the end, or with "Show more".
// RES is the list on the page: every match as the server gave it (Select all and the count use that, not the rows drawn), and how many of them are drawn.
const RES_STEP = 100;
let RES = null, MORE_IO = null;
const resRows = (from, to) => RES.res.slice(from, to).map(x => { const i = byFile(x.file); return i < 0 ? "" : row(lib()[i], i, x.snippets); }).join("");
function drawMoreBtn() {
  const m = $("#lr-more"); if (!m) return;
  const left = RES ? RES.res.length - RES.n : 0;
  m.classList.toggle("hide", left <= 0);
  if (left > 0) $("#lr-moremore").textContent = `Show ${Math.min(RES_STEP, left)} more (${left} left)`;
}
function moreRows() {
  const box = $("#lib-results"); if (!box || !RES || RES.n >= RES.res.length) return;
  const from = RES.n; RES.n = Math.min(RES.res.length, from + RES_STEP);
  const t = document.createElement("template"); t.innerHTML = resRows(from, RES.n);
  bindRows(t.content); box.append(t.content);
  drawMoreBtn();
  const m = $("#lr-more"); if (MORE_IO && m) { MORE_IO.unobserve(m); MORE_IO.observe(m); }      // (asked again: if the end of the list is still near after these rows, the next ones come too)
}
async function results(opts) {
  const box = $("#lib-results"); if (!box) return;
  if (FT !== null && F.q === FT) return fulltext(opts);
  FT = null;
  const on = active();
  if (opts && opts.browse) opts.browse.classList.toggle("hide", on);
  $("#lib-shelf").classList.toggle("hide", on); $("#lib-upnext").classList.toggle("hide", on);
  fillFlags();
  if (!on) { ++seq; RES = null; drawMoreBtn(); box.innerHTML = ""; shelf(); return; }      // (++seq: a search still on its way must not draw its papers onto the home page when it arrives)
  const my = ++seq, key = q2s(F);
  let res = [];
  try { res = await api("/api/library/search?" + key); } catch (e) { if (my !== seq) return; RES = null; drawMoreBtn(); box.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
  if (my !== seq) return;
  const found = res.map(x => lib()[byFile(x.file)]).filter(Boolean);
  // a new search or filter starts with RES_STEP rows; the same list drawn again (a folder ticked, a type set, a paper deleted, back from the reader) keeps as many as were drawn, so the page does not jump
  RES = {key, res, n: Math.min(res.length, Math.max(RES_STEP, RES && RES.key === key ? RES.n : 0))};
  box.innerHTML = `<div class="reshead">${res.length} paper${res.length === 1 ? "" : "s"}${F.q ? ` matching “${esc(F.q)}”` : ""}${res.length ? ` <button class="linkbtn" id="lr-selall" title="Tick every paper listed here: then Add to folder, Export, Set type…">Select all ${res.length}</button>` : ""}${found.length ? readyKey(found) : ""}</div>` +
    (resRows(0, RES.n) || `<div class="card empty"><h2>Nothing matches</h2>Try fewer filters or other words.</div>`);
  bindRows(box); drawMoreBtn();
  const sa = $("#lr-selall", box); if (sa) sa.onclick = () => { res.forEach(x => SEL.add(x.file)); $$(".rsel", box).forEach(c => { c.checked = true; }); actionbar(); };
  actionbar();
}
const pickFilters = () => ({...Object.fromEntries(FILTER_KEYS.filter(k => F[k]).map(k => [k, F[k]])), ...(F.star ? {star: true} : {}), ...(F.notes ? {notes: true} : {})});
const smartText = s => { const f = s.filters, t = []; if (f.q) t.push("“" + f.q + "”"); if (f.status) t.push(ST[f.status] || f.status); if (f.star) t.push("starred"); if (f.folder) t.push("folder " + folderName(f.folder)); if (f.journal) t.push(f.journal); if (f.year) t.push(f.year); if (f.kind) t.push((KINDS.find(k => k[0] === f.kind) || [, f.kind])[1].toLowerCase()); if (f.tag) t.push("tag"); if (f.notes) t.push("with my notes"); return t.join(" · "); };
function drawChips() {
  const box = $("#lf-chips"); if (!box) return;
  const sel = id => { const s = $("#" + id); return s && s.selectedOptions[0] ? s.selectedOptions[0].textContent.replace(/^📁\s*/, "").replace(/\s*\(\d+\)$/, "") : ""; };
  const cs = [F.status && ["status", "Status: " + (ST[F.status] || "No status")], F.star && ["star", "★ Starred"], F.folder && ["folder", "Folder: " + sel("lf-folder")], F.journal && ["journal", "Journal: " + sel("lf-journal")],
    F.year && ["year", "Year: " + F.year], F.kind && ["kind", "Type: " + (KINDS.find(k => k[0] === F.kind) || [, F.kind])[1]], F.tag && ["tag", "Tag: " + sel("lf-tag")], F.notes && ["notes", "✎ With my notes"]].filter(Boolean);
  const can = Object.keys(pickFilters()).length > 0;
  box.classList.toggle("hide", !can);
  box.innerHTML = cs.map(([k, t]) => `<span class="chip on" data-unf="${k}" title="Remove this filter">${esc(t)} ${ico("x", "sm")}</span>`).join("") + (cs.length > 1 ? `<button class="linkbtn" data-unf="all">Clear all</button>` : "") + (can ? `<button class="linkbtn" data-savesearch title="Keep this search and its filters as a chip next to your folders">${ico("search", "sm")} Save this search</button>` : "");
  const n = cs.filter(c => c[0] !== "star").length, nf = $("#lf-nf"); if (nf) nf.textContent = n || "";
  $("#lf-filters")?.classList.toggle("on", n > 0);
}
const fillFlags = () => { drawChips(); $("#lf-star")?.classList.toggle("on", F.star); $("#lf-notes")?.classList.toggle("on", F.notes); $("#lf-list")?.classList.toggle("on", F.list); };
function bindRows(box) {
  box.querySelectorAll("[data-i]").forEach(b => b.onclick = () => ctx.openLib(lib()[+b.dataset.i]));
  box.querySelectorAll("[data-read]").forEach(b => b.onclick = () => ctx.readPaper(lib()[+b.dataset.read]));
}
// ---------------------------------------------------------------- Up next: what to read next, from what you marked "to read" and what the weekly check found (personal.py)
let QUEUE = null, queueSeq = 0;
async function upNext(force) {
  const box = $("#lib-upnext"); if (!box) return; const my = ++queueSeq;
  if (force || !QUEUE) { try { QUEUE = await api("/api/queue?n=6"); } catch (e) { QUEUE = null; box.innerHTML = ""; return; } if (my !== queueSeq) return; }
  const q = QUEUE, its = q.items;
  if (!its.length) { box.innerHTML = ""; return; }
  box.innerHTML = `<div class="shelfhead">Up next <small>${q.total} unread${q.profile.ready ? " · ordered with what you have read in mind" : ` · it learns from what you read, star or mark up (${q.profile.pos} of 3 so far)`}</small></div><div class="shelf upnext">${its.map(it => `<div class="card shelfcard unx" data-file="${esc(it.file)}"><div class="shtitle">${esc(it.title)}</div>
    <div class="pmeta">${esc(it.journal)}${it.year ? " · " + esc(it.year) : ""}${it.fit === "high" ? ` <span class="tag fit high">close to what you read</span>` : ""}</div><div class="pmeta unx-why">${esc(it.why)}</div>
    <div class="row unx-act"><button class="btn small primary" data-unx="read">Read</button>${it.status === "toread" ? `<span class="pmeta">in your list</span>` : `<button class="btn small" data-unx="later" title="Keep it in your To read list">＋ To read</button>`}<button class="btn small" data-unx="skip" title="Not for me: hide it here and learn from it">Skip</button>
    ${it.folder ? `<button class="btn small" data-unx="folder" data-fid="${esc(it.folder.id)}" title="It is much closer to this folder than the rest of your library is">＋ ${esc(it.folder.name)}</button>` : ""}</div></div>`).join("")}</div>`;
  box.querySelectorAll("[data-unx]").forEach(b => b.onclick = async e => {
    e.stopPropagation(); const file = b.closest("[data-file]").dataset.file, a = b.dataset.unx, i = byFile(file);
    try {
      if (a === "read") return ctx.readPaper(lib()[i]);
      if (a === "folder") { await folderOp({action: "add", id: b.dataset.fid, files: [file]}); toast("Added to " + folderName(b.dataset.fid)); }
      else await setState(file, a === "later" ? {status: "toread"} : {skip: true});
      upNext(true);
    } catch (er) { notifyError(er); }
  });
}
function shelf() {
  upNext();
  const box = $("#lib-shelf"); if (!box) return;
  const cur = lib().filter(r => (r.state || {}).status === "reading").sort((a, b) => (b.state.opened || "").localeCompare(a.state.opened || "")).slice(0, 6);
  box.innerHTML = cur.length ? `<div class="shelfhead">Continue reading</div><div class="shelf">${cur.map(r => { const i = byFile(r.file);
    return `<div class="card shelfcard" data-read="${i}"><div class="shtitle">${esc(r.title)}</div><div class="pmeta">${esc(r.journal)} · ${esc(r.year || "")}</div>
      <div class="prog-mini wide"><i style="width:${Math.round((r.state.progress || 0) * 100)}%"></i></div><div class="pmeta">${r.state.page ? "page " + r.state.page : "not started"}</div></div>`; }).join("")}</div>` : "";
  box.querySelectorAll("[data-read]").forEach(b => b.onclick = () => ctx.readPaper(lib()[+b.dataset.read]));
}

// ---------------------------------------------------------------- delegated row events (status, star, folders, takeaway, select)
function wireRows() {
  const root = $("#libview");
  root.addEventListener("click", chapClick);
  root.addEventListener("change", e => {
    const s = e.target.closest("[data-st]"), c = e.target.closest("[data-sel]");
    if (s) setState(s.dataset.st, {status: s.value}).catch(er => notifyError(er));
    if (c) { c.checked ? SEL.add(c.dataset.sel) : SEL.delete(c.dataset.sel); actionbar(); }
  });
  root.addEventListener("click", e => {
    const more = e.target.closest("[data-more]");
    if (more) { e.stopPropagation(); const m = more.parentElement.querySelector(".menu"), was = m.classList.contains("hide"); $$(".menuwrap .menu").forEach(x => x.classList.add("hide")); if (was && m.classList.contains("rowmenu") && !openRowMenu(m)) return; m.classList.toggle("hide", !was); return; }
    const pick = e.target.closest(".rowmenu button, .rowmenu a"); if (pick) pick.closest(".menu").classList.add("hide");
    const star = e.target.closest("[data-star]"), fold = e.target.closest("[data-fold]"), take = e.target.closest("[data-take]"), of = e.target.closest("[data-openfolder]"), cd = e.target.closest("[data-card]"), del = e.target.closest("[data-delitem]");
    const sk = e.target.closest("[data-setkind]");
    if (sk) { setKind([sk.dataset.setkind]); return; }
    const ed = e.target.closest("[data-details]");
    if (ed) { editDetails(ed.dataset.details, refreshList); return; }
    if (del) deleteItems([del.dataset.delitem]);
    else if (cd) { const i = byFile(cd.dataset.card); if (i >= 0) ctx.readPaper(lib()[i], {tab: "card"}); }
    else if (star) { const r = lib()[byFile(star.dataset.star)]; setState(star.dataset.star, {star: !(r.state || {}).star}).catch(er => notifyError(er)); }
    else if (fold) { e.stopPropagation(); folderPop(fold.closest(".menuwrap")?.querySelector("[data-more]") || fold, fold.dataset.fold); }
    else if (take) { const r = lib()[byFile(take.dataset.take)], v = prompt("One-line takeaway for this paper (what to remember):", (r.state || {}).takeaway || ""); if (v !== null) setState(take.dataset.take, {takeaway: v}).catch(er => notifyError(er)); }
    else if (of) ctx.go({j: "@" + of.dataset.openfolder});
  });
  // drag a paper onto a folder chip
  root.addEventListener("dragstart", e => { const c = e.target.closest(".librow"); if (c) { e.dataTransfer.setData("text/x-jw-file", c.dataset.file); e.dataTransfer.effectAllowed = "copy"; } });
  root.addEventListener("dragover", e => { if (e.target.closest("[data-dropfolder]") && e.dataTransfer.types.includes("text/x-jw-file")) { e.preventDefault(); e.target.closest("[data-dropfolder]").classList.add("over"); } });
  root.addEventListener("dragleave", e => e.target.closest?.("[data-dropfolder]")?.classList.remove("over"));
  root.addEventListener("drop", async e => {
    const t = e.target.closest("[data-dropfolder]"), f = e.dataTransfer.getData("text/x-jw-file");
    if (!t || !f) return; e.preventDefault(); t.classList.remove("over");
    await folderOp({action: "add", id: t.dataset.dropfolder, files: [f]}); toast("Added to " + folderName(t.dataset.dropfolder));
  });
  document.addEventListener("keydown", e => { if (e.key === "Escape") $$(".menuwrap .menu").forEach(m => m.classList.add("hide")); });
  document.addEventListener("click", e => { if (!e.target.closest(".fpop")) $$(".fpop").forEach(p => p.remove()); if (!e.target.closest(".menuwrap")) $$(".menuwrap .menu").forEach(m => m.classList.add("hide")); });
  // (PDFs dropped from your desktop are handled by dropimport.js: onto a folder, inside a folder, or anywhere in the Library with a chooser)
}
// a bar at the foot of the page for a few seconds: what was done, and Undo
function undoBar(text, undo) {
  $("#undo-bar") && $("#undo-bar").remove();
  const b = document.createElement("div"); b.id = "undo-bar"; b.className = "card di-snack"; b.setAttribute("role", "status");
  b.innerHTML = `<span>${esc(text)}</span><button class="btn small" id="undo-go">Undo</button>`;
  document.body.append(b);
  const t = setTimeout(() => b.remove(), 15000);
  $("#undo-go", b).onclick = async () => { clearTimeout(t); $("#undo-go", b).disabled = true; try { await undo(); } catch (er) { notifyError(er); } b.remove(); };
}
async function deleteItems(files) {      // delete papers or books for good, after saying exactly what goes (deletion.py)
  const rows = files.map(f => lib()[byFile(f)]).filter(Boolean);
  if (!rows.length) return;
  const one = rows.length === 1, books = rows.filter(r => r.book).length;
  const what = one ? `the ${rows[0].book ? "book" : "paper"} “${rows[0].title || rows[0].file}”` : `${rows.length} ${books === rows.length ? "books" : books ? "papers and books" : "papers"}`;
  const files_ = one && rows[0].book ? "its PDF and EPUB" : one ? "its PDF" : "their files (PDF, EPUB)";
  if (!confirm(`Delete ${what}?\n\n${files_[0].toUpperCase() + files_.slice(1)} and ${one ? "its" : "their"} notes, highlights, summary and card go to the Bin (Library › Bin) and can be put back from there for 7 days (or with Undo); after that they are deleted from this computer and from your data folder.\n\nA weekly check or archive search will not download ${one ? "it" : "them"} again; you can still add ${one ? "it" : "them"} yourself.`)) return;
  try {
    const r = await api("/api/library/delete", {files: rows.map(x => x.file)});
    rows.forEach(x => SEL.delete(x.file));
    toast(r.errors.length ? `Deleted ${r.deleted.length}; ${r.errors.length} could not be deleted (${r.errors[0].error})` : one ? `Deleted “${rows[0].title || rows[0].file}”.` : `Deleted ${r.deleted.length} ${books === rows.length ? "books" : "items"}.`);
    window.dispatchEvent(new Event("jw-library-changed"));
    const tokens = r.deleted.map(x => x.undo).filter(Boolean);
    if (tokens.length) undoBar(`Deleted ${tokens.length === 1 ? "“" + (r.deleted[0].title || "1 item").slice(0, 60) + "”" : tokens.length + " items"}.`, async () => {
      const u = await api("/api/library/restore", {tokens});
      toast(u.errors.length ? `${u.restored.length} put back; ${u.errors.length} could not be (${u.errors[0].error})` : `Put back ${u.restored.length === 1 ? "“" + (u.restored[0].title || "it").slice(0, 60) + "”" : u.restored.length + " items"}, with ${u.restored.length === 1 ? "its" : "their"} notes and folders.`);
      window.dispatchEvent(new Event("jw-library-changed"));
    });
  } catch (er) { notifyError(er); }
}
const SEL_SUM = () => [...SEL].filter(f => needsSum(lib()[byFile(f)]));      // the ticked papers that have no summary
function actionbar() {
  const bar = $("#lib-actionbar"); if (!bar) return;
  for (const f of [...SEL]) if (byFile(f) < 0 || (onFolderPage() && !inFolder(lib()[byFile(f)], FV.id))) SEL.delete(f);      // (a folder page acts on its own papers only, never on ones ticked elsewhere)
  if (SUM_OPEN && SUM_SCOPE && SUM_SCOPE.sel && SUM_SCOPE.sel !== [...SEL].sort().join("\n")) { sumClose(); sumBox(); }
  bar.classList.toggle("hide", !SEL.size);
  if (!SEL.size) return;
  bar.innerHTML = `<b>${SEL.size} selected</b><span class="menuwrap"><button class="btn small" id="ab-fold">📁 Add to folder ▾</button></span>
    <span class="menuwrap"><button class="btn small" id="ab-exp">Export ▾</button><div class="menu card hide" id="ab-expmenu"></div></span><button class="btn small" id="ab-kind" title="Say what these papers are: journal articles, preprints, conference papers, or reports, theses and other">Set type…</button><button class="btn small" id="ab-read" title="Read the authors, affiliations, conference, abstract and keywords from each PDF’s first page. You see what would be added before anything is changed.">Read details from the PDFs…</button>${SEL_SUM().length ? `<button class="btn small" id="ab-sum" title="Write the AI summary of each selected paper that has none yet (you see what it costs first)">${ico("sum", "sm")} Summarise ${SEL_SUM().length}…</button>` : ""}<button class="btn small danger" id="ab-del">Delete…</button><button class="btn small" id="ab-clear">Clear</button>`;
  $("#ab-kind").onclick = () => setKind([...SEL]);
  $("#ab-read").onclick = () => readMany([...SEL].filter(f => { const r = lib()[byFile(f)]; return r && !r.book; }), refreshList);
  $("#ab-del").onclick = () => deleteItems([...SEL]);
  const sb = $("#ab-sum"); if (sb) sb.onclick = () => sumOpen({files: SEL_SUM(), where: "of those you selected", sel: [...SEL].sort().join("\n")});
  $("#ab-clear").onclick = () => { SEL.clear(); $$(".rsel").forEach(c => c.checked = false); actionbar(); };
  $("#ab-fold").onclick = e => { e.stopPropagation(); folderPop(e.currentTarget, [...SEL], true); };
  $("#ab-exp").onclick = e => { e.stopPropagation(); exportMenu($("#ab-expmenu"), {files: [...SEL]}); };
}

const redrawList = () => onFolderPage() ? folderView(FV.box, FV.id) : results(TOP && TOP.opts);      // the list on screen: a folder page's, or the Library's
const refreshList = async () => { await ctx.reload(); redrawList(); };       // after details were saved: the list shows them

// ---------------------------------------------------------------- what kind of work papers are: a journal article, a preprint, a conference paper, or other (kinds.py)
function setKind(files) {
  files = files.filter(f => { const r = lib()[byFile(f)]; return r && !r.book; }); if (!files.length) return;
  const r0 = lib()[byFile(files[0])], cur = files.every(f => (lib()[byFile(f)].kind || "journal") === (r0.kind || "journal")) ? (r0.kind || "journal") : "";
  const lab0 = cur === "other" && files.every(f => (lib()[byFile(f)].kind_label || "") === (r0.kind_label || "")) ? (r0.kind_label || "") : "";      // (a Report or Thesis keeps its word)
  $("#kind-dlg") && $("#kind-dlg").remove();
  const d = document.createElement("dialog"); d.id = "kind-dlg"; d.className = "card di-dlg"; d.setAttribute("aria-labelledby", "kind-h");
  d.innerHTML = `<h2 id="kind-h">What ${files.length === 1 ? "is this paper" : "are these " + files.length + " papers"}?</h2>
    <p class="pmeta">Only the type is changed: the files stay where they are and keep their journal or source name.</p>
    <div class="di-list" role="radiogroup" aria-label="Type">${KINDS.map(([v, , one]) => `<label class="di-opt"><input type="radio" name="kd" value="${v}"${cur === v ? " checked" : ""}> ${one}</label>`).join("")}</div>
    <label class="${cur === "other" ? "" : "hide"}" id="kd-lab-w">Which one <select id="kd-lab">${[["", "Other"], ...["Report", "Thesis", "Chapter", "Dataset"].map(x => [x, x])].map(([v, t]) => `<option value="${v}"${v === lab0 ? " selected" : ""}>${t}</option>`).join("")}</select></label>
    <div class="row di-btns"><button class="btn" id="kd-no">Cancel</button><button class="btn primary" id="kd-go"${cur ? "" : " disabled"}>Save</button></div>`;
  document.body.append(d); d.showModal();
  const pick = () => (d.querySelector("input[name=kd]:checked") || {}).value || "";
  d.addEventListener("change", () => { $("#kd-go", d).disabled = !pick(); $("#kd-lab-w", d).classList.toggle("hide", pick() !== "other"); });
  $("#kd-no", d).onclick = () => d.close();
  $("#kd-go", d).onclick = async () => {
    try { const r = await api("/api/library/kind", {files, kind: pick(), label: pick() === "other" ? $("#kd-lab", d).value : ""}); d.close(); toast(`Type saved for ${r.changed} paper${r.changed === 1 ? "" : "s"}.`); await ctx.reload(); redrawList(); }
    catch (er) { notifyError(er); }
  };
  d.addEventListener("close", () => d.remove(), {once: true});
}

// ---------------------------------------------------------------- folders
async function folderOp(body) {
  let r;
  try { r = await api("/api/folders", body); if (Array.isArray(r.folders)) FOLDERS = r.folders; }
  catch (e) { notifyError(e); throw e; }
  await ctx.reload(); const el = $("#lib-papers") && $("#libview"); if (el && $("#lf-folder")) fillControls($("#libview")); results();
  return r;
}
async function newFolder(files, parent) {
  const n = prompt(parent ? "Name of the new folder inside “" + folderName(parent) + "”:" : "Name of the new folder:"); if (!n || !n.trim()) return null;
  const r = await folderOp({action: "create", name: n.trim(), parent: parent || "", files: files || []}); return FOLDERS.find(f => f.id === r.id);      // (by its id: two folders may share a name)
}
function folderPop(anchor, target, bulk) {
  $$(".fpop").forEach(p => p.remove());
  const files = Array.isArray(target) ? target : [target], first = lib()[byFile(files[0])];
  const pop = document.createElement("div"); pop.className = "fpop card";
  const draw = () => { pop.innerHTML = (FOLDERS.length ? folderTree().map(f => { const inn = files.every(x => (lib()[byFile(x)].folders || []).includes(f.id));      // (ticked: in that folder itself)
      return `<label title="${esc(folderLabel(f))}">${indent(f)}<input type="checkbox" data-f="${esc(f.id)}"${inn ? " checked" : ""}> 📁 ${esc(f.name)}</label>`; }).join("") : `<div class="pmeta" style="padding:6px">No folders yet.</div>`) +
    `<div class="fnew"><input type="text" placeholder="＋ new folder…"></div>`; };
  draw(); document.body.append(pop);
  const r = anchor.getBoundingClientRect(); pop.style.left = Math.min(r.left, innerWidth - 260) + "px"; pop.style.top = (bulk ? Math.max(8, r.top - pop.offsetHeight - 6) : r.bottom + 4) + "px";
  pop.onclick = e => e.stopPropagation();
  pop.onchange = async e => { const f = e.target.dataset.f; if (!f) return;
    await folderOp({action: e.target.checked ? "add" : "remove", id: f, files}); draw(); if (onFolderPage()) folderView(FV.box, FV.id); };
  pop.querySelector(".fnew input").onkeydown = async e => { if (e.key === "Enter" && e.target.value.trim()) { try { await folderOp({action: "create", name: e.target.value.trim(), files}); pop.remove(); } catch (er) { /* toast shown */ } } };
}
// the line under a folder's name: how many papers it shows (its own and those of the folders inside it, each once)
const headMeta = (id, rows) => { const inside = famOf(id).size - 1; return `${rows.length} paper${rows.length === 1 ? "" : "s"}${inside ? ` in this folder and the ${inside} folder${inside === 1 ? "" : "s"} inside it` : ""} · ${rows.filter(r => r.card).length} with a card · papers stay where they are; a folder is just a list`; };
let FV = {box: null, id: null, tab: "papers"}, pendingFT = null;
let missed = null;                       // the folder last looked for and not found (asked for again once, not for ever)
const FVT = {};                       // remembers which tab each folder was left on
function folderView(box, id) {
  const f = FOLDERS.find(x => x.id === id);
  if (!f) {                             // not in the list this page holds: it may have been made a moment ago (a drop that made it is still refreshing the page), so the list is asked for once more
    box.innerHTML = `<div class="card empty" data-miss="${esc(id)}"><h2>Folder not found</h2></div>`;
    if (missed !== id) { missed = id; loadFolders().then(() => { if (FOLDERS.some(x => x.id === id) && box.isConnected && $(`[data-miss="${CSS.escape(id)}"]`, box)) { folderView(box, id); ctx.renderNav?.(); } }); }
    return;
  }
  missed = null;
  ["IdeasUI", "AskUI", "MatrixUI", "DiscoverUI", "DraftUI", "ClaimsUI", "SynthUI", "WorkspaceUI"].forEach(n => window[n] && window[n].init(ctx));
  if (pendingFT) { FVT[id] = pendingFT; pendingFT = null; }
  FV = {box, id, tab: window.IdeasUI ? (FVT[id] || "papers") : "papers"};
  const L = lib(), rows = L.map((r, i) => [r, i]).filter(([r]) => inFolder(r, id)), cards = rows.filter(([r]) => r.card).length;
  const up = []; for (let p = FOLDERS.find(x => x.id === f.parent); p && up.length < 50; p = FOLDERS.find(x => x.id === p.parent)) up.unshift(p);      // the folders this one is inside, outermost first
  box.innerHTML = (up.length ? `<nav class="fv-crumbs" aria-label="This folder is inside">${up.map(p => `<button type="button" class="linkbtn" data-up="${esc(p.id)}">📁 ${esc(p.name)}</button> › `).join("")}<b>${esc(f.name)}</b></nav>` : "") +
    pageHead({tool: "folders", cls: "fv-head", icon: `<span class="fv-ico">${window.FoldersUI ? window.FoldersUI.icon() : "📁"}</span>`, eyebrow: up.length ? "Folder in " + up.map(p => p.name).join(" › ") : "Folder", title: f.name,
      sub: headMeta(id, rows.map(([r]) => r)),
      actions: `<span class="menuwrap"><button class="btn small" id="fv-add">${ico("plus", "sm")} Add papers ${ico("down", "sm")}</button><div class="menu card hide" id="fv-addmenu"><button data-add="pdf">PDFs from my computer…</button><button data-add="dir">A folder from my computer…</button><button data-add="lib">Papers already in my library…</button><div class="pmeta" style="padding:6px 10px">Or drop PDFs, or whole folders of them, anywhere on this page.</div></div></span>
      <button class="btn small" id="fv-sub" title="Make a folder inside this one">${ico("plus", "sm")} New subfolder</button><button class="btn small" id="fv-rename">Rename</button><button class="btn small danger" id="fv-del">Delete folder</button>
      <span class="menuwrap"><button class="btn small" id="fv-export">${ico("download", "sm")} Export ${ico("down", "sm")}</button><div class="menu card hide" id="fv-expmenu"></div></span>`}) + `
    ${window.IdeasUI ? `<div class="libtabs tooltabs fvtabs" style="margin-top:12px">${[["papers", "Papers", "papers", "this folder's list"], ["ask", "Ask", "ask", "ask these papers"], ["matrix", "Matrix", "matrix", "compare them in a table"], ["discover", "Discover", "discover", "papers they cite"], ["evidence", "Evidence", "evidence", "who found what"], ["synthesis", "Synthesis", "synthesis", "what they say together"], ["workspace", "Workspace", "workspace", "a board to arrange them"], ["lab", "Ideas Lab", "ideas", "research ideas from them"], ["draft", "Related work", "draft", "a related-work draft"], ["claims", "Claim check", "claims", "check claims against them"]].map(([k, t, i, h]) => `<button data-ft="${k}" data-tool="${i}">${ico(i)}<span class="tn">${t}</span><span class="th">${h}</span></button>`).join("")}</div>` : ""}
    <div id="fv-body" style="margin-top:14px"></div>`;
  $("#fv-add").onclick = e => { e.stopPropagation(); $("#fv-addmenu").classList.toggle("hide"); };
  $$("#fv-addmenu [data-add]").forEach(b => b.onclick = e => { e.stopPropagation(); $("#fv-addmenu").classList.add("hide"); const D = window.DropImport; if (D) b.dataset.add === "pdf" ? D.choosePdfs(id) : b.dataset.add === "dir" ? D.chooseFolder(id) : D.pickFromLibrary(id); });
  $("#fv-rename").onclick = async () => { const n = prompt("Rename folder:", f.name); if (n && n.trim()) { await folderOp({action: "rename", id, name: n.trim()}); folderView(box, id); ctx.renderNav?.(); } };
  $$(".fv-crumbs [data-up]", box).forEach(b => b.onclick = () => ctx.go({j: "@" + b.dataset.up}));
  $("#fv-sub").onclick = async () => { try { const n = await newFolder([], id); if (n) { folderView(box, id); ctx.renderNav?.(); } } catch (e) { /* said in a toast */ } };
  $("#fv-del").onclick = async () => {
    const how = await askDeleteFolders([id]); if (!how) return;
    const r = await folderOp({action: "delete", id, children: "delete", papers: how.papers});
    toast(`Moved to the Bin: ${r.count > 1 ? r.count + " folders" : "the folder"}${r.papers ? ` and ${r.papers} paper${r.papers === 1 ? "" : "s"}` : ""}${r.kept ? ` (${r.kept} also in another folder stayed)` : ""}.`);
    ctx.go(f.parent && FOLDERS.find(x => x.id === f.parent) ? {j: "@" + f.parent} : {j: null});
  };
  $("#fv-export").onclick = e => { e.stopPropagation(); exportMenu($("#fv-expmenu"), {folder: id}); };
  $$(".fvtabs button", box).forEach(b => b.onclick = () => folderTab(b.dataset.ft));
  showFolderTab();
}
function folderTab(t) { FVT[FV.id] = FV.tab = t; showFolderTab(); ctx.tabChanged && ctx.tabChanged(); }
function showFolderTab() {
  let body = $("#fv-body", FV.box); if (!body) return;
  const fresh = body.cloneNode(false); body.replaceWith(fresh); body = fresh;       // a new element for every tab, so a tab never keeps listeners or late renders from the one you left
  $$(".fvtabs button", FV.box).forEach(b => b.classList.toggle("on", b.dataset.ft === FV.tab));
  if (FV.tab === "papers") {
    const rows = lib().map((r, i) => [r, i]).filter(([r]) => inFolder(r, FV.id)), kids = folderKids(FV.id).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase(), undefined, {numeric: true}));
    // the folders inside this one, as tiles you can open or drop PDFs on; then every paper of this folder and of the folders under it (each paper's own folder is the tag on its row)
    body.innerHTML = (kids.length ? `<div class="fv-subs" role="group" aria-label="Folders inside this one">${kids.map(k => `<button type="button" class="fv-subtile" data-sub="${esc(k.id)}" data-drop="${esc(k.id)}" title="${esc(folderLabel(k))}"><span class="fp-name">📁 ${esc(k.name)}</span><small>${k.count} paper${k.count === 1 ? "" : "s"}${k.children ? " · " + k.children + " folder" + (k.children === 1 ? "" : "s") : ""}</small></button>`).join("")}</div>` : "") +
      (rows.length ? `<div class="reshead">${readyKey(rows.map(([r]) => r))} <button class="btn small hide" id="fv-sum" title="Write the AI summary of every paper here that has none yet: this folder's and those of the folders inside it (you see what it costs first)"></button></div>
        <div class="lf-sumbox hide" id="lf-sumbox" role="region" aria-label="Summaries for the papers here without one" aria-live="polite"></div><div class="actionbar card hide" id="lib-actionbar"></div>` : "") + `<div class="papers" id="fv-list">${rows.map(([r, i]) => row(r, i)).join("") || `<div class="card empty"><h2>${kids.length ? "No papers in this folder or the folders inside it yet" : "This folder is empty"}</h2>Drop PDFs here, use <b>＋ Add papers</b>, or use the 📁 button on any paper in the Library.</div>`}</div>`;
    $$(".fv-subtile", body).forEach(b => b.onclick = () => ctx.go({j: "@" + b.dataset.sub}));
    bindRows(body);
    const fs = $("#fv-sum", body), inside = famOf(FV.id).size > 1;
    if (fs) fs.onclick = () => sumOpen({files: fvPending(), where: inside ? "in this folder and the folders inside it" : "in this folder"});
    actionbar(); sumPaint(); sumPoll();
  } else if (FV.tab === "ask") window.AskUI.mount(body, {folder: FV.id});
  else if (FV.tab === "matrix") window.MatrixUI.mount(body, FV.id);
  else if (FV.tab === "discover") window.DiscoverUI.mount(body, {folder: FV.id});
  else if (FV.tab === "draft") window.DraftUI.mount(body, FV.id);
  else if (FV.tab === "claims") window.ClaimsUI.mount(body, FV.id);
  else if (FV.tab === "synthesis") window.SynthUI.mount(body, FV.id);
  else if (FV.tab === "workspace") window.WorkspaceUI.mount(body, FV.id);
  else window.IdeasUI[FV.tab](body, FV.id);
}

// ---------------------------------------------------------------- exports
function exportMenu(menu, scope) {
  const q = scope.folder ? "folder=" + encodeURIComponent(scope.folder) : (scope.files || []).map(f => "file=" + encodeURIComponent(f)).join("&");
  const go = (what, extra = "") => () => { download(`/api/export/${what}?${[q, extra].filter(Boolean).join("&")}`); menu.classList.add("hide"); };
  const items = [["BibTeX (.bib) — Overleaf / LaTeX", go("bib")], ["RIS — EndNote / Mendeley", go("ris")], ["Notes & highlights — Markdown", go("notes", "fmt=md")], ["Notes & highlights — Word (.docx)", go("notes", "fmt=docx")]];
  if ((scope.files || []).length === 1) items.push(["Annotated PDF (highlights embedded)", go("pdf")]);
  items.push(["LaTeX: \\citep{…} with every key (copy)", async () => { menu.classList.add("hide"); try { const r = await fetch(`/api/export/cites?${q}`); if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || "Nothing to cite."); await navigator.clipboard.writeText((await r.text()).trim()); toast("Copied. The keys are the ones in the .bib export."); } catch (er) { notifyError(er); } }]);
  if (scope.folder) items.push(["Folder as a directory in my export folder (PDFs, .bib, notes)", async () => { menu.classList.add("hide"); try { const r = await api("/api/export/folderdir", {folder: scope.folder}); toast(`Copied ${r.pdfs} PDF${r.pdfs === 1 ? "" : "s"}${r.unchanged ? ` (${r.unchanged} already there)` : ""}, references.bib and notes.md to ${r.path}`); } catch (er) { notifyError(er); } }]);
  menu.innerHTML = items.map(([t], i) => `<button data-i="${i}">${esc(t)}</button>`).join("") + (scope.files || scope.folder ? "" : `<div class="pmeta" style="padding:6px 10px">Everything in the library. Tick papers or open a folder to export just those.</div>`);
  menu.querySelectorAll("button").forEach(b => b.onclick = e => { e.stopPropagation(); items[+b.dataset.i][1](); });
  menu.classList.toggle("hide");
}

// ---------------------------------------------------------------- add papers
function addDialog() {
  let d = $("#adddlg"); if (d) d.remove();
  d = document.createElement("dialog"); d.id = "adddlg"; d.className = "card adddlg";
  d.innerHTML = `<h2>Add a paper</h2><p class="pmeta">It is filed like every other paper: <code>Papers/YYYY-MM/&lt;Journal&gt;/</code>, with an entry in the index.</p>
    <label class="lbl">From a DOI (needs a free copy: open access, arXiv, SSRN…)</label><div class="row"><input type="text" id="ad-doi" placeholder="10.1287/isre.2024.0984  or  https://doi.org/…"><button class="btn primary" id="ad-doibtn">Add</button></div>
    <label class="lbl">Or a PDF from your computer (you check its details before it is added)</label><div class="dropzone" id="ad-drop">Drop a PDF here or <a href="#" id="ad-pick">choose a file</a><input type="file" id="ad-file" accept="application/pdf" multiple class="hide"></div>
    <div class="pmeta" style="margin-top:8px">Have a document that cites papers (a syllabus, a reading list, a Word or PDF file) or a reference list from EndNote, Mendeley or Zotero? <a href="#" id="ad-bib">Import references…</a></div>
    <label class="chk"><input type="checkbox" id="ad-sum"> Write a summary after adding a DOI (uses Claude, about 1–2 cents)</label>
    <div class="pmeta" id="ad-msg" style="min-height:20px;margin-top:8px"></div><div class="row" style="justify-content:flex-end"><button class="btn" id="ad-close">Close</button></div>`;
  document.body.append(d); d.showModal();
  const msg = t => { $("#ad-msg").textContent = t; };
  $("#ad-close").onclick = () => d.close();
  $("#ad-bib").onclick = e => { e.preventDefault(); d.close(); window.BibImport && window.BibImport.open(); };
  $("#ad-doibtn").onclick = async () => {
    msg("Looking it up…");
    try { const r = await api("/api/import/doi", {doi: $("#ad-doi").value, summarize: $("#ad-sum").checked}); msg(r.existing ? "Already in your library." : "Added: " + r.title); await ctx.reload(); results(); }
    catch (e) { msg(e.message); }
  };
  const files = fs => {       // the same review dialog as a drop on the Library: the details are checked before anything is filed
    if (!fs.length) return;
    if (!fs.some(f => /\.pdf$/i.test(f.name) || f.type === "application/pdf")) return msg("Those aren’t PDFs.");
    d.close(); window.DropImport.handle(fs, {kind: "library"});
  };
  $("#ad-pick").onclick = e => { e.preventDefault(); $("#ad-file").click(); };
  $("#ad-file").onchange = e => files([...e.target.files]);
  const dz = $("#ad-drop"); dz.ondragover = e => { e.preventDefault(); dz.classList.add("over"); }; dz.ondragleave = () => dz.classList.remove("over");
  dz.ondrop = e => { e.preventDefault(); e.stopPropagation(); dz.classList.remove("over"); files([...e.dataTransfer.files]); };
}

// ---------------------------------------------------------------- highlights hub
const H = {q: "", color: "", tag: "", folder: "", journal: ""};
async function highlightsHub() {
  const box = $("#lib-hl"); if (!box) return;
  const L = lib(), js = [...new Map(L.map(r => [r.abbr, r.journal])).entries()];
  box.innerHTML = `<div class="card libtools"><div class="row filters"><input type="search" id="h-q" placeholder="Search your highlights and comments…" value="${esc(H.q)}">
    <select id="h-color"><option value="">Any colour</option>${COLORS.map(c => `<option value="${c.id}"${H.color === c.id ? " selected" : ""}>${c.name}</option>`).join("")}</select>
    <select id="h-tag"><option value="">Any tag</option>${TAGS.map(t => `<option value="${esc(t.id)}"${H.tag === t.id ? " selected" : ""}>${esc((t.category ? t.category + ": " : "") + t.name)}</option>`).join("")}</select>
    <select id="h-folder"><option value="">Any folder</option>${folderTree().map(f => `<option value="${esc(f.id)}"${H.folder === f.id ? " selected" : ""}>${esc(folderLabel(f))}</option>`).join("")}</select>
    <select id="h-journal"><option value="">Any journal</option>${js.map(([a, n]) => `<option value="${esc(a)}"${H.journal === a ? " selected" : ""}>${esc(n)}</option>`).join("")}</select></div></div><div id="h-list"></div>`;
  const run = async () => {
    const d = await api("/api/library/highlights?" + q2s(H)), by = new Map();
    d.items.forEach(x => (by.get(x.file) || by.set(x.file, []).get(x.file)).push(x));
    $("#h-list").innerHTML = `<div class="reshead">${d.n} highlight${d.n === 1 ? "" : "s"} across ${by.size} paper${by.size === 1 ? "" : "s"}${d.n > d.items.length ? ` (showing the newest ${d.items.length})` : ""}</div>` +
      ([...by].map(([f, xs]) => `<div class="card hubpaper"><div class="hubtitle" data-hub="${esc(f)}">${esc(xs[0].title)}<small>${esc(xs[0].journal)} · ${esc(xs[0].year)}</small></div>` +
        xs.map(x => `<div class="hubhl" style="--hc:${colorOf(x.color)}" data-hub="${esc(f)}" data-p="${x.page}" data-y="${x.y}"><q>${esc(x.text || (x.kind === "note" ? "📝 " + x.comment : "▭ Figure or table"))}</q><span class="pmeta">p. ${x.page}</span>${x.comment && x.text ? `<div class="cm">${esc(x.comment)}</div>` : ""}${x.tags.map(id => TAGS.find(t => t.id === id)).filter(Boolean).map(t => `<span class="tgc" style="--tc:${esc(t.color)}">${esc((t.category ? t.category + ": " : "") + t.name)}</span>`).join("")}</div>`).join("") + `</div>`).join("") ||
        `<div class="card empty"><h2>No highlights yet</h2>Open a paper with <b>Read</b>, select text and pick a colour.</div>`);
    $$("#h-list [data-hub]").forEach(el => el.onclick = e => { e.stopPropagation(); const i = byFile(el.dataset.hub), hit = d.items.find(x => x.file === el.dataset.hub && String(x.page) === el.dataset.p && String(x.y) === el.dataset.y);
      if (i >= 0) ctx.readPaper(lib()[i], el.dataset.p ? {goto: {page: +el.dataset.p, y: Math.max(0, +el.dataset.y - 0.04), rects: hit ? hit.rects : null}} : undefined); });
  };
  const rd = debounce(run, 250);
  $("#h-q").oninput = e => { H.q = e.target.value; rd(); };
  [["h-color", "color"], ["h-tag", "tag"], ["h-folder", "folder"], ["h-journal", "journal"]].forEach(([id, k]) => $("#" + id).onchange = e => { H[k] = e.target.value; run(); });
  run();
}

// ---------------------------------------------------------------- tag manager (library-wide)
// ---------------------------------------------------------------- the bin: what you deleted, kept for 7 days, then gone by itself
const BINKIND = {paper: "Paper", book: "Book", folder: "Folder", replaced: "Older PDF of a paper"};
async function binTab() {
  const box = $("#lib-bin"); if (!box) return;
  let R; try { R = await api("/api/library/deleted"); } catch (e) { box.innerHTML = `<div class="card empty">${esc(e.message)}</div>`; return; }
  const xs = R.kept || [], days = R.days || 7;
  const what = x => x.kind === "folder" ? [x.folders > 1 ? `with ${x.folders - 1} folder${x.folders === 2 ? "" : "s"} inside` : "", x.papers ? `${x.papers} paper${x.papers === 1 ? "" : "s"}` : "only the folder; its papers stayed"].filter(Boolean).join(" · ")
    : x.kind === "replaced" ? "the PDF a newer copy replaced; putting it back swaps the two" : "with its notes, highlights, summary and card";
  box.innerHTML = `<div class="card libtools"><div class="pmeta">What you delete waits here for ${days} days: the files stay in the Papers folder (in <code>_removed</code>) until then, and you can put them back as they were, with their folders and notes. After ${days} days they are deleted from the disk by themselves.</div></div>
    ${xs.length ? `<div class="card"><table class="st-table bin-table"><tr><th>What</th><th></th><th>Deleted</th><th>Left</th><th></th></tr>${xs.map(x => `<tr data-bin="${esc(x.token)}"><td><b>${esc(x.title)}</b><br><small class="pmeta">${esc(what(x))}</small></td><td>${esc(BINKIND[x.kind] || x.kind)}</td><td>${esc(x.when)}</td><td>${x.days_left} day${x.days_left === 1 ? "" : "s"}</td>
      <td class="bin-act"><button class="btn small" data-binput="${esc(x.token)}">Put back</button><button class="btn small danger" data-binforget="${esc(x.token)}">Delete now</button></td></tr>`).join("")}</table></div>`
      : `<div class="card empty"><h2>The bin is empty</h2>Papers, books and folders you delete wait here for ${days} days.</div>`}`;
  box.onclick = async e => {
    const put = e.target.closest("[data-binput]"), gone = e.target.closest("[data-binforget]"); if (!put && !gone) return;
    try {
      if (put) {
        const r = await api("/api/library/restore", {tokens: [put.dataset.binput]});
        if (r.errors && r.errors.length) return notifyError(new Error(r.errors[0].error));
        toast("Put back."); await loadFolders(); await ctx.reload(); ctx.renderNav?.();
      } else {
        const row = xs.find(x => x.token === gone.dataset.binforget) || {};
        if (!confirm(`Delete “${row.title || "this"}” from the disk now?\n\nIt cannot be put back afterwards.`)) return;
        const r = await api("/api/library/forget", {tokens: [gone.dataset.binforget]});
        if (r.errors && r.errors.length) return notifyError(new Error(r.errors[0].error));
        toast("Deleted for good.");
      }
      binTab();
    } catch (er) { notifyError(er); }
  };
}

// ---------------------------------------------------------------- deleting folders: the folder only, or with its papers (those in no folder you keep)
// ids: the folders you chose. Resolves to {papers: bool} or null (Cancel).
async function askDeleteFolders(ids) {
  try { await ctx.reload(); } catch (e) { /* counts from what the page has */ }      // the papers in a folder may have changed since the page loaded (another window, a drop): count from the library as it is now
  const fam = new Set(ids.flatMap(i => [...famOf(i)])), names = ids.map(i => (FOLDERS.find(f => f.id === i) || {}).name).filter(Boolean);
  const inside = fam.size - ids.length;
  const rows = lib().filter(r => (r.folders || []).some(x => fam.has(x)));
  const only = rows.filter(r => (r.folders || []).every(x => fam.has(x))).length, kept = rows.length - only;
  return new Promise(resolve => {
    $("#delf-dlg") && $("#delf-dlg").remove();
    const d = document.createElement("dialog"); d.id = "delf-dlg"; d.className = "card di-dlg"; d.setAttribute("aria-labelledby", "delf-h");
    d.innerHTML = `<h2 id="delf-h">Delete ${ids.length === 1 ? "the folder “" + esc(names[0]) + "”" : ids.length + " folders"}${inside ? ` and the ${inside} folder${inside === 1 ? "" : "s"} inside` : ""}?</h2>
      <p class="pmeta">The folder${fam.size === 1 ? "" : "s"} go${fam.size === 1 ? "es" : ""} to the Bin (Library › Bin) for 7 days with ${fam.size === 1 ? "its" : "their"} Ideas Lab board, workspace, drafts and checks, and can be put back from there.</p>
      <div class="di-list" role="radiogroup" aria-label="What happens to the papers">
        <label class="di-opt"><input type="radio" name="delf" value="0" checked> <span><b>Delete the folder only</b><small class="pmeta"> · the ${rows.length} paper${rows.length === 1 ? "" : "s"} in ${fam.size === 1 ? "it" : "them"} stay in your library</small></span></label>
        <label class="di-opt"><input type="radio" name="delf" value="1"${only ? "" : " disabled"}> <span><b>Delete the folder and its papers</b><small class="pmeta"> · ${only} paper${only === 1 ? "" : "s"} go${only === 1 ? "es" : ""} to the Bin too${kept ? `; ${kept} also in another folder stay` : ""}</small></span></label></div>
      <div class="row di-btns"><button class="btn" id="delf-no">Cancel</button><button class="btn danger" id="delf-go">Delete</button></div>`;
    document.body.append(d); d.showModal();
    let out = null;
    $("#delf-no", d).onclick = () => d.close();
    $("#delf-go", d).onclick = () => { out = {papers: ($('input[name="delf"]:checked', d) || {}).value === "1"}; d.close(); };
    d.addEventListener("close", () => { d.remove(); resolve(out); }, {once: true});
  });
}

async function tagManager() {
  const box = $("#lib-tags"); if (!box) return;
  await loadTags();
  const use = await api("/api/tags/usage").catch(() => ({})), full = await api("/api/tags");
  box.innerHTML = `<div class="card libtools"><div class="pmeta">Tags are shared by every paper. Renaming changes them everywhere; merging or deleting rewrites your notes in all papers (close the reader first).</div></div>
    <div class="card tagtable">${TAGS.map(t => `<div class="tagrow" data-id="${esc(t.id)}"><input type="color" value="${esc(t.color)}" data-k="color"><input type="text" value="${esc((t.category ? t.category + ": " : "") + t.name)}" data-k="name">
      <span class="pmeta">${use[t.id] || 0} use${use[t.id] === 1 ? "" : "s"}</span><select data-k="merge"><option value="">Merge into…</option>${TAGS.filter(x => x.id !== t.id).map(x => `<option value="${esc(x.id)}">${esc((x.category ? x.category + ": " : "") + x.name)}</option>`).join("")}</select>
      <button class="btn small danger" data-k="del">Delete</button></div>`).join("") || `<div class="empty">No tags yet — add one in the reader's Highlights tab.</div>`}</div>`;
  let rev = full.rev;
  const save = async () => { try { const r = await api("/api/tags", {rev, tags: TAGS}); rev = r.rev; } catch (e) { notifyError(e); } };
  $$(".tagrow", box).forEach(rw => {
    const t = TAGS.find(x => x.id === rw.dataset.id), k = s => $(`[data-k="${s}"]`, rw);
    k("color").onchange = e => { t.color = e.target.value; save(); };
    k("name").onchange = e => { const v = e.target.value, i = v.indexOf(":"); t.category = i > 0 ? v.slice(0, i).trim() : ""; t.name = (i > 0 ? v.slice(i + 1) : v).trim(); save(); };
    k("merge").onchange = async e => { if (e.target.value && confirm("Merge this tag into the other one in all papers?")) { const r = await api("/api/tags/retag", {from: t.id, into: e.target.value}); toast(`Merged (${r.changed} items updated).`); await loadTags(); tagManager(); } };
    k("del").onclick = async () => { if (confirm(`Delete the tag “${t.name}” from all highlights and notes?`)) { const r = await api("/api/tags/retag", {from: t.id}); toast(`Deleted (${r.changed} items updated).`); await loadTags(); tagManager(); } };
  });
}

// ---------------------------------------------------------------- public
function openTab(t) { F.tab = t; if (ctx.go && t === "folders") return ctx.go({view: "lib", j: null, tab: "folders"}); if (TOP) tabs(TOP.el, TOP.opts); }
window.LibraryUI = {
  init(c) { ctx = c; const wire = () => ["IdeasUI", "AskUI", "MatrixUI", "DiscoverUI", "FoldersUI", "DropImport", "Palette", "Activity", "DraftUI", "ClaimsUI", "SynthUI", "ReviewUI", "WorkspaceUI", "BibImport"].forEach(n => window[n] && window[n].init(c)); wire(); addEventListener("load", wire, {once: true});   /* the other tab modules may still be loading */ wireRows(); return Promise.all([loadFolders(), loadTags()]); },
  row, readyKey, top, shelf, folderView, folderName, folderTab, addDialog, openTab, bookSummaryHtml, showChapters, summarised,
  refreshFolders: loadFolders, state: F, redrawRow,
  folderCount: () => FOLDERS.filter(f => !f.parent).length, folders: () => FOLDERS,                 // (the folders at the top: what the sidebar and the Folders page list)
  askDeleteFolders, binTab,
  inFolder, folderLabel, folderTree, folderRoots, folderIndent: indent, folderPath: id => { const f = FOLDERS.find(x => x.id === id); return f ? folderLabel(f) : folderName(id); },                          // folders inside folders: the other pages list and count with these
  updateFolderHead() {                                                                          // the counts under a folder's name, after cards were made or papers added
    if (!FV.id || !$("#libview:not(.hide) #fv-body")) return; const rows = lib().filter(r => inFolder(r, FV.id)), m = $("#libview .pagehead .meta");
    if (m) m.textContent = headMeta(FV.id, rows);
  },
  folderTabName: () => FV.tab,                                                                  // for the address bar: #/folder/<id>/<tab>
  setFolderTab: t => { if (["papers", "ask", "matrix", "discover", "evidence", "lab", "draft", "claims", "synthesis", "workspace"].includes(t)) pendingFT = t; },
  currentFolder: () => ($("#libview:not(.hide) #fv-body") && FV.id) || null,                 // the id of the folder whose page is showing
  async refreshView() {                                                                         // re-draw what is on screen after papers were added from outside
    await loadFolders(); await ctx.reload();
    if ($("#libview:not(.hide) #fv-body")) return folderView(FV.box, FV.id);
    const el = $("#libview"); if (el && $("#lf-folder")) fillControls(el); results(); if (F.tab === "books") booksTab();
  },
};
