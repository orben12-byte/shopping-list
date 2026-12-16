import { initializeApp } from "firebase/app";
import {
  initializeFirestore, persistentLocalCache, persistentMultipleTabManager,
  connectFirestoreEmulator, collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, writeBatch, serverTimestamp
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
function resolveListId() {
  const m = location.hash.match(/l=([A-Za-z0-9]{16,64})/);
  let id = m ? m[1] : localStorage.getItem("listId");
  if (!id) id = randId();
  localStorage.setItem("listId", id);
  if (!m) history.replaceState(null, "", location.pathname + location.search + "#l=" + id);
  return id;
}
const listId = resolveListId();
const shareUrl = () => location.origin + location.pathname + "#l=" + listId;

// ---------- state ----------
let items = new Map(); // id -> data
let showDone = localStorage.getItem("showDone") === "1";
let col = null;
let pendingUndo = null;

// ---------- firebase ----------
if (!firebaseConfig) {
  $("#status").textContent = "חסרות הגדרות Firebase";
  $("#status").hidden = false;
} else {
  const app = initializeApp(firebaseConfig);
  const db = initializeFirestore(app, { localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }) });
  if (firebaseConfig.emulator) connectFirestoreEmulator(db, "127.0.0.1", firebaseConfig.emulator);
  col = collection(db, "lists", listId, "items");
  const loadTimer = setTimeout(() => { if (!items.size) { $("#status").textContent = "אין חיבור… מנסה שוב"; $("#status").hidden = false; } }, 10000);
  onSnapshot(col, { includeMetadataChanges: true }, (snap) => {
    clearTimeout(loadTimer);
    snap.docChanges().forEach((ch) => {
      if (ch.type === "removed") items.delete(ch.doc.id);
      else items.set(ch.doc.id, { id: ch.doc.id, ...ch.doc.data({ serverTimestamps: "estimate" }) });
    });
    if (!navigator.onLine) { $("#status").textContent = "לא מחובר · השינויים יסונכרנו כשיחזור אינטרנט"; $("#status").hidden = false; }
    else $("#status").hidden = true;
    $("#loading").hidden = true;
    render();
  }, (err) => {
    console.error(err);
    $("#status").textContent = "שגיאה בחיבור לרשימה";
    $("#status").hidden = false;
  });
  addEventListener("online", () => ($("#status").hidden = true));
  addEventListener("offline", () => { $("#status").textContent = "לא מחובר · השינויים יסונכרנו כשיחזור אינטרנט"; $("#status").hidden = false; });
}

const ts = (v) => (v && v.toMillis ? v.toMillis() : typeof v === "number" ? v : Date.now());
const norm = (s) => s.trim().replace(/\s+/g, " ").toLowerCase();

// ---------- actions ----------
function addItem(name, note) {
  name = name.trim().replace(/\s+/g, " ");
  note = (note || "").trim();
  if (!name || !col) return;
  const existing = [...items.values()].find((it) => norm(it.name) === norm(name));
  if (existing) {
    const patch = { done: false, updatedAt: serverTimestamp() };
    if (note) patch.note = note;
    if (existing.done) patch.createdAt = serverTimestamp();
    updateDoc(doc(col, existing.id), patch);
    if (!existing.done) flash(existing.id);
    return;
  }
  const id = randId(16);
  setDoc(doc(col, id), { name, note, done: false, createdAt: serverTimestamp(), updatedAt: serverTimestamp() });
}
function toggleDone(it) {
  const done = !it.done;
  updateDoc(doc(col, it.id), { done, doneAt: done ? serverTimestamp() : null, updatedAt: serverTimestamp() });
  if (navigator.vibrate) navigator.vibrate(15);
  if (done) toast(`"${it.name}" סומן כנקנה`, () => updateDoc(doc(col, it.id), { done: false, updatedAt: serverTimestamp() }));
}
function saveItem(id, name, note) {
  name = name.trim().replace(/\s+/g, " ");
  if (!name) return;
  updateDoc(doc(col, id), { name, note: note.trim(), updatedAt: serverTimestamp() });
}
function removeItem(it) {
  const copy = { ...it }; delete copy.id;
  deleteDoc(doc(col, it.id));
  toast(`"${it.name}" נמחק`, () => setDoc(doc(col, it.id), copy));
}
function clearDone() {
  const done = [...items.values()].filter((i) => i.done);
  if (!done.length) return;
  const b = writeBatch(col.firestore);
  done.forEach((i) => b.delete(doc(col, i.id)));
  b.commit();
  const copies = done.map((i) => { const c = { ...i }; delete c.id; return [i.id, c]; });
  toast(`${done.length} פריטים נמחקו מ"נקנו"`, () => { const b2 = writeBatch(col.firestore); copies.forEach(([id, c]) => b2.set(doc(col, id), c)); b2.commit(); });
}

// ---------- render ----------
const rowEls = new Map();
function makeRow(it) {
  const li = el("li", "item");
  li.dataset.id = it.id;
  const check = el("button", "check");
  check.type = "button";
  check.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  check.addEventListener("click", (e) => { e.stopPropagation(); const cur = items.get(li.dataset.id); if (cur) toggleDone(cur); });
  const body = el("div", "body");
  const name = el("div", "name");
  const note = el("div", "note");
  body.append(name, note);
  li.append(check, body);
  body.addEventListener("click", () => { const cur = items.get(li.dataset.id); if (cur) openEditor(cur); });
  return li;
}
function updateRow(li, it) {
  li.querySelector(".name").textContent = it.name;
  const n = li.querySelector(".note");
  n.textContent = it.note || "";
  n.hidden = !it.note;
  li.classList.toggle("done", !!it.done);
  li.querySelector(".check").setAttribute("aria-label", it.done ? `החזר את ${it.name} לרשימה` : `סמן ${it.name} כנקנה`);
}
function render() {
  const all = [...items.values()];
  const active = all.filter((i) => !i.done).sort((a, b) => ts(a.createdAt) - ts(b.createdAt));
  const done = all.filter((i) => i.done).sort((a, b) => ts(b.doneAt) - ts(a.doneAt));
  const activeUl = $("#active"), doneUl = $("#done");
  const seen = new Set();
  const place = (ul, list) => {
    list.forEach((it, idx) => {
      let li = rowEls.get(it.id);
      if (!li) { li = makeRow(it); rowEls.set(it.id, li); li.classList.add("enter"); requestAnimationFrame(() => li.classList.remove("enter")); }
      updateRow(li, it);
      seen.add(it.id);
      if (ul.children[idx] !== li) ul.insertBefore(li, ul.children[idx] || null);
    });
  };
  place(activeUl, active);
  place(doneUl, done);
  for (const [id, li] of rowEls) if (!seen.has(id)) { li.remove(); rowEls.delete(id); }

  $("#count").textContent = active.length ? `${active.length} פריטים לקנות` : "";
  $("#empty").hidden = active.length > 0;
  $("#doneSection").hidden = done.length === 0;
  $("#doneCount").textContent = done.length;
  $("#doneSection").classList.toggle("open", showDone);
  doneUl.hidden = !showDone;

  // suggestions from bought items
  const dl = $("#suggest");
  const names = done.map((i) => i.name);
  if (dl.dataset.k !== names.join("|")) {
    dl.dataset.k = names.join("|");
    dl.replaceChildren(...names.map((n) => { const o = document.createElement("option"); o.value = n; return o; }));
  }
}
function flash(id) {
  const li = rowEls.get(id);
  if (!li) return;
  li.scrollIntoView({ block: "center", behavior: "smooth" });
  li.classList.remove("flash"); void li.offsetWidth; li.classList.add("flash");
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
const nameIn = $("#newName"), noteIn = $("#newNote");
$("#addForm").addEventListener("submit", (e) => {
  e.preventDefault();
  addItem(nameIn.value, noteIn.value);
  nameIn.value = ""; noteIn.value = "";
  $("#addForm").classList.remove("with-note");
  nameIn.focus();
});
$("#noteToggle").addEventListener("click", () => {
  const f = $("#addForm");
  f.classList.toggle("with-note");
  if (f.classList.contains("with-note")) noteIn.focus(); else nameIn.focus();
});

// ---------- done section ----------
$("#doneToggle").addEventListener("click", () => { showDone = !showDone; localStorage.setItem("showDone", showDone ? "1" : "0"); render(); });
$("#clearDone").addEventListener("click", clearDone);

// ---------- editor sheet ----------
let editing = null;
function openEditor(it) {
  editing = it.id;
  $("#editName").value = it.name;
  $("#editNote").value = it.note || "";
  $("#sheet").hidden = false;
  requestAnimationFrame(() => $("#sheet").classList.add("show"));
  setTimeout(() => $("#editNote").focus(), 150);
  history.pushState({ sheet: 1 }, "", location.href);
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
$("#editForm").addEventListener("submit", (e) => { e.preventDefault(); if (editing) saveItem(editing, $("#editName").value, $("#editNote").value); closeEditor(); });
$("#editDelete").addEventListener("click", () => { const it = items.get(editing); closeEditor(); if (it) removeItem(it); });
$("#sheetBackdrop").addEventListener("click", () => closeEditor());

// ---------- share ----------
$("#shareBtn").addEventListener("click", async () => {
  const url = shareUrl();
  if (navigator.share) { try { await navigator.share({ title: "רשימת הקניות שלנו", text: "הרשימה המשותפת שלנו 🛒", url }); return; } catch (e) { if (e.name === "AbortError") return; } }
  try { await navigator.clipboard.writeText(url); toast("הקישור הועתק"); } catch { prompt("העתיקו את הקישור:", url); }
});

// ---------- PWA ----------
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
let installEvt = null;
addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); installEvt = e; $("#installBtn").hidden = false; });
$("#installBtn").addEventListener("click", async () => { if (!installEvt) return; installEvt.prompt(); await installEvt.userChoice; installEvt = null; $("#installBtn").hidden = true; });
addEventListener("appinstalled", () => ($("#installBtn").hidden = true));
