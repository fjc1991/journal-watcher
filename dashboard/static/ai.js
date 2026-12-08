// "Ask" tab: a saved conversation about the open paper. Answers come from numbered passages and cite them; each citation number jumps to
// the passage. Follow-ups remember the conversation; ⟳ asks again; ⇄ asks a second model the same question side by side; 💡 suggests what
// to ask next. Each question is a job (jobs.js: POST /api/ai/ask, its messages on the event stream), so another can be asked while one is answered, and an
// answer goes on when another paper is opened; the server writes it into the saved conversation when it is finished ("save"). Its messages:
//   {type:"status", msg} {type:"passages", passages:[{n,page,quote}]} {type:"text", delta} {type:"done", model, provider, cost, cached, invalid} {type:"error", error}
// A line under the box says what the next question costs before it is asked (GET /api/doc/ask/estimate; nothing is sent for it).
import {notifyError, S, $, esc, toast, on, debounce, api, aboutCost} from "./state.js";
import * as N from "./notes.js";
import * as C from "./canvas.js";
import {wireCites} from "./cite.js";
import {wire as wireOut} from "./output.js";
import {turnHtml as askTurn, actionButtons, compareButtons} from "./askview.js";
import * as Jobs from "./jobs.js";

let panel, log, input, ctxText = "", CFG = null;
const live = new Map();    // job id -> {file, t, replace}: answers being written, for any paper (one whose paper is opened again is shown in its conversation)
let EST = null, estFor = "", estSeq = 0;      // what the next question costs in each mode, the paper it is for ("": not asked for yet), and a count so that a late answer never replaces a newer one
let turns = [];            // [{q, text, passages, model, cost, cached, invalid, done, error, alt?, follow?, chap?, pages?}]
let chapters = [], chap = -1;          // a book's chapters, and the one the questions are limited to (-1: the whole book)
const curPages = () => chap >= 0 && chapters[chap] ? {from: chapters[chap].start, to: chapters[chap].end, title: chapters[chap].title} : null;
const STARTERS = ["What is the main contribution of this paper?", "What theory, method and sample does it use?",
  "List the hypotheses or propositions and whether they were supported.", "What are the limitations and the suggested future research?"];
const saveChat = debounce(() => fetch("/api/doc/chat", {method: "POST", headers: {"Content-Type": "application/json"}, keepalive: true,
  body: JSON.stringify({file: S.file, turns: turns.map(t => t.writing ? t.prev : t).filter(t => t && (t.done || t.text)).map(({q, text, passages, model, cost, cached, invalid, cut_off, follow, alt, pages, job}) => ({q, text, passages, model, cost, cached, invalid, cut_off, follow, alt, pages, job, done: true}))})}).catch(() => {}), 600);

export function mount(el) {
  panel = el; S.fn.askAbout = askAbout;
  el.innerHTML = `<div class="rd-sub"><span id="ask-model" style="flex:1;color:var(--ink-3)"></span><span id="ask-chap"></span>
      <select id="ask-mode" title="What the model reads"><option value="rag">Relevant passages</option><option value="full">Whole paper</option></select>
      <button class="rd-btn" data-k="clear" title="Start a new conversation">🗑</button><button class="rd-btn" data-k="cfg" title="AI provider and model (Settings)">⚙</button></div>
    <div class="ask-log" id="ask-log"></div>
    <div class="ask-box"><textarea id="ask-q" rows="1" placeholder="Ask about this paper…  (Ctrl/⌘+Enter)"></textarea><button class="btn primary small" data-k="send">Ask</button></div>
    <div class="ask-est" id="ask-est" role="status"></div>`;
  log = $("#ask-log", el); input = $("#ask-q", el); wireOut(log);
  try { $("#ask-mode", el).value = localStorage.getItem("jw-ask-mode") || "rag"; } catch (e) {}
  $("#ask-mode", el).onchange = e => { try { localStorage.setItem("jw-ask-mode", e.target.value); } catch (er) {} drawEst(); };
  el.addEventListener("click", e => {
    const k = e.target.closest("[data-k]")?.dataset.k, q = e.target.closest("[data-starter]"), t = e.target.closest("[data-t]");
    if (k === "send") submit(); else if (k === "cfg") settings(); else if (k === "clear") clearChat(); else if (k === "suggest") suggest();
    else if (q) ask(q.dataset.starter);
    else if (t) turnAction(+t.closest(".ask-turn").dataset.i, t.dataset.t);
  });
  input.addEventListener("keydown", e => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); submit(); } });
  input.addEventListener("input", () => { input.style.height = "auto"; input.style.height = Math.min(140, input.scrollHeight) + "px"; });
  wireCites(el, b => { const t = turns[+b.closest(".ask-turn")?.dataset.i]; return t && (b.closest(".ask-alt") && t.alt ? t.alt.passages : t.passages); });
  on("paper:opened", async () => { EST = null; estFor = ""; estSeq++; drawEst(); loadBook(); turns = []; ctxText = ""; draw(); status(); const f = S.file; try { turns = (await api("/api/doc/chat?file=" + encodeURIComponent(f))).turns || []; draw(); } catch (e) { /* no saved chat */ } if (S.file === f) attachLive(f); if (estFor && turns.length) loadEst(); });      // (a saved conversation goes along with the next question)
  on("tab:show", k => { if (k === "ask" && estFor !== S.file && !S.tabRestored) loadEst(); });      // only once the reader chooses this tab: opening a paper works nothing out, also not when the tab is put back as it was last time
  for (const ev of ["pointerdown", "focusin"]) el.addEventListener(ev, () => { if (S.file && estFor !== S.file) loadEst(); });      // (the tab was only put back: the cursor in the box, or anything else done here, asks for the figure)
  on("reader:closed", () => { turns = []; EST = null; estFor = ""; estSeq++; });
  window.addEventListener("jw-settings-changed", () => { status(); if (estFor) loadEst(); });      // (another model, another price, "keep the paper ready")
  draw();
}

// a book (not a paper) has chapters: the questions can be limited to one, so the model reads only that part
async function loadBook() {
  chapters = []; chap = -1; const slot = $("#ask-chap", panel); if (slot) slot.innerHTML = "";
  let b; try { b = await api("/api/book?file=" + encodeURIComponent(S.file)); } catch (e) { return; }              // 404: it is a paper
  chapters = b.chapters || []; if (!chapters.length || !slot) return;
  slot.innerHTML = `<select id="ask-chapsel" aria-label="What the model reads" title="Read the whole book, or only one chapter of it"><option value="-1">Whole book</option>${chapters.map(c => `<option value="${c.i}">${"– ".repeat(c.level - 1)}${esc(c.title)}</option>`).join("")}</select>`;
  const sel = $("#ask-chapsel", slot);
  sel.onchange = () => { chap = +sel.value; if (estFor) loadEst(); };
  const want = window.__askChapter && window.__askChapter.file === S.file ? window.__askChapter.i : -1; window.__askChapter = null;      // "Ask about it" in the Library's chapter list
  if (want >= 0 && chapters[want]) { chap = want; sel.value = String(want); }
  if (estFor) loadEst();           // (the line was worked out as for a paper: say "book", and count the chapter chosen for you)
}
const submit = () => { const q = input.value.trim(); if (q) { input.value = ""; input.style.height = "auto"; ask(q); } };
export function askAbout(text) { ctxText = text; draw(); input.value = ""; input.focus(); }
function clearChat() {
  if (turns.length && !confirm("Clear this conversation? (It is only stored next to the paper.)")) return;
  turns = []; ctxText = ""; draw(); if (estFor) loadEst();
  fetch("/api/doc/chat", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({file: S.file, turns: []})}).catch(() => {});
}

function draw() {
  if (!log) return;
  let h = "";
  if (ctxText) h += `<div class="ask-turn"><div class="ask-q">About this passage</div><div class="ask-a"><i>“${esc(ctxText.slice(0, 400))}${ctxText.length > 400 ? "…" : ""}”</i></div>
    <div class="ask-meta">${["Explain this in plain words", "What evidence supports this?", "How does this connect to the rest of the paper?", "What is a counter-argument?"].map(s => `<button class="rd-btn" data-starter="${esc(s)}">${esc(s)}</button>`).join(" ")}</div></div>`;
  if (!turns.length && !ctxText) h += `<div class="rd-empty">Ask anything about this paper. Answers use only passages from the paper and cite them — click a number to jump there.<br><br>
    <button class="rd-btn" data-k="suggest" style="margin:3px">💡 Suggest questions for this paper</button><br>${STARTERS.map(s => `<button class="rd-btn" data-starter="${esc(s)}" style="margin:3px">${esc(s)}</button>`).join("")}</div>`;
  turns.forEach((t, i) => { h += turnHtml(t, i); });
  log.innerHTML = h; log.scrollTop = log.scrollHeight;
}
function turnHtml(t, i) {
  const sources = t.passages && t.passages.length ? {count: t.passages.length, note: "", html: `<ol class="ask-src" style="margin:0;padding-left:20px">${t.passages.map(p =>
    `<li value="${p.n}"><button class="cite" data-n="${p.n}">${p.n}</button> ${esc(p.where || "p. " + p.page)} — ${esc(p.quote.slice(0, 140))}…</li>`).join("")}</ol>`, ...(t.pages ? {note: ` Only “${t.pages.title}” was read for this answer.`} : {})} : null;
  return askTurn(t, i, {key: "ask:" + S.file, sources, actions: t.done ? actionButtons(compareButtons()) : ""});
}

// ---------------------------------------------------------------- asking
const histBefore = i => turns.slice(0, i).filter(x => x.done && !x.error && x.text).slice(-4).map(x => ({q: x.q, a: x.text}));
const backendErr = e => new Error(e.status === 404 || e.status === 501 ? "The AI backend isn’t installed on this server yet." : e.message);
async function run(q, extra, onMsg) {
  try { return await Jobs.run("/api/ai/ask", body(q, extra), onMsg); } catch (e) { throw e.status ? backendErr(e) : e; }
}
const body = (q, extra) => ({file: extra.file || S.file, question: q, mode: $("#ask-mode", panel).value, history: extra.history, override: extra.override, fresh: extra.fresh,
  pages: extra.pages ? {from: extra.pages.from, to: extra.pages.to} : undefined, save: extra.save});
function apply(t, m) {
  if (m.type === "status") t.status = m.msg; else if (m.type === "passages") t.passages = m.passages;
  else if (m.type === "text") t.text += m.delta; else if (m.type === "error") t.error = m.error;
  else if (m.type === "done") Object.assign(t, {done: true, model: (m.provider ? m.provider + " · " : "") + (m.model || ""), cost: m.cost, cached: m.cached, invalid: m.invalid, cut_off: m.cut_off || undefined});      // cut_off: it stopped at the model’s length limit (said with the answer, and remembered with the conversation)
}
const redraw = i => { const el = log.querySelector(`.ask-turn[data-i="${i}"]`); if (el) { el.outerHTML = turnHtml(turns[i], i); log.scrollTop = log.scrollHeight; } };
const redrawT = t => { const i = turns.indexOf(t); if (i >= 0) redraw(i); };

export async function ask(q, opts = {}) {
  const file = S.file, full = ctxText ? `${q}\n\nPassage from the paper: “${ctxText}”` : q; ctxText = "";
  const prev = opts.replace != null ? turns[opts.replace] : null, pages = prev ? prev.pages : curPages();         // asking again keeps the chapter the first answer was limited to
  if (prev && prev.job && live.has(prev.job)) return toast("That answer is still being written.");
  const t = {q, text: "", passages: [], status: "Reading the paper…", done: false, pages, writing: true, prev};      // writing: saved as prev (the answer it replaces, or nothing) until it is finished
  let i = opts.replace;
  if (i == null) { turns.push(t); i = turns.length - 1; } else turns[i] = t;
  draw();
  let id;
  try { id = await Jobs.start("/api/ai/ask", body(full, {file, fresh: opts.fresh, history: histBefore(i), pages, save: {q, pages, ...(prev ? {replace: prev.job || null, at: i} : {})}})); }
  catch (e) { t.error = backendErr(e).message; t.writing = false; if (S.file === file) { redrawT(t); status(); } return; }
  t.job = id; live.set(id, {file, t, replace: prev ? prev.job || null : null});
  return followTurn(id, file, t);
}
async function followTurn(id, file, t) {     // an answer to its end, wherever you are by then (the server saves it with its paper's conversation)
  try { await Jobs.follow(id, m => { apply(t, m); if (S.file === file) redrawT(t); }); if (!t.error && !t.text) t.error = "The model returned no answer."; }
  catch (e) { t.error = e.message; }
  live.delete(id); t.done = !t.error; t.writing = false;
  if (S.file !== file || !turns.includes(t)) return;
  redrawT(t); status(); if (t.done) saveChat();
  if (estFor) loadEst();           // (the conversation is longer now, and it goes along with the next question)
}
async function attachLive(file) {        // the answers still being written for this paper: those this page asked for, and those asked before it was loaded again
  let changed = false;
  for (const [id, x] of live) {
    if (x.file !== file || turns.some(t => t.job === id)) continue;
    const k = x.replace ? turns.findIndex(t => t.job === x.replace) : -1;
    if (k >= 0) turns[k] = x.t; else turns.push(x.t); changed = true;
  }
  if (changed) draw();
  const js = await Jobs.find(j => j.kind === "ask" && j.scope.file === file && !j.ended);
  for (const j of js) {
    if (S.file !== file || live.has(j.id) || Jobs.isFollowed(j.id)) continue;
    const req = await Jobs.request(j.id) || {}, sv = req.save || {};
    if (S.file !== file || live.has(j.id)) continue;
    const k = sv.replace ? turns.findIndex(x => x.job === sv.replace) : -1;
    let t = turns.find(x => x.job === j.id);              // (saved already: the server writes it at its last piece, a moment before the job ends) followed from its start again
    if (t) Object.assign(t, {text: "", passages: [], status: "Reading the paper…", done: false, error: undefined, writing: true, prev: {...t}});
    else {
      t = {q: sv.q || req.question || "", text: "", passages: [], status: "Reading the paper…", done: false, pages: sv.pages || null, job: j.id, writing: true, prev: k >= 0 ? turns[k] : null};
      if (k >= 0) turns[k] = t; else turns.push(t);
    }
    live.set(j.id, {file, t, replace: sv.replace || null}); draw(); followTurn(j.id, file, t);
  }
}
async function compare(i, over) {
  const t = turns[i], file = S.file; if (!t || (t.alt && !t.alt.done && !t.alt.error)) return;
  t.alt = {text: "", passages: t.passages, status: "Asking " + over.model + "…", done: false, want: over.provider + " · " + over.model}; redraw(i);
  const alt = t.alt;
  try { await run(t.q, {file, override: over, history: histBefore(i), pages: t.pages}, m => { apply(alt, m); if (S.file === file) redrawT(t); }); if (!alt.error && !alt.text) alt.error = "No answer."; } catch (e) { alt.error = e.message; }
  alt.done = !alt.error; if (S.file !== file || !turns.includes(t)) return; redrawT(t); status(); saveChat();
}
async function turnAction(i, a) {
  const t = turns[i]; if (!t) return;
  if (a === "regen") return ask(t.q, {replace: i, fresh: true});
  if (a === "copy") return S.fn.copyText(t.text, "Answer copied.");
  if (a === "save") { const p = C.nextPos(); N.addCard({type: "ai", question: t.q, text: t.text, cites: t.passages, model: t.model, x: p.x, y: p.y, w: 340}); S.fn.showTab("notes"); return toast("Saved to your notes."); }
  if (a === "usealt" && t.alt) { Object.assign(t, {text: t.alt.text, model: t.alt.model, cost: t.alt.cost, cached: t.alt.cached, invalid: t.alt.invalid, cut_off: t.alt.cut_off}); delete t.alt; redraw(i); return saveChat(); }
  if (a === "dropalt") { delete t.alt; redraw(i); return saveChat(); }
  if (a === "compare") return comparePick(i);
  if (a === "follow") { try { const r = await api("/api/ai/suggest", {file: S.file, q: t.q, a: t.text}); t.follow = r.questions; redraw(i); saveChat(); } catch (e) { notifyError(e); } }
}
async function suggest() {
  try {
    const r = await api("/api/ai/suggest", {file: S.file}), el = log.querySelector(".rd-empty");
    if (el) el.innerHTML = `<b>Questions worth asking</b><br><br>` + r.questions.map(q => `<button class="rd-btn" data-starter="${esc(q)}" style="margin:3px;text-align:left">${esc(q)}</button>`).join("") + `<br><br><button class="rd-btn" data-k="suggest">💡 More</button>`;
  } catch (e) { notifyError(e); }
}
// choose which other model should answer the same question
async function comparePick(i) {
  if (!CFG) await status();
  const opts = []; Object.entries((CFG && CFG.providers) || {}).forEach(([p, v]) => { if (v.configured) (v.models || []).forEach(m => opts.push({provider: p, model: m})); });
  const cur = (CFG && CFG.features && CFG.features.ask) || {}, cand = opts.filter(o => !(o.provider === cur.provider && o.model === cur.model));
  let pick = cand.length === 1 ? cand[0] : null;
  if (!pick) {
    const ans = prompt("Compare with which model?\n" + (cand.length ? cand.map((o, n) => `${n + 1}. ${o.provider} · ${o.model}`).join("\n") + "\n\nType a number, or provider/model:"
      : "No other models are listed yet (add them in Settings → AI).\nType provider/model, e.g. openai/gpt-…"), cand.length ? "1" : "");
    if (!ans) return;
    pick = /^\d+$/.test(ans.trim()) && cand[+ans.trim() - 1] ? cand[+ans.trim() - 1] : (() => { const [p, ...m] = ans.trim().split("/"); return {provider: p.trim(), model: m.join("/").trim()}; })();
  }
  if (!pick.provider || !pick.model) return toast("Use provider/model, e.g. openai/gpt-…");
  compare(i, pick);
}

// ---------------------------------------------------------------- what the next question costs, said before it is asked
const histChars = () => histBefore(turns.length).reduce((n, h) => n + Math.min(3000, h.q.length) + Math.min(6000, h.a.length), 0);      // (what the server lets through of each turn)
async function loadEst() {
  const file = S.file, pg = curPages(), seq = ++estSeq; if (!file || !panel) return;
  estFor = file; let e = null;
  try { e = await api("/api/doc/ask/estimate?file=" + encodeURIComponent(file) + (pg ? `&from=${pg.from}&to=${pg.to}` : "") + "&hist=" + histChars()); } catch (er) { /* no AI backend, or the paper is gone: no line */ }
  if (seq !== estSeq) return;      // another paper, chapter or answer since: its own figure is on the way
  EST = e; drawEst();
}
function drawEst() {
  const el = panel && $("#ask-est", panel); if (!el) return;
  const mode = $("#ask-mode", panel).value, e = EST && EST[mode];
  if (EST && EST.blocked) { el.textContent = EST.blocked; return; }      // no model chosen, no key, local-only mode: a question cannot be asked, so that is said and no price
  if (!e || !e.passages) { el.textContent = ""; return; }
  const what = chap >= 0 ? "chapter" : chapters.length ? "book" : "paper";
  const reads = e.fallback ? `this ${what} is too long to read whole, so the ${e.passages} closest passages are read` : mode === "full" ? `reads the whole ${what} (${e.passages} passages)` : `reads the ${e.passages} closest passages`;
  const cost = e.cost == null ? "Next question: cost not known (this model has no price in Settings → AI)"
    : e.next != null ? `First question ${aboutCost(e.cost)}; further questions within 5 minutes ${aboutCost(e.next)}` : `Next question: ${aboutCost(e.cost)}`;
  el.textContent = `${cost} · ${reads}`;
}

async function status() {
  try {
    CFG = await api("/api/ai/config"); const f = (CFG.features || {}).ask || {};
    $("#ask-model", panel).textContent = (CFG.privacy && CFG.privacy.local_only ? "🔒 local only · " : "") + (f.model ? `${f.provider} · ${f.model}` : "No model chosen — click ⚙");
  } catch (e) { $("#ask-model", panel).textContent = "AI backend not available"; }
}
function settings() { if (window.Settings) window.Settings.open("ai"); else toast("Settings are still loading."); }
