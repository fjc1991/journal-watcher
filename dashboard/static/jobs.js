// AI jobs, like a browser's downloads: a page starts one and is told its id at once; the work runs on the server on its own (several at a time, none waiting for
// another), and its messages come over the page's one event stream ("jobmsg": {id, seq, m}). Leaving the page does not stop it: the activity tray lists it, and
// a page that is opened again picks up the jobs that are its own (find). A job the app had not finished when it quit is started again at the next start.
//   const id = await start("/api/ai/card", {file});            POST with X-JW-Detach: {job: id}
//   const status = await follow(id, m => …);                    every message from the first, in order; resolves when the job ends ("done" | "error" | "cancelled")
//   await run(url, body, onMsg)                                 both; a throw in onMsg rejects it (the job itself goes on)
//   await find(j => j.kind === "card" && j.scope.file === f)    the jobs of a view that no page of this load follows: running ones, and ended ones no page has shown
// The messages are the same dicts the old streamed answers sent (status / progress / text / card / done / error …). A message missed while the event stream
// was down is fetched again (GET /api/activity/job?id=&after=), so nothing is lost or shown twice.
import {api} from "./state.js";

const subs = new Map();          // id -> (seq, m): the jobs this page follows now
const followed = new Set();      // every job some part of this page has followed (find leaves those to it)

addEventListener("jw-jobmsg", e => { const d = e.detail, h = subs.get(d.id); if (h) h(d.seq, d.m); });
addEventListener("jw-hello", () => subs.forEach(h => h(-1, null)));       // (the event stream came back: catch up on what was missed)

export async function start(url, body) {
  const r = await fetch(url, {method: "POST", headers: {"Content-Type": "application/json", "X-JW-Detach": "1"}, body: JSON.stringify(body)});
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.job) { const e = new Error(j.error || r.statusText || "The AI job did not start."); e.status = r.status; e.body = j; throw e; }
  return j.job;
}

export const isFollowed = id => followed.has(id);

export function follow(id, onMsg) {
  followed.add(id);
  return new Promise((resolve, reject) => {
    let next = 0, over = false, busy = false, last = Date.now();
    const pending = new Map();
    const end = (err, status) => {
      if (over) return; over = true; subs.delete(id); clearInterval(timer);
      api("/api/activity/claim", {id}).catch(() => {});
      if (err) reject(err); else resolve(status);
    };
    const take = (seq, m) => {
      if (over || seq < next) return;
      last = Date.now(); pending.set(seq, m);
      while (pending.has(next)) {
        const x = pending.get(next); pending.delete(next); next++;
        if (x.type === "_end") return end(null, x.status);
        try { onMsg(x); } catch (e) { return end(e); }
      }
      if (pending.size) catchUp();          // (a gap: one was missed)
    };
    const catchUp = async () => {
      if (busy || over) return; busy = true;
      try { const r = await api(`/api/activity/job?id=${encodeURIComponent(id)}&after=${next - 1}`); r.msgs.forEach(x => take(x.seq, x.m)); }
      catch (e) { if (e.status === 404) end(new Error(e.message)); }
      busy = false;
    };
    const timer = setInterval(() => { if (Date.now() - last > 5000) catchUp(); }, 5000);     // (quiet for a while: make sure nothing was missed)
    subs.set(id, (seq, m) => seq < 0 ? catchUp() : take(seq, m));
    catchUp();
  });
}

export async function run(url, body, onMsg) { return follow(await start(url, body), onMsg); }

export async function find(pred) {
  let r; try { r = await api("/api/activity"); } catch (e) { return []; }
  return (r.jobs || []).filter(j => !followed.has(j.id) && (!j.ended || !j.claimed)).filter(j => { try { return pred(j); } catch (e) { return false; } })
    .sort((a, b) => a.started - b.started);
}
// A view's own job, one at a time for each key ("synthesis:<folder id>", "flashcards"…): followed to its end wherever you are. While it runs the view says so
// (busy(key)) with its last status line (lastStatus(key)), and a view opened again picks up a job of its own it did not start (adopt: one started before the
// page was loaded again, or by the app after a restart).
//   await track(key, {url, body} | jobId, onMsg, onStart?)   null when one is already running for the key; otherwise as follow(). onStart: right after
//                                                           the view counts as busy (a redraw that shows it).
const views = new Map();
export const busy = key => views.has(key);
export const lastStatus = key => (views.get(key) || {}).last || null;
export async function track(key, what, onMsg, onStart) {
  if (views.has(key)) return null;
  const v = {last: null}; views.set(key, v);
  if (onStart) try { onStart(); } catch (e) { /* (only a redraw) */ }
  try {
    const id = typeof what === "string" ? what : await start(what.url, what.body);
    return await follow(id, m => { if (m.type === "status") v.last = m; onMsg(m); });
  } finally { views.delete(key); }
}
export async function adopt(key, pred, onMsg, onStart) {      // (onStart: called once it is followed, to show the view busy)
  if (views.has(key)) return null;
  const [j] = await find(j => !j.ended && pred(j));
  if (!j || views.has(key)) return null;
  return track(key, j.id, onMsg, onStart);
}
// The request a job was started with (its JSON body), for a page that shows a job it did not start (the question of an answer, say).
export async function request(id) { try { return (await api(`/api/activity/job?id=${encodeURIComponent(id)}&after=999999999`)).req || null; } catch (e) { return null; } }

window.Jobs = {start, follow, run, find, request, isFollowed, track, adopt, busy, lastStatus};
