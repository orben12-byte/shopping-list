import { initializeApp } from "firebase/app";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  connectFirestoreEmulator, collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, writeBatch, runTransaction, serverTimestamp
} from "firebase/firestore";
import { firebaseConfig } from "./config.js";

const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };

// ---------- list id (secret link) ----------
function randId(n = 22) {
  const a = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const b = crypto.getRandomValues(new Uint8Array(n));
  return Array.from(b, (x) => a[x % a.length]).join("");
}
const idFromHash = () => (location.hash.match(/l=([A-Za-z0-9]{16,64})/) || [])[1] || null;
// Which list to open. Only a freshly opened link may change the list this device remembers:
// a window that is merely reloaded or restored can still carry an older list in its URL.
function resolveListId() {
  const fromLink = idFromHash(), stored = localStorage.getItem("listId");
  const nav = performance.getEntriesByType("navigation")[0];
  const fresh = !nav || nav.type === "navigate";
  return fromLink && (fresh || !stored) ? fromLink : stored || fromLink;
}
function rememberList(id) {
  localStorage.setItem("listId", id);
  history.replaceState({ own: 1 }, "", location.pathname + location.search + "#l=" + id);
}
function switchList(id) { rememberList(id); location.reload(); }

const listId = resolveListId(); // null on a device that has never opened a list
if (listId) rememberList(listId);
const shareUrl = () => location.origin + location.pathname + "#l=" + listId;

// A shared link opened inside a window that is already running only changes the hash.
addEventListener("hashchange", () => {
  const id = idFromHash();
  if (!id || id === listId) return;
  if (history.state && history.state.own) { if (listId) rememberList(listId); } // "back" to an older entry, not a link
  else switchList(id);
});
// The shared link was opened in another window while this one was in the background.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  const stored = localStorage.getItem("listId");
  if (stored && stored !== listId) location.reload();
  else render(); // the day may have changed: refresh "today" / overdue
});

// ---------- state ----------
// Both tabs live under the same secret id. Tasks sit in a sibling list, so the existing
// Firestore rules cover them and shopping items are left untouched.
const makeView = (key, path, texts) => ({ key, path, texts, col: null, items: new Map(), rows: new Map(), loaded: false, showDone: localStorage.getItem(key === "shop" ? "showDone" : "showDoneTasks") === "1" });
const views = {
  shop: makeView("shop", listId, {
    title: "רשימת קניות 🛒", add: "להוסיף פריט…", addLabel: "שם הפריט", done: "נקנו", marked: "סומן כנקנה", item: "פריט",
    count: (n) => (n ? `${n} פריטים לקנות` : ""), cleared: (n) => `${n} פריטים נמחקו מ"נקנו"`
  }),
  tasks: makeView("tasks", listId + "-tasks", {
    title: "משימות לשבוע ✅", add: "להוסיף משימה…", addLabel: "שם המשימה", done: "בוצעו", marked: "סומן כבוצע", item: "משימה",
    count: (n, late) => (!n ? "" : (n === 1 ? "משימה פתוחה אחת" : `${n} משימות פתוחות`) + (late ? ` · ${late} באיחור` : "")),
    cleared: (n) => `${n} משימות נמחקו מ"בוצעו"`
  })
};
let view = views[localStorage.getItem("tab")] || views.shop;
let myName = localStorage.getItem("myName") || "";
let pendingUndo = null;

// ---------- firebase ----------
function status(text) { $("#status").textContent = text || ""; $("#status").hidden = !text; }
const OFFLINE = "לא מחובר · השינויים יסונכרנו כשיחזור אינטרנט";
if (!firebaseConfig) status("חסרות הגדרות Firebase");
else if (listId) {
  const app = initializeApp(firebaseConfig);
  const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  if (firebaseConfig.emulator) connectFirestoreEmulator(db, "127.0.0.1", firebaseConfig.emulator);
  const loadTimer = setTimeout(() => status("אין חיבור… מנסה שוב"), 10000);
  for (const v of Object.values(views)) {
    v.col = collection(db, "lists", v.path, "items");
    onSnapshot(v.col, { includeMetadataChanges: true }, (snap) => {
      snap.docChanges().forEach((ch) => {
        if (ch.type === "removed") v.items.delete(ch.doc.id);
        else v.items.set(ch.doc.id, { id: ch.doc.id, ...ch.doc.data({ serverTimestamps: "estimate" }) });
      });
      v.loaded = true;
      if (v === views.tasks) { v.synced = !snap.metadata.fromCache && !snap.metadata.hasPendingWrites; updateBrief(); }
      if (views.shop.loaded && views.tasks.loaded) { clearTimeout(loadTimer); status(navigator.onLine ? "" : OFFLINE); }
      render();
    }, (err) => { console.error(err); clearTimeout(loadTimer); status("שגיאה בחיבור לרשימה"); });
  }
  addEventListener("online", () => status(""));
  addEventListener("offline", () => status(OFFLINE));
}

const ts = (v) => (v && v.toMillis ? v.toMillis() : typeof v === "number" ? v : Date.now());
const clean = (s) => s.trim().replace(/\s+/g, " ");
const norm = (s) => clean(s).toLowerCase();

// ---------- due dates (local calendar days, "YYYY-MM-DD") ----------
function dayKey(offset = 0) {
  const d = new Date(); d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
const isLate = (it) => !!it.due && !it.done && it.due < dayKey();
function dueText(it) {
  if (it.due === dayKey()) return "היום";
  if (it.due === dayKey(1)) return "מחר";
  const [y, m, d] = it.due.split("-").map(Number);
  const opts = { weekday: "short", day: "numeric", month: "numeric" };
  if (y !== new Date().getFullYear()) opts.year = "numeric";
  const s = new Intl.DateTimeFormat("he-IL", opts).format(new Date(y, m - 1, d));
  return isLate(it) ? `באיחור · ${s}` : s;
}
// tasks: earliest deadline first, undated ones after, then by order of adding
const byDue = (a, b) => (a.due || "9999").localeCompare(b.due || "9999") || ts(a.createdAt) - ts(b.createdAt);

// ---------- actions ----------
function addItem(v, name, extra) {
  name = clean(name);
  if (!name || !v.col) return;
  const existing = [...v.items.values()].find((it) => norm(it.name) === norm(name));
  if (existing) {
    const patch = { done: false, updatedAt: serverTimestamp() };
    if (existing.done) Object.assign(patch, v === views.tasks ? extra : {}, { createdAt: serverTimestamp() });
    if (extra.note) patch.note = extra.note;
    if (extra.due) patch.due = extra.due;
    updateDoc(doc(v.col, existing.id), patch);
    if (!existing.done) flash(v, existing.id);
    return;
  }
  setDoc(doc(v.col, randId(16)), { name, note: "", ...extra, done: false, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
}
function toggleDone(v, it) {
  const done = !it.done;
  updateDoc(doc(v.col, it.id), { done, doneAt: done ? serverTimestamp() : null, updatedAt: serverTimestamp() });
  if (navigator.vibrate) navigator.vibrate(15);
  if (done) toast(`"${it.name}" ${v.texts.marked}`, () => updateDoc(doc(v.col, it.id), { done: false, updatedAt: serverTimestamp() }));
}
function removeItem(v, it) {
  const copy = { ...it }; delete copy.id;
  deleteDoc(doc(v.col, it.id));
  toast(`"${it.name}" נמחק`, () => setDoc(doc(v.col, it.id), copy));
}
function clearDone(v) {
  const done = [...v.items.values()].filter((i) => i.done);
  if (!done.length) return;
  const b = writeBatch(v.col.firestore);
  done.forEach((i) => b.delete(doc(v.col, i.id)));
  b.commit();
  const copies = done.map((i) => { const c = { ...i }; delete c.id; return [i.id, c]; });
  toast(v.texts.cleared(done.length), () => { const b2 = writeBatch(v.col.firestore); copies.forEach(([id, c]) => b2.set(doc(v.col, id), c)); b2.commit(); });
}

// ---------- tasks-only copy for the morning brief ----------
// One document holding the open tasks, at a second secret address. The address is a one-way
// hash of the list id, so every phone finds the same one, but it doesn't reveal the real list.
// Nothing is copied until someone asks for the address; from then on every phone keeps it current.
async function briefRef() {
  const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("brief:" + listId)));
  const id = Array.from(h, (x) => x.toString(16).padStart(2, "0")).join("").slice(0, 40);
  return doc(views.tasks.col.firestore, "lists", id, "items", "tasks");
}
function briefTasks() {
  return [...views.tasks.items.values()].filter((i) => !i.done).sort(byDue).map((i) => ({ name: i.name, due: i.due || "", by: i.by || "" }));
}
// A transaction never queues offline, so a phone that was away can't overwrite the copy with old tasks later.
async function writeBrief(create) {
  const ref = await briefRef();
  await runTransaction(ref.firestore, async (t) => {
    const cur = await t.get(ref);
    if (!cur.exists() && !create) return;
    const tasks = briefTasks(), key = (l) => JSON.stringify((l || []).map((i) => [i.name, i.due, i.by]));
    if (cur.exists() && key(cur.data().tasks) === key(tasks)) return;
    t.set(ref, { name: "tasks", tasks, updatedAt: serverTimestamp() });
  });
  return ref;
}
let briefBusy = false, briefAgain = false;
async function updateBrief() {
  if (!views.tasks.synced) return;
  if (briefBusy) { briefAgain = true; return; }
  briefBusy = true;
  try { await writeBrief(false); } catch (e) { console.warn("brief copy", e.code); }
  briefBusy = false;
  if (briefAgain) { briefAgain = false; updateBrief(); }
}
$("#briefBtn")?.addEventListener("click", async () => {
  if (!views.tasks.synced) { toast("צריך חיבור לאינטרנט כדי ליצור את הכתובת"); return; }
  let url;
  try {
    const ref = await writeBrief(true);
    url = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents/${ref.path}?key=${firebaseConfig.apiKey}`;
  } catch (e) { console.warn("brief copy", e.code); toast("לא הצלחתי ליצור את הכתובת, כדאי לנסות שוב"); return; }
  try { await navigator.clipboard.writeText(url); toast("הכתובת לתדריך הועתקה"); } catch { prompt("העתיקו את הכתובת:", url); }
});

// ---------- render ----------
function makeRow(v, it) {
  const li = el("li", "item");
  li.dataset.id = it.id;
  const check = el("button", "check");
  check.type = "button";
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  check.addEventListener("click", (e) => { e.stopPropagation(); const cur = v.items.get(li.dataset.id); if (cur) toggleDone(v, cur); });
  const body = el("div", "body");
  const meta = el("div", "meta");
  meta.append(el("span", "due"), el("span", "by"));
  body.append(el("div", "name"), el("div", "note"), meta);
  li.append(check, body);
  body.addEventListener("click", () => { const cur = v.items.get(li.dataset.id); if (cur) openEditor(v, cur); });
  return li;
}
function updateRow(li, it) {
  const set = (sel, text) => { const e = li.querySelector(sel); e.textContent = text || ""; e.hidden = !text; };
  set(".name", it.name);
  set(".note", it.note);
  set(".due", it.due && dueText(it));
  set(".by", it.by && `נוסף על ידי ${it.by}`);
  li.querySelector(".meta").hidden = !it.due && !it.by;
  li.classList.toggle("done", !!it.done);
  li.classList.toggle("late", isLate(it));
  li.querySelector(".check").setAttribute("aria-label", it.done ? `החזר את ${it.name} לרשימה` : `סמן: ${it.name}`);
}
function render() {
  if (!listId) return;
  const v = view, all = [...v.items.values()];
  const active = all.filter((i) => !i.done).sort(v === views.tasks ? byDue : (a, b) => ts(a.createdAt) - ts(b.createdAt));
  const done = all.filter((i) => i.done).sort((a, b) => ts(b.doneAt) - ts(a.doneAt));
  const activeUl = $("#active"), doneUl = $("#done");
  const seen = new Set();
  const place = (ul, list) => {
    list.forEach((it, idx) => {
      let li = v.rows.get(it.id);
      if (!li) { li = makeRow(v, it); v.rows.set(it.id, li); li.classList.add("enter"); requestAnimationFrame(() => li.classList.remove("enter")); }
      updateRow(li, it);
      seen.add(it.id);
      if (ul.children[idx] !== li) ul.insertBefore(li, ul.children[idx] || null);
    });
  };
  place(activeUl, active);
  place(doneUl, done);
  for (const [id, li] of v.rows) if (!seen.has(id)) { li.remove(); v.rows.delete(id); }

  $("#loading").hidden = v.loaded;
  $("#count").textContent = v.texts.count(active.length, active.filter(isLate).length);
  $("#empty").hidden = !v.loaded || active.length > 0;
  // nothing at all on either tab: possibly the wrong list, so offer to open the shared one
  $("#joinHint").hidden = !(views.shop.loaded && views.tasks.loaded) || views.shop.items.size + views.tasks.items.size > 0;
  $("#doneSection").hidden = done.length === 0;
  $("#doneCount").textContent = done.length;
  $("#doneSection").classList.toggle("open", v.showDone);
  doneUl.hidden = !v.showDone;
  for (const o of Object.values(views)) {
    const n = [...o.items.values()].filter((i) => !i.done).length;
    const badge = $(`#tab-${o.key} .badge`);
    badge.textContent = n; badge.hidden = !n;
  }

  // suggestions from finished items
  const dl = $("#suggest");
  const names = done.map((i) => i.name);
  if (dl.dataset.k !== names.join("|")) {
    dl.dataset.k = names.join("|");
    dl.replaceChildren(...names.map((n) => { const o = document.createElement("option"); o.value = n; return o; }));
  }
}
function flash(v, id) {
  const li = v.rows.get(id);
  if (!li) return;
  li.scrollIntoView({ block: "center", behavior: "smooth" });
  li.classList.remove("flash"); void li.offsetWidth; li.classList.add("flash");
}

// ---------- tabs ----------
function showTab(v) {
  view = v;
  localStorage.setItem("tab", v.key);
  document.body.dataset.tab = v.key;
  for (const o of Object.values(views)) $(`#tab-${o.key}`).setAttribute("aria-selected", String(o === v));
  $("#title").textContent = v.texts.title;
  $("#doneLabel").textContent = v.texts.done;
  $("#emptyShop").hidden = v !== views.shop;
  $("#emptyTasks").hidden = v !== views.tasks;
  nameIn.placeholder = v.texts.add;
  nameIn.setAttribute("aria-label", v.texts.addLabel);
  resetAddBar();
  $("#active").replaceChildren(); $("#done").replaceChildren();
  render();
}

// ---------- toast ----------
let toastTimer;
function toast(msg, undo) {
  const t = $("#toast");
  $("#toastMsg").textContent = msg;
  pendingUndo = undo || null;
  $("#toastUndo").hidden = !undo;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.classList.remove("show"); pendingUndo = null; }, 4000);
}
$("#toastUndo").addEventListener("click", () => { if (pendingUndo) pendingUndo(); pendingUndo = null; $("#toast").classList.remove("show"); });

// ---------- add bar ----------
const nameIn = $("#newName"), noteIn = $("#newNote"), dueIn = $("#newDue"), myNameIn = $("#myName");
function resetAddBar() {
  nameIn.value = noteIn.value = dueIn.value = "";
  $("#addForm").classList.remove("with-extra");
  showMyName(!myName);
}
function showMyName(edit) {
  myNameIn.value = myName;
  $("#myNameRow").hidden = !edit;
  $("#myNameShow").hidden = edit;
  $("#myNameShow b").textContent = myName;
}
function keepMyName() {
  const n = clean(myNameIn.value);
  if (n) { myName = n; localStorage.setItem("myName", n); }
}
$("#myNameShow").addEventListener("click", () => { showMyName(true); myNameIn.focus(); });
myNameIn.addEventListener("change", keepMyName);
$("#addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  if (view === views.tasks) { keepMyName(); addItem(view, nameIn.value, { due: dueIn.value, by: myName }); }
  else { const note = noteIn.value.trim(); addItem(view, nameIn.value, note ? { note } : {}); }
  resetAddBar();
  nameIn.focus();
});
$("#extraToggle").addEventListener("click", () => {
  const open = $("#addForm").classList.toggle("with-extra");
  const target = view === views.tasks ? dueIn : noteIn;
  if (!open) { target.value = ""; nameIn.focus(); return; }
  target.focus();
  if (target === dueIn) try { dueIn.showPicker(); } catch { /* the field itself still opens the picker */ }
});

// ---------- done section ----------
$("#doneToggle").addEventListener("click", () => { view.showDone = !view.showDone; localStorage.setItem(view === views.shop ? "showDone" : "showDoneTasks", view.showDone ? "1" : "0"); render(); });
$("#clearDone").addEventListener("click", () => clearDone(view));

// ---------- editor sheet ----------
let editing = null; // { v, id }
function openEditor(v, it) {
  editing = { v, id: it.id };
  $("#editNameLabel").textContent = v.texts.item;
  $("#editName").value = it.name;
  $("#editNote").value = it.note || "";
  $("#editDue").value = it.due || "";
  $("#editNote").placeholder = v === views.tasks ? "פרטים נוספים…" : "כמות, מותג, איפה למצוא…";
  $("#editDueRow").hidden = v !== views.tasks;
  $("#sheet").hidden = false;
  requestAnimationFrame(() => $("#sheet").classList.add("show"));
  if (v === views.shop) setTimeout(() => $("#editNote").focus(), 150);
  history.pushState({ sheet: 1, own: 1 }, "", location.href);
}
function closeEditor(fromPop) {
  if ($("#sheet").hidden) return;
  $("#sheet").classList.remove("show");
  setTimeout(() => ($("#sheet").hidden = true), 200);
  editing = null;
  document.activeElement && document.activeElement.blur();
  if (!fromPop && history.state && history.state.sheet) history.back();
}
addEventListener("popstate", () => closeEditor(true));
$("#editForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const name = clean($("#editName").value);
  if (editing && name) {
    const patch = { name, note: $("#editNote").value.trim(), updatedAt: serverTimestamp() };
    if (editing.v === views.tasks) patch.due = $("#editDue").value;
    updateDoc(doc(editing.v.col, editing.id), patch);
  }
  closeEditor();
});
$("#editDelete").addEventListener("click", () => { const { v, id } = editing; const it = v.items.get(id); closeEditor(); if (it) removeItem(v, it); });
$("#sheetBackdrop").addEventListener("click", () => closeEditor());

// ---------- share ----------
$("#shareBtn").addEventListener("click", async () => {
  const url = shareUrl();
  if (navigator.share) { try { await navigator.share({ title: "רשימת הקניות שלנו", text: "הרשימה המשותפת שלנו 🛒", url }); return; } catch (e) { if (e.name === "AbortError") return; } }
  try { await navigator.clipboard.writeText(url); toast("הקישור הועתק"); } catch { prompt("העתיקו את הקישור:", url); }
});

// ---------- open a shared list by pasting its link ----------
$("#joinForm").addEventListener("submit", (e) => {
  e.preventDefault();
  const text = $("#joinLink").value.trim();
  const m = text.match(/l=([A-Za-z0-9]{16,64})/) || text.match(/^([A-Za-z0-9]{16,64})$/);
  $("#joinError").hidden = !!m;
  if (m) switchList(m[1]);
});
$("#joinHint").addEventListener("click", () => { $("#join").hidden = false; $("#joinHint").hidden = true; $("#joinLink").focus(); });
$("#newList").addEventListener("click", () => switchList(randId()));

// ---------- start ----------
for (const v of Object.values(views)) $(`#tab-${v.key}`).addEventListener("click", () => { if (view !== v) showTab(v); });
if (listId) showTab(view);
else { document.body.classList.add("welcome"); $("#loading").hidden = true; $("#join").hidden = false; }

// ---------- PWA ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
let installEvt = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; $("#installBtn").hidden = !listId; });
$("#installBtn").addEventListener("click", async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("#installBtn").hidden = true; });
addEventListener("appinstalled", () => ($("#installBtn").hidden = true));
