"use strict";

/* ============================================================
   MedLattice — نسخة GitHub Pages
   البيانات منفصلة تمامًا لكل username:
   - محليًا: مفتاح تخزين خاص بكل username على الجهاز.
   - قاعدة البيانات (Firebase Firestore لو الإعدادات اتملت):
     مستند واحد لكل مستخدم تحت users/{uid}، وقواعد الأمان في
     README.md بتمنع أي username يشوف أو يعدّل بيانات غيره.
   ============================================================ */

const LS_USERS = "internDoctor.users.v2";
const LS_SESSION = "internDoctor.session.v2";
const dataKey = (username) => `internDoctor.data.v2.${username}.v1`;
const pendingKey = (username) => `internDoctor.pendingSync.${username}.v1`;

let currentUser = null;
let userData = null;
let view = { name: "home" };
let viewStack = [];
let authMode = "login";
let syncState = "local"; // local | syncing | synced | offline
let termState = { query: "", category: "All", mode: "list", flashIndex: 0, flipped: false, studyIds: null, addOpen: false, newOpen: false };
let quizState = null;
let pickedCaseIds = null;
let termSearchTimer = null;
const summaryJobs = new Map(); // bookId:sectionId -> Promise (memory only, never saved)
let aiQuotaUntil = 0; // Pollinations 402/429 cooldown end (memory only)
let aiChain = Promise.resolve(); // AI calls are serialized: parallel calls trigger 402
const redivideJobs = new Set(); // book ids currently being re-split (memory only)
// v6: summaries saved by older pipelines (local keyword template presented
// immediately in the PDF, weak-Arabic AI output accepted/rejected into the
// template, off-topic excerpts) are invalid and must regenerate.
const SUMMARY_VERSION = 6;
const EXCERPT_MAX_CHARS = 6000;

const $ = (selector, root = document) => root.querySelector(selector);
const appEl = $("#app");

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 9);
}
function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}
let toastTimer = null;
function toast(message) {
  const el = $("#toast");
  el.textContent = message;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

/* ---------------- الحسابات المحلية ---------------- */
function readUsers() {
  try { return JSON.parse(localStorage.getItem(LS_USERS)) || {}; }
  catch { return {}; }
}
function writeUsers(users) {
  localStorage.setItem(LS_USERS, JSON.stringify(users));
}
async function hashPassword(password, salt) {
  const text = `${salt}:${password}`;
  if (window.crypto?.subtle) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  // بديل بسيط لو المتصفح مش في سياق آمن؛ password برضه ما بيتخزنش صريح.
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  return (h2 >>> 0).toString(16) + (h1 >>> 0).toString(16);
}
function makeSalt() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/* ---------------- بيانات كل username ---------------- */
function emptyData() {
  return {
    customTerms: [],
    learnedTermIds: [],
    books: [],
    attempts: [],
    attemptStats: { quizzes: 0, total: 0, correct: 0 },
    updatedAt: 0
  };
}
function loadLocalData(username) {
  try {
    const parsed = JSON.parse(localStorage.getItem(dataKey(username)));
    if (parsed && typeof parsed === "object") return { ...emptyData(), ...parsed };
  } catch { /* بيانات تالفة: نبدأ من الصفر */ }
  return emptyData();
}
// Keep the single Firestore document safely under its 1 MiB limit: cap stored
// attempts (full questions are the biggest part), cases and source excerpts.
// Totals for Accuracy are kept in attemptStats so trimming never changes scores.
function trimUserData() {
  if (!userData) return;
  const attempts = userData.attempts || [];
  if (!userData.attemptStats) {
    userData.attemptStats = {
      quizzes: attempts.length,
      total: attempts.reduce((sum, a) => sum + (a.total || 0), 0),
      correct: attempts.reduce((sum, a) => sum + (a.correct || 0), 0)
    };
  }
  if (attempts.length > 30) userData.attempts = attempts.slice(0, 30);
  (userData.books || []).forEach((book) => (book.sections || []).forEach((section) => {
    if (section.cases && section.cases.length > 10) section.cases = section.cases.slice(0, 10);
    if (section.questions && section.questions.length > 40) section.questions = section.questions.slice(0, 40);
    if (section.sourceExcerpt && section.sourceExcerpt.text)
      section.sourceExcerpt.text = section.sourceExcerpt.text.slice(0, EXCERPT_MAX_CHARS);
    delete section.longSummary;
    delete section._summaryLoading;
  }));
}
function recordAttempt(attempt) {
  trimUserData();
  userData.attempts.unshift(attempt);
  userData.attemptStats.quizzes += 1;
  userData.attemptStats.total += attempt.total || 0;
  userData.attemptStats.correct += attempt.correct || 0;
  trimUserData();
}
function saveLocalData() {
  if (!currentUser || !userData) return;
  localStorage.setItem(dataKey(currentUser), JSON.stringify(userData));
}
function saveData() {
  if (!currentUser || !userData) return;
  trimUserData();
  userData.updatedAt = Date.now();
  saveLocalData();
  localStorage.setItem(pendingKey(currentUser), "1");
  scheduleSyncPush();
}

/* ============================================================
   طبقة قاعدة البيانات (Firebase Firestore + Auth)
   بتشتغل بس لو firebase-config.js فيه إعدادات حقيقية.
   من غير إعدادات أو من غير نت: الشغل محلي، والمزامنة بتتأجل.
   ============================================================ */
const cloud = {
  config: window.INTERN_DOCTOR_FIREBASE_CONFIG || null,
  auth: null,
  db: null,
  uid: null,
  username: null,
  pushTimer: null
};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

async function ensureFirebase() {
  if (!window.firebase) {
    const base = "https://www.gstatic.com/firebasejs/10.12.2/";
    await loadScript(base + "firebase-app-compat.js");
    await loadScript(base + "firebase-auth-compat.js");
    await loadScript(base + "firebase-firestore-compat.js");
  }
  if (!firebase.apps.length) firebase.initializeApp(cloud.config);
  cloud.auth = firebase.auth();
  cloud.db = firebase.firestore();
}
// Firebase first when online. Returns:
//  { ok:true, isNewUser } | { ok:false, code } | null (no config / offline / network: caller falls back to local)
async function cloudAuth(username, password, isRegister) {
  if (!cloud.config || !navigator.onLine) return null;
  try {
    syncState = "syncing"; updateSyncChip();
    await ensureFirebase();
    const email = `${username.toLowerCase()}@intern-doctor.app`;
    const credential = isRegister
      ? await cloud.auth.createUserWithEmailAndPassword(email, password)
      : await cloud.auth.signInWithEmailAndPassword(email, password);
    cloud.uid = credential.user.uid;
    cloud.username = username;
    return { ok: true, isNewUser: !!(credential.additionalUserInfo && credential.additionalUserInfo.isNewUser) };
  } catch (error) {
    console.warn("Cloud auth failed:", error);
    if (error.code === "auth/network-request-failed" || !navigator.onLine) return null;
    return { ok: false, code: error.code || "auth/unknown" };
  }
}
let syncWarned = false;
async function syncCloudData(username, isNewUser) {
  if (!cloud.uid || cloud.username !== username) return;
  try {
    await writeRegistry(username, isNewUser);
    await pullFromCloud();
    syncWarned = true; // syncCloudData shows the single warning toast
    await pushToCloud();
    if (syncState !== "synced") throw new Error("push failed");
  } catch (error) {
    console.warn("Database sync failed:", error);
    syncState = navigator.onLine ? "failed" : "offline";
    updateSyncChip();
    toast("Cloud sync failed. Your data is saved on this device only.");
  }
}
async function initCloud(username, password, isRegister) {
  const result = await cloudAuth(username, password, isRegister);
  if (result && result.ok) { await syncCloudData(username, result.isNewUser); return; }
  if (result && !result.ok) {
    syncState = navigator.onLine ? "failed" : "offline"; updateSyncChip();
    toast("Cloud sync failed. This username may already exist with a different password.");
    return;
  }
  syncState = navigator.onLine ? "local" : "offline"; updateSyncChip();
}

async function writeRegistry(username, isNewUser) {
  // سجل الأسماء بس (registry/{uid}) عشان صفحة الأدمن تعرف مين سجل.
  // كتابة بس من غير قراءة: قواعد الأمان بتسمح بالقراءة لحساب حسن بس.
  // لو القواعد لسه ما اتحدثتش، الفشل هنا ما يوقفش تسجيل الدخول.
  try {
    const fields = {
      username,
      updatedAt: firebase.firestore.FieldValue.serverTimestamp()
    };
    if (isNewUser) fields.createdAt = firebase.firestore.FieldValue.serverTimestamp();
    await cloud.db.collection("registry").doc(cloud.uid).set(fields, { merge: true });
  } catch (error) {
    console.warn("Registry write failed:", error);
  }
}

function cloudDoc() {
  // مستند المستخدم نفسه بس: users/{uid}
  return cloud.db.collection("users").doc(cloud.uid);
}

async function pullFromCloud() {
  if (!cloud.db || !cloud.uid || cloud.username !== currentUser) return;
  const snapshot = await cloudDoc().get();
  if (!snapshot.exists) return;
  const remote = snapshot.data();
  if (remote.username !== currentUser) return; // عزل إضافي: ما نقبلش بيانات username تاني
  const remoteData = remote.data;
  if (remoteData && (remoteData.updatedAt || 0) > (userData.updatedAt || 0)) {
    userData = { ...emptyData(), ...remoteData };
    saveLocalData();
    localStorage.removeItem(pendingKey(currentUser));
    render();
  }
}

async function pushToCloud() {
  if (!cloud.db || !cloud.uid || cloud.username !== currentUser) return;
  if (!navigator.onLine) { syncState = "offline"; updateSyncChip(); return; }
  trimUserData();
  const payloadBytes = new Blob([JSON.stringify(userData)]).size;
  if (payloadBytes > 900 * 1024) {
    // Never let an oversized document fail silently against the 1 MiB limit.
    syncState = "failed"; updateSyncChip();
    if (!syncWarned) { syncWarned = true; toast("Your data is too large to sync. It is saved on this device only."); }
    return;
  }
  try {
    syncState = "syncing"; updateSyncChip();
    await cloudDoc().set({
      username: currentUser,
      data: userData,
      updatedAt: userData.updatedAt || Date.now()
    });
    localStorage.removeItem(pendingKey(currentUser));
    syncState = "synced"; updateSyncChip();
  } catch (error) {
    console.warn("Database upload failed:", error);
    syncState = navigator.onLine ? "failed" : "offline";
    updateSyncChip();
    if (!syncWarned) { syncWarned = true; toast("Cloud sync failed. Your data is saved on this device only."); }
  }
}

function scheduleSyncPush() {
  if (!cloud.config) return;
  clearTimeout(cloud.pushTimer);
  cloud.pushTimer = setTimeout(pushToCloud, 800);
}

function updateSyncChip() {
  const chip = $("#sync-chip");
  if (!chip) return;
  // Hassan's rule: green blinking dot when online, red blinking when offline,
  // no word. Cloud sync state must not turn the dot red while internet works:
  // after a refresh the session restores locally with no Firebase session, so
  // syncState stays "local"/"failed" and the dot never reached green.
  // Sync failures are reported by toast instead.
  const state = navigator.onLine ? "synced" : "offline";
  chip.className = "chip " + state;
  chip.title = navigator.onLine ? "Online" : "Offline";
  chip.innerHTML = `<span class="dot"></span>`;
}

window.addEventListener("online", () => {
  if (cloud.uid) { pullFromCloud().catch(() => {}).then(pushToCloud); }
  else if (currentUser && syncState === "offline") syncState = "local";
  updateSyncChip();
});
window.addEventListener("offline", () => { syncState = "offline"; updateSyncChip(); });

/* ---------------- التنقل ---------------- */
function persistNav() {
  try {
    sessionStorage.setItem("internDoctor.view", JSON.stringify(view));
    sessionStorage.setItem("internDoctor.viewStack", JSON.stringify(viewStack.slice(-20)));
  } catch {}
}
function navigate(name, params = {}, push = true) {
  const next = { name, ...params };
  // Push even when only the params change (book A -> book B, section -> section),
  // so Back steps through every page, not just every page type.
  if (push && currentUser && JSON.stringify(view) !== JSON.stringify(next)) viewStack.push(view);
  view = next;
  persistNav();
  if (push) history.pushState({ view: name }, "", `#${name}`);
  render();
  window.scrollTo({ top: 0 });
}
function goBackPage() {
  const previous = viewStack.pop();
  view = previous || { name: "home" };
  persistNav();
  render();
  window.scrollTo({ top: 0 });
}
// In-progress quiz survives a refresh (sessionStorage, this tab only).
function persistQuiz() {
  try {
    if (quizState && currentUser)
      sessionStorage.setItem("internDoctor.quiz", JSON.stringify({ user: currentUser, state: quizState }));
    else sessionStorage.removeItem("internDoctor.quiz");
  } catch {}
}
function finishQuiz() {
  if (!quizState || quizState.finished) { persistQuiz(); render(); return; }
  quizState.finished = true;
  const correct = quizState.answers.filter((answer, i) => answer === quizState.questions[i].answer).length;
  const number = Math.max(userData.attemptStats?.quizzes || 0,
    (userData.attempts || []).reduce((max, item) => Math.max(max, item.number || 0), 0)) + 1;
  recordAttempt({
    id: uid(), number, date: Date.now(), total: quizState.questions.length, correct,
    bookId: quizState.bookId, sectionId: quizState.sectionId, sectionTitle: quizState.sectionTitle,
    questions: quizState.questions, answers: quizState.answers
  });
  persistQuiz();
  saveData(); render();
}
function restoreQuiz() {
  try {
    const saved = JSON.parse(sessionStorage.getItem("internDoctor.quiz"));
    if (saved && saved.user === currentUser && saved.state && Array.isArray(saved.state.questions)
        && saved.state.questions.length) { quizState = saved.state; return true; }
  } catch {}
  quizState = null;
  return false;
}
window.addEventListener("popstate", () => {
  // زر Back الموبايل/المتصفح يرجع صفحة صفحة.
  if (currentUser && view.name !== "home") goBackPage();
});

function completeBookSections() {
  let changed = false;
  (userData.books || []).forEach((book) => {
    (book.sections || []).forEach((sec) => { if (sec.title === "الجلد") sec.title = "الجلدية"; });
    if (book.sectionsVersion === 2) return;
    book.sectionsVersion = 2;
    changed = true;
  });
  if (changed) saveData();
}
// A book saved before field-specific division (no divisionVersion) may carry
// a general template division or invented generic sections. It is re-split
// from its own contents when opened; section data is preserved by title.
function bookNeedsRedivide(book) {
  return !!book && book.divisionVersion !== 2;
}
async function redivideBook(book) {
  if (!book || !bookNeedsRedivide(book) || redivideJobs.has(book.id) || !navigator.onLine) return;
  redivideJobs.add(book.id);
  try {
    const ncbiPromise = book.ncbi ? Promise.resolve(book.ncbi) : ncbiSearchBook(book.title);
    const toc = await realBookToc(book.title, ncbiPromise);
    const ncbi = await ncbiPromise;
    const divided = toc ? toc.sections : await aiBookSections(ncbi ? ncbi.sourceTitle : book.title);
    if (!divided || divided.length < 3) return; // keep old sections; retry next open
    const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
    const oldByTitle = new Map();
    (book.sections || []).forEach((sec) => {
      oldByTitle.set(norm(sec.title), sec);
      if (sec.titleEn) oldByTitle.set(norm(sec.titleEn), sec);
    });
    const overlap = divided.filter((s) => oldByTitle.has(norm(s.ar)) || oldByTitle.has(norm(s.en))).length;
    // Mostly the same division: keep the saved sections untouched.
    if (overlap >= Math.ceil(divided.length * 0.7) && (book.sections || []).length >= 3) {
      book.divisionVersion = 2;
      if (ncbi && !book.ncbi) book.ncbi = ncbi;
      saveData();
      return;
    }
    book.sections = divided.map((section) => {
      const old = oldByTitle.get(norm(section.ar)) || oldByTitle.get(norm(section.en));
      return old
        ? { ...old, title: section.ar, titleEn: section.en || old.titleEn || "" }
        : { id: uid(), title: section.ar, titleEn: section.en || "", summary: "", examPoints: "", questions: [], cases: [] };
    });
    book.divisionSource = toc ? toc.kind : "ai";
    book.divisionVersion = 2;
    if (ncbi && !book.ncbi) book.ncbi = ncbi;
    saveData();
    if (view.name === "book" && view.bookId === book.id) { toast("Book sections updated."); render(); }
  } catch { /* keep old sections; retry next open */ }
  finally { redivideJobs.delete(book.id); }
}
function render() {
  if (!currentUser) return renderAuth();
  completeBookSections();
  const views = {
    home: renderHome,
    terms: renderTerms,
    books: renderBooks,
    book: renderBook,
    section: renderSection,
    cases: renderCases,
    sectionCases: renderSectionCases,
    quiz: renderQuiz,
    archive: renderArchive,
    archiveTest: renderArchiveTest,
    accuracy: renderAccuracy
  };
  const main = (views[view.name] || renderHome)();
  appEl.innerHTML = `
    <div class="shell">
      <header class="topbar">
        <div class="brand">
          <div class="brand-mark"><img src="data:image/png;base64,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" alt="" style="height:40px;width:auto"></div>
          <div>
            <h1>Hello, ${escapeHtml(currentUser)}</h1>
            <p>@${escapeHtml(currentUser)}</p>
          </div>
        </div>
        <div class="top-actions">
          <span id="sync-chip" class="chip"></span>
          <button class="logout-btn" data-action="logout" title="Log out" aria-label="Log out">Log out</button>
        </div>
      </header>
      ${main}
    </div>`;
  updateSyncChip();
}
function backButton() {
  return `<button class="btn ghost back-btn" data-action="go-back">Back</button>`;
}

/* ---------------- تسجيل الدخول ---------------- */
function renderAuth() {
  appEl.innerHTML = `
    <main class="auth-wrap"><div class="auth-card">
      <section class="hero">
        <div class="hero-en" dir="ltr">
          <h2>MedLattice</h2>
          <p>Connect Knowledge And Master Medicine.<br>Your Complete Medical Learning Platform.</p>
        </div>
      </section>
      <section class="panel">
        <div class="tabs">
          <button class="tab-btn ${authMode === "login" ? "active" : ""}" data-action="auth-mode" data-mode="login">Log in</button>
          <button class="tab-btn ${authMode === "register" ? "active" : ""}" data-action="auth-mode" data-mode="register">New Account</button>
        </div>
        <form id="auth-form" class="form-grid">
          <div class="field">
            <label for="auth-username">username</label>
            <input id="auth-username" type="text" autocomplete="username" dir="ltr" required>
          </div>
          <div class="field">
            <label for="auth-password">password</label>
            <div class="password-wrap">
              <input id="auth-password" type="password" autocomplete="${authMode === "login" ? "current-password" : "new-password"}" dir="ltr" required>
              <button type="button" class="toggle-password" data-target="auth-password" aria-label="Show password" title="Show password"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg></button>
            </div>
          </div>
          ${authMode === "register" ? `
          <div class="field">
            <label for="auth-re-password">re-password</label>
            <div class="password-wrap">
              <input id="auth-re-password" type="password" autocomplete="new-password" dir="ltr" required>
              <button type="button" class="toggle-password" data-target="auth-re-password" aria-label="Show re-password" title="Show re-password"><svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg></button>
            </div>
          </div>` : ""}
          <div id="auth-error" class="error"></div>
          <button class="btn block" type="submit">${authMode === "login" ? "Entry" : "Create Account"}</button>
        </form>
      </section>
    </div></main>`;
  $("#auth-form").addEventListener("submit", handleAuth);
  document.querySelectorAll(".toggle-password").forEach((button) => {
    button.addEventListener("click", () => {
      const input = document.getElementById(button.dataset.target);
      const label = button.dataset.target === "auth-re-password" ? "re-password" : "password";
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      button.classList.toggle("showing", show);
      button.setAttribute("aria-label", (show ? "Hide " : "Show ") + label);
      button.title = (show ? "Hide " : "Show ") + label;
      input.focus();
    });
  });
}

async function handleAuth(event) {
  event.preventDefault();
  const username = $("#auth-username").value.trim();
  const password = $("#auth-password").value;
  const errorEl = $("#auth-error");
  errorEl.textContent = "";

  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(username)) {
    errorEl.textContent = "Username must be 3 to 32 letters or numbers, with no spaces.";
    return;
  }
  if (password.length < 6) {
    errorEl.textContent = "Password must be at least 6 characters.";
    return;
  }
  const isRegister = authMode === "register";
  if (isRegister && $("#auth-re-password").value !== password) {
    errorEl.textContent = "Password and re-password do not match.";
    return;
  }

  const users = readUsers();
  const localRecord = users[username];
  const localMatches = !!localRecord && localRecord.hash === await hashPassword(password, localRecord.salt);

  // Online: Firebase decides first, so the same account works on any device.
  const cloudResult = await cloudAuth(username, password, isRegister);
  let cloudOk = false, cloudIsNew = false;
  if (cloudResult && cloudResult.ok) {
    cloudOk = true; cloudIsNew = cloudResult.isNewUser;
  } else if (cloudResult && !cloudResult.ok) {
    if (isRegister && cloudResult.code === "auth/email-already-in-use") {
      errorEl.textContent = "This username already exists. Please log in.";
      return;
    }
    if (!isRegister && localMatches) {
      // Legacy local-only account: enter locally, then try to create the cloud account.
      const created = await cloudAuth(username, password, true);
      if (created && created.ok) { cloudOk = true; cloudIsNew = true; }
      else {
        setTimeout(() => toast("Cloud sync failed. This username may already exist with a different password."), 400);
      }
    } else if (isRegister && localRecord) {
      errorEl.textContent = "This username already exists. Please log in.";
      return;
    } else {
      errorEl.textContent = "Incorrect username or password.";
      return;
    }
  } else {
    // Offline / no cloud config / network failure: local record decides.
    if (isRegister) {
      if (localRecord) { errorEl.textContent = "This username already exists. Please log in."; return; }
    } else if (!localMatches) {
      errorEl.textContent = navigator.onLine
        ? "Incorrect username or password."
        : "Incorrect username or password. Connect to the internet to log in on a new device.";
      return;
    }
  }

  // Refresh the local cache record so offline login keeps working on this device.
  if (!localMatches) {
    const salt = makeSalt();
    users[username] = { salt, hash: await hashPassword(password, salt),
      createdAt: localRecord?.createdAt || Date.now() };
    writeUsers(users);
  }

  currentUser = username;
  userData = loadLocalData(username);
  saveLocalData();
  localStorage.setItem(LS_SESSION, username);
  termState = { query: "", category: "All", mode: "list", flashIndex: 0, flipped: false, studyIds: null, addOpen: false, newOpen: false, limit: 100 };
  quizState = null; persistQuiz();
  pickedCaseIds = null;
  viewStack = []; history.replaceState({ view: "home" }, "", "#home");
  view = { name: "home" };
  persistNav();
  render();
  if (cloudOk) syncCloudData(username, cloudIsNew);
  else if (!cloudResult) initCloud(username, password, isRegister);
}

async function logout() {
  try { if (cloud.auth) await cloud.auth.signOut(); } catch { /* الخروج المحلي يكفي */ }
  cloud.uid = null;
  cloud.username = null;
  currentUser = null;
  userData = null;
  quizState = null; persistQuiz();
  view = { name: "home" }; viewStack = []; persistNav();
  localStorage.removeItem(LS_SESSION);
  authMode = "login";
  render();
}

/* ---------------- حسابات سريعة ---------------- */
function allTerms() {
  const seed = (window.SEED_TERMS || []).map((term) => ({
    id: `seed:${term.en.toLowerCase()}`, ...term, definition: "", example: "", custom: false
  }));
  const renamed = { "قلب وأوعية": "Cardiovascular", "كلى ومسالك": "Kidney and Urinary", "غدد وسكري": "Endocrine and Diabetes",
    "دم ومناعة": "Blood and Immunity", "عضلات وعظام": "Musculoskeletal", "جهاز هضمي وكبد": "Digestive and Liver",
    "أطفال ونساء": "Pediatrics and Gynecology", "جراحة وطوارئ": "Surgery and Emergency", "فحوصات وتشخيص": "Tests and Diagnosis",
    "بادئات ولواحق": "Prefixes and Suffixes" };
  const custom = userData.customTerms.map((term) =>
    renamed[term.category] ? { ...term, category: renamed[term.category] } : term);
  return [...custom, ...seed];
}
function allQuestions() {
  return userData.books.flatMap((book) => book.sections.flatMap((section) => section.questions));
}
function allCases() {
  return userData.books.flatMap((book) =>
    book.sections.flatMap((section) =>
      section.cases.map((item) => ({ ...item, bookTitle: book.title, sectionTitle: section.title, bookId: book.id, sectionId: section.id }))));
}
function findBook(bookId) { return userData.books.find((book) => book.id === bookId); }
function findSection(bookId, sectionId) {
  const book = findBook(bookId);
  return { book, section: book?.sections.find((section) => section.id === sectionId) };
}

/* ---------------- Home ---------------- */
function renderHome() {
  const attempts = userData.attempts;
  const totals = userData.attemptStats || { quizzes: attempts.length,
    total: attempts.reduce((sum, item) => sum + item.total, 0),
    correct: attempts.reduce((sum, item) => sum + item.correct, 0) };
  const totalAnswered = totals.total;
  const totalCorrect = totals.correct;
  const accuracy = totalAnswered ? Math.round((totalCorrect / totalAnswered) * 100) : 0;
  const stats = [
    ["books", userData.books.length, "Books"],
    ["terms", userData.learnedTermIds.length, "Terms Learned"],
    ["cases", allCases().length, "Clinical Cases"],
    ["archive", totals.quizzes, "Quizzes Completed"],
    ["accuracy", `${accuracy}%`, "Accuracy"]
  ];
  return `
    <section class="hero clickable" data-action="nav" data-view="books">
      <h2>Ready to study, ${escapeHtml(currentUser)}?</h2>
      
      <div class="hero-actions">
        <button class="btn" data-action="nav" data-view="books">Start a New Book</button>
        <button class="btn secondary" data-action="nav" data-view="terms">Review Terms</button>
      </div>
    </section>
    <section class="grid stats">
      ${stats.map(([target, num, label]) => `
        <article class="card clickable" data-action="nav" data-view="${target}">
          <div class="stat-num">${num}</div><div class="stat-label">${label}</div>
        </article>`).join("")}
    </section>
    <div class="section-head" data-action="nav" data-view="books"><h2>My Books</h2><span>Open Books</span></div>
    ${userData.books.length ? `<section class="grid cards">
      ${userData.books.map((book) => `
        <article class="card clickable" data-action="open-book" data-book="${book.id}">
          <h3>${escapeHtml(book.title)}</h3>
          <p>${book.sections.length} Sections</p>
        </article>`).join("")}
    </section>` : `<section class="card clickable empty" data-action="nav" data-view="books">No books yet. Tap here to add your first book.</section>`}
    <div class="section-head" data-action="nav" data-view="terms"><h2>Medical Terms</h2><span>Open Terms</span></div>
    <section class="grid cards">
      <article class="card clickable" data-action="nav" data-view="terms">
        <h3>Terms Dictionary</h3><p>${allTerms().length} terms and flashcards</p>
      </article>
      <article class="card clickable" data-action="nav" data-view="cases">
        <h3>Clinical Cases</h3><p>${allCases().length} Clinical Cases</p>
      </article>
    </section>`;
}

/* ---------------- المصطلحات ---------------- */
function termCategories() {
  return ["All", ...new Set(allTerms().map((term) => term.category).filter(Boolean))];
}
function filteredTerms() {
  const query = termState.query.trim().toLowerCase();
  return allTerms().filter((term) => {
    if (termState.studyIds && !termState.studyIds.includes(term.id)) return false;
    if (termState.category !== "All" && term.category !== termState.category) return false;
    if (!query) return true;
    return term.en.toLowerCase().includes(query) || term.ar.includes(termState.query.trim()) ||
      (term.definition || "").includes(termState.query.trim());
  });
}
function termCard(term) {
  const learned = userData.learnedTermIds.includes(term.id);
  return `<article class="card term-card">
    <div class="term-en">${escapeHtml(term.en)}</div>
    <div class="term-ar">${escapeHtml(term.ar)}</div>
    <div class="term-meta">
      <span class="tag">${escapeHtml(term.category)}</span>
      <span>
        ${term.custom ? `<button class="learn-btn" data-action="delete-term" data-id="${term.id}">Delete</button>` : ""}
        <button class="learn-btn ${learned ? "learned" : ""}" data-action="toggle-learned" data-id="${escapeHtml(term.id)}">
          ${learned ? "Learned ✓" : "Learned?"}</button>
      </span>
    </div>
  </article>`;
}
function renderTerms() {
  const terms = filteredTerms();
  const all = allTerms();
  const counts = {};
  all.forEach((term) => { counts[term.category] = (counts[term.category] || 0) + 1; });
  const categories = ["All", ...Object.keys(counts)];
  if (termState.flashIndex >= terms.length) termState.flashIndex = 0;
  const flashTerm = terms[termState.flashIndex];
  return `<div class="terms-view">
    <div class="terms-top-row">
      ${backButton()}
      <button class="btn ghost" data-action="toggle-add-term">Add Term</button>
    </div>
    <section class="panel">
      <h2>Medical Terms</h2>
      <div class="form-grid">
        <div class="field">
          <label for="term-search">Search in English or Arabic</label>
          <input id="term-search" type="search" value="${escapeHtml(termState.query)}" placeholder="Hypertension">
        </div>
      </div>
      <div class="chips">
        ${categories.map((category) => `
          <button class="chip-btn ${termState.category === category ? "active" : ""}"
            data-action="term-category" data-category="${escapeHtml(category)}">${escapeHtml(category)} (${category === "All" ? all.length : counts[category] || 0})</button>`).join("")}
      </div>
      <div class="form-row mode-row">
        <button class="btn ghost" data-action="term-mode" data-mode="list">List</button>
        <button class="btn ghost" data-action="term-mode" data-mode="flash">Flashcards</button>
        ${termState.studyIds ? `<button class="btn ghost" data-action="clear-study">All Terms</button>` : ""}
      </div>
    </section>

    ${termState.addOpen ? `<section class="panel">
      <div class="form-grid" style="margin-top:14px">
        <div class="field"><label for="add-term-en">Term in English</label>
          <input id="add-term-en" type="text" dir="ltr" placeholder="Hypertension"></div>
        <div class="field"><label for="add-term-category">Section</label>
          <select id="add-term-category">${termCategories().filter((c) => c !== "All").map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join("")}</select></div>
        <button class="btn" data-action="add-term">Add Term</button>
      </div>
    </section>` : ""}

    ${termState.mode === "flash" ? `
      ${flashTerm ? `
        <section class="card flashcard" data-action="flip-card">
          <div>
            ${termState.flipped
              ? `<div class="term-ar">${escapeHtml(flashTerm.ar)}</div>
                 <span class="tag">${escapeHtml(flashTerm.category)}</span>`
              : `<div class="term-en">${escapeHtml(flashTerm.en)}</div><p class="muted">Tap to see the meaning</p>`}
          </div>
        </section>
        <div class="form-row" style="margin-top:14px">
          <button class="btn ghost" data-action="flash-prev">Previous</button>
          <button class="btn ghost" data-action="toggle-learned" data-id="${escapeHtml(flashTerm.id)}">
            ${userData.learnedTermIds.includes(flashTerm.id) ? "Learned ✓" : "Learned?"}</button>
          <button class="btn" data-action="flash-next">Next</button>
        </div>`
      : `<section class="card empty">No matching terms.</section>`}
    ` : `
      ${terms.length
        ? `<section class="grid cards terms-grid" id="terms-grid" style="margin-top:16px">${terms.slice(0, Math.min(termState.limit || 100, 400)).map(termCard).join("")}</section>
           ${terms.length > Math.min(termState.limit || 100, 400) && (termState.limit || 100) < 400 ? `<button class="btn block ghost" id="terms-more-btn" style="margin-top:14px" data-action="terms-more">Show More</button>` : ""}`
        : `<section class="card empty" style="margin-top:16px">No matching terms.</section>`}
    `}
  </div>`;
}

/* ---------------- الكتب والأقسام ---------------- */
function renderBooks() {
  return `
    ${backButton()}
    <section class="panel">
      <h2>Enter Book Name</h2>
      <div class="form-grid">
        <div class="field"><label for="book-title">Book Name</label>
          <input id="book-title" type="text" placeholder="Guyton and Hall"></div>
        <button class="btn" data-action="add-book">Add Book</button>
      </div>
    </section>
    <div class="section-head"><h2>My Books</h2></div>
    ${userData.books.length ? `<section class="grid cards">
      ${userData.books.map((book) => `
        <article class="card clickable" data-action="open-book" data-book="${book.id}">
          <h3>${escapeHtml(book.title)}</h3>
          <p>${book.sections.length} Sections</p>
          <div class="form-row" style="margin-top:14px">
            <button class="btn danger" data-action="delete-book" data-book="${book.id}">Delete Book</button>
          </div>
        </article>`).join("")}
    </section>` : `<section class="card empty">No saved books yet.</section>`}`;
}

function renderBook() {
  const book = findBook(view.bookId);
  if (!book) return renderBooks();
  // No summary prefetch: a background job for a section Hassan did not open
  // burns the free AI quota and, because AI calls are serialized, blocks the
  // summary of the section he actually opens. Re-split old books instead.
  if (bookNeedsRedivide(book)) redivideBook(book);
  return `
    ${backButton()}
    <section class="panel">
      <h2>${escapeHtml(book.title)}</h2>
    </section>
    <div class="section-head"><h2>Book Sections</h2></div>
    ${book.sections.length ? `<section class="grid cards">
      ${book.sections.map((section, index) => `
        <article class="card clickable" data-action="open-section" data-book="${book.id}" data-section="${section.id}">
          <span class="tag">Section ${index + 1}</span>
          <h3 style="margin-top:10px">${sectionTitleHtml(section.title, section.titleEn)}</h3>
          <p>${section.questions.length} Questions · ${section.cases.length} Cases</p>
          <div class="form-row" style="margin-top:14px">
          </div>
        </article>`).join("")}
    </section>` : `<section class="card empty">No sections yet.</section>`}`;
}

function caseCard(item, showSource = false) {
  return `<article class="card">
    <h3>${escapeHtml(item.title)}${item.titleEn ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(item.titleEn)}</span>` : ""}</h3>
    ${showSource ? `<p>${escapeHtml(item.bookTitle)} · ${escapeHtml(item.sectionTitle)}</p>` : ""}
    <div class="case-story">${escapeHtml(item.story)}${item.storyEn ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(item.storyEn)}</span>` : ""}</div>
    ${item.questions ? `<div class="details-box"><strong>Case Questions</strong>\n${escapeHtml(item.questions)}</div>` : ""}
    <details class="details-box">
      <summary><strong>Diagnosis and Treatment</strong></summary>
      <div>${escapeHtml(item.diagnosis || "")}${item.diagnosisEn ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(item.diagnosisEn)}</span>` : ""}</div>
      <div>${escapeHtml(item.treatment || "")}${item.treatmentEn ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(item.treatmentEn)}</span>` : ""}</div>
    </details>
  </article>`;
}

function renderSection() {
  const { book, section } = findSection(view.bookId, view.sectionId);
  if (!book || !section) return renderBooks();
  ensureSectionSummary(book, section);
  startSummaryJob(book, section);
  const cases = pickedCaseIds
    ? section.cases.filter((item) => pickedCaseIds.includes(item.id))
    : [];
  return `
    ${backButton()}
    <section class="panel">
      <span class="tag">${escapeHtml(book.title)}</span>
      <h2 style="margin-top:10px">${sectionTitleHtml(section.title, section.titleEn)}</h2>
      <button class="btn block" data-action="save-pdf" data-book="${book.id}" data-section="${section.id}">${summaryJobs.has(book.id + ":" + section.id) ? "Preparing summary..." : "PDF"}</button>
      <div class="form-row" style="flex-wrap:nowrap;margin-top:12px">
        <button class="btn" style="flex:1" data-action="start-quiz" data-book="${book.id}" data-section="${section.id}">Start Quiz</button>
        <button class="btn ghost" style="flex:1" data-action="show-cases" data-book="${book.id}" data-section="${section.id}">View Cases</button>
      </div>
    </section>
    <div id="pdf-viewer"></div>
    ${cases.length ? `<section class="grid cards" style="margin-top:16px">${cases.map((item) => caseCard(item)).join("")}</section>` : ""}`;
}

function renderCases() {
  const cases = allCases();
  const shown = pickedCaseIds ? cases.filter((item) => pickedCaseIds.includes(item.id)) : null;
  return `
    ${backButton()}
    <section class="panel">
      <h2>Clinical Cases</h2>
      ${userData.books.some((book) => book.sections.some((section) => section.cases.length)) ? userData.books.filter((book) => book.sections.some((section) => section.cases.length)).map((book) => `
        <div style="margin-top:16px">
          <h3>${escapeHtml(book.title)}</h3>
          ${book.sections.filter((section) => section.cases.length).map((section) => `
            <button class="quiz-option" data-action="open-section-cases" data-book="${book.id}" data-section="${section.id}">
              ${sectionTitleHtml(section.title, section.titleEn)} — ${section.cases.length} Clinical Cases
            </button>`).join("")}
        </div>`).join("") : `<p class="muted">No clinical cases yet.</p>`}
    </section>
    ${shown && shown.length
      ? `<section class="grid cards" style="margin-top:16px">${shown.map((item) => caseCard(item, true)).join("")}</section>`
      : ""}`;
}

function renderSectionCases() {
  const { book, section } = findSection(view.bookId, view.sectionId);
  if (!book || !section) return renderCases();
  return `
    ${backButton()}
    <section class="panel">
      <h2>${escapeHtml(book.title)}</h2>
      <h3>${sectionTitleHtml(section.title, section.titleEn)}</h3>
      <p class="muted">${section.cases.length} Clinical Cases</p>
    </section>
    <section class="grid cards" style="margin-top:16px">${section.cases.map((item) => caseCard(item)).join("")}</section>`;
}

/* ---------------- الاختبار ---------------- */

function renderArchive() {
  const tests = (userData.attempts || []).filter((item) => item.questions);
  const byBook = {};
  tests.forEach((test) => {
    const book = findBook(test.bookId);
    const bookTitle = book ? book.title : "Book";
    byBook[bookTitle] = byBook[bookTitle] || {};
    const sec = test.sectionTitle || "Section";
    byBook[bookTitle][sec] = byBook[bookTitle][sec] || [];
    byBook[bookTitle][sec].push(test);
  });
  return `
    ${backButton()}
    <section class="panel">
      <h2>Quizzes Completed</h2>
      ${tests.length ? Object.entries(byBook).map(([bookTitle, sections]) => `
        <div style="margin-top:16px">
          <h3>${escapeHtml(bookTitle)}</h3>
          ${Object.entries(sections).map(([sectionTitle, list]) => `
            <div style="margin-top:10px">
              <strong>${escapeHtml(sectionTitle)}</strong>
              ${list.map((test) => `
                <button class="quiz-option" data-action="open-archive-test" data-id="${test.id}">
                  Quiz ${test.number} — ${test.correct} / ${test.total}
                </button>`).join("")}
            </div>`).join("")}
        </div>`).join("") : `<p class="muted">No solved quizzes yet.</p>`}
    </section>`;
}
function renderArchiveTest() {
  const test = (userData.attempts || []).find((item) => item.id === view.testId);
  if (!test?.questions) return renderArchive();
  return `
    ${backButton()}
    <section class="panel" style="text-align:center">
      <h2>Quiz ${test.number}</h2>
      <div class="stat-num">${test.correct} / ${test.total}</div>
      <p class="muted">${escapeHtml(test.sectionTitle || "")}</p>
    </section>
    ${test.questions.map((question, i) => `
      <section class="panel" style="margin-top:16px">
        <strong>Question ${i + 1} of ${test.questions.length}</strong>
        <h3 style="line-height:1.8">${bilingualLine(question.text, question.textEn)}</h3>
        ${question.options.map((option, optionIndex) => {
          let cls = "";
          if (optionIndex === question.answer) cls = "correct";
          else if (test.answers[i] === optionIndex) cls = "wrong";
          return `<div class="quiz-option ${cls}">${optionIndex + 1}. ${bilingualLine(option, question.optionsEn && question.optionsEn[optionIndex])}${optionIndex === question.answer ? " ✓" : test.answers[i] === optionIndex ? " ✗" : ""}</div>`;
        }).join("")}
        <p><strong>Your answer:</strong> ${test.answers[i] !== null && test.answers[i] !== undefined ? escapeHtml(question.options[test.answers[i]]) : "—"}</p>
        <p><strong>Correct answer:</strong> ${bilingualLine(question.options[question.answer], question.optionsEn && question.optionsEn[question.answer])}</p>
        ${question.explanation ? `<div class="details-box"><strong>Explanation:</strong> ${bilingualLine(question.explanation, question.explanationEn)}</div>` : ""}
      </section>`).join("")}`;
}

function renderAccuracy() {
  const attempts = userData.attempts || [];
  const totals = userData.attemptStats || { total: attempts.reduce((sum, item) => sum + item.total, 0),
    correct: attempts.reduce((sum, item) => sum + item.correct, 0) };
  const totalAnswered = totals.total;
  const totalCorrect = totals.correct;
  const accuracy = totalAnswered ? Math.round((totalCorrect / totalAnswered) * 100) : 0;
  const angle = -90 + (accuracy / 100) * 180;
  setTimeout(() => {
    const needle = document.querySelector("#acc-needle");
    const arc = document.querySelector("#acc-arc");
    if (needle) needle.setAttribute("transform", `rotate(${angle} 120 120)`);
    if (arc) arc.setAttribute("stroke-dasharray", `${accuracy * 2.83} 283`);
  }, 60);
  const color = accuracy >= 75 ? "#22c55e" : accuracy >= 50 ? "#f59e0b" : "#ef4444";
  return `
    ${backButton()}
    <section class="panel" style="text-align:center">
      <h2>Accuracy</h2>
      <svg viewBox="0 0 240 150" style="width:100%;max-width:360px;filter:drop-shadow(0 10px 20px rgba(0,0,0,.15))">
        <defs>
          <linearGradient id="accGrad" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stop-color="#ef4444"/><stop offset="50%" stop-color="#f59e0b"/><stop offset="100%" stop-color="#22c55e"/>
          </linearGradient>
        </defs>
        <path d="M 30 120 A 90 90 0 0 1 210 120" fill="none" stroke="#e5e7eb" stroke-width="22" stroke-linecap="round"/>
        <path d="M 30 120 A 90 90 0 0 1 210 120" fill="none" stroke="url(#accGrad)" stroke-width="22" stroke-linecap="round" id="acc-arc" stroke-dasharray="0 283" style="transition:stroke-dasharray 1.4s cubic-bezier(.22,1,.36,1)"/>
        ${[0,25,50,75,100].map((v)=>{const a=Math.PI-(v/100)*Math.PI;const x=120+105*Math.cos(a);const y=120-105*Math.sin(a);return `<text x="${x}" y="${y}" font-size="11" fill="#6b7280" text-anchor="middle">${v}%</text>`;}).join("")}
        <g id="acc-needle" transform="rotate(-90 120 120)" style="transition:transform 1.4s cubic-bezier(.22,1,.36,1)"><line x1="120" y1="120" x2="120" y2="48" stroke="#073b4c" stroke-width="5" stroke-linecap="round"/></g>
        <circle cx="120" cy="120" r="10" fill="#073b4c"/><circle cx="120" cy="120" r="4" fill="#fff"/>
      </svg>
      <div class="stat-num" style="font-size:42px">${accuracy}%</div>
      <p class="muted">${totalCorrect} / ${totalAnswered} correct</p>
      ${attempts.length ? attempts.map((test) => `
        <button class="quiz-option" data-action="open-archive-test" data-id="${test.id}">
          Quiz ${test.number} — ${escapeHtml(test.sectionTitle || "")} — ${test.correct} / ${test.total}
        </button>`).join("") : `<p class="muted">No quizzes yet.</p>`}
    </section>`;
}
function renderQuiz() {
  if (!quizState) return renderBooks();
  const { questions, index, answers, finished } = quizState;
  if (finished) {
    const correct = answers.filter((answer, i) => answer === questions[i].answer).length;
    return `
      ${backButton()}
      <section class="panel" style="text-align:center">
        <h2>Quiz Result</h2>
        <div class="stat-num">${correct} / ${questions.length}</div>
        <p class="muted">Accuracy ${questions.length ? Math.round((correct / questions.length) * 100) : 0}%</p>
        <div class="form-row" style="justify-content:center;margin-top:18px">
          <button class="btn" data-action="open-section" data-book="${quizState.bookId}" data-section="${quizState.sectionId}">Back to Section</button>
          <button class="btn ghost" data-action="nav" data-view="home">Home</button>
        </div>
      </section>
      ${questions.map((question, i) => `
        <section class="panel" style="margin-top:16px">
          <strong>Question ${i + 1} of ${questions.length}</strong>
          <h3 style="line-height:1.8">${bilingualLine(question.text, question.textEn)}</h3>
          ${question.options.map((option, optionIndex) => {
            let cls = "";
            if (optionIndex === question.answer) cls = "correct";
            else if (answers[i] === optionIndex) cls = "wrong";
            return `<div class="quiz-option ${cls}">${optionIndex + 1}. ${bilingualLine(option, question.optionsEn && question.optionsEn[optionIndex])}${optionIndex === question.answer ? " ✓" : answers[i] === optionIndex ? " ✗" : ""}</div>`;
          }).join("")}
          <p><strong>Your answer:</strong> ${answers[i] !== null && answers[i] !== undefined ? escapeHtml(question.options[answers[i]]) : "—"}</p>
          <p><strong>Correct answer:</strong> ${bilingualLine(question.options[question.answer], question.optionsEn && question.optionsEn[question.answer])}</p>
          ${question.explanation ? `<div class="details-box"><strong>Explanation:</strong> ${bilingualLine(question.explanation, question.explanationEn)}</div>` : ""}
        </section>`).join("")}`;
  }
  const answered = answers.filter((a) => a !== null && a !== undefined).length;
  return `
    ${backButton()}
    <section class="panel">
      <div class="form-row" style="justify-content:space-between">
        <strong>${questions.length} Questions</strong>
        <span class="muted">${escapeHtml(quizState.sectionTitle)}</span>
      </div>
      <div class="progress"><div style="width:${(answered / questions.length) * 100}%"></div></div>
    </section>
    ${questions.map((question, qi) => `
      <section class="panel" style="margin-top:16px">
        <strong>Question ${qi + 1} of ${questions.length}</strong>
        <h2 style="line-height:1.8">${escapeHtml(question.text)}${question.textEn ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(question.textEn)}</span>` : ""}</h2>
        ${question.options.map((option, optionIndex) => {
          const cls = answers[qi] === optionIndex ? "chosen" : "";
          return `<button class="quiz-option ${cls}" data-action="answer" data-q="${qi}" data-index="${optionIndex}">
            ${optionIndex + 1}. ${escapeHtml(option)}${question.optionsEn && question.optionsEn[optionIndex] ? ` <span dir="ltr" style="display:block;text-align:left;opacity:.85">${escapeHtml(question.optionsEn[optionIndex])}</span>` : ""}</button>`;
        }).join("")}
      </section>`).join("")}
    <button class="btn block" style="margin-top:16px" data-action="finish-quiz">See Result</button>`;
}

/* ---------------- الأفعال ---------------- */
document.addEventListener("input", (event) => {
  const target = event.target;
  if (target.id === "term-search") {
    termState.query = target.value;
    termState.flashIndex = 0;
    termState.limit = 100;
    clearTimeout(termSearchTimer);
    termSearchTimer = setTimeout(() => {
      render();
      const search = $("#term-search");
      if (search) { search.focus(); search.setSelectionRange(search.value.length, search.value.length); }
    }, 180);
  }
});


function termCategoryFor(en) {
  const t = en.toLowerCase();
  const rules = [
    [/cardio|heart|angin|arrhythm|myocard|arter|aort|valv|hypertens|hypotens|tachycard|bradycard|atrial|ventric/, "Cardiovascular"],
    [/neuro|brain|cerebr|mening|seizure|epilep|stroke|dementia|parkinson|migraine|coma|paralys/, "Nervous system"],
    [/pulm|lung|respir|asthm|pneumon|bronch|pleur|dyspnea|hypox/, "Respiratory system"],
    [/gastro|hepat|liver|intestin|colon|gastr|pancrea|gallbladder|jaundice|cirrhosis|diarrhea|constipat/, "Digestive and Liver"],
    [/nephro|renal|kidney|urinar|urine|bladder|prostat|dialysis/, "Kidney and Urinary"],
    [/endocrin|diabet|thyroid|adrenal|pituitar|hormon|insulin|obesity/, "Endocrine and Diabetes"],
    [/hemat|anemia|leukem|platelet|hemoglobin|immun|antibod|lymph|transfusion/, "Blood and Immunity"],
    [/osteo|fracture|arthr|muscle|tendon|ligament|sprain|spine|joint/, "Musculoskeletal"],
    [/pregnan|obstetric|pediatr|neonat|gynec|uter|ovar|menstru|childbirth|fetus/, "Pediatrics and Gynecology"],
    [/infect|virus|viral|bacter|sepsis|septic|fungal|parasit|tuberculosis|hepatitis/, "Infection"],
    [/surgery|surgical|trauma|emergency|wound|hemorrhage|shock|burn/, "Surgery and Emergency"],
    [/drug|dose|dosage|tablet|injection|antibiotic|analgesic|anesthes|prescription/, "Pharmacology"],
    [/diagnos|biopsy|ultrasound|x-ray|mri|ct scan|ecg|ekg|laboratory|screening/, "Tests and Diagnosis"],
    [/anterior|posterior|proximal|distal|medial|lateral|superior|inferior|anatomy/, "Anatomy"],
    [/pain|fatigue|nausea|vomit|dizz|edema|fever|symptom|cough|headache/, "General Symptoms"]
  ];
  for (const [pattern, category] of rules) if (pattern.test(t)) return category;
  if (t.startsWith("-") || t.endsWith("-")) return "Prefixes and Suffixes";
  return "My Terms";
}

/* NCBI Bookshelf: free medical books library */
async function ncbiSearchBook(title) {
  if (!navigator.onLine) return null;
  try {
    const q = encodeURIComponent('"' + title + '"[Title]');
    const r = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=books&term=" + q + "&retmode=json&retmax=5");
    if (!r.ok) return null;
    const ids = ((await r.json()).esearchresult || {}).idlist || [];
    if (!ids.length) return null;
    const r2 = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=books&id=" + ids.join(",") + "&retmode=json", null, 9000);
    if (!r2.ok) return null;
    const result = (await r2.json()).result || {};
    for (const id of ids) {
      const item = result[id];
      if (item && item.rtype === "book" && item.accessionid) {
        return { ncbiId: id, accessionId: item.accessionid, bookSlug: item.book || "",
          sourceTitle: item.title || title,
          sourceUrl: "https://www.ncbi.nlm.nih.gov/books/" + item.accessionid + "/" };
      }
    }
    return null;
  } catch { return null; }
}
function stripMarkdown(text) {
  return String(text || "")
    .replace(/```[a-z]*\n?/gi, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/^\s*[-*]\s+/gm, "• ")
    .replace(/^\s*(\d+)\.\s+/gm, "$1) ")
    .replace(/^(\d+\)\s*)(?:Arabic|العربية)\s*:\s*/gm, "$1")
    .replace(/^(?:English|الإنجليزية)\s*:\s*/gm, "")
    .replace(/\r/g, "")
    .trim();
}
function summaryPointCount(text) {
  return (String(text || "").match(/^\s*\d+\s*[).]/gm) || []).length;
}
function validateSummaryText(text, minPoints) {
  const clean = stripMarkdown(text);
  const arabic = (clean.match(/[\u0600-\u06FF]/g) || []).length;
  const latin = (clean.match(/[A-Za-z]/g) || []).length;
  const points = summaryPointCount(clean);
  const complete = /[.!?؟۔:)\]]\s*$/.test(clean);
  return {
    ok: clean.length >= 1400 && arabic >= 400 && arabic / Math.max(1, arabic + latin) >= 0.18 &&
      latin >= 400 && points >= minPoints && complete,
    clean, arabic, latin, points, complete
  };
}
function extractKeyPoints(text) {
  const match = String(text || "").match(/(?:^|\n)\s*(?:Key Points|نقاط هامة)\s*:?\s*\n([\s\S]*)$/i);
  if (!match) return { body: String(text || "").trim(), keyPoints: "" };
  return { body: String(text).slice(0, match.index).trim(), keyPoints: match[1].trim() };
}
function fetchWithTimeout(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs || 6000);
  return fetch(url, { ...(options || {}), signal: controller.signal })
    .finally(() => clearTimeout(timer));
}
function withDeadline(promise, timeoutMs) {
  // Resolves null if the promise has not settled in time; the underlying
  // fetches still have their own timeouts and simply finish unused.
  return Promise.race([
    Promise.resolve(promise).catch(() => null),
    new Promise((res) => setTimeout(() => res(null), timeoutMs))
  ]);
}

// Book/field binding: source text must belong to THIS book or its field.
// A pharmacy book must never receive anatomy text, a specialty book must
// not receive another specialty's article, etc. No book-linked text means
// an honest AI summary, not a topic-only article presented as book text.
function bookField(book) {
  const title = String(book && book.title || "").toLowerCase();
  if (/pharma|pharmaceutical|pharmacognosy|pharmacology|katzung|medicinal chemistry|formulary|drug guide|therapeutics/.test(title)) return "pharmacy";
  if (/dental|dentistry|orthodont|endodont|periodont/.test(title)) return "dental";
  if (/nursing|nurse/.test(title)) return "nursing";
  if (/veterinary|animal medicine/.test(title)) return "veterinary";
  if (/microbiology|bacteriology|virology|mycology|parasitology/.test(title)) return "microbiology";
  if (/anatomy|physiology/.test(title)) return "anatomy";
  return "medicine";
}
const FIELD_TERMS = {
  pharmacy: ["pharmacology", "pharmaceutical", "pharmacy", "drug", "drugs", "dose", "dosage", "medication", "medications", "therapeutic", "antibiotic", "analgesic"],
  dental: ["dental", "dentistry", "tooth", "teeth", "oral", "gingival", "periodontal"],
  nursing: ["nursing", "nurse", "nurses", "patient care"],
  veterinary: ["veterinary", "animal", "canine", "feline", "equine", "bovine"],
  microbiology: ["microbiology", "bacteria", "bacterial", "virus", "viral", "fungal", "microbial", "infection"],
  anatomy: ["anatomy", "physiology", "anatomical", "physiological"],
  medicine: []
};
const TOPIC_SYNONYMS = {
  cardiology: ["heart", "cardiac"], cardiovascular: ["heart", "cardiac", "blood pressure"],
  respiratory: ["lung", "pulmonary", "airway"], pulmonary: ["lung", "respiratory"],
  renal: ["kidney"], nephrology: ["kidney"], hepatic: ["liver"], hepatology: ["liver"],
  dermatology: ["skin"], ophthalmology: ["eye", "ocular"], psychiatry: ["mental", "depression", "anxiety"],
  pediatrics: ["child", "children", "infant"], paediatrics: ["child", "children", "infant"],
  obstetrics: ["pregnancy", "labour", "labor"], gynecology: ["uterus", "ovary", "vaginal"],
  gynaecology: ["uterus", "ovary", "vaginal"], neurology: ["brain", "nerve", "seizure", "stroke"],
  hematology: ["blood", "anemia", "anaemia"], haematology: ["blood", "anemia", "anaemia"],
  endocrinology: ["hormone", "thyroid", "diabetes"], gastroenterology: ["stomach", "intestine", "bowel"],
  ent: ["ear", "nose", "throat"], otolaryngology: ["ear", "nose", "throat"],
  pharmacology: ["drug", "dose", "receptor"], antimicrobials: ["antibiotic", "bacteria", "infection"],
  oncology: ["cancer", "tumor", "tumour"], rheumatology: ["joint", "arthritis", "autoimmune"],
  musculoskeletal: ["muscle", "bone", "joint"], orthopedics: ["bone", "fracture", "joint"],
  urology: ["urinary", "bladder", "prostate"], toxicology: ["poison", "overdose", "antidote"]
};
function topicWordsOf(section) {
  const topic = section.titleEn || SECTION_EN[section.title] || section.title;
  const stop = ["system", "diseases", "medicine", "disorders", "clinical", "general", "introduction", "and", "the"];
  const words = [...new Set(topic.toLowerCase().split(/[^a-z]+/).filter((w) => w.length >= 3 && !stop.includes(w)))];
  const expanded = [...new Set(words.flatMap((w) => [w, ...(TOPIC_SYNONYMS[w] || [])]))];
  return { topic, words, expanded };
}
// A summary is relevant only if it is actually about this section (topic or
// synonym words present) and, for a specific-field book, about that field.
function summaryRelevant(book, section, text) {
  const { words, expanded } = topicWordsOf(section);
  const lower = String(text || "").toLowerCase();
  const topicHits = expanded.filter((w) => lower.includes(w)).length;
  const needed = words.length ? Math.min(2, words.length) : 0;
  if (topicHits < needed) return false;
  const fieldTerms = FIELD_TERMS[bookField(book)] || [];
  if (fieldTerms.length && wordHits(fieldTerms, lower) === 0) return false;
  return true;
}
const FIELD_FOCUS = {
  pharmacy: "This is a PHARMACY / pharmacology book. Focus on the drugs of this section: drug classes and examples, mechanism of action, pharmacokinetics, therapeutic uses, dose cautions, adverse effects, contraindications, interactions and counselling points. Do NOT write a disease/anatomy summary.",
  dental: "This is a DENTISTRY book. Focus on dental/oral structures, diseases, materials, procedures and their management as covered in this section.",
  nursing: "This is a NURSING book. Focus on nursing assessment, care plans, patient safety, monitoring and patient education for this section.",
  veterinary: "This is a VETERINARY book. Focus on the animal species, diseases, diagnosis and treatment covered in this section. Do NOT write human medicine.",
  microbiology: "This is a MICROBIOLOGY book. Focus on the organisms of this section: structure, virulence, transmission, laboratory diagnosis, treatment and prevention.",
  anatomy: "This is an ANATOMY / PHYSIOLOGY book. Focus on structure, relations, blood and nerve supply, function and clinical correlations of this section.",
  medicine: "Focus on this section as this book covers it: definitions, mechanisms, main conditions, symptoms and signs, investigations, differential diagnosis, treatment, complications and exam pearls. If the section is not a disease section, cover its actual subject instead of forcing diseases into it."
};
function wordHits(words, text) {
  const lower = String(text || "").toLowerCase();
  return words.filter((w) => new RegExp("\\b" + w).test(lower)).length;
}
async function ncbiChapterExcerpt(book, section) {
  // Returns {text,title,url} only for real, relevant chapter text; otherwise null.
  // NCBI chapter pages are often behind a reCAPTCHA check: that page must
  // never be treated as book text.
  if (!book || !book.ncbi || !navigator.onLine) return null;
  try {
    const topic = section.titleEn || SECTION_EN[section.title] || section.title;
    const slug = book.ncbi.bookSlug || book.title;
    const queries = [
      '"' + topic + '"[Title] AND ' + slug + '[Book]',
      topic + '[Title] AND ' + slug + '[Book]',
      topic + ' AND ' + slug + '[Book]'
    ];
    const topicWords = topicWordsOf(section).words;
    let candidates = [];
    for (const query of queries) {
      const r = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=books&term=" + encodeURIComponent(query) + "&retmode=json&retmax=10", null, 9000);
      if (!r.ok) continue;
      const ids = ((await r.json()).esearchresult || {}).idlist || [];
      if (!ids.length) continue;
      const r2 = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=books&id=" + ids.join(",") + "&retmode=json", null, 9000);
      if (!r2.ok) continue;
      const result = (await r2.json()).result || {};
      candidates = ids.map((id) => result[id]).filter((item) => item && item.book === book.ncbi.bookSlug)
        .map((item) => {
          const title = String(item.title || "").toLowerCase();
          const hits = topicWords.filter((w) => title.includes(w)).length;
          const score = hits * 3 + (item.rtype === "chapter" ? 2 : item.rtype === "sec" ? 1 : -3);
          return { item, score, hits };
        })
        .filter((c) => c.hits >= Math.min(2, topicWords.length) && (c.item.chapteraccessionid || c.item.accessionid))
        .sort((a, b) => b.score - a.score);
      if (candidates.length) break;
    }
    if (!candidates.length) return null;
    const { item } = candidates[0];
    const acc = item.chapteraccessionid || item.accessionid;
    const url = "https://www.ncbi.nlm.nih.gov/books/" + acc + "/";
    const page = await fetchWithTimeout(url, null, 10000);
    if (!page.ok) return null;
    const html = await page.text();
    if (/recaptcha|checking your browser|are you a robot/i.test(html)) return null;
    const doc = new DOMParser().parseFromString(html, "text/html");
    doc.querySelectorAll("script,style,nav,header,footer,aside,form,button,.sidebar,.toc,#toc,.breadcrumbs").forEach((el) => el.remove());
    const root = doc.querySelector("main, article, #maincontent, #content, .content, #body, .body") || doc.body;
    if (!root) return null;
    const parts = [...root.querySelectorAll("h1,h2,h3,p,li")]
      .map((el) => el.textContent.replace(/\s+/g, " ").trim())
      .filter((text) => text.length >= 50 && !/^(copyright|disclaimer|references|last update|bookshelf id)/i.test(text));
    const text = [...new Set(parts)].join("\n").slice(0, EXCERPT_MAX_CHARS);
    const lower = text.toLowerCase();
    const relevant = wordHits(topicWords, lower) >= Math.min(2, topicWords.length);
    if (text.length < 800 || !relevant) return null;
    return { text, title: item.title || topic, url, kind: "ncbi", label: "NCBI Bookshelf" };
  } catch { return null; }
}

async function pmcExcerpt(book, section) {
  // PubMed Central full text via E-utilities (CORS *, no key).
  if (!navigator.onLine) return null;
  try {
    const { topic, words } = topicWordsOf(section);
    if (!words.length) return null;
    const field = bookField(book);
    const fieldTerms = FIELD_TERMS[field] || [];
    const fieldQuery = fieldTerms.length ? " AND (" + fieldTerms.slice(0, 6).join(" OR ") + ")" : "";
    const bookTitle = String(book && book.title || "").replace(/"/g, "").trim();
    const queries = [
      ...(bookTitle ? ['"' + bookTitle + '" AND ' + topic + fieldQuery] : []),
      topic + '[Title]' + fieldQuery + ' AND review[Publication Type]',
      topic + fieldQuery + ' AND review[Publication Type]'
    ];
    for (const query of queries) {
      const r = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pmc&term=" + encodeURIComponent(query) + "&retmode=json&retmax=8&sort=relevance", null, 9000);
      if (!r.ok) continue;
      const ids = ((await r.json()).esearchresult || {}).idlist || [];
      if (!ids.length) continue;
      const r2 = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pmc&id=" + ids.join(",") + "&retmode=json", null, 9000);
      if (!r2.ok) continue;
      const result = (await r2.json()).result || {};
      const candidates = ids.map((id) => ({ id, item: result[id] }))
        .filter((c) => c.item && c.item.title && !/\b(mice|mouse|rat|rats|osteopathic|circadian|natural products|in vitro|veterinary|canine|feline|randomi[sz]ed|clinical trial|cohort|case report|cross-sectional|retrospective|prospective study|meta-analysis)\b/i.test(c.item.title))
        .map((c) => ({ ...c, hits: wordHits(words, c.item.title),
          fieldHits: wordHits(fieldTerms, c.item.title),
          bookHits: wordHits(bookTitle.toLowerCase().split(/[^a-z]+/).filter((w) => w.length > 3), c.item.title) }))
        // Specific-field books: the article itself must be in that field.
        // Topic-only matches from another field are rejected, not relabelled.
        .filter((c) => c.hits >= Math.min(2, words.length) && (!fieldTerms.length || c.fieldHits > 0 || c.bookHits >= 2))
        .sort((a, b) => (b.bookHits * 3 + b.fieldHits * 2 + b.hits) - (a.bookHits * 3 + a.fieldHits * 2 + a.hits));
      for (const cand of candidates.slice(0, 3)) {
        const rf = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=pmc&id=" + cand.id, null, 10000);
        if (!rf.ok) continue;
        const xml = await rf.text();
        const doc = new DOMParser().parseFromString(xml, "text/xml");
        const paras = [...doc.querySelectorAll("body p, abstract p")]
          .map((el) => el.textContent.replace(/\s+/g, " ").trim())
          .filter((x) => x.length >= 120);
        const relevant = paras.filter((x) => words.some((w) => x.toLowerCase().includes(w)));
        const text = [...new Set(relevant)].join("\n").slice(0, EXCERPT_MAX_CHARS);
        const fieldOk = !fieldTerms.length || wordHits(fieldTerms, text) > 0 || cand.bookHits >= 2;
        if (text.length >= 800 && fieldOk && wordHits(words, text) >= Math.min(2, words.length)) {
          return { text, title: cand.item.title, url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC" + cand.id + "/", kind: "pmc", label: "PubMed Central" };
        }
      }
    }
    return null;
  } catch { return null; }
}
const OPENSTAX_BOOKS = [
  { repo: "osbooks-anatomy-physiology", collection: "anatomy-and-physiology-2e", title: "Anatomy and Physiology 2e", slug: "anatomy-and-physiology" },
  { repo: "osbooks-microbiology", collection: "microbiology", title: "Microbiology", slug: "microbiology" }
];
const openstaxCollections = {};
async function openstaxExcerpt(book, section) {
  // OpenStax site has no CORS; its CC-licensed source on GitHub
  // (raw.githubusercontent.com, CORS *) is fetchable in-browser.
  if (!navigator.onLine) return null;
  try {
    const { words } = topicWordsOf(section);
    if (!words.length) return null;
    const bookTitle = (book && book.title || "").toLowerCase();
    const field = bookField(book);
    // OpenStax text is used only when this book actually is / belongs to
    // that OpenStax book's field; never as a topic-only substitute.
    const ordered = OPENSTAX_BOOKS.filter((ob) => {
      if (book && book.divisionSource === "toc-openstax") return true;
      if (ob.slug === "microbiology") return field === "microbiology" || /microbiology/.test(bookTitle);
      return field === "anatomy" || /anatomy|physiology/.test(bookTitle);
    });
    for (const ob of ordered) {
      if (!openstaxCollections[ob.repo]) {
        openstaxCollections[ob.repo] = fetchWithTimeout("https://raw.githubusercontent.com/openstax/" + ob.repo + "/main/collections/" + ob.collection + ".collection.xml")
          .then((r) => (r.ok ? r.text() : ""))
          .catch(() => "");
      }
      const xml = await openstaxCollections[ob.repo];
      if (!xml) { delete openstaxCollections[ob.repo]; continue; }
      const chapters = [...xml.matchAll(/<md:title>([^<]+)<\/md:title>\s*<col:content>([\s\S]*?)<\/col:content>/g)]
        .map((m) => ({ title: m[1], modules: [...m[2].matchAll(/document="(m\d+)"/g)].map((x) => x[1]) }))
        .filter((c) => c.modules.length > 1)
        .map((c) => ({ ...c, hits: words.filter((w) => c.title.toLowerCase().includes(w)).length }))
        .filter((c) => c.hits >= Math.min(2, words.length))
        .sort((a, b) => b.hits - a.hits);
      if (!chapters.length) continue;
      const chapter = chapters[0];
      const moduleTexts = await Promise.all(chapter.modules.slice(1, 3).map(async (mod) => {
        try {
          const r = await fetchWithTimeout("https://raw.githubusercontent.com/openstax/" + ob.repo + "/main/modules/" + mod + "/index.cnxml");
          return r.ok ? await r.text() : "";
        } catch { return ""; }
      }));
      const parts = [];
      for (const cnxml of moduleTexts) {
        const paras = [...cnxml.matchAll(/<para[^>]*>([\s\S]*?)<\/para>/g)]
          .map((m) => m[1].replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim())
          .filter((x) => x.length >= 120);
        parts.push(...paras);
      }
      const text = [...new Set(parts)].join("\n").slice(0, EXCERPT_MAX_CHARS);
      if (text.length >= 800) {
        return { text, title: ob.title + ": " + chapter.title, url: "https://openstax.org/books/" + ob.slug, kind: "openstax", label: "OpenStax" };
      }
    }
    return null;
  } catch { return null; }
}
const sourceExcerptCache = new Map();
function storedExcerpt(section, book) {
  const ex = section && section.sourceExcerpt;
  if (ex && ex.bound === 1 && (!book || !ex.field || ex.field === bookField(book)) &&
      ex.text && ex.text.length >= 800 && ["ncbi", "pmc", "openstax"].includes(ex.kind))
    return { text: ex.text, title: ex.title || "", url: ex.url || "", kind: ex.kind,
      label: { ncbi: "NCBI Bookshelf", pmc: "PubMed Central", openstax: "OpenStax" }[ex.kind] };
  return null;
}
function sourceExcerpt(book, section) {
  // A previously found excerpt is saved in the section data, so regeneration
  // (and quiz/cases) reuse the same real source text with no new searching.
  const stored = storedExcerpt(section, book);
  if (stored) return Promise.resolve(stored);
  // Cached per section (in-flight calls share one search), so the summary,
  // quiz and cases reuse the same excerpt instead of searching again.
  // A found excerpt is kept 30 minutes; a miss only 10, so a transient
  // network failure does not block the libraries for the whole session.
  const key = (book && book.id || "") + ":" + section.id;
  const cached = sourceExcerptCache.get(key);
  if (cached && Date.now() - cached.at < (cached.done && !cached.value ? 10 : 30) * 60 * 1000) {
    return cached.promise;
  }
  const entry = { at: Date.now(), done: false, value: null, promise: null };
  entry.promise = (async () => {
    // All three libraries are searched at the same time; the best source
    // wins by priority NCBI > PubMed Central > OpenStax, and a hit from a
    // higher-priority library does not wait for the slower ones. Each
    // search is capped at 12s so one hanging library cannot stall the rest.
    // First hit wins: NCBI chapter pages are usually reCAPTCHA-blocked, so
    // waiting for it in priority order stalled the summary for up to 12s
    // even when PubMed Central/OpenStax had already answered.
    const searches = [
      { exact: true, promise: withDeadline(ncbiChapterExcerpt(book, section), 19000) },
      { exact: true, promise: withDeadline(openstaxExcerpt(book, section), 19000) },
      { exact: false, promise: withDeadline(pmcExcerpt(book, section), 19000) }
    ];
    return await new Promise((resolve) => {
      let pending = searches.length, best = null, graceTimer = null, done = false;
      const finish = (value) => { if (!done) { done = true; clearTimeout(graceTimer); resolve(value); } };
      searches.forEach(({ exact, promise }) => promise.then((hit) => {
        pending -= 1;
        if (hit && exact) { finish(hit); return; }
        if (hit && !best) {
          best = hit;
          // Give exact-book sources a short grace to beat a topic article.
          graceTimer = setTimeout(() => finish(best), 8000);
        }
        if (pending === 0) finish(best);
      }));
    });
  })().then((value) => {
    entry.done = true; entry.value = value;
    if (value && section) {
      section.sourceExcerpt = { text: value.text.slice(0, EXCERPT_MAX_CHARS), title: value.title,
        url: value.url, kind: value.kind, at: Date.now(), bound: 1, field: bookField(book) };
      saveData();
    }
    return value;
  });
  sourceExcerptCache.set(key, entry);
  return entry.promise;
}
function aiQuotaActive() { return Date.now() < aiQuotaUntil; }
function aiQuotaMessage() {
  const mins = Math.max(1, Math.ceil((aiQuotaUntil - Date.now()) / 60000));
  return "Free AI service limit reached. Try again in about " + mins + (mins === 1 ? " minute." : " minutes.");
}
function noteAiQuota(response, bodyText) {
  // Pollinations free quota: 402 (and 429) mean stop asking, not retry harder.
  // The body states the real reset ("in 22 hours"); honour it instead of
  // promising a retry in one minute all day.
  let waitMs = 60000;
  try {
    const retryAfter = parseInt(response.headers.get("retry-after") || "", 10);
    if (Number.isFinite(retryAfter) && retryAfter > 0) waitMs = retryAfter * 1000;
  } catch {}
  const hours = String(bodyText || "").match(/in\s+(\d+(?:\.\d+)?)\s*hours?/i);
  if (hours) waitMs = Math.max(waitMs, parseFloat(hours[1]) * 60 * 60 * 1000);
  aiQuotaUntil = Math.max(aiQuotaUntil, Date.now() + Math.min(waitMs, 24 * 60 * 60 * 1000));
}
function isAiQuotaText(text) {
  return /free limit reached|FREE_LIMIT|limit reached.*replies a day/i.test(String(text || ""));
}
async function aiTextInner(prompt, options) {
  const opts = options || {};
  if (aiQuotaActive()) return "";
  const attempts = opts.attempts || 2;
  const timeoutMs = opts.timeoutMs || 45000;
  const backoffMs = opts.backoffMs == null ? 3000 : opts.backoffMs;
  let quotaResponse = null, quotaBody = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const r = await fetchWithTimeout("https://text.pollinations.ai/openai", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "openai-fast", messages: [{ role: "user", content: prompt }] })
      }, timeoutMs);
      if (r.status === 402 || r.status === 429) {
        quotaResponse = r;
        quotaBody = await r.text().catch(() => "");
        break; // try the GET route below before giving up for the day
      }
      if (r.ok) {
        const d = await r.json();
        const text = d && d.choices && d.choices[0] && d.choices[0].message ? d.choices[0].message.content : "";
        if (text && !isAiQuotaText(text)) return text;
        if (isAiQuotaText(text)) { quotaResponse = r; quotaBody = text; break; }
      }
    } catch {}
    if (attempt < attempts - 1) await new Promise((res) => setTimeout(res, backoffMs * (attempt + 1)));
  }
  if (opts.getFallback !== false) {
    try {
      // GET fallback: keep the instructions (head) and the format reminder
      // (tail); trim the middle (source excerpt), never the instructions.
      // A quota answer arrives as plain text with HTTP 200: detect it,
      // never accept it as generated content.
      const trimmed = prompt.length > 6000 ? prompt.slice(0, 4000) + "\n...\n" + prompt.slice(-1800) : prompt;
      const r = await fetchWithTimeout("https://text.pollinations.ai/" + encodeURIComponent(trimmed) + "?model=openai-fast", null, 30000);
      const text = await r.text().catch(() => "");
      if (r.ok && text && !isAiQuotaText(text)) return text;
      if (isAiQuotaText(text) || r.status === 402 || r.status === 429) { quotaResponse = r; quotaBody = text; }
    } catch {}
  }
  if (quotaResponse) noteAiQuota(quotaResponse, quotaBody);
  return "";
}
function aiText(prompt, options) {
  // Serialize every AI call. Parallel requests to the free service are what
  // triggered the 402 rate-limit stalls; one at a time is faster in practice.
  const run = () => aiTextInner(prompt, options);
  const result = aiChain.then(run, run);
  aiChain = result.catch(() => {});
  return result;
}

// Hassan's format: the summary IS the book text itself, mixed Arabic+English.
// Each source paragraph becomes one numbered point: Arabic translation on the
// first line, the English original on the second line. Translation uses the
// free Google endpoint (MyMemory fallback), NOT Pollinations, so it does not
// consume the AI quota. AI generation is only for sections with no source text.
function sourceParagraphs(text) {
  let paras = String(text || "").split(/\n+/).map((x) => x.replace(/\s+/g, " ").trim())
    .filter((x) => x.length >= 80);
  if (paras.length < 6) {
    // Excerpt arrived as one block: chunk it into ~450-char paragraph groups
    // at sentence boundaries so each point stays readable and translatable.
    const sentences = String(text || "").replace(/\s+/g, " ").match(/[^.!?]+[.!?]+/g) || [];
    paras = [];
    let current = "";
    for (const sentence of sentences) {
      if (current && (current + sentence).length > 450) { paras.push(current.trim()); current = ""; }
      current += sentence;
    }
    if (current.trim().length >= 80) paras.push(current.trim());
  }
  return paras.slice(0, 16).map((para) => {
    if (para.length <= 800) return para;
    const cut = para.slice(0, 800);
    const lastEnd = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    return (lastEnd > 300 ? cut.slice(0, lastEnd + 1) : cut).trim();
  });
}
async function translateEnAr(text) {
  if (!text || !navigator.onLine) return "";
  try {
    const r = await fetchWithTimeout("https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ar&dt=t&q=" +
      encodeURIComponent(text), null, 15000);
    if (r.ok) {
      const d = await r.json();
      const ar = (d && d[0] ? d[0].map((part) => part[0] || "").join("") : "").trim();
      if (ar && /[\u0600-\u06FF]/.test(ar)) return ar;
    }
  } catch {}
  try {
    // MyMemory rejects long queries; send it in <=450-char sentence chunks.
    const chunks = [];
    let current = "";
    for (const sentence of (text.match(/[^.!?]+[.!?]+/g) || [text])) {
      if (current && (current + sentence).length > 450) { chunks.push(current); current = ""; }
      current += sentence;
    }
    if (current) chunks.push(current);
    const parts = [];
    for (const chunk of chunks) {
      const r = await fetchWithTimeout("https://api.mymemory.translated.net/get?q=" +
        encodeURIComponent(chunk.trim()) + "&langpair=en|ar", null, 15000);
      if (!r.ok) return "";
      const d = await r.json();
      const ar = (d && d.responseData && d.responseData.translatedText || "").trim();
      if (!ar || ar.startsWith("MYMEMORY WARNING") || !/[\u0600-\u06FF]/.test(ar)) return "";
      parts.push(ar);
    }
    return parts.join(" ").trim();
  } catch { return ""; }
}
async function translatePointsEnAr(englishPoints) {
  // Translate through a small pool; one retry per point, because a single
  // rate-limited translation must not sink the whole summary.
  const translated = new Array(englishPoints.length).fill("");
  let next = 0;
  async function worker() {
    while (next < englishPoints.length) {
      const i = next++;
      translated[i] = await translateEnAr(englishPoints[i]);
      if (!translated[i]) {
        await new Promise((res) => setTimeout(res, 1500));
        translated[i] = await translateEnAr(englishPoints[i]);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, englishPoints.length) }, worker));
  return translated;
}
async function sourceTextSummary(source, book, section) {
  let paras = sourceParagraphs(source.text);
  if (paras.length < 3) return null;
  // Keep only paragraphs actually about this section. A topic article whose
  // paragraphs drift off-section is rejected, not presented as book text.
  if (book && section) {
    const { expanded } = topicWordsOf(section);
    const relevant = paras.filter((p) => expanded.some((w) => p.toLowerCase().includes(w)));
    if (relevant.length >= 5) paras = relevant;
    else if (source.kind === "pmc") return null;
  }
  const translated = await translatePointsEnAr(paras);
  const points = [];
  paras.forEach((en, i) => {
    const ar = translated[i];
    if (ar && ar.toLowerCase() !== en.toLowerCase()) points.push({ ar, en });
  });
  // Need most paragraphs translated, otherwise this is not the mixed
  // book-text summary Hassan asked for; caller falls back to AI summary.
  if (points.length < 5 || points.length < Math.ceil(paras.length * 0.75)) return null;
  const summary = points.map((point, i) =>
    (i + 1) + ") " + point.ar + "\n" + point.en).join("\n\n");
  const check = validateSummaryText(summary, 5);
  if (!check.ok) return null;
  if (book && section && !summaryRelevant(book, section, summary)) return null;
  // Key Points: highest-value sentences (diagnosis/treatment/risk/dose...),
  // bilingual, not just the first sentence of the first paragraphs.
  const keyWords = /treatment|diagnos|management|risk|cause|symptom|sign|investigation|complication|prevention|dose|important|must|avoid|علاج|تشخيص|خطر|سبب|عرض|علامة|فحص|مضاعفات|وقاية|جرعة|مهم|يجب|تجنب/i;
  const scored = points.map((point, index) => {
    const arFirst = point.ar.split(/(?<=[.!؟])\s+/)[0].trim();
    const enFirst = point.en.split(/(?<=[.!?])\s+/)[0].trim();
    const score = (keyWords.test(point.en) ? 2 : 0) + (keyWords.test(point.ar) ? 2 : 0) +
      (/\d/.test(point.en) ? 1 : 0);
    return { index, score, arFirst, enFirst };
  }).sort((a, b) => b.score - a.score || a.index - b.index).slice(0, 6)
    .sort((a, b) => a.index - b.index);
  const examPoints = scored.map(({ arFirst, enFirst }) =>
    "• " + (arFirst.length > 200 ? arFirst.slice(0, 200).trim() + "…" : arFirst) +
    (enFirst ? "\n" + (enFirst.length > 200 ? enFirst.slice(0, 200).trim() + "…" : enFirst) : "")).join("\n");
  return { summary: check.clean, examPoints, source: source.kind, bookText: true,
    sourceTitle: source.title, sourceUrl: source.url };
}

const lateBookTextJobs = new Set();
function scheduleLateBookText(book, section, search) {
  const key = book.id + ":" + section.id;
  if (lateBookTextJobs.has(key)) return;
  lateBookTextJobs.add(key);
  Promise.resolve(search).then(async (source) => {
    try {
      if (!source || section.summaryBookText) return;
      const fromBook = await sourceTextSummary(source, book, section);
      if (!fromBook || section.summaryBookText) return;
      section.summary = fromBook.summary;
      section.examPoints = fromBook.examPoints;
      section.summaryVersion = SUMMARY_VERSION;
      section.summarySource = fromBook.source;
      section.summaryBookText = true;
      section.summarySourceTitle = fromBook.sourceTitle;
      section.summarySourceUrl = fromBook.sourceUrl;
      delete section.summaryFailedAt;
      saveData();
      if (view.name === "section" && view.bookId === book.id && view.sectionId === section.id) {
        toast("Summary ready."); render();
      }
    } catch {} finally { lateBookTextJobs.delete(key); }
  }).catch(() => lateBookTextJobs.delete(key));
}
async function aiGenerateLongSummary(book, section) {
  if (!navigator.onLine) return null;
  // Repair a missing/Arabic English title first: a wrong English title
  // poisons library search, relevance checks and the generation prompt.
  if (!section.titleEn || /[\u0600-\u06FF]/.test(section.titleEn))
    section.titleEn = SECTION_EN[section.title] || await translateArEn(section.title) || section.titleEn || "";
  // A stored bound excerpt returns instantly with no searching.
  const search = sourceExcerpt(book, section);
  // Buttons never block on this job, so the background summary can afford
  // to wait for real library text: PMC search alone measured ~4.9s, plus
  // summary/full-text steps. Wait up to 20s before AI fallback; if text
  // still arrives later, rebuild from it instead of keeping the AI summary.
  let source = await withDeadline(search, 20000);
  if (!source) scheduleLateBookText(book, section, search);
  // Book text found: summary = that text, Arabic translation + English
  // original mixed paragraph by paragraph. No AI quota is used. Only if
  // translation fails do we fall through to the AI-written summary below.
  if (source) {
    const fromBook = await sourceTextSummary(source, book, section);
    if (fromBook) return fromBook;
  }
  if (aiQuotaActive()) return null;
  const titleEn = section.titleEn || "";
  const field = bookField(book);
  // ONE call, not parallel batches (parallel requests trigger 402). The
  // model writes ENGLISH ONLY: asked for Arabic+English it returned mostly
  // English lines, Arabic validation failed, and the local template stayed
  // as the "summary". Arabic is added afterwards by translation, exactly
  // like book text, so every point is Arabic line 1 / English line 2.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (aiQuotaActive()) return null;
    if (attempt) await new Promise((res) => setTimeout(res, 3000));
    const prompt =
      "Write a detailed study summary in ENGLISH ONLY for one section of one book.\n" +
      "Book: \"" + book.title + "\". Section: \"" + (titleEn || section.title) + "\".\n" +
      FIELD_FOCUS[field] + "\n" +
      "Cover about 80% of what this section contains in this book, in a logical study order. " +
      "Exactly 24 numbered points. Each point: \"1) Title: one or two complete sentences, 25-45 words, specific facts, names, values and distinctions, no vague filler.\" " +
      "Blank line between points. No markdown, headings or introduction. " +
      "After point 24 add 'Key Points:' then 6 bullet lines starting with '- '.\n" +
      (attempt ? "IMPORTANT: the previous answer was rejected as off-topic or incomplete. Every point must be about \"" + (titleEn || section.title) + "\" in \"" + book.title + "\", all 24 points, finish every sentence.\n" : "") +
      (source
        ? "Base the content on this text:\n" + source.text.slice(0, 2500) + "\n"
        : "Use accurate knowledge of this section in this book and field. Do not claim to quote the book.\n") +
      "REMINDER: English only, 24 numbered points about \"" + (titleEn || section.title) + "\", then Key Points.";
    const raw = await aiText(prompt, { attempts: 1, timeoutMs: 45000 });
    const { body, keyPoints } = extractKeyPoints(stripMarkdown(raw));
    const englishPoints = parseNumberedPoints(body);
    if (englishPoints.length < 20) continue;
    const englishText = englishPoints.join("\n");
    if (!summaryRelevant(book, section, englishText)) continue;
    const translated = await translatePointsEnAr(englishPoints);
    const points = [];
    englishPoints.forEach((en, i) => {
      const ar = translated[i];
      if (ar && /[\u0600-\u06FF]/.test(ar)) points.push({ ar, en });
    });
    if (points.length < 20) continue;
    const summary = points.map((point, i) =>
      (i + 1) + ") " + point.ar + "\n" + point.en).join("\n\n");
    const check = validateSummaryText(summary, 20);
    if (!check.ok || !summaryRelevant(book, section, summary)) continue;
    const englishBullets = keyPoints.split("\n").map((line) => line.replace(/^[-•]\s*/, "").trim()).filter(Boolean).slice(0, 6);
    let examPoints = "";
    if (englishBullets.length >= 3) {
      const arBullets = await translatePointsEnAr(englishBullets);
      examPoints = englishBullets.map((en, i) =>
        "• " + (arBullets[i] || en) + (arBullets[i] ? "\n" + en : "")).join("\n");
    } else {
      examPoints = points.slice(0, 6).map((point) =>
        "• " + point.ar.split(/(?<=[.!؟])\s+/)[0] + "\n" + point.en.split(/(?<=[.!?])\s+/)[0]).join("\n");
    }
    return {
      summary: check.clean,
      examPoints,
      bookText: false,
      source: source ? source.kind : "ai",
      sourceTitle: source ? source.title : "",
      sourceUrl: source ? source.url : ""
    };
  }
  return null;
}
function parseNumberedPoints(text) {
  const parts = String(text || "").split(/\n(?=\s*\d+\s*[).]\s)/);
  const points = [];
  for (const part of parts) {
    const clean = part.replace(/^\s*\d+\s*[).]\s*/, "").replace(/\s+/g, " ").trim();
    if (clean.length >= 40 && /[A-Za-z]/.test(clean)) points.push(clean);
  }
  return points.slice(0, 24);
}
function summaryReady(section) {
  return !!(section && section.summary && section.summaryVersion >= SUMMARY_VERSION &&
    section.summarySource !== "local");
}
function ensureSectionSummary(book, section) {
  // Never fill the section with the local keyword/generic template: it was
  // shown in the PDF immediately, before the real summary finished, so
  // Hassan studied the wrong text. A section has a correct summary or it
  // is honestly not ready yet.
  delete section._summaryLoading;
  if (section.longSummary) {
    if (!section.summary || section.summary.length < section.longSummary.length) section.summary = section.longSummary;
    delete section.longSummary;
    if (!section.summaryVersion || section.summaryVersion < SUMMARY_VERSION) {
      section.summaryVersion = 1; section.summaryBookText = false;
      section.summarySource = section.summarySource || "ai";
    }
  }
  if (section.summarySource === "local" ||
      (section.summary && section.summary.includes("شرح مختلط عربي وإنجليزي"))) {
    section.summary = "";
    section.examPoints = "";
    section.summaryVersion = 1;
    section.summaryBookText = false;
    saveData();
  } else if (section.summary && !section.summaryVersion) {
    section.summaryVersion = 1;
    section.summarySource = section.summarySource || "ai";
  }
}
function startSummaryJob(book, section, force) {
  const key = book.id + ":" + section.id;
  if (summaryJobs.has(key)) return summaryJobs.get(key);
  if (!navigator.onLine) return null;
  if (!force && summaryReady(section)) return null;
  if (!force && section.summaryFailedAt && Date.now() - section.summaryFailedAt < 2 * 60 * 1000) return null;
  const job = (async () => {
    try {
      const result = await aiGenerateLongSummary(book, section);
      if (result && !(section.summaryBookText && section.summaryVersion >= SUMMARY_VERSION && !result.bookText)) {
        section.summary = result.summary;
        section.examPoints = result.examPoints;
        section.summaryVersion = SUMMARY_VERSION;
        section.summarySource = result.source;
        section.summaryBookText = !!result.bookText;
        section.summarySourceTitle = result.sourceTitle;
        section.summarySourceUrl = result.sourceUrl;
        delete section.summaryFailedAt;
        delete section.longSummary;
        saveData();
        if (view.name === "section" && view.sectionId === section.id)
          toast("Summary ready.");
      } else {
        section.summaryFailedAt = Date.now();
        saveData();
        if (view.name === "section" && view.sectionId === section.id)
          toast(aiQuotaActive() ? aiQuotaMessage() : "Could not prepare the summary now. Try again.");
      }
    } catch {
      section.summaryFailedAt = Date.now();
      saveData();
    } finally {
      summaryJobs.delete(key);
      if (view.name === "section" && view.bookId === book.id && view.sectionId === section.id) render();
    }
    return summaryReady(section);
  })();
  summaryJobs.set(key, job);
  return job;
}
async function waitForSummary(book, section, maxWaitMs) {
  // Returns true only when a correct, current summary exists. PDF, quiz and
  // cases wait for it (explicit tap = force, ignoring the failure cooldown)
  // instead of silently using a local template or an old wrong summary.
  // Offline, a previously prepared correct summary still opens.
  ensureSectionSummary(book, section);
  if (summaryReady(section)) return true;
  if (!navigator.onLine) {
    // Old AI/book-text summary (not the local template) stays readable offline.
    return !!(section.summary && section.summarySource && section.summarySource !== "local");
  }
  const startedAt = Date.now();
  const job = startSummaryJob(book, section, true);
  if (job) {
    toast("Preparing summary...");
    await withDeadline(job, maxWaitMs || 150000);
  }
  if (!summaryReady(section) && !aiQuotaActive() && navigator.onLine && Date.now() - startedAt < 60000) {
    // One immediate second chance: transient library/translation failures
    // must not leave Hassan without a summary to study.
    const retry = startSummaryJob(book, section, true);
    if (retry) await withDeadline(retry, maxWaitMs || 150000);
  }
  return summaryReady(section);
}
function summaryNotReadyToast() {
  toast(!navigator.onLine
    ? "Connect to the internet to prepare the summary."
    : aiQuotaActive() ? aiQuotaMessage()
    : "Could not prepare the summary now. Try again.");
}
async function aiGenerateFromSummary(section, kind, book, options = {}) {
  if (!navigator.onLine || !section.summary) return null;
  const count = options.count || (kind === "quiz" ? 20 : 10);
  const prompt = kind === "quiz"
    ? `From this medical section summary, write ${count} most important above-average MCQ questions with similar plausible options. Arabic first line, English second line for question, options and explanation. Return ONLY a JSON array of ${count} objects: {"text":"Arabic\nEnglish","options":[4 strings Arabic\nEnglish],"answer":0,"explanation":"Arabic\nEnglish"}. Summary:\n` + section.summary.slice(0, 10000)
    : `From this medical section summary, write ${count} most famous clinical cases that belong ONLY to this exact section topic and no other system/section, never repeating any case already used or used in any other section at above-average level with rich detailed analysis: presentation, examination findings, investigations with values, differential diagnosis reasoning, diagnosis explanation, and detailed management. Make story, diagnosis and treatment each detailed multi-sentence analysis. Arabic first line, English second line. Return ONLY a JSON array of ${count} objects: {"title":"Arabic\nEnglish","story":"Arabic\nEnglish","diagnosis":"Arabic\nEnglish","treatment":"Arabic\nEnglish"}. Summary:\n` + section.summary.slice(0, 10000);
  const excludeTitles = options.excludeTitles || [];
  const exclude = excludeTitles.length
    ? "\nDo NOT repeat these existing " + (kind === "cases" ? "cases" : "questions") + ": " + excludeTitles.slice(0, 80).join(" | ") : "";
  try {
    const text = await aiText(prompt + exclude, { attempts: 2, timeoutMs: 45000 });
    const match = String(text).match(/\[[\s\S]*\]/);
    if (!match) return null;
    const arr = JSON.parse(match[0]);
    return Array.isArray(arr) && arr.length ? arr : null;
  } catch { return null; }
}
const GENERIC_CASE_TITLES = ["حمى وألم", "دوخة وإغماء", "ألم بطن حاد"];
function normKey(value) { return String(value || "").trim().toLowerCase().replace(/\s+/g, " "); }
function allCaseTitles() {
  const titles = new Set();
  (userData.books || []).forEach((b) => (b.sections || []).forEach((sec) =>
    (sec.cases || []).forEach((c) => { titles.add(normKey(c.title)); if (c.titleEn) titles.add(normKey(c.titleEn)); })));
  return titles;
}
function normalizeAiCases(arr, takenTitles) {
  const out = [];
  for (const c of arr || []) {
    const t = splitArEn(c.title), st = splitArEn(c.story), d = splitArEn(c.diagnosis), tr = splitArEn(c.treatment);
    if (!t.ar || !st.ar || !d.ar || !tr.ar) continue;
    if (GENERIC_CASE_TITLES.includes(t.ar)) continue;
    const key = normKey(t.ar), keyEn = normKey(t.en);
    if (takenTitles.has(key) || (keyEn && takenTitles.has(keyEn))) continue;
    takenTitles.add(key); if (keyEn) takenTitles.add(keyEn);
    out.push({ id: uid(), title: t.ar, titleEn: t.en, story: st.ar, storyEn: st.en,
      diagnosis: d.ar, diagnosisEn: d.en, treatment: tr.ar, treatmentEn: tr.en });
  }
  return out;
}
function normalizeAiQuestions(arr, usedTexts) {
  const taken = new Set((usedTexts || []).map(normKey));
  const out = [];
  for (const q of arr || []) {
    const t = splitArEn(q.text), e = splitArEn(q.explanation);
    const opts = (Array.isArray(q.options) ? q.options : []).map(splitArEn);
    const answer = q.answer;
    if (!t.ar || !/[A-Za-z]/.test(t.en)) continue;
    if (!e.ar || !/[A-Za-z]/.test(e.en)) continue;
    if (opts.length !== 4) continue;
    if (opts.some((o) => !o.ar || !/[A-Za-z]/.test(o.en))) continue;
    if (new Set(opts.map((o) => normKey(o.ar))).size !== 4) continue;
    if (!Number.isInteger(answer) || answer < 0 || answer > 3) continue;
    const key = normKey(t.ar);
    if (taken.has(key)) continue;
    taken.add(key);
    out.push({ text: t.ar, textEn: t.en, options: opts.map((o) => o.ar),
      optionsEn: opts.map((o) => o.en), answer, explanation: e.ar, explanationEn: e.en });
  }
  return out;
}
function bilingualLine(ar, en) {
  return `${escapeHtml(ar || "")}${en ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(en)}</span>` : ""}`;
}
function splitArEn(value) {
  const parts = String(value || "").split("\n").map((x) => x.trim()).filter(Boolean);
  return { ar: parts[0] || "", en: parts.slice(1).join(" ") };
}
async function translateArEn(text) {
  if (!text || !navigator.onLine) return "";
  try {
    const r = await fetch("https://translate.googleapis.com/translate_a/single?client=gtx&sl=ar&tl=en&dt=t&q=" + encodeURIComponent(text));
    const d = await r.json();
    return (d && d[0] ? d[0].map((part) => part[0] || "").join("") : "").trim();
  } catch { return ""; }
}
/* Batched rendering for translation enrichment: many small translations
   finishing one by one must not each re-render the whole page (lag).
   Renders are coalesced to at most one every 300ms, and translation
   requests run through a small pool instead of ~100 at once. */
let scheduledRenderTimer = null;
function scheduleRender() {
  if (scheduledRenderTimer) return;
  scheduledRenderTimer = setTimeout(() => {
    scheduledRenderTimer = null;
    render();
  }, 300);
}
async function runTranslationJobs(jobs) {
  let next = 0;
  async function worker() {
    while (next < jobs.length) {
      const job = jobs[next++];
      try { await job(); } catch { /* translation is best-effort */ }
      scheduleRender();
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, jobs.length) }, worker));
}
async function addEnglishToQuiz() {
  if (!quizState) return;
  const jobs = [];
  quizState.questions.forEach((q) => {
    if (!q.textEn) jobs.push(async () => { q.textEn = await translateArEn(q.text); });
    if (!q.optionsEn || q.optionsEn.some((v) => !v)) {
      q.optionsEn = q.optionsEn || [];
      q.options.forEach((o, i) => {
        if (!q.optionsEn[i]) jobs.push(async () => { q.optionsEn[i] = await translateArEn(o); });
      });
    }
    if (!q.explanationEn && q.explanation) jobs.push(async () => { q.explanationEn = await translateArEn(q.explanation); });
  });
  await runTranslationJobs(jobs);
  persistQuiz();
  render();
}
async function addEnglishToCases(cases) {
  const jobs = [];
  cases.forEach((c) => {
    if (!c.titleEn) jobs.push(async () => { c.titleEn = await translateArEn(c.title); });
    if (!c.storyEn) jobs.push(async () => { c.storyEn = await translateArEn(c.story); });
    if (!c.diagnosisEn && c.diagnosis) jobs.push(async () => { c.diagnosisEn = await translateArEn(c.diagnosis); });
    if (!c.treatmentEn && c.treatment) jobs.push(async () => { c.treatmentEn = await translateArEn(c.treatment); });
  });
  await runTranslationJobs(jobs);
  saveData(); render();
}
async function addTermAuto() {
  const en = $("#add-term-en").value.trim();
  if (!en) { toast("Enter the term in English."); return; }
  if (allTerms().some((term) => term.en.toLowerCase() === en.toLowerCase())) {
    toast("المصطلح موجود بالفعل"); return;
  }
  if (!navigator.onLine) { toast("Internet is required to translate the term."); return; }
  toast("Translating the term...");
  let ar = "";
  try {
    const response = await fetch("https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ar&dt=t&q=" +
      encodeURIComponent(en));
    const data = await response.json();
    ar = (data && data[0] ? data[0].map((part) => part[0] || "").join("") : "").trim();
  } catch { ar = ""; }
  if (!ar) {
    try {
      const response = await fetch("https://api.mymemory.translated.net/get?q=" +
        encodeURIComponent(en) + "&langpair=en|ar");
      const data = await response.json();
      const text = (data && data.responseData && data.responseData.translatedText || "").trim();
      if (text && !text.startsWith("MYMEMORY WARNING")) ar = text;
    } catch { /* الترجمة فشلت */ }
  }
  if (!ar || ar.toLowerCase() === en.toLowerCase()) { toast("Could not translate it. Please try again."); return; }
  userData.customTerms.unshift({
    id: `custom:${uid()}`, en, ar,
    category: ($("#add-term-category") ? $("#add-term-category").value : termCategoryFor(en)),
    definition: "", example: "", custom: true
  });
  termState.addOpen = false;
  saveData(); render(); toast("Term added.");
}


const SECTION_EN = {
  "الطريقة السريرية": "Clinical Method", "القلب و الأوعية": "Cardiology", "الجهاز التنفسي": "Respiratory system",
  "الجهاز الهضمي": "Digestive system", "الكبد": "Hepatology", "الكلى و المسالك": "Nephrology and Urology",
  "الغدد و السكري": "Endocrinology and Diabetes", "الجهاز العصبي": "Nervous system", "الأمراض المعدية": "Infectious Diseases",
  "الدم": "Haematology", "الأورام و الطب التلطيفي": "Oncology and Palliative Care", "الروماتيزم و المناعة": "Rheumatology and Immunology",
  "الجلدية": "Dermatology", "الطب النفسي": "Psychiatry", "العيون": "Ophthalmology", "الأنف و الأذن و الحنجرة": "ENT",
  "طب المسنين": "Geriatric Medicine", "الطوارئ و العناية المركزة": "Emergency and Critical Care", "الجراحة": "Surgery",
  "النساء و التوليد": "Obstetrics and Gynaecology", "الأطفال": "Paediatrics", "التغذية و الأدوية": "Nutrition and Drugs",
  "الخلية و النقل عبر الغشاء": "Cell and Membrane Transport", "العضلات": "Muscle", "الكلى و سوائل الجسم": "Kidneys and Body Fluids",
  "الدم و المناعة": "Blood and Immunity", "الاستقلاب و التغذية": "Metabolism and Nutrition", "الغدد الصماء": "Endocrine System",
  "الجهاز التناسلي": "Reproductive system", "الحواس الخاصة": "Special Senses", "فسيولوجيا الرياضة و الطيران": "Sports and Aviation Physiology",
  "مقدمة و طب وقائي": "Introduction and Preventive Medicine", "الجهاز الهضمي و الكبد": "Digestive system and liver",
  "الدم و الأورام": "Haematology and Oncology", "الجلد و الحساسية": "Dermatology and Allergy",
  "إصابة الخلية و الالتهاب و الإصلاح": "Cell Injury, Inflammation and Repair", "اضطرابات الدورة الدموية": "Circulatory Disorders",
  "الوراثة و المناعة": "Genetics and Immunity", "الأورام": "Neoplasia", "الجهاز الهضمي و الكبد و البنكرياس": "Digestive system, liver and pancreas",
  "الجهاز التناسلي و الثدي": "Reproductive system and breast", "الجلد و العظام و العضلات": "Skin, Bones and Muscles",
  "الجهاز العصبي و العين": "Nervous system and eye", "الرأس و الرقبة": "Head and Neck", "الظهر و العمود الفقري": "Back and Spine",
  "الصدر": "Thorax", "البطن": "Abdomen", "الحوض و العجان": "Pelvis and Perineum", "الطرف العلوي": "Upper Limb", "الطرف السفلي": "Lower Limb",
  "مبادئ علم الأدوية": "Principles of Pharmacology", "الجهاز العصبي الذاتي": "Autonomic nervous system",
  "القلب و الأوعية و الكلى": "Cardiovascular and Renal Drugs", "الجهاز العصبي المركزي": "Central nervous system",
  "الهرمونات و السكري": "Hormones and Diabetes", "مضادات الميكروبات": "Antimicrobials",
  "أدوية السرطان و المناعة": "Cancer and Immune Drugs", "الجهاز الهضمي و التنفسي و الدم": "Digestive system, respiratory system and blood",
  "السموم": "Toxicology", "الكيمياء الحيوية": "Biochemistry", "المناعة": "Immunology", "الميكروبيولوجي": "Microbiology",
  "الباثولوجي": "Pathology", "الفارماكولوجي": "Pharmacology", "الصحة العامة": "Public Health",
  "الجهاز العضلي الهيكلي": "Musculoskeletal system", "الجهاز العصبي و الطب النفسي": "Nervous system and psychiatry",
  "الكلى": "Renal System", "الأحماض الأمينية و البروتينات": "Amino Acids and Proteins", "الإنزيمات": "Enzymes",
  "الكربوهيدرات": "Carbohydrates", "الدهون": "Lipids", "الأحماض النووية و تصنيع البروتين": "Nucleic Acids and Protein Synthesis",
  "الفيتامينات و الهرمونات": "Vitamins and Hormones", "التغذية و البيولوجيا الجزيئية": "Nutrition and Molecular Biology",
  "البكتيريا": "Bacteria", "الفيروسات": "Viruses", "الفطريات": "Fungi", "الطفيليات": "Parasites",
  "مضادات الميكروبات و التطعيمات": "Antimicrobials and Vaccines", "مبادئ الجراحة و السوائل و الصدمة": "Surgical Principles, Fluids and Shock",
  "الجروح و العدوى و الحروق": "Wounds, Infection and Burns", "الرأس و الرقبة و الثدي و الغدد": "Head, Neck, Breast and Endocrine",
  "الصدر و القلب و الأوعية": "Chest, Heart and Vessels", "البطن و الجهاز الهضمي": "Abdomen and digestive system",
  "الكبد و المرارة و البنكرياس": "Liver, Gallbladder and Pancreas", "المسالك و الأطفال": "Urology and Paediatric Surgery",
  "الإصابات و الطوارئ": "Trauma and Emergency", "الأورام و زراعة الأعضاء": "Tumours and Transplantation",
  "النمو و التطور و التغذية": "Growth, Development and Nutrition", "حديثي الولادة": "Neonatology",
  "الأمراض المعدية و التطعيمات": "Infections and Vaccination", "الجهاز التنفسي و القلب": "Respiratory system and heart",
  "الجهاز الهضمي و الكلى": "Digestive system and kidneys", "الدم و الغدد": "Haematology and Endocrinology",
  "المناعة و الحساسية": "Immunology and Allergy", "الوراثة و الطوارئ": "Genetics and Emergency",
  "الحمل الطبيعي و رعايته": "Normal Pregnancy and Antenatal Care", "الولادة": "Labour and Delivery",
  "مضاعفات الحمل": "Pregnancy Complications", "أمراض النساء": "Gynaecological Disorders",
  "الأورام النسائية": "Gynaecological Oncology", "العقم و الخصوبة و تنظيم الأسرة": "Infertility, Fertility and Contraception",
  "مقدمة": "Introduction", "العضلات و العظام": "Muscles and Bones", "العيون و الأنف و الأذن و الحنجرة": "Eyes and ENT",
  "الجراحة و الطوارئ": "Surgery and Emergency", "الروماتيزم": "Rheumatology", "التغذية و الوراثة": "Nutrition and Genetics"
};
function sectionTitleHtml(title, titleEn) {
  const en = titleEn || SECTION_EN[title];
  return escapeHtml(title) + (en ? ` <span dir="ltr" style="display:block;text-align:left">${escapeHtml(en)}</span>` : "");
}

/* Real table of contents from free sources, before any AI division.
   Each book is divided by its OWN contents: pharmacy, specialty and
   human-medicine books each keep their own division. No general
   template is ever applied. Sources that fail or have no TOC simply
   return null and the next source (then AI) is tried. */
function cleanTocTitles(titles) {
  const skip = /^(preface|foreword|contents|table of contents|index|references|bibliography|acknowledg\w*|about the authors?|copyright|dedication|glossary|answer key|list of (figures|tables|abbreviations))$/i;
  const seen = new Set(); const out = [];
  for (let t of titles || []) {
    t = String(t && t.title ? t.title : t || "").replace(/\s+/g, " ").trim()
      .replace(/^(chapter|part|unit|section)\s+\d+\s*[:.\-]?\s*/i, "")
      .replace(/^\d+\s*[.)]\s*/, "").replace(/\s+\d+$/, "").trim();
    if (!t || t.length < 3 || t.length > 90 || skip.test(t)) continue;
    const key = t.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key); out.push(t);
    if (out.length >= 60) break;
  }
  return out.length >= 3 ? out : null;
}
async function tocToSections(titles, kind) {
  const clean = cleanTocTitles(titles);
  if (!clean) return null;
  const sections = new Array(clean.length);
  let next = 0;
  async function worker() {
    while (next < clean.length) {
      const i = next++; const en = clean[i];
      const ar = /[\u0600-\u06FF]/.test(en) ? en : (await translateEnAr(en)) || en;
      sections[i] = { ar, en: /[\u0600-\u06FF]/.test(en) ? (SECTION_EN[en] || en) : en };
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, clean.length) }, worker));
  return { sections, kind };
}
async function openstaxToc(title) {
  const t = title.toLowerCase();
  const match = OPENSTAX_BOOKS.find((ob) =>
    t.includes(ob.slug.replace(/-/g, " ")) ||
    (ob.slug === "anatomy-and-physiology" && /anatomy|physiology/.test(t)) ||
    (ob.slug === "microbiology" && /microbiology/.test(t)));
  if (!match) return null;
  try {
    if (!openstaxCollections[match.repo]) {
      openstaxCollections[match.repo] = fetchWithTimeout("https://raw.githubusercontent.com/openstax/" + match.repo + "/main/collections/" + match.collection + ".collection.xml")
        .then((r) => (r.ok ? r.text() : "")).catch(() => "");
    }
    const xml = await openstaxCollections[match.repo];
    if (!xml) return null;
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    // Collection XML is namespaced (col:subcollection, md:title), so
    // plain querySelector("title") would not match; use local names.
    const titleOf = (el) => { const n = el.getElementsByTagNameNS("*", "title")[0]; return n ? n.textContent.trim() : ""; };
    // Top-level subcollections are the book's own units/main sections.
    const root = doc.getElementsByTagNameNS("*", "content")[0];
    let titles = root ? [...root.children].filter((el) => el.localName === "subcollection").map(titleOf) : [];
    if (cleanTocTitles(titles) && titles.length <= 30) return tocToSections(titles, "toc-openstax");
    // Otherwise the chapter titles themselves.
    titles = [...doc.getElementsByTagNameNS("*", "subcollection")].map(titleOf)
      .filter((x) => x && x.toLowerCase() !== match.title.toLowerCase());
    return tocToSections(titles, "toc-openstax");
  } catch { return null; }
}
async function ncbiToc(ncbi) {
  if (!ncbi || !ncbi.sourceTitle) return null;
  try {
    const q = encodeURIComponent('"' + ncbi.sourceTitle + '"[Book]');
    const r = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=books&term=" + q + "&retmode=json&retmax=100");
    if (!r.ok) return null;
    const res = (await r.json()).esearchresult || {};
    const ids = res.idlist || [];
    // A database-style book (e.g. StatPearls, 100k+ chapters) has no
    // usable main-section TOC; do not turn chapters into sections.
    if (!ids.length || Number(res.count || 0) > 200) return null;
    const r2 = await fetchWithTimeout("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=books&id=" + ids.join(",") + "&retmode=json", null, 9000);
    if (!r2.ok) return null;
    const result = (await r2.json()).result || {};
    const items = ids.map((id) => result[id]).filter((x) => x && x.title && x.rtype !== "book");
    const sections = items.filter((x) => x.rtype === "section").map((x) => x.title);
    return tocToSections(sections.length >= 3 ? sections : items.map((x) => x.title), "toc-ncbi");
  } catch { return null; }
}
async function openLibraryToc(title) {
  try {
    const r = await fetchWithTimeout("https://openlibrary.org/search.json?title=" + encodeURIComponent(title) + "&limit=5&fields=title,edition_key");
    if (!r.ok) return null;
    const docs = ((await r.json()).docs || []).filter((d) =>
      d.title && d.title.toLowerCase().replace(/[^a-z0-9 ]/g, "").includes(title.toLowerCase().replace(/[^a-z0-9 ]/g, "").slice(0, 24)));
    const keys = [...new Set(docs.flatMap((d) => d.edition_key || []))].slice(0, 8);
    for (const key of keys) {
      const re = await fetchWithTimeout("https://openlibrary.org/books/" + key + ".json");
      if (!re.ok) continue;
      const toc = (await re.json()).table_of_contents;
      if (Array.isArray(toc) && toc.length) {
        const top = toc.filter((x) => !x.level || x.level <= 1).map((x) => x.title);
        const got = await tocToSections(top.length >= 3 ? top : toc.map((x) => x.title), "toc-openlibrary");
        if (got) return got;
      }
    }
    return null;
  } catch { return null; }
}
async function googleBooksToc(title) {
  try {
    const r = await fetchWithTimeout("https://www.googleapis.com/books/v1/volumes?q=" +
      encodeURIComponent('intitle:"' + title + '"') + "&maxResults=5");
    if (!r.ok) return null; // 429 quota is common without a key
    for (const item of (await r.json()).items || []) {
      const toc = item.volumeInfo && item.volumeInfo.tableOfContents;
      const titles = Array.isArray(toc) ? toc : (typeof toc === "string" ? toc.split(/\n|;/) : []);
      const got = await tocToSections(titles, "toc-googlebooks");
      if (got) return got;
    }
    return null;
  } catch { return null; }
}
async function realBookToc(title, ncbiPromise) {
  if (!navigator.onLine) return null;
  const [openstax, openLibrary, google, ncbi] = await Promise.all([
    withDeadline(openstaxToc(title), 10000),
    withDeadline(openLibraryToc(title), 12000),
    withDeadline(googleBooksToc(title), 8000),
    withDeadline((async () => ncbiToc(await ncbiPromise))(), 12000)
  ]);
  return openstax || ncbi || openLibrary || google || null;
}
const GENERIC_SECTION_NAMES = /^(introduction|overview|general|basics|fundamentals|core sections|main sections|clinical applications|applications|conclusion|summary|part \d+|section \d+|chapter \d+|المقدمة|نظرة عامة|الأقسام الأساسية|الأقسام الرئيسية|الاستخدامات السريرية|الخلاصة)$/i;
function divisionLooksGeneric(sections, title) {
  if (!sections || sections.length < 4) return true;
  const generic = sections.filter((s) => GENERIC_SECTION_NAMES.test(String(s.en || "").trim()) ||
    GENERIC_SECTION_NAMES.test(String(s.ar || "").trim())).length;
  if (generic >= 2) return true;
  // A pharmacy/specialty book divided into general organ-system sections is
  // the wrong division, however plausible the names look.
  const field = bookField({ title });
  if (field !== "medicine" && field !== "anatomy") {
    const systems = /^(cardiology|respiratory|gastroenterology|neurology|nephrology|endocrinology|hematology|dermatology|ophthalmology|psychiatry|pediatrics|obstetrics|gynecology)$/i;
    const systemCount = sections.filter((s) => systems.test(String(s.en || "").trim())).length;
    if (systemCount >= Math.ceil(sections.length / 2)) return true;
  }
  return false;
}
async function aiBookSections(title) {
  if (!navigator.onLine) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const text = await aiText("List the main sections of the specific book \"" + title + "\" according to that book's OWN table of contents and its own field. First identify the book's field from its title (for example pharmacy, human medicine, dentistry, nursing, veterinary, or a specialty such as cardiology or pharmacology) and divide it the way THAT book is divided. Pharmacy books are divided differently from human-medicine books, and specialty books follow their specialty: do NOT apply a general medical division (organ/system sections) unless this book itself is divided that way. Main sections only, not subsections, no fixed number of sections, and do not invent generic sections that are not in this book. " +
        (attempt ? "IMPORTANT: the previous answer was rejected as generic/invented (names like Introduction, Core Sections, Clinical Applications). Name the actual topics, drug classes or chapters of THIS book, at least 6 real main sections. " : "") +
        "Return ONLY a JSON array of objects with the Arabic section name and its English name, e.g. [{\"ar\":\"القلب و الأوعية\",\"en\":\"Cardiology\"}]. No other text.");
      const match = text.match(/\[[\s\S]*\]/);
      if (!match) continue;
      const seen = new Set();
      const sections = [];
      for (const item of JSON.parse(match[0])) {
        let ar = typeof item === "string" ? item.trim() : String(item && item.ar || "").trim();
        let en = typeof item === "string" ? "" : String(item && item.en || "").trim();
        if (ar && en && !/[\u0600-\u06FF]/.test(ar) && /[\u0600-\u06FF]/.test(en)) [ar, en] = [en, ar];
        if (!ar || seen.has(ar)) continue;
        seen.add(ar);
        if (!en) en = SECTION_EN[ar] || await translateArEn(ar);
        sections.push({ ar, en });
      }
      const valid = sections.length >= 3 && sections.every((section) => section.en) ? sections : null;
      // Never save an invented generic division as the book's sections.
      if (valid && !divisionLooksGeneric(valid, title)) return valid;
    } catch { /* retry once, then honest failure */ }
  }
  return null;
}


// The local keyword/generic summary template was removed: it was shown
// as the section summary before the real summary finished.

document.addEventListener("click", async (event) => {
  const el = event.target.closest("[data-action]");
  if (!el) return;
  const action = el.dataset.action;

  if (action === "auth-mode") { authMode = el.dataset.mode; renderAuth(); return; }
  if (action === "logout") { logout(); return; }
  if (action === "go-back") { goBackPage(); return; }
  if (action === "nav") {
    if (el.dataset.view === "cases") pickedCaseIds = null;
    navigate(el.dataset.view);
    return;
  }
  if (action === "open-book") { pickedCaseIds = null; navigate("book", { bookId: el.dataset.book }); return; }
  if (action === "open-section") {
    pickedCaseIds = null;
    navigate("section", { bookId: el.dataset.book, sectionId: el.dataset.section });
    return;
  }

  /* المصطلحات */
  if (action === "term-category") {
    termState.category = el.dataset.category;
    termState.studyIds = null;
    termState.flashIndex = 0;
    termState.limit = 100;
    const strip = el.closest(".chips");
    const savedScroll = strip ? strip.scrollLeft : 0;
    render();
    const newStrip = document.querySelector(".chips");
    const active = document.querySelector('.chip-btn.active[data-action="term-category"]');
    if (newStrip && active) {
      newStrip.style.scrollBehavior = "auto";
      newStrip.scrollLeft = savedScroll;
      const stripRect = newStrip.getBoundingClientRect();
      const chipRect = active.getBoundingClientRect();
      let target = savedScroll;
      if (chipRect.left < stripRect.left) target = savedScroll - (stripRect.left - chipRect.left + 8);
      else if (chipRect.right > stripRect.right) target = savedScroll + (chipRect.right - stripRect.right + 8);
      if (target !== savedScroll) newStrip.scrollTo({ left: target, behavior: "smooth" });
    }
    return;
  }
  if (action === "terms-more") {
    // Append the next 100 cards only (no full-page re-render), capped at
    // 400 rendered cards so the page never gets heavy on the phone.
    const grid = document.querySelector("#terms-grid");
    const terms = filteredTerms();
    const from = Math.min(termState.limit || 100, 400);
    const to = Math.min(from + 100, 400, terms.length);
    termState.limit = to;
    if (grid && to > from) grid.insertAdjacentHTML("beforeend", terms.slice(from, to).map(termCard).join(""));
    if (to >= Math.min(400, terms.length)) el.remove();
    return;
  }
  if (action === "term-mode") { termState.mode = el.dataset.mode; termState.flipped = false; render(); return; }
  if (action === "clear-study") { termState.studyIds = null; render(); return; }
  if (action === "toggle-learned") {
    const id = el.dataset.id;
    const learned = new Set(userData.learnedTermIds);
    if (learned.has(id)) learned.delete(id); else learned.add(id);
    userData.learnedTermIds = [...learned];
    saveData(); render(); return;
  }
  if (action === "flip-card") { termState.flipped = !termState.flipped; render(); return; }
  if (action === "flash-next" || action === "flash-prev") {
    const total = filteredTerms().length;
    if (total) {
      termState.flashIndex = (termState.flashIndex + (action === "flash-next" ? 1 : -1) + total) % total;
      termState.flipped = false;
      render();
    }
    return;
  }
  if (action === "toggle-add-term") { termState.addOpen = !termState.addOpen; render(); return; }
  if (action === "add-term") { addTermAuto(); return; }
  if (action === "delete-term") {
    userData.customTerms = userData.customTerms.filter((term) => term.id !== el.dataset.id);
    userData.learnedTermIds = userData.learnedTermIds.filter((id) => id !== el.dataset.id);
    saveData(); render(); return;
  }

  /* الكتب */
  if (action === "add-book") {
    const title = $("#book-title").value.trim();
    if (!title) { toast("Enter the book name."); return; }
    const existing = userData.books.find((book) => book.title.trim().toLowerCase() === title.toLowerCase());
    if (existing) { navigate("book", { bookId: existing.id }); toast("This book already exists."); return; }
    toast("Preparing the book...");
    const ncbiPromise = ncbiSearchBook(title);
    const toc = await realBookToc(title, ncbiPromise);
    const ncbi = await ncbiPromise;
    toast("Dividing the book...");
    const divided = toc ? toc.sections : await aiBookSections(ncbi ? ncbi.sourceTitle : title);
    const divisionSource = toc ? toc.kind : "ai";
    if (!divided) { toast(aiQuotaActive() ? aiQuotaMessage() : "Could not divide this book now. Try again."); return; }
    const sections = divided.map((section) => typeof section === "string"
      ? { ar: section, en: SECTION_EN[section] || "" } : section);
    userData.books.unshift({
      id: uid(), title, ncbi: ncbi || undefined, divisionSource, divisionVersion: 2,
      sectionsVersion: 2,
      sections: sections.map((section) => ({
        id: uid(), title: section.ar, titleEn: section.en, summary: "", examPoints: "", questions: [], cases: []
      }))
    });
    saveData(); render(); toast(`Book divided into ${sections.length} sections.`); return;
  }
  if (action === "delete-book") {
    event.stopPropagation();
    if (!confirm("Delete this book?")) return;
    userData.books = userData.books.filter((book) => book.id !== el.dataset.book);
    saveData(); render(); return;
  }

  /* القسم: ملخص وPDF */
  if (action === "save-pdf") {
    const { book, section } = findSection(el.dataset.book, el.dataset.section);
    if (!book || !section) return;
    el.disabled = true; el.textContent = "Preparing summary...";
    const pdfReady = await waitForSummary(book, section, 150000);
    el.disabled = false; el.textContent = "PDF";
    if (!pdfReady) { summaryNotReadyToast(); render(); return; }
    const overlay = document.createElement("div");
    overlay.className = "pdf-overlay";
    overlay.innerHTML = `
      <div class="pdf-sheet">
        <h3>PDF</h3>
        <button class="btn block" data-pdf="view">View PDF</button>
        <button class="btn block" data-pdf="save">Save PDF</button>
        <button class="btn block ghost" data-pdf="share">Share PDF</button>
        <button class="btn block ghost" data-pdf="copy">Copy Text</button>
        <button class="btn block ghost" data-pdf="cancel">Cancel</button>
      </div>`;
    document.body.appendChild(overlay);
    overlay.addEventListener("click", async (event) => {
      const choice = event.target.closest("[data-pdf]")?.dataset.pdf;
      if (!choice && event.target !== overlay) return;
      overlay.remove();
      if (!choice || choice === "cancel") return;
      const pdfSection = { ...section, titleEn: section.titleEn || SECTION_EN[section.title] || "" };
      const fileName = section.title.replace(/[\\/:*?"<>|]/g, "-") + ".pdf";
      // View renders page images only; building the PDF blob too was wasted work.
      if (choice === "copy") {
        const text = [section.title, section.titleEn || "", book.title, "", section.summary || "",
          section.examPoints ? "\nKey Points\n" + section.examPoints : ""].filter(Boolean).join("\n");
        try {
          await navigator.clipboard.writeText(text);
          toast("Text copied.");
        } catch (error) {
          const area = document.createElement("textarea");
          area.value = text;
          area.style.position = "fixed"; area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          let copied = false;
          try { copied = document.execCommand("copy"); } catch (e) { /* ignore */ }
          area.remove();
          toast(copied ? "Text copied." : "Copy is not available on this device.");
        }
        return;
      }
      const blob = choice === "view" ? null : window.makeSummaryPdf(book, pdfSection);
      if (choice === "view") {
        const holder = document.querySelector("#pdf-viewer");
        if (holder) {
          const images = window.summaryPdfPageImages(book, pdfSection);
          holder.innerHTML = `<section class="panel" style="margin-top:16px;padding:8px">
            <button class="btn block ghost" data-close-viewer>Close</button>
            ${images.map((src) => `<img src="${src}" alt="PDF" style="width:100%;display:block;margin-top:8px;border-radius:8px">`).join("")}
          </section>`;
          holder.scrollIntoView({ behavior: "smooth" });
          holder.querySelector("[data-close-viewer]").addEventListener("click", () => { holder.innerHTML = ""; });
        }
      } else if (choice === "save") {
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url; link.download = fileName;
        document.body.appendChild(link); link.click(); link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
        toast("Summary PDF saved to your device.");
      } else {
        const file = new File([blob], fileName, { type: "application/pdf" });
        try {
          if (navigator.canShare && navigator.canShare({ files: [file] })) {
            await navigator.share({ files: [file], title: section.title });
          } else if (navigator.share) {
            await navigator.share({ title: section.title, text: section.summary || "" });
          } else {
            toast("Sharing is not available on this device.");
          }
        } catch (error) { /* المستخدم لغى المشاركة */ }
      }
    });
    return;
  }

  /* الأسئلة والاختبار */

  if (action === "open-archive") { navigate("archive"); return; }
  if (action === "open-archive-test") { navigate("archiveTest", { testId: el.dataset.id }); return; }
  if (action === "start-quiz") {
    const { book, section } = findSection(el.dataset.book, el.dataset.section);
    const count = 20;
    if (!section) return;
    const usedTexts = (userData.attempts || []).flatMap((item) => (item.questions || []).map((q) => q.text));
    el.disabled = true; el.textContent = "Preparing...";
    if (!await waitForSummary(book, section, 150000)) {
      el.disabled = false; el.textContent = "Start Quiz";
      summaryNotReadyToast(); return;
    }
    toast("Preparing 20 questions from the summary...");
    let generated = normalizeAiQuestions(
      await aiGenerateFromSummary(section, "quiz", book, { count, excludeTitles: usedTexts }), usedTexts);
    if (generated.length < count) {
      const more = normalizeAiQuestions(
        await aiGenerateFromSummary(section, "quiz", book,
          { count: count - generated.length, excludeTitles: [...usedTexts, ...generated.map((q) => q.text)] }),
        [...usedTexts, ...generated.map((q) => q.text)]);
      generated = [...generated, ...more];
    }
    if (generated.length < count) {
      // No local question-bank top-up: questions must come from the summary.
      const more = normalizeAiQuestions(
        await aiGenerateFromSummary(section, "quiz", book,
          { count: count - generated.length, excludeTitles: [...usedTexts, ...generated.map((q) => q.text)] }),
        [...usedTexts, ...generated.map((q) => q.text)]);
      generated = [...generated, ...more];
    }
    const questions = generated.slice(0, count).map((q) => ({ id: uid(), ...q }));
    if (questions.length < count) {
      // Never start a short quiz silently: exactly 20, or an honest retry.
      el.disabled = false; el.textContent = "Start Quiz";
      toast(aiQuotaActive() ? aiQuotaMessage()
        : `Could not prepare 20 questions now (${questions.length} ready). Try again.`);
      return;
    }
    quizState = {
      bookId: el.dataset.book, sectionId: el.dataset.section, sectionTitle: section.title,
      questions, index: 0, answers: Array(questions.length).fill(null), finished: false
    };
    persistQuiz();
    navigate("quiz");
    addEnglishToQuiz();
    return;
  }
  if (action === "answer") {
    if (!quizState) return;
    quizState.answers[parseInt(el.dataset.q || quizState.index, 10)] = parseInt(el.dataset.index, 10);
    persistQuiz();
    render(); return;
  }
  if (action === "finish-quiz") { finishQuiz(); return; }
  if (action === "next-question") {
    if (!quizState) return;
    if (quizState.index + 1 < quizState.questions.length) {
      quizState.index += 1;
      persistQuiz();
      render();
    } else finishQuiz();
    return;
  }

  /* الحالات */
  if (action === "open-section-cases") {
    navigate("sectionCases", { bookId: el.dataset.book, sectionId: el.dataset.section });
    return;
  }
  if (action === "show-cases") {
    const { book, section } = findSection(el.dataset.book, el.dataset.section);
    if (!section) return;
    // Remove previously saved generic cases: they are not section-specific.
    section.cases = (section.cases || []).filter((c) => !GENERIC_CASE_TITLES.includes(c.title));
    if (section.cases.length < 10) {
      el.disabled = true; el.textContent = "Preparing...";
      if (!await waitForSummary(book, section, 150000)) {
        el.disabled = false; el.textContent = "View Cases";
        summaryNotReadyToast(); return;
      }
      toast("Preparing 10 clinical cases...");
      for (let attempt = 0; attempt < 2 && section.cases.length < 10; attempt++) {
        const taken = allCaseTitles();
        const aiCases = await aiGenerateFromSummary(section, "cases", book,
          { count: 10 - section.cases.length, excludeTitles: [...taken] });
        const fresh = normalizeAiCases(aiCases, taken);
        section.cases.push(...fresh.slice(0, 10 - section.cases.length));
        if (!fresh.length) break;
      }
      saveData();
      if (section.cases.length < 10) {
        toast(aiQuotaActive() ? aiQuotaMessage()
          : section.cases.length
            ? `Only ${section.cases.length} section cases are ready. Try again for more.`
            : "Could not prepare cases for this section now. Try again.");
      }
    }
    pickedCaseIds = section.cases.slice(0, 10).map((item) => item.id);
    render(); addEnglishToCases(section.cases.slice(0, 10)); return;
  }
});

/* ---------------- البداية ---------------- */
(function hardReset() {
  try {
    if (!localStorage.getItem("internDoctor.reset.v89")) {
      Object.keys(localStorage).filter((k) => k.startsWith("internDoctor.")).forEach((k) => localStorage.removeItem(k));
      localStorage.setItem("internDoctor.reset.v89", "1");
      if (window.caches) caches.keys().then((keys) => keys.forEach((k) => caches.delete(k)));
    }
  } catch {}
})();
(function init() {
  const savedUser = localStorage.getItem(LS_SESSION);
  if (savedUser && readUsers()[savedUser]) {
    currentUser = savedUser;
    userData = loadLocalData(savedUser);
    saveLocalData();
    try { view = JSON.parse(sessionStorage.getItem("internDoctor.view")) || { name: "home" }; } catch { view = { name: "home" }; }
    try { viewStack = JSON.parse(sessionStorage.getItem("internDoctor.viewStack")) || []; } catch { viewStack = []; }
    if (!Array.isArray(viewStack)) viewStack = [];
    restoreQuiz();
    if (view.name === "quiz" && !quizState) view = { name: "books" };
    render();
    // من غير password ما نقدرش نفتح جلسة قاعدة بيانات جديدة؛
    // لو إعدادات Firebase موجودة، تسجيل الدخول من جديد بيكمل المزامنة.
    syncState = cloud.config ? "local" : "local";
    updateSyncChip();
  } else {
    renderAuth();
  }
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
    // When a new version's worker takes over an already-controlled page,
    // reload once so the fresh files are used instead of the cached old
    // ones. First install (no previous controller) does not reload.
    const hadController = !!navigator.serviceWorker.controller;
    let reloadingForUpdate = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (!hadController || reloadingForUpdate) return;
      reloadingForUpdate = true;
      location.reload();
    });
    navigator.serviceWorker.register("sw.js?v=123", { updateViaCache: "none" })
      .then((registration) => {
        registration.update().catch(() => {});
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") registration.update().catch(() => {});
        });
      })
      .catch((error) => console.warn("تعذر تشغيل وضع الأوفلاين:", error));
  }
})();
