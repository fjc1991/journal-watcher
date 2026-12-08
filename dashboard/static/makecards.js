// "Make N cards": one button for the papers of a folder that have no card yet, wherever a folder tab says some are missing (Evidence, Matrix, Synthesis, Related
// work, Workspace, Ideas Lab). One press makes them all (POST /api/ai/cards {folder}: the server works through them three at a time). It is a job (jobs.js): it goes
// on if you leave the tab, the button says how far it has got wherever it is shown, and the folder's page is drawn again when it is finished, so the tab you are
// on shows the new cards.
//   html(fid, n, cost?, {id?, soft?})   the button and its progress line (cost: what the cards cost, when the tab already knows it; else it is asked for).
//   soft: the tab is not drawn again when the cards are made (it holds work of yours that is not saved yet, as the Workspace's board); it listens for the
//   "jw-cards-made" event ({fid}) instead, which is sent either way.
import {$$, esc, ico, toast, api, notifyError, aboutCost, exactCost, budgetOk} from "./state.js";
import * as Jobs from "./jobs.js";

let ctx = null;
const KEY = fid => "cards:" + fid;
const line = new Map();          // fid -> what the progress line says (while making them, and the problems of the last run)
const costs = new Map();         // fid -> what making the missing cards costs (null: not known)

const label = (n, cost) => `${ico("card", "sm")} Make ${n} card${n === 1 ? "" : "s"}${cost != null ? " · " + aboutCost(cost) : ""}`;
export function html(fid, n, cost, o = {}) {
  if (cost !== undefined) costs.set(fid, cost);
  const busy = Jobs.busy(KEY(fid));
  if (!costs.has(fid)) estimate(fid);
  if (!busy) adopt(fid);
  return `<span class="mc-wrap"><button class="btn primary small"${o.id ? ` id="${esc(o.id)}"` : ""} data-mc="${esc(fid)}" data-n="${n}"${o.soft ? " data-mc-soft" : ""}${busy ? " disabled" : ""} title="Write a card for each paper of this folder that has none (they are made in the background: you can go on working)">${busy ? `${ico("card", "sm")} Making cards…` : label(n, costs.get(fid))}</button>
    <span class="pmeta mc-prog" data-mc-prog="${esc(fid)}" role="status">${line.get(fid) || ""}</span></span>`;
}
async function estimate(fid) {
  costs.set(fid, null);
  try { const r = await api("/api/folder/cards/missing?id=" + encodeURIComponent(fid)); costs.set(fid, r.estimate.cards); } catch (e) { return; }
  $$(`[data-mc="${CSS.escape(fid)}"]`).forEach(b => { if (!Jobs.busy(KEY(fid))) b.innerHTML = label(+b.dataset.n, costs.get(fid)); });
}
function paint(fid) {
  $$(`[data-mc-prog="${CSS.escape(fid)}"]`).forEach(e => { e.innerHTML = line.get(fid) || ""; });
  $$(`[data-mc="${CSS.escape(fid)}"]`).forEach(b => { const busy = Jobs.busy(KEY(fid)); b.disabled = busy; if (busy) b.innerHTML = `${ico("card", "sm")} Making cards…`; });
}

export async function make(fid) {
  if (Jobs.busy(KEY(fid))) return;
  if (!(await budgetOk(costs.get(fid)))) return;
  return follow(fid, {url: "/api/ai/cards", body: {folder: fid}});
}
const looked = new Set();
export function adopt(fid) { if (!Jobs.busy(KEY(fid)) && !looked.has(fid)) { looked.add(fid); follow(fid, {adopt: true}); } }      // (cards being made since before the page was loaded again; looked for once a folder)

async function follow(fid, what) {
  let total = 0, made = 0, cost = null; const errs = [];
  const say = h => { line.set(fid, h); paint(fid); };
  const onMsg = m => {
    if (m.type === "start") { total = m.total; say(`Making ${total} card${total === 1 ? "" : "s"}, three at a time… <small>(you can go on working; the AI tray shows it)</small>`); }
    else if (m.type === "paper") say(`<b>${m.done} of ${total || m.total}</b> done · last: ${esc((m.title || "").slice(0, 70))}${errs.length ? ` · ${errs.length} failed` : ""}`);
    else if (m.type === "error") { errs.push(m); if (!m.file) throw new Error(m.error); }
    else if (m.type === "done") { made = m.made; cost = m.cost; }
  };
  const shown = () => say(line.get(fid) || "Starting…");
  try {
    const r = what.adopt ? await Jobs.adopt(KEY(fid), j => j.kind === "cards" && j.scope.folder === fid, onMsg, shown) : await Jobs.track(KEY(fid), what, onMsg, shown);
    if (r === null) return;
    toast(`Made ${made} card${made === 1 ? "" : "s"}${cost ? " · " + exactCost(cost) : ""}${errs.length ? ` · ${errs.length} failed` : ""}.`);
    line.set(fid, errs.length ? `<span class="ask-warn">${errs.map(x => esc((x.title || "A paper").slice(0, 50) + ": " + x.error)).join("<br>")}</span>` : "");
  } catch (e) { line.set(fid, `<span class="ask-warn">${esc(e.message)}</span>`); if (!/Cancelled/.test(e.message)) notifyError(e); }
  costs.delete(fid);
  const L = window.LibraryUI;
  try {
    const b = document.querySelector(`[data-mc="${CSS.escape(fid)}"]`);
    if (L && L.currentFolder && L.currentFolder() === fid && b && !b.hasAttribute("data-mc-soft")) await L.refreshView();     // the tab you are on (one that showed the button), drawn again with the new cards
    else if (ctx) await ctx.reload();
    if (L && L.updateFolderHead) L.updateFolderHead();
  } catch (e) { /* the next visit shows them */ }
  paint(fid);
  dispatchEvent(new CustomEvent("jw-cards-made", {detail: {fid}}));
}

document.addEventListener("click", e => { const b = e.target.closest("[data-mc]"); if (b && !b.disabled) { e.preventDefault(); e.stopPropagation(); make(b.dataset.mc); } }, true);

window.MakeCards = {init(c) { ctx = c; }, html, make, adopt};
